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

import { toPlaySpanError } from './errors';
import { viewerClientMessageSchema } from './protocol';

import type { WebSocket } from 'ws';
import type { BrowserSession, SessionViewer } from './browserSession';
import type { ViewerClientMessage } from './protocol';

const maxQueuedInputs = 200;
const heartbeatMs = 30_000;

// One human viewer of one session. Frames go out as binary messages and may be dropped under backpressure;
// input, navigation and tab messages are applied in order, one at a time, and are never dropped silently: a
// refused message is answered with `input-rejected`. Pointer moves are the only input coalesced when the queue
// is long, because a newer move replaces an older one.
export class ViewerConnection implements SessionViewer {
  readonly id: string;
  visible = true;
  maxFps?: number;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  framesSent = 0;
  framesDropped = 0;
  private _ws: WebSocket;
  private _session: BrowserSession;
  private _queue: ViewerClientMessage[] = [];
  private _draining = false;
  private _alive = true;
  private _heartbeat: NodeJS.Timeout;
  private _closed = false;

  constructor(id: string, ws: WebSocket, session: BrowserSession) {
    this.id = id;
    this._ws = ws;
    this._session = session;
    ws.on('pong', () => {
      this._alive = true;
    });
    this._heartbeat = setInterval(() => {
      if (!this._alive) {
        ws.terminate();
        return;
      }
      this._alive = false;
      ws.ping();
    }, heartbeatMs);
    ws.on('message', (data, isBinary) => this._onMessage(data as Buffer, isBinary));
    ws.on('close', () => this._onClose());
    ws.on('error', () => this._onClose());
  }

  async start() {
    await this._session.attachViewer(this);
  }

  bufferedAmount(): number {
    return this._ws.bufferedAmount;
  }

  sendFrame(frame: Buffer) {
    if (this._ws.readyState === this._ws.OPEN)
      this._ws.send(frame, { binary: true });
  }

  sendJSON(message: unknown) {
    if (this._ws.readyState === this._ws.OPEN)
      this._ws.send(JSON.stringify(message));
  }

  close(code: number, reason: string) {
    if (this._ws.readyState === this._ws.OPEN || this._ws.readyState === this._ws.CONNECTING)
      this._ws.close(code, reason);
    this._onClose();
  }

  private _onClose() {
    if (this._closed)
      return;
    this._closed = true;
    clearInterval(this._heartbeat);
    this._queue = [];
    this._session.detachViewer(this.id);
  }

  private _onMessage(data: Buffer, isBinary: boolean) {
    if (isBinary || data.length > 64 * 1024) {
      this.sendJSON({ type: 'error', error: { code: 'invalid_request', message: 'Viewer messages are JSON text of at most 64 KiB', retryable: false } });
      return;
    }
    let message: ViewerClientMessage;
    try {
      message = viewerClientMessageSchema.parse(JSON.parse(data.toString('utf8')));
    } catch {
      this.sendJSON({ type: 'error', error: { code: 'invalid_request', message: 'The viewer message is not valid', retryable: false } });
      return;
    }
    // A ping behind queued input is answered after that input ran, so a pong tells the viewer that everything it sent
    // before has reached the page.
    if (message.type === 'ping' && !this._queue.length && !this._draining) {
      this.sendJSON({ type: 'pong', ...(message.at !== undefined ? { at: message.at } : {}) });
      return;
    }
    if (message.type === 'stream') {
      if (message.visible !== undefined)
        this.visible = message.visible;
      if (message.maxFps !== undefined)
        this.maxFps = message.maxFps;
      if (message.quality !== undefined)
        this.quality = message.quality;
      if (message.maxWidth !== undefined)
        this.maxWidth = message.maxWidth;
      if (message.maxHeight !== undefined)
        this.maxHeight = message.maxHeight;
      this._session.stream.reconcile();
      return;
    }
    if (message.type === 'input' && message.input.kind === 'mouse' && message.input.action === 'move') {
      const last = this._queue.at(-1);
      if (last?.type === 'input' && last.input.kind === 'mouse' && last.input.action === 'move')
        this._queue.pop();
    }
    if (this._queue.length >= maxQueuedInputs) {
      this.sendJSON({ type: 'input-rejected', error: { code: 'resource_limit', message: 'Too much input is waiting; slow down', retryable: true } });
      return;
    }
    this._queue.push(message);
    void this._drain();
  }

  private async _drain() {
    if (this._draining)
      return;
    this._draining = true;
    try {
      while (this._queue.length && !this._closed) {
        const message = this._queue.shift()!;
        try {
          if (message.type === 'input')
            await this._session.humanInput(this.id, message.generation, message.input);
          else if (message.type === 'navigate')
            await this._session.humanNavigate(this.id, message.generation, message.action, message.url);
          else if (message.type === 'tab')
            await this._session.humanTab(this.id, message.action, message.tabId);
          else if (message.type === 'files')
            await this._session.humanFiles(this.id, message.generation, message.tabId, message.uploadIds);
          else if (message.type === 'ping')
            this.sendJSON({ type: 'pong', ...(message.at !== undefined ? { at: message.at } : {}) });
        } catch (error) {
          // The error text of a refused input never contains the input itself.
          this.sendJSON({ type: 'input-rejected', error: toPlaySpanError(error).toProtocol() });
        }
      }
    } finally {
      this._draining = false;
    }
  }
}
