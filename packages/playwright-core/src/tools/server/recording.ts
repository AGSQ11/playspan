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

import { registry } from '../../server/registry/index';
import { PlaySpanError } from './errors';

import type * as playwright from '../../..';
import type { RecordingAction, RecordingJob, RecordingOptions } from './protocol';
import type { StreamHub } from './streamHub';

type Job = RecordingJob & { path: string, abort: AbortController };

export type RecordingHost = {
  stream: StreamHub;
  sessionDir: string;
  // Throws when the agent may not act any more (control changed, private mode, session ended).
  assertAgentControl(generation: number): void;
  // Marks the time in which the server itself sends input, so it is not taken for the person at the window.
  fence<T>(action: () => Promise<T>): Promise<T>;
  setAiCursor(page: playwright.Page, visible: boolean): Promise<void>;
};

const defaultViewport = { width: 1280, height: 720 };

export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('The recording was cancelled');
}

export async function sleep(ms: number, signal: AbortSignal) {
  if (ms <= 0)
    return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(abortError(signal));
    }, { once: true });
  });
}

// Moves the mouse along a straight line in steps spread over the duration, so hover effects play as a person's would.
async function glide(page: playwright.Page, from: { x: number, y: number } | undefined, to: { x: number, y: number }, durationMs: number, signal: AbortSignal) {
  const steps = Math.max(1, Math.round(durationMs / 16));
  const start = from ?? to;
  for (let i = 1; i <= steps; i++) {
    if (signal.aborted)
      throw abortError(signal);
    await page.mouse.move(start.x + (to.x - start.x) * i / steps, start.y + (to.y - start.y) * i / steps);
    if (durationMs > 0)
      await sleep(durationMs / steps, signal);
  }
}

async function centerOf(page: playwright.Page, selector: string) {
  const box = await page.locator(selector).first().boundingBox({ timeout: 3_000 });
  if (!box)
    throw new PlaySpanError('ref_not_found', `No visible element matches "${selector}"`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function runAction(page: playwright.Page, action: RecordingAction, state: { pointer?: { x: number, y: number } }, signal: AbortSignal) {
  switch (action.type) {
    case 'wait':
      await sleep(action.durationMs, signal);
      return;
    case 'click': {
      const point = action.selector ? await centerOf(page, action.selector) : { x: action.x ?? 0, y: action.y ?? 0 };
      await glide(page, state.pointer, point, 250, signal);
      state.pointer = point;
      await page.mouse.click(point.x, point.y, { button: action.button, clickCount: action.doubleClick ? 2 : 1 });
      break;
    }
    case 'type':
      await page.locator(action.selector).first().click({ timeout: 3_000 });
      await page.keyboard.type(action.text, { delay: 30 });
      break;
    case 'hover':
    case 'move': {
      const point = action.type === 'hover' && action.selector ? await centerOf(page, action.selector) : { x: action.x ?? 0, y: action.y ?? 0 };
      await glide(page, state.pointer, point, action.durationMs ?? 300, signal);
      state.pointer = point;
      break;
    }
    case 'scroll': {
      const steps = Math.max(1, Math.round((action.durationMs ?? 400) / 40));
      for (let i = 0; i < steps; i++) {
        await page.mouse.wheel((action.deltaX ?? 0) / steps, action.deltaY / steps);
        await sleep((action.durationMs ?? 400) / steps, signal);
      }
      break;
    }
    case 'scrollTo':
      if (action.selector)
        await page.locator(action.selector).first().evaluate(element => element.scrollIntoView({ behavior: 'smooth', block: 'center' }));
      else
        await page.evaluate(({ x, y }) => window.scrollTo({ left: x, top: y, behavior: 'smooth' }), { x: action.x ?? 0, y: action.y ?? 0 });
      await sleep(action.durationMs ?? 500, signal);
      break;
    case 'wheel':
      for (let i = 0; i < (action.times ?? 1); i++) {
        await page.mouse.wheel(action.deltaX ?? 0, action.deltaY);
        await sleep(action.intervalMs ?? 100, signal);
      }
      break;
    case 'drag': {
      const [first, ...rest] = action.path;
      await glide(page, state.pointer, first, 200, signal);
      await page.mouse.down();
      try {
        const per = (action.durationMs ?? 600) / rest.length;
        let previous = first;
        for (const point of rest) {
          await glide(page, previous, point, per, signal);
          previous = point;
        }
        state.pointer = previous;
      } finally {
        await page.mouse.up();
      }
      break;
    }
    case 'waitFor':
      await page.locator(action.selector).first().waitFor({ state: action.state ?? 'visible', timeout: action.timeoutMs ?? 5_000 });
      break;
  }
  if ('delayAfterMs' in action && action.delayAfterMs)
    await sleep(action.delayAfterMs, signal);
}

// Recording jobs of one session: the live screencast is written to a WebM file by the browser's own recorder
// (bundled ffmpeg) while the restricted action list runs as agent input. One recording at a time per session.
export class Recordings {
  private _jobs = new Map<string, Job>();
  private _host: RecordingHost;

  constructor(host: RecordingHost) {
    this._host = host;
  }

  async start(page: playwright.Page, tabId: string, options: RecordingOptions, generation: number): Promise<RecordingJob> {
    if (!registry.findExecutable('ffmpeg')?.executablePath())
      throw new PlaySpanError('capability_unsupported', 'Recording needs ffmpeg on the worker. Run "npx playwright install ffmpeg" as the service user.');
    const ffmpeg = registry.findExecutable('ffmpeg')!.executablePath()!;
    if (!fs.existsSync(ffmpeg))
      throw new PlaySpanError('capability_unsupported', 'Recording needs ffmpeg on the worker. Run "npx playwright install ffmpeg" as the service user.');
    if ([...this._jobs.values()].some(job => job.status === 'running'))
      throw new PlaySpanError('resource_limit', 'A recording is already running in this session');
    const id = 'rec_' + crypto.randomBytes(9).toString('base64url');
    const dir = path.join(this._host.sessionDir, 'recordings');
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const job: Job = { id, tabId, status: 'running', phase: 'preparing', progress: 0, startedAt: now, updatedAt: now, path: path.join(dir, `${id}.webm`), abort: new AbortController() };
    this._jobs.set(id, job);
    void this._run(job, page, options, generation);
    return this.describe(job);
  }

  private _update(job: Job, change: Partial<RecordingJob>) {
    Object.assign(job, change, { updatedAt: Date.now() });
  }

  private async _run(job: Job, page: playwright.Page, options: RecordingOptions, generation: number) {
    const signal = job.abort.signal;
    const fps = options.fps ?? 25;
    const maxDurationMs = options.maxDurationMs ?? 60_000;
    const viewport = options.viewport ?? page.viewportSize() ?? defaultViewport;
    const previousViewport = page.viewportSize();
    const timer = setTimeout(() => job.abort.abort(new Error(`The recording did not finish within ${maxDurationMs} ms`)), maxDurationMs);
    let recording = false;
    let capturedMs = 0;
    try {
      if (options.viewport)
        await page.setViewportSize(viewport);
      if (options.showCursor === false)
        await this._host.setAiCursor(page, false);
      await this._host.stream.startRecording({ tabId: job.tabId, page, fps, quality: options.jpegQuality ?? 90, width: viewport.width & ~1, height: viewport.height & ~1, path: job.path });
      recording = true;
      const capturedAt = Date.now();
      this._update(job, { phase: 'capturing' });
      await sleep(options.settleMs ?? 300, signal);
      const actions = options.actions ?? [];
      const state: { pointer?: { x: number, y: number } } = {};
      for (let i = 0; i < actions.length; i++) {
        this._host.assertAgentControl(generation);
        await this._host.fence(() => runAction(page, actions[i], state, signal));
        this._update(job, { progress: (i + 1) / actions.length * 0.9 });
      }
      this._host.assertAgentControl(generation);
      capturedMs = Date.now() - capturedAt;
      clearTimeout(timer);
      this._update(job, { phase: 'finalizing', progress: 0.95 });
      recording = false;
      await this._host.stream.stopRecording();
      const stat = await fs.promises.stat(job.path);
      if (!stat.size)
        throw new Error('The recording produced an empty file');
      this._update(job, {
        status: 'completed',
        phase: 'completed',
        progress: 1,
        artifact: { mimeType: 'video/webm', width: viewport.width & ~1, height: viewport.height & ~1, fps, durationMs: capturedMs, frameCount: Math.max(1, Math.round(capturedMs / 1000 * fps)), sizeBytes: stat.size },
      });
    } catch (error) {
      clearTimeout(timer);
      if (recording)
        await this._host.stream.stopRecording().catch(() => {});
      await fs.promises.rm(job.path, { force: true }).catch(() => {});
      const cancelled = signal.aborted && !(signal.reason instanceof Error && /did not finish|private|control/i.test(signal.reason.message));
      const message = error instanceof Error ? error.message : String(error);
      this._update(job, cancelled ? { status: 'cancelled', phase: 'cancelled' } : { status: 'failed', phase: 'failed', error: message.split('\n')[0].slice(0, 500) });
    } finally {
      if (options.showCursor === false)
        await this._host.setAiCursor(page, true).catch(() => {});
      if (options.viewport && previousViewport && !page.isClosed())
        await page.setViewportSize(previousViewport).catch(() => {});
    }
  }

  describe(job: RecordingJob): RecordingJob {
    return {
      id: job.id,
      tabId: job.tabId,
      status: job.status,
      phase: job.phase,
      progress: job.progress,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      ...(job.artifact ? { artifact: { ...job.artifact } } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  status(id: string): RecordingJob {
    const job = this._jobs.get(id);
    if (!job)
      throw new PlaySpanError('not_found', `Recording "${id}" does not exist in this session`);
    return this.describe(job);
  }

  cancel(id: string): RecordingJob {
    const job = this._jobs.get(id);
    if (!job)
      throw new PlaySpanError('not_found', `Recording "${id}" does not exist in this session`);
    if (job.status === 'running')
      job.abort.abort(new DOMException('The recording was cancelled', 'AbortError'));
    return this.describe(job);
  }

  // Private sign-in or a takeover ends a running recording: its frames would show what the person does.
  abortRunning(reason: string) {
    for (const job of this._jobs.values()) {
      if (job.status === 'running')
        job.abort.abort(new Error(reason));
    }
  }

  file(id: string): { path: string, sizeBytes: number } | undefined {
    const job = this._jobs.get(id);
    if (!job || job.status !== 'completed' || !job.artifact)
      return undefined;
    return { path: job.path, sizeBytes: job.artifact.sizeBytes };
  }
}
