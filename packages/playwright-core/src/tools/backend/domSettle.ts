/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { ManualPromise } from '@isomorphic/manualPromise';

import type * as playwright from '../../..';
import type { Tab } from './tab';

// After the waits of the fixed settle mode, the page is settled when it had no DOM mutation
// and no pending request for this long.
const kQuietWindow = 150;
// How often the mutation counters of the page are read.
const kPollInterval = 50;
// The action does not wait longer than this for the observers to start.
const kInstallTimeout = 100;
// How many times an observer that did not start is started again.
const kInstallAttempts = 3;
// A response that does not replace the document within this time is a download or has no content.
const kCommitTimeout = 1000;
// The same limits as in the fixed settle mode.
const kRequestsTimeout = 5000;
const kLoadTimeout = 10000;

// Lives in the page. The time is measured outside the page, because a page can replace its timers and clocks,
// and a browser delays the timers of a page in the background.
type MutationCounter = {
  count: number;
  stop: () => void;
};

type FrameState = {
  counter: Promise<playwright.JSHandle<MutationCounter> | undefined>;
  // The value of the counter at the last poll.
  count: number;
};

export async function waitForCompletionWithDomQuiet<R>(tab: Tab, callback: () => Promise<R>, waitForFixedCompletion: (callback: () => Promise<R>) => Promise<R>): Promise<R> {
  const page = tab.page;
  const settleMs = tab.context.config.timeouts?.settle ?? 500;
  // The frames that the action did not add.
  const knownFrames = new Set(page.frames());
  const network = new NetworkTracker(page, knownFrames);
  const dom = new DomWatcher(page);
  try {
    // Page scripts do not run while a dialog is open, so the wait for the observers is bounded.
    await Promise.race([dom.install(), sleep(kInstallTimeout)]);
    let startTime = 0;
    // All the waits of the fixed mode come first, so that this mode never waits less than the fixed mode.
    const result = await waitForFixedCompletion(async () => {
      const result = await callback();
      startTime = performance.now();
      dom.startPolling();
      return result;
    });
    await waitForQuiet(page, dom, network, knownFrames, startTime, settleMs);
    return result;
  } finally {
    network.dispose();
    dom.dispose();
  }
}

// Waits for the work that the fixed mode does not see: late DOM mutations, late requests and late navigations.
async function waitForQuiet(page: playwright.Page, dom: DomWatcher, network: NetworkTracker, knownFrames: Set<playwright.Frame>, startTime: number, settleMs: number) {
  const quietMs = Math.min(settleMs, kQuietWindow);
  // The longest wait of the fixed mode: 10500ms with the default settle time.
  const overallDeadline = startTime + settleMs + Math.max(kLoadTimeout, kRequestsTimeout + settleMs);
  // The longest wait of the fixed mode without a navigation: 6000ms with the default settle time.
  let deadline = Math.min(overallDeadline, startTime + settleMs + kRequestsTimeout + settleMs);
  let retryAt = 0;

  const closed = new ManualPromise<undefined>();
  const closeListener = () => closed.resolve(undefined);
  page.on('close', closeListener);
  // Returns undefined when the page closes or when the time is over.
  const waitFor = async <T>(promise: Promise<T>): Promise<T | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - performance.now()));
    });
    try {
      return await Promise.race([promise, closed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    while (!page.isClosed()) {
      // A frame that the action added is not in this list: only its requests and its mutations are watched.
      const navigatedFrames = new Set([...network.takeNavigatedFrames(), ...dom.takeReplacedFrames()].filter(frame => knownFrames.has(frame)));
      if (navigatedFrames.size) {
        deadline = overallDeadline;
        await waitFor(waitForNewDocuments(network, [...navigatedFrames]));
        dom.touch();
        // The new document gets the same time to become quiet as a page without a navigation.
        deadline = Math.min(overallDeadline, performance.now() + settleMs + kRequestsTimeout);
        continue;
      }

      const now = performance.now();
      if (now >= deadline)
        return;
      if (!network.isIdle()) {
        await waitFor(Promise.race([network.waitForIdle(), network.navigation()]));
        continue;
      }
      const quietAt = Math.max(dom.lastChange() + quietMs, network.lastActivity() + quietMs, retryAt);
      if (now < quietAt) {
        await waitFor(Promise.race([sleep(quietAt - now), network.navigation()]));
        continue;
      }
      // The polls in the background can be one interval old, so read the counters now.
      const changed = await waitFor(dom.poll());
      if (changed === false && network.isIdle() && !network.hasNavigation() && performance.now() >= network.lastActivity() + quietMs)
        return;
      retryAt = performance.now() + kPollInterval / 5;
    }
  } finally {
    page.off('close', closeListener);
  }
}

async function waitForNewDocuments(network: NetworkTracker, frames: playwright.Frame[]) {
  await network.waitForCommits();
  await Promise.all(frames.map(async frame => {
    // The response to this call arrives after the client learned about the new document.
    await frame.evaluate(() => {}).catch(() => {});
    await frame.waitForLoadState('load', { timeout: kLoadTimeout }).catch(() => {});
  }));
}

class NetworkTracker {
  private _page: playwright.Page;
  private _knownFrames: Set<playwright.Frame>;
  private _inflight = 0;
  private _lastActivity = 0;
  private _idle: ManualPromise<void> | undefined;
  private _navigation = new ManualPromise<void>();
  private _navigatedFrames = new Set<playwright.Frame>();
  // Navigation requests that did not replace the document of their frame yet.
  private _commits = new Map<playwright.Frame, { request: playwright.Request, promise: ManualPromise<void> }>();
  private _requestListener = (request: playwright.Request) => this._onRequest(request);
  private _frameNavigatedListener = (frame: playwright.Frame) => this._onCommit(frame);
  private _downloadListener = () => [...this._commits.keys()].forEach(frame => this._onCommit(frame));

  constructor(page: playwright.Page, knownFrames: Set<playwright.Frame>) {
    this._page = page;
    this._knownFrames = knownFrames;
    page.on('request', this._requestListener);
    page.on('framenavigated', this._frameNavigatedListener);
    page.on('download', this._downloadListener);
  }

  dispose() {
    this._page.off('request', this._requestListener);
    this._page.off('framenavigated', this._frameNavigatedListener);
    this._page.off('download', this._downloadListener);
  }

  // Resolves when a frame that the action did not add starts a navigation.
  navigation(): Promise<void> {
    return this._navigation;
  }

  hasNavigation(): boolean {
    return !!this._navigatedFrames.size || !!this._commits.size;
  }

  takeNavigatedFrames(): playwright.Frame[] {
    const frames = [...this._navigatedFrames];
    this._navigatedFrames.clear();
    if (this._navigation.isDone())
      this._navigation = new ManualPromise<void>();
    return frames;
  }

  async waitForCommits() {
    await Promise.all([...this._commits.values()].map(commit => commit.promise));
  }

  lastActivity(): number {
    return this._lastActivity;
  }

  isIdle(): boolean {
    return !this._inflight;
  }

  waitForIdle(): Promise<void> {
    if (!this._inflight)
      return Promise.resolve();
    if (!this._idle)
      this._idle = new ManualPromise<void>();
    return this._idle;
  }

  private _onRequest(request: playwright.Request) {
    this._lastActivity = performance.now();
    if (this._isNavigationOfKnownFrame(request)) {
      // The wait for the new document covers this request. A download never finishes it.
      this._onNavigationRequest(request);
      return;
    }
    ++this._inflight;
    const waitForBody = ['document', 'stylesheet', 'script', 'xhr', 'fetch'].includes(request.resourceType());
    const done = waitForBody ? request.response().then(r => r?.finished()) : request.response();
    void done.catch(() => {}).then(() => {
      --this._inflight;
      this._lastActivity = performance.now();
      if (!this._inflight && this._idle) {
        this._idle.resolve();
        this._idle = undefined;
      }
    });
  }

  private _isNavigationOfKnownFrame(request: playwright.Request): boolean {
    if (!request.isNavigationRequest())
      return false;
    try {
      return this._knownFrames.has(request.frame());
    } catch {
      return false;
    }
  }

  private _onNavigationRequest(request: playwright.Request) {
    const frame = request.frame();
    this._navigatedFrames.add(frame);
    this._navigation.resolve();
    // A redirect continues the navigation with a new request.
    const promise = this._commits.get(frame)?.promise ?? new ManualPromise<void>();
    this._commits.set(frame, { request, promise });
    const giveUp = () => {
      if (this._commits.get(frame)?.request === request)
        this._onCommit(frame);
    };
    // No response: the navigation failed or another one replaced it.
    void request.response().then(response => response ? setTimeout(giveUp, kCommitTimeout) : giveUp(), giveUp);
  }

  private _onCommit(frame: playwright.Frame) {
    const commit = this._commits.get(frame);
    if (!commit)
      return;
    this._commits.delete(frame);
    this._lastActivity = performance.now();
    commit.promise.resolve();
  }
}

class DomWatcher {
  private _page: playwright.Page;
  private _states = new Map<playwright.Frame, FrameState>();
  private _installAttempts = new Map<playwright.Frame, number>();
  private _replacedFrames = new Set<playwright.Frame>();
  private _lastChange = 0;
  private _lastPoll: Promise<unknown> = Promise.resolve();
  private _disposed = false;

  constructor(page: playwright.Page) {
    this._page = page;
  }

  // The time when a poll last saw a change. The change itself is not later than this.
  lastChange(): number {
    return this._lastChange;
  }

  touch() {
    this._lastChange = performance.now();
  }

  // The frames where an observed document went away, most likely because of a navigation.
  takeReplacedFrames(): playwright.Frame[] {
    const frames = [...this._replacedFrames];
    this._replacedFrames.clear();
    return frames;
  }

  // Starts a mutation observer in each frame that does not have one yet.
  async install() {
    for (const frame of this._page.frames()) {
      if (this._states.has(frame))
        continue;
      const attempts = this._installAttempts.get(frame) ?? 0;
      if (attempts >= kInstallAttempts)
        continue;
      this._installAttempts.set(frame, attempts + 1);
      const counter = frame.evaluateHandle(startObserver).then(handle => {
        if (!this._disposed)
          return handle;
        disposeCounter(handle);
      }, () => undefined);
      this._states.set(frame, { counter, count: 0 });
    }
    await Promise.all([...this._states.values()].map(state => state.counter));
  }

  startPolling() {
    this.touch();
    const run = async () => {
      while (!this._disposed && !this._page.isClosed()) {
        await this.poll();
        await sleep(kPollInterval);
      }
    };
    void run().catch(() => {});
  }

  // Reads the mutation counters. Returns true when a document changed after the poll before this one.
  poll(): Promise<boolean> {
    // One poll at a time.
    const result = this._lastPoll.then(() => this._poll()).catch(() => false);
    this._lastPoll = result;
    return result;
  }

  private async _poll(): Promise<boolean> {
    if (this._disposed || this._page.isClosed())
      return false;
    await this.install();
    let changed = false;
    await Promise.all([...this._states].map(async ([frame, state]) => {
      const counter = await state.counter;
      if (this._states.get(frame) !== state)
        return;
      if (!counter) {
        // The observer did not start. The next poll starts it again.
        this._states.delete(frame);
        return;
      }
      this._installAttempts.delete(frame);
      try {
        const count = await counter.evaluate(counter => counter.count);
        changed = changed || count !== state.count;
        state.count = count;
      } catch {
        if (this._states.get(frame) !== state)
          return;
        this._states.delete(frame);
        counter.dispose().catch(() => {});
        if (frame.isDetached() || this._page.isClosed())
          return;
        // The document of this frame went away. The next poll observes the new document.
        this._replacedFrames.add(frame);
        changed = true;
      }
    }));
    if (changed)
      this.touch();
    return changed;
  }

  dispose() {
    this._disposed = true;
    for (const state of this._states.values())
      void state.counter.then(disposeCounter);
    this._states.clear();
  }
}

function disposeCounter(counter: playwright.JSHandle<MutationCounter> | undefined) {
  if (!counter)
    return;
  void counter.evaluate(counter => counter.stop()).catch(() => {}).then(() => counter.dispose()).catch(() => {});
}

function sleep(ms: number): Promise<void> {
  return new Promise(f => setTimeout(f, ms));
}

// Runs in the page. It does not use the timers and the clocks of the page.
function startObserver(): MutationCounter {
  const counter: MutationCounter = { count: 0, stop: () => observer.disconnect() };
  const options = { subtree: true, childList: true, attributes: true, characterData: true };
  // Mutations inside a shadow tree are not reported to an observer of the document.
  const observeShadowRoots = (node: Node) => {
    if (node.nodeType !== 1 /* Node.ELEMENT_NODE */ && node.nodeType !== 9 /* Node.DOCUMENT_NODE */ && node.nodeType !== 11 /* Node.DOCUMENT_FRAGMENT_NODE */)
      return;
    const elements = [...(node as ParentNode).querySelectorAll('*')];
    if (node.nodeType === 1 /* Node.ELEMENT_NODE */)
      elements.push(node as Element);
    for (const element of elements) {
      if (!element.shadowRoot)
        continue;
      observer.observe(element.shadowRoot, options);
      observeShadowRoots(element.shadowRoot);
    }
  };
  const observer = new MutationObserver(records => {
    ++counter.count;
    for (const record of records) {
      for (const node of record.addedNodes)
        observeShadowRoots(node);
    }
  });
  observer.observe(document, options);
  observeShadowRoots(document);
  return counter;
}
