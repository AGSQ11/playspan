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

import type * as playwright from '../../..';

export type StreamViewer = {
  id: string;
  visible: boolean;
  maxFps?: number;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  // Bytes the socket has queued; above the limit the viewer gets only the newest frame once it drains.
  bufferedAmount(): number;
  sendFrame(frame: Buffer): void;
  framesSent: number;
  framesDropped: number;
  lastFrameAt?: number;
};

type Frame = { tabId: string, message: Buffer };

const maxBufferedBytes = 512 * 1024;
const drainPollMs = 50;

export function encodeFrame(header: { seq: number, tabId: string, viewportWidth: number, viewportHeight: number }, jpeg: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify({ ...header, format: 'jpeg' }), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length, 0);
  return Buffer.concat([length, json, jpeg]);
}

// One screencast per session, shared by every viewer. It runs only while at least one visible viewer may
// receive frames, so a session nobody watches costs no encoding. Frames are never stored beyond the newest one
// (used to answer a reconnect at once) and never reach the agent.
export class StreamHub {
  private _viewers = new Map<string, StreamViewer>();
  private _page: { tabId: string, page: playwright.Page } | undefined;
  private _running: { tabId: string, page: playwright.Page, fps: number, quality: number, width: number, height: number, path?: string } | undefined;
  // While a recording runs, the screencast keeps its page and settings (a restart would cut the video file) and runs
  // even when nobody watches.
  private _recording: { tabId: string, page: playwright.Page, fps: number, quality: number, width: number, height: number, path: string } | undefined;
  private _latest: Frame | undefined;
  private _pending = new Map<string, Frame>();
  private _seq = 0;
  private _drainTimer: NodeJS.Timeout | undefined;
  private _limits: { maxFps: number, quality: number, maxWidth: number, maxHeight: number };
  private _eligible: (viewer: StreamViewer) => boolean;
  private _reconcileChain: Promise<void> = Promise.resolve();
  private _disposed = false;
  framesProduced = 0;

  constructor(limits: StreamHub['_limits'], eligible: (viewer: StreamViewer) => boolean) {
    this._limits = limits;
    this._eligible = eligible;
  }

  attach(viewer: StreamViewer) {
    this._viewers.set(viewer.id, viewer);
    if (this._latest && this._eligible(viewer) && viewer.visible) {
      viewer.sendFrame(this._latest.message);
      viewer.framesSent++;
    }
    this.reconcile();
  }

  detach(viewerId: string) {
    this._viewers.delete(viewerId);
    this._pending.delete(viewerId);
    this.reconcile();
  }

  viewerCount(): number {
    return this._viewers.size;
  }

  setPage(tabId: string | undefined, page: playwright.Page | undefined) {
    if (this._page?.page === page)
      return;
    this._page = tabId && page ? { tabId, page } : undefined;
    this._latest = undefined;
    this.reconcile();
  }

  // Applies the viewers' state (visibility, private mode, preferences) to the screencast. Calls are chained so
  // two quick changes cannot start two screencasts on the same page.
  reconcile() {
    this._reconcileChain = this._reconcileChain.then(() => this._reconcile()).catch(() => {});
  }

  async settled() {
    await this._reconcileChain;
  }

  // Starts recording the page into a WebM file; the file is complete once `stopRecording` resolves.
  async startRecording(recording: { tabId: string, page: playwright.Page, fps: number, quality: number, width: number, height: number, path: string }) {
    if (this._recording)
      throw new Error('A recording is already running in this session');
    this._recording = recording;
    this.reconcile();
    await this.settled();
    if (this._running?.path !== recording.path) {
      this._recording = undefined;
      this.reconcile();
      throw new Error('The browser could not start recording this page');
    }
  }

  async stopRecording() {
    if (!this._recording)
      return;
    this._recording = undefined;
    this.reconcile();
    await this.settled();
  }

  isRecording(): boolean {
    return !!this._recording;
  }

  private _wanted() {
    if (this._disposed)
      return undefined;
    if (this._recording)
      return this._recording.page.isClosed() ? undefined : this._recording;
    if (!this._page || this._page.page.isClosed())
      return undefined;
    const viewers = [...this._viewers.values()].filter(viewer => viewer.visible && this._eligible(viewer));
    if (!viewers.length)
      return undefined;
    const fps = Math.min(this._limits.maxFps, Math.max(...viewers.map(viewer => viewer.maxFps ?? this._limits.maxFps)));
    const quality = Math.min(this._limits.quality, Math.max(...viewers.map(viewer => viewer.quality ?? this._limits.quality)));
    const width = Math.min(this._limits.maxWidth, Math.max(...viewers.map(viewer => viewer.maxWidth ?? this._limits.maxWidth)));
    const height = Math.min(this._limits.maxHeight, Math.max(...viewers.map(viewer => viewer.maxHeight ?? this._limits.maxHeight)));
    return { ...this._page, fps, quality, width, height, path: undefined as string | undefined };
  }

  private async _reconcile() {
    const wanted = this._wanted();
    const running = this._running;
    if (running && wanted && running.page === wanted.page && running.fps === wanted.fps && running.quality === wanted.quality && running.width === wanted.width && running.height === wanted.height && running.path === wanted.path)
      return;
    if (running) {
      this._running = undefined;
      if (!running.page.isClosed())
        await running.page.screencast.stop().catch(() => {});
    }
    if (!wanted)
      return;
    this._running = wanted;
    const tabId = wanted.tabId;
    try {
      await wanted.page.screencast.start({
        size: { width: wanted.width, height: wanted.height },
        quality: wanted.quality,
        fps: wanted.fps,
        ...(wanted.path ? { path: wanted.path } : {}),
        onFrame: async ({ data, viewportWidth, viewportHeight }) => {
          if (this._running?.page !== wanted.page)
            return;
          this._onFrame(tabId, data, viewportWidth, viewportHeight);
          // The engine sends the next frame only after this one is acknowledged, and the acknowledgement follows
          // this promise. Waiting out the frame interval here limits production at the source: the screencast `fps`
          // option alone did not limit live frames (measured 60 fps with fps=5).
          await new Promise(resolve => setTimeout(resolve, Math.round(1000 / wanted.fps)));
        },
      });
    } catch {
      // The page closed or the engine has no screencast; viewers keep their last frame and get the session state.
      if (this._running === wanted)
        this._running = undefined;
    }
  }

  private _onFrame(tabId: string, jpeg: Buffer, viewportWidth: number, viewportHeight: number) {
    this.framesProduced++;
    const frame: Frame = { tabId, message: encodeFrame({ seq: ++this._seq, tabId, viewportWidth, viewportHeight }, jpeg) };
    this._latest = frame;
    const now = Date.now();
    for (const viewer of this._viewers.values()) {
      if (!viewer.visible || !this._eligible(viewer))
        continue;
      // A viewer that asked for fewer frames than another one skips frames that come too soon for it.
      const interval = 1000 / Math.min(this._limits.maxFps, viewer.maxFps ?? this._limits.maxFps);
      if (viewer.lastFrameAt !== undefined && now - viewer.lastFrameAt < interval * 0.9) {
        viewer.framesDropped++;
        continue;
      }
      viewer.lastFrameAt = now;
      if (viewer.bufferedAmount() > maxBufferedBytes) {
        if (this._pending.has(viewer.id))
          viewer.framesDropped++;
        this._pending.set(viewer.id, frame);
        this._scheduleDrain();
        continue;
      }
      viewer.sendFrame(frame.message);
      viewer.framesSent++;
    }
  }

  private _scheduleDrain() {
    if (this._drainTimer)
      return;
    this._drainTimer = setTimeout(() => {
      this._drainTimer = undefined;
      for (const [viewerId, frame] of this._pending) {
        const viewer = this._viewers.get(viewerId);
        if (!viewer || !viewer.visible || !this._eligible(viewer)) {
          this._pending.delete(viewerId);
          continue;
        }
        if (viewer.bufferedAmount() > maxBufferedBytes)
          continue;
        this._pending.delete(viewerId);
        viewer.sendFrame(frame.message);
        viewer.framesSent++;
      }
      if (this._pending.size)
        this._scheduleDrain();
    }, drainPollMs);
  }

  // Forgets the newest frame, for example when private mode starts, so a reconnecting viewer cannot receive it.
  forgetLatestFrame() {
    this._latest = undefined;
    this._pending.clear();
  }

  async dispose() {
    this._disposed = true;
    if (this._drainTimer)
      clearTimeout(this._drainTimer);
    this._drainTimer = undefined;
    this._pending.clear();
    this._latest = undefined;
    this.reconcile();
    await this.settled();
    this._viewers.clear();
  }
}
