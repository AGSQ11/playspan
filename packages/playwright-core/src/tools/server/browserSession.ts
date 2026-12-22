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

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { actionCursorMoveRatio } from '@isomorphic/actionCursor';
import { PlaySpanError, toPlaySpanError } from './errors';
import { executePageCommand, isReadOnlyCommand, readPageState } from './pageCommands';
import { forgetPageRefs, privateInputAttribute, resolveSnapshotElement } from './pageSnapshot';
import { agentCommandRefusal, applyControlTransition, humanInputRefusal, initialControlState, windowTakeover } from './sessionControl';
import { SessionEventLog } from './sessionEvents';
import { StreamHub } from './streamHub';
import { chromiumToolbarHeight, launchSessionContext } from './browserLauncher';
import { startPrivateDisplay } from './privateDisplay';
import { WindowControl } from './windowControl';
import { DispatchFence, installWindowInput } from './windowInput';
import { Recordings } from './recording';
import { rememberPointer, runInputList, validateInputList } from './inputSequence';
import { allowCertificate, printPdf, SessionCredentials, watchChallenges } from './browserSurfaces';
import { maxInputDurationMs } from './protocol';

import type * as playwright from '../../..';
import type { PlaySpanServerConfig } from './config';
import type { NetworkPolicy } from './networkPolicy';
import type { ProfileLease } from './profiles';
import type { Command, CommandRequest, CommandResult, ControlRequest, ControlState, Download, EndReason, Engine, Lifecycle, Session, SessionLabels, TabSummary, ViewerInput } from './protocol';
import type { StreamViewer } from './streamHub';
import type { ControlChange } from './sessionControl';
import type { WindowInput } from './windowInput';
import type { CertificateException, SiteChallenge } from './browserSurfaces';
import type { PrivateDisplay } from './privateDisplay';

type Tab = { id: string, page: playwright.Page, dialog?: playwright.Dialog, challenge?: SiteChallenge, certificateException?: CertificateException, fileChooser?: playwright.FileChooser, fileChooserId?: string, used?: boolean, openedBy: 'agent' | 'person' | 'page' };
type EventWaiter = { event: 'download' | 'filechooser' | 'popup', resolve: (value: { id: string, isMultiple?: boolean }) => void };
type InFlight = { controller: AbortController, mutating: boolean, startedAt: number };
type Upload = { id: string, name: string, path: string, sizeBytes: number };

export type SessionViewer = StreamViewer & {
  sendJSON(message: unknown): void;
  close(code: number, reason: string): void;
};

export type SessionInit = {
  id: string;
  ownerKey: string;
  engine: Engine;
  name?: string;
  labels: SessionLabels;
  interaction: 'observe' | 'interactive';
  aiCursor: boolean;
  viewport: { width: number, height: number };
  idleTimeoutMs: number;
  maxLifetimeMs: number;
  profile: { mode: 'disposable' } | { mode: 'persistent', lease: ProfileLease };
  sessionDir: string;
};

const maxRecoveries = 2;
const recoveryWindowMs = 10 * 60_000;
const closeTimeoutMs = 10_000;

export class BrowserSession {
  readonly id: string;
  readonly ownerKey: string;
  readonly engine: Engine;
  readonly events: SessionEventLog;
  readonly createdAt = Date.now();
  private _config: PlaySpanServerConfig;
  private _network: NetworkPolicy;
  private _init: SessionInit;
  private _lifecycle: Lifecycle = 'creating';
  private _endReason: EndReason | undefined;
  private _browserGeneration = 0;
  private _control: ControlState = initialControlState();
  private _context: playwright.BrowserContext | undefined;
  private _tabs = new Map<string, Tab>();
  private _activeTabId: string | undefined;
  private _inFlight = new Map<string, InFlight>();
  private _viewers = new Map<string, SessionViewer>();
  private _downloads = new Map<string, Download & { path?: string }>();
  private _uploads = new Map<string, Upload>();
  private _lastActivityAt = Date.now();
  private _activity: 'idle' | 'agent' | 'human' = 'idle';
  private _idleTimer: NodeJS.Timeout | undefined;
  private _lifetimeTimer: NodeJS.Timeout | undefined;
  private _waitingTimer: NodeJS.Timeout | undefined;
  private _recoveries: number[] = [];
  private _terminating: Promise<void> | undefined;
  private _onEnded: (session: BrowserSession) => void;
  // Text the person typed during private mode, kept in memory only and removed from every agent result for
  // the rest of the session. The field marks cover the normal case; this also covers a page that moves a typed
  // value into a new element, the address bar or the title.
  private _privateTexts = new Set<string>();
  private _privateTyping = '';
  // Open while the server itself dispatches input into the page, for the agent or for a viewer.
  private _dispatchFence = new DispatchFence();
  // Who opens the next page: set around the server's own newPage calls; any other new page without an opener is the
  // person's (a new tab in the window), and a page with an opener is the page's own popup.
  private _pendingOpener: 'agent' | 'person' | undefined;
  private _eventWaiters = new Map<string, EventWaiter[]>();
  private _aiCursor: boolean;
  // The agent's own clipboard (copy, cut and paste in input lists, clipboardRead and clipboardWrite).
  private _clipboard = '';
  // HTTP credentials the agent gave for sites of this session (answers to `auth` dialogs).
  private _credentials = new SessionCredentials();
  // The session's own display and the window-level control of it (option --private-displays).
  private _display: PrivateDisplay | undefined;
  private _window: WindowControl | undefined;
  readonly recordings: Recordings;
  readonly stream: StreamHub;
  readonly counters = { commands: 0, commandErrors: 0, humanInputs: 0 };

  constructor(init: SessionInit, config: PlaySpanServerConfig, network: NetworkPolicy, onEnded: (session: BrowserSession) => void) {
    this.id = init.id;
    this.ownerKey = init.ownerKey;
    this.engine = init.engine;
    this._init = init;
    this._config = config;
    this._network = network;
    this._onEnded = onEnded;
    this.events = new SessionEventLog(init.id);
    this.stream = new StreamHub(config.stream, viewer => this._mayReceiveFrames(viewer.id));
    this._aiCursor = init.aiCursor;
    this.recordings = new Recordings({
      stream: this.stream,
      sessionDir: init.sessionDir,
      assertAgentControl: generation => {
        if (this._lifecycle !== 'ready')
          throw new PlaySpanError('session_terminated', 'The browser session ended');
        const refusal = agentCommandRefusal(this._control, generation);
        if (refusal)
          throw refusal;
      },
      fence: async action => {
        const release = this._dispatchFence.begin();
        try {
          return await action();
        } finally {
          release();
        }
      },
      setAiCursor: async (page, visible) => await this._applyAiCursor(page, visible),
    });
  }

  // The agent's pointer is shown as an AI cursor in the page (and so in the window, the viewers and recordings) only
  // while the agent has control; a person's input is never drawn with it.
  private async _applyAiCursor(page: playwright.Page, visible = true) {
    if (page.isClosed())
      return;
    const show = visible && this._showsAiCursor();
    if (show)
      await page.screencast.showActions({ cursor: 'ai', duration: Math.round(150 / actionCursorMoveRatio), style: { title: 'display: none' } }).catch(() => {});
    else
      await page.screencast.hideActions().catch(() => {});
  }

  private _showsAiCursor(): boolean {
    return this._aiCursor && this._control.controller === 'agent' && !this._control.private;
  }

  // An input list sets the travel per event, so keys and buttons do not wait for a cursor animation.
  private async _setCursorTravel(page: playwright.Page, ms: number) {
    if (!page.isClosed() && this._showsAiCursor())
      await page.screencast.showActions({ cursor: 'ai', duration: Math.round(ms), style: { title: 'display: none' } }).catch(() => {});
  }

  private _applyAiCursorAll() {
    for (const tab of this._tabs.values())
      void this._applyAiCursor(tab.page);
  }

  get lifecycle(): Lifecycle {
    return this._lifecycle;
  }

  get control(): ControlState {
    return this._control;
  }

  get profileId(): string | undefined {
    return this._init.profile.mode === 'persistent' ? this._init.profile.lease.profile.id : undefined;
  }

  async start() {
    try {
      await this._launch();
      this._setLifecycle('ready');
      this._lifetimeTimer = setTimeout(() => void this.terminate('max_lifetime'), this._init.maxLifetimeMs);
      this._touch();
    } catch (error) {
      await this.terminate('launch_failed');
      throw toPlaySpanError(error, 'backend_unavailable');
    }
  }

  private async _launch() {
    const userDataDir = this._init.profile.mode === 'persistent' ? this._init.profile.lease.userDataDir : path.join(this._init.sessionDir, 'user-data');
    if (!this._config.headless && this._config.privateDisplays && process.platform === 'linux' && !this._display)
      this._display = await startPrivateDisplay({ width: this._init.viewport.width, height: this._init.viewport.height + chromiumToolbarHeight, stateDir: path.join(this._init.sessionDir, 'display') });
    const context = await launchSessionContext(this._config, {
      engine: this.engine,
      userDataDir,
      downloadsPath: path.join(this._init.sessionDir, 'downloads'),
      viewport: this._init.viewport,
      ...(this._display ? { display: { DISPLAY: this._display.display, XAUTHORITY: this._display.xauthority } } : {}),
    });
    await this._network.install(context);
    if (!this._config.headless)
      await installWindowInput(context, input => void this._onWindowInput(context, input));
    this._browserGeneration += 1;
    this._context = context;
    this._tabs.clear();
    this._activeTabId = undefined;
    // The page a browser opens with belongs to the agent, as if it had opened it.
    this._pendingOpener = 'agent';
    try {
      for (const page of context.pages())
        this._registerPage(page);
    } finally {
      this._pendingOpener = undefined;
    }
    context.on('page', page => this._registerPage(page));
    context.on('close', () => this._onContextClosed(context));
    if (!this._tabs.size)
      await this._newPage('agent');
    this._updateStreamPage();
  }

  private _onContextClosed(context: playwright.BrowserContext) {
    if (this._context !== context || this._terminating)
      return;
    // A headed browser also stops when the person closes its last window, which looks the same as a crash from
    // here. Starting it again would open a window the person just closed, so a headed session ends instead.
    if (!this._config.headless) {
      this._context = undefined;
      this.events.push('browser', { state: 'closed', browserGeneration: this._browserGeneration });
      void this.terminate('browser_closed');
      return;
    }
    this._context = undefined;
    for (const tab of this._tabs.values())
      forgetPageRefs(tab.page);
    this._tabs.clear();
    this.stream.setPage(undefined, undefined);
    this.events.push('browser', { state: 'crashed', browserGeneration: this._browserGeneration });
    void this._recover();
  }

  // A crashed browser is started again on the same profile. A persistent profile keeps what the browser had
  // written to disk; a disposable profile keeps its folder, but every page and in-memory state is gone. The
  // control state is kept: a session a person controlled does not go to the agent because the browser crashed.
  private async _recover() {
    const now = Date.now();
    this._recoveries = this._recoveries.filter(at => now - at < recoveryWindowMs);
    for (const inFlight of this._inFlight.values())
      inFlight.controller.abort(new PlaySpanError('browser_crashed', 'The browser stopped while the command ran', { sideEffect: inFlight.mutating ? 'uncertain' : 'none' }));
    if (this._recoveries.length >= maxRecoveries) {
      await this.terminate('browser_crashed');
      return;
    }
    this._recoveries.push(now);
    this._setLifecycle('recovering');
    try {
      await this._launch();
      this._setLifecycle('ready');
      this.events.push('browser', { state: 'restarted', browserGeneration: this._browserGeneration, memoryStateLost: true });
    } catch {
      await this.terminate('browser_crashed');
    }
  }

  private _registerPage(page: playwright.Page): Tab {
    const existing = [...this._tabs.values()].find(tab => tab.page === page);
    if (existing)
      return existing;
    const tab: Tab = { id: 'tab_' + crypto.randomBytes(9).toString('base64url'), page, openedBy: this._pendingOpener ?? 'person' };
    this._tabs.set(tab.id, tab);
    // A tab a page opens (a link with target=_blank, window.open) is the page's popup, also without an opener.
    page.on('popup', popup => {
      const opened = this._registerPage(popup);
      if (opened.openedBy === 'person') {
        opened.openedBy = 'page';
        this._broadcastSession();
      }
      this._resolveWaiters(tab.id, 'popup', { id: opened.id });
    });
    watchChallenges(page, challenge => {
      tab.challenge = challenge;
      if (challenge)
        this.events.push('dialog', { tabId: tab.id, type: challenge.type });
    });
    void this._applyAiCursor(page);
    this._activeTabId ??= tab.id;
    page.on('dialog', dialog => {
      tab.dialog = dialog;
      this.events.push('dialog', { tabId: tab.id, type: dialog.type() });
    });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame())
        return;
      if (page.url() !== 'about:blank')
        tab.used = true;
      // While a person signs in privately the address can carry codes; only the tab changes are recorded.
      this.events.push('navigation', this._control.private ? { tabId: tab.id } : { tabId: tab.id, origin: safeOrigin(page.url()) });
      this._broadcastSession();
    });
    page.on('download', download => void this._trackDownload(tab.id, download));
    page.on('filechooser', chooser => {
      // The remote browser's own file picker is never visible to the person; the viewer asks for a file instead.
      // Nothing is chosen until the person picks a file on their device (no automatic upload).
      tab.fileChooser = chooser;
      tab.fileChooserId = 'fc_' + crypto.randomBytes(9).toString('base64url');
      this._resolveWaiters(tab.id, 'filechooser', { id: tab.fileChooserId, isMultiple: chooser.isMultiple() });
      this.events.push('dialog', { tabId: tab.id, type: 'filechooser' });
      for (const viewer of this._viewers.values()) {
        if (this._mayReceiveFrames(viewer.id))
          viewer.sendJSON({ type: 'file-chooser', tabId: tab.id, multiple: chooser.isMultiple() });
      }
    });
    page.on('close', () => {
      this._tabs.delete(tab.id);
      this._eventWaiters.delete(tab.id);
      forgetPageRefs(page);
      if (this._activeTabId === tab.id) {
        this._activeTabId = [...this._tabs.keys()].at(-1);
        this._updateStreamPage();
      }
      this.events.push('tabs', { closed: tab.id });
      this._broadcastSession();
    });
    this.events.push('tabs', { opened: tab.id });
    this._broadcastSession();
    return tab;
  }

  private async _trackDownload(tabId: string, download: playwright.Download) {
    const id = 'dl_' + crypto.randomBytes(9).toString('base64url');
    const entry: Download & { path?: string } = { id, tabId, suggestedFilename: safeFileName(download.suggestedFilename()), url: this._control.private ? '' : download.url(), state: 'in_progress' };
    this._downloads.set(id, entry);
    this._resolveWaiters(tabId, 'download', { id });
    this.events.push('download', { id, state: 'in_progress' });
    try {
      const target = path.join(this._init.sessionDir, 'downloads', id);
      await download.saveAs(target);
      const stat = await fs.promises.stat(target);
      entry.path = target;
      entry.sizeBytes = stat.size;
      entry.state = 'completed';
    } catch (error) {
      entry.state = 'failed';
      entry.error = toPlaySpanError(error).message;
    }
    this.events.push('download', { id, state: entry.state });
  }

  private _resolveWaiters(tabId: string, event: EventWaiter['event'], value: { id: string, isMultiple?: boolean }) {
    const waiters = this._eventWaiters.get(tabId) ?? [];
    const matching = waiters.filter(waiter => waiter.event === event);
    this._eventWaiters.set(tabId, waiters.filter(waiter => waiter.event !== event));
    for (const waiter of matching)
      waiter.resolve(value);
  }

  // The next download or file chooser of the tab. A file chooser nobody answered yet is returned at once.
  private async _waitForEvent(tab: Tab, event: EventWaiter['event'], timeoutMs: number): Promise<{ id: string, isMultiple?: boolean }> {
    if (event === 'filechooser' && tab.fileChooser && tab.fileChooserId)
      return { id: tab.fileChooserId, isMultiple: tab.fileChooser.isMultiple() };
    return await new Promise((resolve, reject) => {
      const waiter: EventWaiter = { event, resolve: value => {
        clearTimeout(timer);
        resolve(value);
      } };
      const timer = setTimeout(() => {
        this._eventWaiters.set(tab.id, (this._eventWaiters.get(tab.id) ?? []).filter(candidate => candidate !== waiter));
        reject(new PlaySpanError('timeout', `No ${event === 'download' ? 'download' : event === 'popup' ? 'popup' : 'file chooser'} started within ${timeoutMs} ms`));
      }, timeoutMs);
      this._eventWaiters.set(tab.id, [...(this._eventWaiters.get(tab.id) ?? []), waiter]);
    });
  }

  // Saves the media or link target of an element as a download of the session: fetched with the browser's own
  // cookies, never by navigating the page, and subject to the network policy.
  private async _downloadMedia(tab: Tab, selector: string): Promise<void> {
    const url = await tab.page.locator(selector).first().evaluate(element => {
      const media = element as HTMLMediaElement & HTMLImageElement & HTMLAnchorElement;
      const candidate = media.currentSrc || media.src || media.href || element.closest('a')?.href || element.querySelector('img,video,audio,source')?.getAttribute('src') || '';
      return candidate ? new URL(candidate, document.baseURI).href : '';
    }, undefined, { timeout: 3_000 });
    if (!url || !/^https?:/.test(url))
      throw new PlaySpanError('invalid_request', 'The element has no media or link address to download');
    if (await this._network.isBlockedUrl(url))
      throw new PlaySpanError('website_blocked', 'The worker\'s network policy does not allow this address (private or local network)');
    const id = 'dl_' + crypto.randomBytes(9).toString('base64url');
    const name = safeFileName(decodeURIComponent(new URL(url).pathname.split('/').pop() || 'download'));
    const entry: Download & { path?: string } = { id, tabId: tab.id, suggestedFilename: name, url: this._control.private ? '' : url, state: 'in_progress' };
    this._downloads.set(id, entry);
    this._resolveWaiters(tab.id, 'download', { id });
    this.events.push('download', { id, state: 'in_progress' });
    try {
      const response = await tab.page.context().request.get(url, { timeout: 60_000, maxRedirects: 5 });
      if (!response.ok())
        throw new Error(`HTTP ${response.status()}`);
      const body = await response.body();
      const target = path.join(this._init.sessionDir, 'downloads', id);
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(target, body, { mode: 0o600 });
      entry.path = target;
      entry.sizeBytes = body.length;
      entry.state = 'completed';
    } catch (error) {
      entry.state = 'failed';
      entry.error = toPlaySpanError(error).message;
    }
    this.events.push('download', { id, state: entry.state });
    if (entry.state === 'failed')
      throw new PlaySpanError('execution_error', `The download failed: ${entry.error}`);
  }

  private _tab(tabId?: string): Tab {
    if (tabId) {
      const tab = this._tabs.get(tabId);
      if (!tab || tab.page.isClosed())
        throw new PlaySpanError('tab_not_found', `Tab "${tabId}" does not exist in this session`);
      return tab;
    }
    const active = this._activeTabId ? this._tabs.get(this._activeTabId) : undefined;
    if (active && !active.page.isClosed())
      return active;
    const fallback = [...this._tabs.values()].find(tab => !tab.page.isClosed());
    if (!fallback)
      throw new PlaySpanError('tab_not_found', 'The session has no open tab; open one with newTab');
    return fallback;
  }

  private _updateStreamPage() {
    const tab = this._activeTabId ? this._tabs.get(this._activeTabId) : undefined;
    this.stream.setPage(tab?.id, tab?.page);
  }

  private async _tabSummaries(): Promise<TabSummary[]> {
    const tabs: TabSummary[] = [];
    for (const tab of this._tabs.values()) {
      if (tab.page.isClosed())
        continue;
      tabs.push({
        tabId: tab.id,
        url: tab.page.url(),
        title: await tab.page.title().catch(() => ''),
        active: tab.id === this._activeTabId,
        openedBy: tab.openedBy,
      });
    }
    return tabs;
  }

  async describe(): Promise<Session> {
    return {
      id: this.id,
      ...(this._init.name ? { name: this._init.name } : {}),
      engine: this.engine,
      profile: this._init.profile.mode === 'persistent'
        ? { mode: 'persistent', id: this._init.profile.lease.profile.id, name: this._init.profile.lease.profile.name }
        : { mode: 'disposable' },
      labels: { ...this._init.labels },
      policy: { interaction: this._init.interaction },
      lifecycle: this._lifecycle,
      ...(this._endReason ? { endReason: this._endReason } : {}),
      browserGeneration: this._browserGeneration,
      control: { ...this._control },
      viewers: this._viewers.size,
      activity: this._activity,
      // Private mode hides the addresses and titles from everyone but the person who signs in.
      tabs: this._control.private ? (await this._tabSummaries()).map(tab => ({ ...tab, url: '', title: '' })) : await this._tabSummaries(),
      createdAt: this.createdAt,
      lastActivityAt: this._lastActivityAt,
      ...(this._idleTimer ? { idleExpiresAt: this._lastActivityAt + this._init.idleTimeoutMs } : {}),
      expiresAt: this.createdAt + this._init.maxLifetimeMs,
    };
  }

  private _setLifecycle(lifecycle: Lifecycle) {
    this._lifecycle = lifecycle;
    this.events.push('lifecycle', { lifecycle, ...(this._endReason ? { endReason: this._endReason } : {}) });
    this._broadcastSession();
  }

  private _broadcastScheduled = false;
  private _broadcastSession() {
    if (this._broadcastScheduled || !this._viewers.size)
      return;
    this._broadcastScheduled = true;
    setTimeout(async () => {
      this._broadcastScheduled = false;
      const session = await this.describe().catch(() => undefined);
      if (!session)
        return;
      for (const viewer of this._viewers.values()) {
        // A viewer that may not see the page during private mode also gets no tab list.
        viewer.sendJSON({ type: 'session', session: this._mayReceiveFrames(viewer.id) ? session : { ...session, tabs: [] } });
      }
    }, 50);
  }

  private _touch() {
    this._lastActivityAt = Date.now();
    if (this._idleTimer)
      clearTimeout(this._idleTimer);
    this._idleTimer = undefined;
    // A watched session or a running command is not idle.
    if (this._viewers.size || this._inFlight.size || this._lifecycle !== 'ready')
      return;
    this._idleTimer = setTimeout(() => void this.terminate('idle_timeout'), this._init.idleTimeoutMs);
  }

  private _assertReady() {
    if (this._lifecycle === 'terminated' || this._lifecycle === 'terminating' || this._lifecycle === 'failed')
      throw new PlaySpanError('session_terminated', `The browser session ended${this._endReason ? ` (${this._endReason})` : ''}`);
    if (this._lifecycle !== 'ready')
      throw new PlaySpanError('backend_unavailable', `The browser session is ${this._lifecycle}; try again shortly`);
  }

  private async _result(partial: Partial<CommandResult> & { ok: boolean }, startedAt: number, tabId?: string): Promise<CommandResult> {
    return {
      ...partial,
      ...(tabId ? { tabId } : {}),
      openTabIds: [...this._tabs.keys()],
      control: { ...this._control },
      browserGeneration: this._browserGeneration,
      elapsedMs: Date.now() - startedAt,
    };
  }

  async execute(request: CommandRequest): Promise<CommandResult> {
    const startedAt = Date.now();
    this._assertReady();
    if (request.browserGeneration !== this._browserGeneration)
      throw new PlaySpanError('stale_browser_generation', `The browser restarted (generation ${this._browserGeneration}); tabs and refs of generation ${request.browserGeneration} are gone`);
    const refusal = agentCommandRefusal(this._control, request.controlGeneration);
    if (refusal)
      throw refusal;
    const mutating = !isReadOnlyCommand(request.command);
    if (mutating && this._init.interaction === 'observe')
      throw new PlaySpanError('observe_only', 'This session is observe-only; the agent may read pages but not act on them');
    if (this._inFlight.has(request.requestId))
      throw new PlaySpanError('duplicate_request', `Request "${request.requestId}" is already running`);
    if (this._inFlight.size >= this._config.limits.maxConcurrentCommandsPerSession)
      throw new PlaySpanError('resource_limit', 'Too many commands are running in this session');

    const generation = this._control.generation;
    const controller = new AbortController();
    const deadlineMs = Math.min(request.deadlineMs ?? this._config.limits.commandDeadlineMs, this._config.limits.commandDeadlineMs);
    const deadline = setTimeout(() => controller.abort(new PlaySpanError('timeout', `The command did not finish within ${deadlineMs} ms; it may have taken effect`, { sideEffect: mutating ? 'uncertain' : 'none' })), deadlineMs);
    this._inFlight.set(request.requestId, { controller, mutating, startedAt });
    this._activity = 'agent';
    this._touch();
    this.counters.commands++;
    const releaseFence = mutating ? this._dispatchFence.begin() : undefined;
    try {
      const run = this._run(request.command, controller.signal, deadlineMs);
      // The fence stays open until the page work itself settles, also when the command was aborted earlier.
      if (releaseFence)
        run.then(releaseFence, releaseFence);
      const result = await raceAbort(run, controller.signal);
      // The control can change while a command runs (a person took over). Its page data then belongs to a
      // period the agent no longer has; it is dropped instead of returned.
      if (this._control.generation !== generation || this._control.private)
        throw new PlaySpanError('stale_control', 'Control changed while the command ran; observe the page again', { sideEffect: mutating ? 'uncertain' : 'none' });
      return redactPrivateTexts(await this._result(result.partial, startedAt, result.tabId), this._privateTexts);
    } catch (error) {
      this.counters.commandErrors++;
      const protocolError = toPlaySpanError(error);
      if (protocolError.code === 'cancelled' && mutating && !protocolError.sideEffect)
        throw new PlaySpanError('cancelled', protocolError.message, { sideEffect: 'uncertain' });
      throw protocolError;
    } finally {
      clearTimeout(deadline);
      this._inFlight.delete(request.requestId);
      if (!this._inFlight.size)
        this._activity = this._control.controller === 'human' ? 'human' : 'idle';
      this._touch();
    }
  }

  cancel(requestId: string): boolean {
    const inFlight = this._inFlight.get(requestId);
    if (!inFlight)
      return false;
    inFlight.controller.abort(new PlaySpanError('cancelled', 'The command was cancelled', { sideEffect: inFlight.mutating ? 'uncertain' : 'none' }));
    return true;
  }

  private async _run(command: Command, signal: AbortSignal, deadlineMs: number): Promise<{ partial: Partial<CommandResult> & { ok: boolean }, tabId?: string }> {
    switch (command.method) {
      case 'input': {
        const tab = this._tab(command.tabId);
        // A second is kept for the result and the release of held keys after the last event.
        validateInputList(command.events, this.engine, Math.min(maxInputDurationMs, deadlineMs - 1_000));
        try {
          await runInputList(tab.page, command.events, {
            engine: this.engine,
            clipboard: { read: () => this._clipboard, write: text => { this._clipboard = text; } },
            upload: id => this._upload(id),
            setCursorTravel: async ms => await this._setCursorTravel(tab.page, ms),
            signal,
          });
        } finally {
          await this._applyAiCursor(tab.page);
        }
        return { partial: { ok: true }, tabId: tab.id };
      }
      case 'pdf': {
        const tab = this._tab(command.tabId);
        return { partial: { ok: true, pdf: await printPdf(tab.page, this.engine, command) }, tabId: tab.id };
      }
      case 'grantPermissions':
        await this._context!.grantPermissions(command.permissions, command.origin ? { origin: command.origin } : undefined);
        return { partial: { ok: true } };
      case 'clearPermissions':
        await this._context!.clearPermissions();
        return { partial: { ok: true } };
      case 'windowScreenshot': {
        const shot = await this._windowControl().screenshot();
        return { partial: { ok: true, image: { base64: shot.base64, mimeType: 'image/png' } } };
      }
      case 'windowInput':
        await this._windowControl().perform(command.events, signal);
        return { partial: { ok: true } };
      case 'browserShortcut':
        await this._windowControl().shortcut(command.name, signal);
        return { partial: { ok: true } };
      case 'clipboardRead':
        return { partial: { ok: true, value: this._clipboard } };
      case 'clipboardWrite':
        this._clipboard = command.text;
        return { partial: { ok: true } };
      case 'list':
        return { partial: { ok: true, tabs: await this._tabSummaries() } };
      case 'newTab': {
        // The blank page a browser opens with is reused for the first new tab, so a session does not keep an empty
        // tab next to the one the agent works in.
        const blank = [...this._tabs.values()].find(candidate => !candidate.used && candidate.openedBy === 'agent' && !candidate.page.isClosed() && candidate.page.url() === 'about:blank');
        const tab = blank ?? await this._newPage('agent');
        this._activeTabId = tab.id;
        this._updateStreamPage();
        return { partial: { ok: true, tab: (await this._tabSummaries()).find(item => item.tabId === tab.id) }, tabId: tab.id };
      }
      case 'activateTab': {
        const tab = this._tab(command.tabId);
        this._activeTabId = tab.id;
        if (this._config.focusPolicy === 'agent')
          await tab.page.bringToFront().catch(() => {});
        this._updateStreamPage();
        this._broadcastSession();
        return { partial: { ok: true, tab: (await this._tabSummaries()).find(item => item.tabId === tab.id) }, tabId: tab.id };
      }
      case 'close': {
        const tab = this._tab(command.tabId);
        await tab.page.close({ runBeforeUnload: false });
        return { partial: { ok: true } };
      }
      case 'getDialog': {
        const tab = this._tab(command.tabId);
        const dialog = tab.dialog;
        const challenge = tab.challenge;
        return { partial: { ok: true, dialog: dialog ? { type: dialog.type() as 'alert', message: dialog.message(), ...(dialog.defaultValue() ? { defaultPrompt: dialog.defaultValue() } : {}) } : challenge ? { type: challenge.type, message: challenge.message, url: challenge.url } : null }, tabId: tab.id };
      }
      case 'handleDialog': {
        const tab = this._tab(command.tabId);
        if (!tab.dialog && tab.challenge)
          return { partial: { ok: true, state: await this._answerChallenge(tab, tab.challenge, command) }, tabId: tab.id };
        if (!tab.dialog)
          throw new PlaySpanError('invalid_request', 'No dialog is open in this tab');
        const dialog = tab.dialog;
        tab.dialog = undefined;
        if (command.accept)
          await dialog.accept(command.promptText);
        else
          await dialog.dismiss();
        return { partial: { ok: true }, tabId: tab.id };
      }
      case 'downloads':
        return { partial: { ok: true, downloads: [...this._downloads.values()].map(({ path: _path, ...download }) => download) } };
      case 'claimTab': {
        const tab = this._tab(command.tabId);
        tab.openedBy = 'agent';
        this._activeTabId = tab.id;
        this._updateStreamPage();
        this._broadcastSession();
        return { partial: { ok: true, tab: (await this._tabSummaries()).find(item => item.tabId === tab.id) }, tabId: tab.id };
      }
      case 'recordingStart': {
        const tab = this._tab(command.tabId);
        this._activeTabId = tab.id;
        this._updateStreamPage();
        return { partial: { ok: true, recording: await this.recordings.start(tab.page, tab.id, command.options ?? {}, this._control.generation) }, tabId: tab.id };
      }
      case 'recordingStatus':
        return { partial: { ok: true, recording: this.recordings.status(command.recordingId) } };
      case 'recordingCancel':
        return { partial: { ok: true, recording: this.recordings.cancel(command.recordingId) } };
      case 'setAiCursor':
        this._aiCursor = command.visible;
        this._applyAiCursorAll();
        return { partial: { ok: true } };
      case 'playwright': {
        const tab = this._tab(command.tabId);
        const action = command.action;
        if (action.name === 'waitForEvent') {
          const value = await this._waitForEvent(tab, action.event, Math.min(action.timeoutMs ?? 30_000, 120_000));
          return { partial: { ok: true, value: action.event === 'popup' ? { tabId: value.id } : value }, tabId: tab.id };
        }
        if (action.name === 'fileChooserSetFiles') {
          if (!tab.fileChooser || tab.fileChooserId !== action.fileChooserId)
            throw new PlaySpanError('invalid_request', 'That file chooser is no longer open');
          const files = action.uploadIds.map(id => this._uploadPath(id));
          const chooser = tab.fileChooser;
          tab.fileChooser = undefined;
          tab.fileChooserId = undefined;
          await chooser.setFiles(files);
          this._notifyFileChooserDone(tab.id);
          return { partial: { ok: true }, tabId: tab.id };
        }
        if (action.name === 'locator' && action.operation === 'downloadMedia') {
          await this._downloadMedia(tab, action.selector);
          return { partial: { ok: true }, tabId: tab.id };
        }
        const partial = await executePageCommand(tab.page, command, { engine: this.engine, isBlockedUrl: url => this._network.isBlockedUrl(url) });
        return { partial, tabId: tab.id };
      }
      case 'setInputFiles': {
        const tab = this._tab(command.tabId);
        const files = command.uploadIds.map(id => this._uploadPath(id));
        const element = await resolveSnapshotElement(tab.page, command.ref);
        if (!element)
          throw new PlaySpanError('ref_not_found', `Element ref "${command.ref}" is stale or unknown. Take a fresh snapshot.`);
        await element.setInputFiles(files);
        return { partial: { ok: true }, tabId: tab.id };
      }
      default: {
        const tab = this._tab('tabId' in command ? command.tabId : undefined);
        if (command.method === 'navigate') {
          tab.challenge = undefined;
          // A certificate exception never carries over to another host the agent opens.
          if (tab.certificateException && new URL(command.url, 'about:blank').host !== tab.certificateException.host)
            await tab.certificateException.reset();
        }
        // The browser refused the page for a sign-in or a certificate: say so, the answer is a dialog of the tab.
        const refused = (cause?: unknown) => new PlaySpanError('execution_error', `${tab.challenge!.message}. Answer it with getDialog and handleDialog (an "${tab.challenge!.type}" dialog).`, { sideEffect: 'none', cause });
        let partial;
        try {
          partial = await executePageCommand(tab.page, command, { engine: this.engine, isBlockedUrl: url => this._network.isBlockedUrl(url) });
        } catch (error) {
          if (command.method === 'navigate' && tab.challenge)
            throw refused(error);
          throw error;
        }
        if (command.method === 'navigate' && tab.challenge)
          throw refused();
        return { partial, tabId: tab.id };
      }
    }
  }

  // Answers a sign-in or certificate dialog: accepted, the session gets the credentials or the certificate exception
  // and the tab opens the page again; dismissed, the dialog is gone and the page stays refused.
  private async _answerChallenge(tab: Tab, challenge: SiteChallenge, answer: { accept: boolean, username?: string, password?: string }) {
    if (!answer.accept) {
      tab.challenge = undefined;
      return await readPageState(tab.page, this.engine);
    }
    if (challenge.type === 'auth') {
      if (answer.username === undefined || answer.password === undefined)
        throw new PlaySpanError('invalid_request', 'An "auth" dialog is accepted with a username and a password');
      await this._credentials.set(this._context!, challenge.url, answer.username, answer.password);
    } else {
      await tab.certificateException?.reset();
      tab.certificateException = await allowCertificate(tab.page, this.engine, challenge.url);
    }
    tab.challenge = undefined;
    await tab.page.goto(challenge.url, { timeout: 30_000, waitUntil: 'load' });
    return await readPageState(tab.page, this.engine);
  }

  private _windowControl(): WindowControl {
    if (!this._display)
      throw new PlaySpanError('capability_unsupported', 'Window-level control needs a session with its own private display (a headed Linux worker started with --private-displays)');
    this._window ??= new WindowControl(this._display);
    return this._window;
  }

  private _uploadPath(id: string): string {
    return this._upload(id).path;
  }

  private _upload(id: string): Upload {
    const upload = this._uploads.get(id);
    if (!upload)
      throw new PlaySpanError('not_found', `Upload "${id}" does not exist in this session`);
    return upload;
  }

  private _notifyFileChooserDone(tabId: string) {
    for (const viewer of this._viewers.values())
      viewer.sendJSON({ type: 'file-chooser-done', tabId });
  }

  // The server opens a page itself (agent newTab, a viewer's new tab); the page event then knows who asked.
  private async _newPage(openedBy: 'agent' | 'person'): Promise<Tab> {
    this._pendingOpener = openedBy;
    try {
      return this._registerPage(await this._context!.newPage());
    } finally {
      this._pendingOpener = undefined;
    }
  }

  async applyControl(request: ControlRequest, callerViewerIds: Set<string>): Promise<ControlState> {
    this._assertReady();
    const viewerAttached = !!request.viewerId && this._viewers.has(request.viewerId) && callerViewerIds.has(request.viewerId);
    const change = applyControlTransition(this._control, { ...request, viewerAttached, now: Date.now() });
    await this._commitControl(change, request.action);
    return { ...this._control };
  }

  private async _commitControl(change: ControlChange, action: string) {
    if (!change.changed)
      return;
    const wasPrivate = this._control.private;
    this._control = change.state;
    // Frames of a recording would show what the person does or types; the recording ends with the agent's control.
    if (this._control.private || change.fencesAgent)
      this.recordings.abortRunning(this._control.private ? 'Private sign-in started; the recording was discarded' : 'A person took control; the recording was discarded');
    this._applyAiCursorAll();
    if (change.fencesAgent) {
      for (const inFlight of this._inFlight.values())
        inFlight.controller.abort(new PlaySpanError('stale_control', 'A person took control while the command ran', { sideEffect: inFlight.mutating ? 'uncertain' : 'none' }));
    }
    if (wasPrivate !== this._control.private) {
      this._flushPrivateTyping();
      this.stream.forgetLatestFrame();
      if (!this._control.private)
        await this._markPrivateInputs();
      for (const viewer of this._viewers.values()) {
        if (viewer.id !== this._control.humanViewerId)
          viewer.sendJSON({ type: 'stream-state', state: this._control.private ? 'suspended-private' : 'active' });
      }
    }
    if (this._waitingTimer)
      clearTimeout(this._waitingTimer);
    this._waitingTimer = undefined;
    if (this._control.waitingForHuman) {
      this._waitingTimer = setTimeout(() => {
        // Nobody came: the session stays paused (the agent does not get control back) and its idle timer ends it.
        if (this._control.waitingForHuman) {
          delete this._control.waitingForHuman;
          this.events.push('control', { waitingForHuman: 'expired', generation: this._control.generation });
          this._broadcastSession();
        }
      }, this._config.limits.waitingForHumanTimeoutMs);
    }
    this._activity = this._control.controller === 'human' ? 'human' : this._inFlight.size ? 'agent' : 'idle';
    this.events.push('control', { action, controller: this._control.controller, generation: this._control.generation, private: this._control.private, paused: this._control.paused });
    this.stream.reconcile();
    this._broadcastSession();
    this._touch();
  }

  // Input from the person at the browser window. The server's own dispatches echo as trusted events too and
  // are ignored while the fence is open.
  private async _onWindowInput(context: playwright.BrowserContext, input: WindowInput) {
    if (this._context !== context || this._lifecycle !== 'ready' || this._dispatchFence.isDispatching())
      return;
    this.counters.humanInputs++;
    if (this._control.private && input.kind === 'key' && input.key) {
      await this._markPrivateInputs();
      this._recordPrivateTyping({ kind: 'key', action: 'press', key: input.key });
    }
    const change = windowTakeover(this._control);
    if (!change.changed) {
      this._touch();
      return;
    }
    // The viewers follow the tab the person works in.
    const tab = [...this._tabs.values()].find(candidate => candidate.page === input.page);
    if (tab && tab.id !== this._activeTabId) {
      this._activeTabId = tab.id;
      this._updateStreamPage();
    }
    await this._commitControl(change, 'window-input');
  }

  // Marks every field that has a value typed while the session was private, so agent results never show it.
  private async _markPrivateInputs() {
    for (const tab of this._tabs.values()) {
      for (const frame of tab.page.frames()) {
        await frame.evaluate(attribute => {
          const active = document.activeElement;
          if (active && active !== document.body && ('value' in active || (active as HTMLElement).isContentEditable))
            active.setAttribute(attribute, '');
        }, privateInputAttribute).catch(() => {});
      }
    }
  }

  async humanInput(viewerId: string, generation: number, input: ViewerInput) {
    this._assertReady();
    const refusal = humanInputRefusal(this._control, viewerId, generation);
    if (refusal)
      throw refusal;
    const page = this._tab().page;
    this.counters.humanInputs++;
    this._touch();
    const releaseFence = this._dispatchFence.begin();
    try {
      await this._dispatchViewerInput(page, input);
    } finally {
      releaseFence();
    }
  }

  private async _dispatchViewerInput(page: playwright.Page, input: ViewerInput) {
    if (this._control.private && (input.kind === 'text' || input.kind === 'key')) {
      // Mark the field that receives the text before the text arrives: after the input the focus may already be
      // on another field (Tab, Enter), and a later mark would miss the field that holds the value.
      await this._markPrivateInputs();
      this._recordPrivateTyping(input);
    }
    switch (input.kind) {
      case 'mouse':
        rememberPointer(page, input.x, input.y);
        if (input.action === 'move')
          await page.mouse.move(input.x, input.y);
        else if (input.action === 'down')
          await page.mouse.move(input.x, input.y).then(() => page.mouse.down({ button: input.button ?? 'left' }));
        else if (input.action === 'up')
          await page.mouse.move(input.x, input.y).then(() => page.mouse.up({ button: input.button ?? 'left' }));
        else if (input.action === 'click')
          await page.mouse.click(input.x, input.y, { button: input.button ?? 'left', clickCount: input.clickCount ?? 1 });
        else
          await page.mouse.move(input.x, input.y).then(() => page.mouse.wheel(input.deltaX ?? 0, input.deltaY ?? 0));
        break;
      case 'touch':
        if (input.action === 'tap')
          await page.mouse.click(input.x, input.y);
        else
          await page.mouse.click(input.x, input.y, { button: 'right' });
        break;
      case 'key':
        if (input.action === 'down')
          await page.keyboard.down(input.key);
        else if (input.action === 'up')
          await page.keyboard.up(input.key);
        else
          await page.keyboard.press(input.key);
        break;
      case 'text':
        await page.keyboard.insertText(input.text);
        break;
    }
  }

  private _recordPrivateTyping(input: ViewerInput) {
    if (input.kind === 'text') {
      this._privateTyping += input.text;
    } else if (input.kind === 'key' && input.action !== 'up') {
      if (input.key.length === 1)
        this._privateTyping += input.key;
      else if (input.key === 'Backspace')
        this._privateTyping = this._privateTyping.slice(0, -1);
      else
        this._flushPrivateTyping();
    }
    if (this._privateTyping.length >= 3)
      this._privateTexts.add(this._privateTyping);
  }

  private _flushPrivateTyping() {
    if (this._privateTyping.length >= 3)
      this._privateTexts.add(this._privateTyping);
    this._privateTyping = '';
  }

  async humanFiles(viewerId: string, generation: number, tabId: string, uploadIds: string[]) {
    this._assertReady();
    const refusal = humanInputRefusal(this._control, viewerId, generation);
    if (refusal)
      throw refusal;
    const tab = this._tab(tabId);
    const chooser = tab.fileChooser;
    if (!chooser)
      throw new PlaySpanError('invalid_request', 'The page has no open file chooser');
    tab.fileChooser = undefined;
    const files = uploadIds.map(id => {
      const upload = this._uploads.get(id);
      if (!upload)
        throw new PlaySpanError('not_found', `Upload "${id}" does not exist in this session`);
      return upload.path;
    });
    this._touch();
    await chooser.setFiles(files);
    this._notifyFileChooserDone(tab.id);
  }

  // Brings the window of a headed browser, with the active tab, to the front of the person's screen.
  async showWindow() {
    this._assertReady();
    if (this._config.headless)
      throw new PlaySpanError('capability_unsupported', 'This worker runs headless browsers; there is no window to show');
    await this._tab().page.bringToFront();
  }

  listDownloads(): Download[] {
    return [...this._downloads.values()].map(({ path: _path, ...download }) => download);
  }

  async humanNavigate(viewerId: string, generation: number, action: 'goto' | 'back' | 'forward' | 'reload', url?: string) {
    this._assertReady();
    const refusal = humanInputRefusal(this._control, viewerId, generation);
    if (refusal)
      throw refusal;
    const command: Command = action === 'goto' ? { method: 'navigate', url: url ?? '' } : { method: action };
    this._touch();
    const releaseFence = this._dispatchFence.begin();
    try {
      await executePageCommand(this._tab().page, command, { engine: this.engine, isBlockedUrl: target => this._network.isBlockedUrl(target) });
    } finally {
      releaseFence();
    }
  }

  async humanTab(viewerId: string, action: 'select' | 'new' | 'close', tabId?: string) {
    this._assertReady();
    if (this._control.controller !== 'human' || this._control.humanViewerId !== viewerId)
      throw new PlaySpanError('forbidden', 'Take control before you change tabs');
    if (action === 'new') {
      const tab = await this._newPage('person');
      this._activeTabId = tab.id;
    } else if (action === 'select') {
      this._activeTabId = this._tab(tabId).id;
    } else {
      await this._tab(tabId).page.close({ runBeforeUnload: false });
    }
    this._updateStreamPage();
    this._broadcastSession();
  }

  private _mayReceiveFrames(viewerId: string): boolean {
    return !this._control.private || this._control.humanViewerId === viewerId;
  }

  async attachViewer(viewer: SessionViewer) {
    this._assertReady();
    this._viewers.set(viewer.id, viewer);
    if (this._control.controller === 'human' && this._control.humanViewerId === viewer.id)
      this._control.controllerConnected = true;
    this._touch();
    const session = await this.describe();
    viewer.sendJSON({ type: 'hello', viewerId: viewer.id, protocol: 1, session: this._mayReceiveFrames(viewer.id) ? session : { ...session, tabs: [] }, stream: { maxFps: this._config.stream.maxFps, quality: this._config.stream.quality } });
    if (!this._mayReceiveFrames(viewer.id))
      viewer.sendJSON({ type: 'stream-state', state: 'suspended-private' });
    this.stream.attach(viewer);
    this.events.push('viewer', { attached: this._viewers.size });
    this._broadcastSession();
  }

  detachViewer(viewerId: string) {
    if (!this._viewers.delete(viewerId))
      return;
    this.stream.detach(viewerId);
    if (this._control.controller === 'human' && this._control.humanViewerId === viewerId) {
      // The person's connection dropped: control stays with the person (paused for the agent) until they come
      // back or explicitly return it. Nothing gives control to the agent here.
      this._control = { ...this._control, controllerConnected: false };
      this.events.push('control', { controllerConnected: false, generation: this._control.generation });
    }
    this.events.push('viewer', { attached: this._viewers.size });
    this._broadcastSession();
    this._touch();
  }

  viewerIds(): string[] {
    return [...this._viewers.keys()];
  }

  async addUpload(name: string, data: Buffer): Promise<Upload> {
    this._assertReady();
    const id = 'up_' + crypto.randomBytes(9).toString('base64url');
    const dir = path.join(this._init.sessionDir, 'uploads', id);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const fileName = safeFileName(name);
    const file = path.join(dir, fileName);
    await fs.promises.writeFile(file, data, { mode: 0o600, flag: 'wx' });
    const upload = { id, name: fileName, path: file, sizeBytes: data.length };
    this._uploads.set(id, upload);
    this._touch();
    return upload;
  }

  download(id: string): (Download & { path?: string }) | undefined {
    return this._downloads.get(id);
  }

  context(): playwright.BrowserContext | undefined {
    return this._context;
  }

  diagnostics() {
    let framesSent = 0;
    let framesDropped = 0;
    for (const viewer of this._viewers.values()) {
      framesSent += viewer.framesSent;
      framesDropped += viewer.framesDropped;
    }
    return {
      id: this.id,
      engine: this.engine,
      lifecycle: this._lifecycle,
      controller: this._control.controller,
      private: this._control.private,
      viewers: this._viewers.size,
      tabs: this._tabs.size,
      browserGeneration: this._browserGeneration,
      commands: this.counters.commands,
      commandErrors: this.counters.commandErrors,
      framesSent,
      framesDropped,
      createdAt: this.createdAt,
    };
  }

  async terminate(reason: EndReason): Promise<void> {
    if (this._terminating)
      return await this._terminating;
    this._terminating = this._terminate(reason);
    return await this._terminating;
  }

  private async _terminate(reason: EndReason) {
    this._endReason = reason;
    if (this._lifecycle !== 'creating')
      this._setLifecycle('terminating');
    for (const timer of [this._idleTimer, this._lifetimeTimer, this._waitingTimer]) {
      if (timer)
        clearTimeout(timer);
    }
    for (const inFlight of this._inFlight.values())
      inFlight.controller.abort(new PlaySpanError('session_terminated', 'The browser session ended while the command ran', { sideEffect: inFlight.mutating ? 'uncertain' : 'none' }));
    this.recordings.abortRunning('The browser session ended');
    await this.stream.dispose();
    const context = this._context;
    this._context = undefined;
    if (context)
      await closeWithTimeout(context);
    this._window?.close();
    this._window = undefined;
    await this._display?.stop().catch(() => {});
    this._display = undefined;
    for (const tab of this._tabs.values())
      forgetPageRefs(tab.page);
    this._tabs.clear();
    this._uploads.clear();
    this._downloads.clear();
    this._privateTexts.clear();
    this._privateTyping = '';
    if (this._init.profile.mode === 'persistent')
      await this._init.profile.lease.release().catch(() => {});
    // The session folder holds the disposable profile, downloads and uploads; it goes in every case.
    await fs.promises.rm(this._init.sessionDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    this._lifecycle = 'terminated';
    this.events.push('lifecycle', { lifecycle: 'terminated', endReason: reason });
    const session = await this.describe().catch(() => undefined);
    for (const viewer of this._viewers.values()) {
      if (session)
        viewer.sendJSON({ type: 'session', session });
      viewer.close(4000, 'session ended');
    }
    this._viewers.clear();
    this.events.close();
    this._onEnded(this);
  }
}

// Replaces every private text in the strings of a result. Images are not text and are protected by the field mask.
export function redactPrivateTexts<T>(value: T, texts: Set<string>): T {
  if (!texts.size)
    return value;
  const sorted = [...texts].sort((a, b) => b.length - a.length);
  const visit = (item: unknown, key?: string): unknown => {
    if (typeof item === 'string') {
      if (key === 'base64')
        return item;
      let result = item;
      for (const text of sorted)
        result = result.split(text).join('[hidden]');
      return result;
    }
    if (Array.isArray(item))
      return item.map(entry => visit(entry));
    if (item && typeof item === 'object')
      return Object.fromEntries(Object.entries(item).map(([name, entry]) => [name, visit(entry, name)]));
    return item;
  };
  return visit(value) as T;
}

async function closeWithTimeout(context: playwright.BrowserContext) {
  let timer: NodeJS.Timeout | undefined;
  const closed = context.close().then(() => true, () => true);
  const timedOut = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), closeTimeoutMs);
  });
  const done = await Promise.race([closed, timedOut]);
  if (timer)
    clearTimeout(timer);
  if (!done) {
    // A page that never finishes unloading must not keep the browser alive after its session ended.
    const browser = context.browser();
    await browser?.close().catch(() => {});
  }
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted)
    throw signal.reason;
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

export function safeFileName(name: string): string {
  const base = path.basename(name || 'file').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/^\.+/, '_').slice(0, 200);
  return base || 'file';
}

function safeOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : parsed.protocol;
  } catch {
    return '';
  }
}
