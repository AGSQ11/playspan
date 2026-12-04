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

// The page is settled when it had no DOM mutation and no pending request for this long.
const kQuietWindow = 150;
// The action does not wait longer than this for the observers to start.
const kInstallTimeout = 100;
// A response that does not replace the document within this time is a download or has no content.
const kCommitTimeout = 1000;
// The same caps as in the fixed settle mode.
const kSettleTimeout = 5000;
const kLoadTimeout = 10000;

type QuietState = {
  lastMutation: number;
  stop: () => void;
};

export async function waitForCompletionWithDomQuiet<R>(tab: Tab, callback: () => Promise<R>): Promise<R> {
  const page = tab.page;
  // A quiet page never waits longer than the fixed settle time.
  const quietMs = Math.min(tab.context.config.timeouts?.settle ?? 500, kQuietWindow);
  const network = new NetworkTracker(page);
  const dom = new DomWatcher(page, () => network.touch());
  try {
    // Page scripts do not run while a dialog is open, so the wait for the observers is bounded.
    await Promise.race([dom.install(), sleep(kInstallTimeout)]);
    const result = await callback();
    await settle(page, dom, network, quietMs, true);
    if (!page.isClosed() && (network.navigationRequested() || dom.replacedFrames().length)) {
      await waitForNewDocuments(page, dom, network);
      dom.reset();
      await settle(page, dom, network, quietMs, false);
    }
    return result;
  } finally {
    network.dispose();
    dom.dispose();
  }
}

async function settle(page: playwright.Page, dom: DomWatcher, network: NetworkTracker, quietMs: number, stopOnNavigation: boolean) {
  const cap = new Cap(page, kSettleTimeout);
  const stop: Promise<void>[] = stopOnNavigation ? [cap.promise, network.navigation()] : [cap.promise];
  const navigated = () => stopOnNavigation && (network.navigationRequested() || !!dom.replacedFrames().length);
  const startTime = performance.now();
  try {
    while (!cap.reached() && !navigated()) {
      await Promise.race([network.waitForIdle(), ...stop]);
      if (cap.reached() || navigated())
        return;
      const generation = network.generation();
      // The quiet window starts after the action and after the last network activity.
      const minWaitMs = Math.max(0, quietMs - (performance.now() - Math.max(startTime, network.lastActivity())));
      await Promise.race([Promise.all([dom.waitForQuiet(quietMs, minWaitMs), sleep(minWaitMs)]), ...stop]);
      if (network.generation() === generation && network.isIdle())
        return;
    }
  } finally {
    cap.dispose();
  }
}

async function waitForNewDocuments(page: playwright.Page, dom: DomWatcher, network: NetworkTracker) {
  const cap = new Cap(page, kLoadTimeout);
  const frames = new Set([page.mainFrame(), ...network.navigatedFrames(), ...dom.replacedFrames()]);
  const loaded = async () => {
    await network.waitForCommits();
    await Promise.all([...frames].map(async frame => {
      // The response to this call arrives after the client learned about the new document.
      await frame.evaluate(() => {}).catch(() => {});
      await frame.waitForLoadState('load', { timeout: kLoadTimeout }).catch(() => {});
    }));
  };
  try {
    await Promise.race([loaded(), cap.promise]);
  } finally {
    cap.dispose();
  }
}

// Resolves after the timeout or when the page closes.
class Cap {
  readonly promise = new ManualPromise<void>();
  private _page: playwright.Page;
  private _timer: NodeJS.Timeout;
  private _listener = () => this.promise.resolve();

  constructor(page: playwright.Page, timeout: number) {
    this._page = page;
    this._timer = setTimeout(this._listener, timeout);
    page.on('close', this._listener);
    if (page.isClosed())
      this.promise.resolve();
  }

  reached(): boolean {
    return this.promise.isDone();
  }

  dispose() {
    clearTimeout(this._timer);
    this._page.off('close', this._listener);
  }
}

class NetworkTracker {
  private _page: playwright.Page;
  private _inflight = 0;
  private _generation = 0;
  private _lastActivity = 0;
  private _idle: ManualPromise<void> | undefined;
  private _navigation = new ManualPromise<void>();
  private _navigatedFrames = new Set<playwright.Frame>();
  // Navigation requests that did not replace the document of their frame yet.
  private _commits = new Map<playwright.Frame, { request: playwright.Request, promise: ManualPromise<void> }>();
  private _requestListener = (request: playwright.Request) => this._onRequest(request);
  private _frameNavigatedListener = (frame: playwright.Frame) => this._onCommit(frame);
  private _downloadListener = () => [...this._commits.keys()].forEach(frame => this._onCommit(frame));

  constructor(page: playwright.Page) {
    this._page = page;
    page.on('request', this._requestListener);
    page.on('framenavigated', this._frameNavigatedListener);
    page.on('download', this._downloadListener);
  }

  dispose() {
    this._page.off('request', this._requestListener);
    this._page.off('framenavigated', this._frameNavigatedListener);
    this._page.off('download', this._downloadListener);
  }

  navigationRequested(): boolean {
    return this._navigation.isDone();
  }

  navigation(): Promise<void> {
    return this._navigation;
  }

  navigatedFrames(): playwright.Frame[] {
    return [...this._navigatedFrames];
  }

  async waitForCommits() {
    await Promise.all([...this._commits.values()].map(commit => commit.promise));
  }

  generation(): number {
    return this._generation;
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

  touch() {
    ++this._generation;
    this._lastActivity = performance.now();
  }

  private _onRequest(request: playwright.Request) {
    this.touch();
    if (request.isNavigationRequest()) {
      // The wait for the new document covers this request. A download never finishes it.
      this._onNavigationRequest(request);
      return;
    }
    ++this._inflight;
    const waitForBody = ['document', 'stylesheet', 'script', 'xhr', 'fetch'].includes(request.resourceType());
    const done = waitForBody ? request.response().then(r => r?.finished()) : request.response();
    void done.catch(() => {}).then(() => {
      --this._inflight;
      this.touch();
      if (!this._inflight && this._idle) {
        this._idle.resolve();
        this._idle = undefined;
      }
    });
  }

  private _onNavigationRequest(request: playwright.Request) {
    const frame = request.frame();
    this._navigatedFrames.add(frame);
    if (!this._navigation.isDone())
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
    this.touch();
    commit.promise.resolve();
  }
}

class DomWatcher {
  private _page: playwright.Page;
  private _onDocumentReplaced: () => void;
  private _states = new Map<playwright.Frame, Promise<playwright.JSHandle<QuietState> | undefined>>();
  private _replacedFrames = new Set<playwright.Frame>();
  private _disposed = false;

  constructor(page: playwright.Page, onDocumentReplaced: () => void) {
    this._page = page;
    this._onDocumentReplaced = onDocumentReplaced;
  }

  // The frames where an observed document went away, most likely because of a navigation.
  replacedFrames(): playwright.Frame[] {
    return [...this._replacedFrames];
  }

  // Starts a mutation observer in each frame that does not have one yet.
  async install() {
    for (const frame of this._page.frames()) {
      if (this._states.has(frame))
        continue;
      this._states.set(frame, frame.evaluateHandle(startObserver).then(handle => {
        if (!this._disposed)
          return handle;
        disposeState(handle);
      }, () => undefined));
    }
    await Promise.all(this._states.values());
  }

  async waitForQuiet(quietMs: number, minWaitMs: number) {
    await this.install();
    await Promise.all([...this._states].map(async ([frame, statePromise]) => {
      const state = await statePromise;
      if (!state)
        return;
      try {
        await state.evaluate(waitForQuietInPage, { quietMs, minWaitMs });
      } catch {
        if (this._states.get(frame) !== statePromise || frame.isDetached() || this._page.isClosed())
          return;
        // Observe the new document of this frame in the next round.
        this._states.delete(frame);
        this._replacedFrames.add(frame);
        this._onDocumentReplaced();
      }
    }));
  }

  reset() {
    for (const statePromise of this._states.values())
      void statePromise.then(disposeState);
    this._states.clear();
    this._replacedFrames.clear();
  }

  dispose() {
    this._disposed = true;
    this.reset();
  }
}

function disposeState(state: playwright.JSHandle<QuietState> | undefined) {
  if (!state)
    return;
  void state.evaluate(state => state.stop()).catch(() => {}).then(() => state.dispose()).catch(() => {});
}

function sleep(ms: number): Promise<void> {
  return new Promise(f => setTimeout(f, ms));
}

// Runs in the page.
function startObserver(): QuietState {
  const state: QuietState = { lastMutation: performance.now(), stop: () => observer.disconnect() };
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
    state.lastMutation = performance.now();
    for (const record of records) {
      for (const node of record.addedNodes)
        observeShadowRoots(node);
    }
  });
  observer.observe(document, options);
  observeShadowRoots(document);
  return state;
}

// Runs in the page, so that the quiet window and the timers of the page use the same clock.
function waitForQuietInPage(state: QuietState, { quietMs, minWaitMs }: { quietMs: number, minWaitMs: number }): Promise<void> {
  return new Promise(resolve => {
    const startTime = performance.now();
    const check = () => {
      const now = performance.now();
      const remaining = Math.max(startTime + minWaitMs, state.lastMutation + quietMs) - now;
      if (remaining <= 0)
        resolve();
      else
        setTimeout(check, remaining);
    };
    check();
  });
}
