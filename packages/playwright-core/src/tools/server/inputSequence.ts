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

// Runs an agent's input list as a person gives input: pointer moves glide over their duration, keys and buttons stay
// held until released, touch arrives as touch input and files are dropped as a drag from outside the page. Copy, cut
// and paste shortcuts use the agent's own clipboard; the system clipboard is never read or written.

import fs from 'fs';

import { PlaySpanError } from './errors';
import { abortError, sleep } from './recording';

import type * as playwright from '../../..';
import type { Engine, InputEvent } from './protocol';

type Point = { x: number, y: number };
type Button = 'left' | 'right' | 'middle';

export type InputContext = {
  engine: Engine;
  clipboard: { read(): string, write(text: string): void };
  upload(id: string): { path: string, name: string };
  // Sets how long the AI cursor's travel to the next pointer call takes (no-op when the cursor is hidden); the session
  // restores its own value after the list.
  setCursorTravel(ms: number): Promise<void>;
  signal: AbortSignal;
};

const touchEvents = new Set<InputEvent['type']>(['tap', 'longPress', 'swipe', 'pinch']);
const clipboardKeys = new Set(['c', 'x', 'v']);
const shortcutModifiers = new Set(['Control', 'Meta', 'ControlOrMeta']);
// A gliding move is split into pointer calls of about this length, each drawn as one travel of the AI cursor.
const glideSegmentMs = 100;
// The cursor's travel to a click or drop point; key and button events wait for no travel.
const pointTravelMs = 150;
const longPressMs = 800;
const pinchStartDistance = 100;

// The last pointer position the server sent to each page; Playwright keeps its own but does not expose it.
const pointers = new WeakMap<playwright.Page, Point>();

export function rememberPointer(page: playwright.Page, x: number, y: number) {
  pointers.set(page, { x, y });
}

function durationOf(event: InputEvent): number {
  switch (event.type) {
    case 'mouseMove':
    case 'longPress':
    case 'swipe':
    case 'pinch':
    case 'wait':
      return event.durationMs ?? (event.type === 'longPress' ? longPressMs : 0);
    case 'click':
      return (event.delayMs ?? 0) * (event.clickCount ?? 1);
    case 'press':
      return event.delayMs ?? 0;
    case 'type':
      return (event.delayMs ?? 0) * event.text.length;
    default:
      return 0;
  }
}

// Refuses a list that cannot run as a whole, before any event reaches the page. The estimate counts the waits and
// durations and the cursor's travel to each point.
export function validateInputList(events: InputEvent[], engine: Engine, maxDurationMs: number) {
  const travel = events.filter(event => event.type === 'click' || event.type === 'dropFiles' || (event.type === 'mouseMove' && !event.durationMs)).length * pointTravelMs;
  const total = events.reduce((sum, event) => sum + durationOf(event), travel);
  if (total > maxDurationMs)
    throw new PlaySpanError('invalid_request', `The input list takes about ${total} ms; the limit is ${maxDurationMs} ms. Split it into several lists.`);
  const touch = events.findIndex(event => touchEvents.has(event.type));
  if (touch !== -1 && engine !== 'chromium')
    throw new PlaySpanError('capability_unsupported', `Touch input (event ${touch}, ${events[touch].type}) needs a Chromium session; this one runs ${engine}. Use mouse events instead.`);
}

function lerp(from: Point, to: Point, fraction: number): Point {
  return { x: from.x + (to.x - from.x) * fraction, y: from.y + (to.y - from.y) * fraction };
}

function splitCombination(key: string): { modifiers: string[], last: string } {
  const parts = key.endsWith('++') ? [...key.slice(0, -2).split('+').filter(Boolean), '+'] : key.split('+');
  return { modifiers: parts.slice(0, -1), last: parts[parts.length - 1] };
}

class InputRun {
  private _heldKeys: string[] = [];
  private _heldButtons = new Set<Button>();
  private _swallowKeyUp = new Set<string>();
  private _pointer: Point;
  private _cdp: playwright.CDPSession | undefined;

  constructor(private readonly _page: playwright.Page, private readonly _context: InputContext) {
    this._pointer = pointers.get(_page) ?? { x: 0, y: 0 };
  }

  async run(events: InputEvent[]) {
    try {
      for (let index = 0; index < events.length; index++) {
        if (this._context.signal.aborted)
          throw abortError(this._context.signal);
        try {
          const event = events[index];
          await this._context.setCursorTravel(event.type === 'mouseMove' ? (event.durationMs ? glideSegmentMs : pointTravelMs) : event.type === 'click' || event.type === 'dropFiles' ? pointTravelMs : 0);
          await this._event(event);
        } catch (error) {
          const code = error instanceof PlaySpanError ? error.code : 'execution_error';
          const message = error instanceof Error ? error.message : String(error);
          throw new PlaySpanError(code, `Input event ${index} (${events[index].type}) failed: ${message}`, { sideEffect: index ? 'uncertain' : 'none', cause: error });
        }
      }
    } finally {
      await this._releaseAll();
      pointers.set(this._page, this._pointer);
      await this._cdp?.detach().catch(() => {});
    }
  }

  private async _event(event: InputEvent) {
    const { signal } = this._context;
    switch (event.type) {
      case 'mouseMove':
        await this._glide(event, event.steps ?? Math.max(1, Math.round((event.durationMs ?? 0) / 16)), event.durationMs ?? 0);
        return;
      case 'mouseDown':
        this._heldButtons.add(event.button ?? 'left');
        await this._page.mouse.down({ button: event.button, clickCount: event.clickCount });
        return;
      case 'mouseUp':
        this._heldButtons.delete(event.button ?? 'left');
        await this._page.mouse.up({ button: event.button, clickCount: event.clickCount });
        return;
      case 'click':
        this._pointer = { x: event.x, y: event.y };
        await this._page.mouse.click(event.x, event.y, { button: event.button, clickCount: event.clickCount, delay: event.delayMs });
        return;
      case 'wheel':
        await this._page.mouse.wheel(event.deltaX ?? 0, event.deltaY);
        return;
      case 'keyDown':
        if (await this._clipboardShortcut(event.key, true))
          return;
        this._heldKeys.push(event.key);
        await this._page.keyboard.down(event.key);
        return;
      case 'keyUp':
        if (this._swallowKeyUp.delete(event.key.toLowerCase()))
          return;
        this._heldKeys = this._heldKeys.filter(key => key !== event.key);
        await this._page.keyboard.up(event.key);
        return;
      case 'press':
        if (await this._clipboardShortcut(event.key, false))
          return;
        await this._page.keyboard.press(event.key, { delay: event.delayMs });
        return;
      case 'type':
        await this._page.keyboard.type(event.text, { delay: event.delayMs });
        return;
      case 'insertText':
        await this._page.keyboard.insertText(event.text);
        return;
      case 'tap':
        await this._touch('touchStart', [event]);
        await this._touch('touchEnd', []);
        return;
      case 'longPress':
        await this._touch('touchStart', [event]);
        await sleep(event.durationMs ?? longPressMs, signal);
        await this._touch('touchEnd', []);
        return;
      case 'swipe':
        await this._swipe(event.from, event.to, event.steps ?? 10, event.durationMs ?? 300);
        return;
      case 'pinch':
        await this._pinch(event, event.steps ?? 10, event.durationMs ?? 300);
        return;
      case 'wait':
        await sleep(event.durationMs, signal);
        return;
      case 'dropFiles':
        await this._dropFiles(event);
        return;
    }
  }

  // Each call to page.mouse.move draws the AI cursor's travel; the pace comes from the clock, so the move takes its
  // duration whether or not the cursor is shown.
  private async _glide(target: Point, steps: number, durationMs: number) {
    const from = this._pointer;
    const segments = durationMs ? Math.max(1, Math.min(steps, Math.round(durationMs / glideSegmentMs))) : 1;
    const stepsPerSegment = Math.max(1, Math.round(steps / segments));
    for (let i = 1; i <= segments; i++) {
      const started = Date.now();
      const point = lerp(from, target, i / segments);
      await this._page.mouse.move(point.x, point.y, { steps: stepsPerSegment });
      this._pointer = point;
      await sleep(durationMs / segments - (Date.now() - started), this._context.signal);
    }
    this._pointer = { x: target.x, y: target.y };
  }

  private async _cdpSession(): Promise<playwright.CDPSession> {
    this._cdp ??= await this._page.context().newCDPSession(this._page);
    return this._cdp;
  }

  private async _touch(type: 'touchStart' | 'touchMove' | 'touchEnd', points: Point[]) {
    const client = await this._cdpSession();
    await client.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((point, id) => ({ x: point.x, y: point.y, id })) });
  }

  private async _swipe(from: Point, to: Point, steps: number, durationMs: number) {
    await this._touch('touchStart', [from]);
    for (let i = 1; i <= steps; i++) {
      await sleep(durationMs / steps, this._context.signal);
      await this._touch('touchMove', [lerp(from, to, i / steps)]);
    }
    await this._touch('touchEnd', []);
  }

  private async _pinch(center: Point & { scale: number }, steps: number, durationMs: number) {
    const fingers = (distance: number): Point[] => [{ x: center.x - distance / 2, y: center.y }, { x: center.x + distance / 2, y: center.y }];
    await this._touch('touchStart', fingers(pinchStartDistance));
    for (let i = 1; i <= steps; i++) {
      await sleep(durationMs / steps, this._context.signal);
      await this._touch('touchMove', fingers(pinchStartDistance * (1 + (center.scale - 1) * i / steps)));
    }
    await this._touch('touchEnd', []);
  }

  private async _dropFiles(event: Extract<InputEvent, { type: 'dropFiles' }>) {
    const files = event.uploadIds.map(id => this._context.upload(id));
    this._pointer = { x: event.x, y: event.y };
    await this._page.mouse.move(event.x, event.y);
    if (this._context.engine === 'chromium') {
      const client = await this._cdpSession();
      const data = { items: [], files: files.map(file => file.path), dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop'])
        await client.send('Input.dispatchDragEvent', { type: type as 'drop', x: event.x, y: event.y, data });
      return;
    }
    // Firefox has no input path for a drop from outside the page: the page receives drag events it creates itself.
    const payload = await Promise.all(files.map(async file => ({ name: file.name, base64: (await fs.promises.readFile(file.path)).toString('base64') })));
    await this._page.evaluate(({ x, y, payload }) => {
      const transfer = new DataTransfer();
      for (const file of payload) {
        const bytes = Uint8Array.from(atob(file.base64), c => c.charCodeAt(0));
        transfer.items.add(new File([bytes], file.name));
      }
      const target = document.elementFromPoint(x, y) ?? document.body;
      for (const type of ['dragenter', 'dragover', 'drop'])
        target.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
    }, { x: event.x, y: event.y, payload });
  }

  // Control or Meta with C, X or V (held with keyDown or written as a combination) copies, cuts or pastes with the
  // agent's clipboard. Returns whether the key was handled here.
  private async _clipboardShortcut(key: string, fromKeyDown: boolean): Promise<boolean> {
    const { modifiers, last } = splitCombination(key);
    const held = [...this._heldKeys, ...modifiers];
    const letter = last.toLowerCase();
    if (!clipboardKeys.has(letter) || !held.some(modifier => shortcutModifiers.has(modifier)))
      return false;
    if (fromKeyDown)
      this._swallowKeyUp.add(letter);
    if (letter === 'v') {
      const text = this._context.clipboard.read();
      const handled = await this._page.evaluate(text => {
        const deepest = (root: Document | ShadowRoot): Element | null => {
          const active = root.activeElement;
          return active?.shadowRoot ? deepest(active.shadowRoot) ?? active : active;
        };
        const data = new DataTransfer();
        data.setData('text/plain', text);
        const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true });
        // Firefox does not keep a script-made clipboardData passed to the constructor; the property is set directly.
        Object.defineProperty(event, 'clipboardData', { value: data });
        (deepest(document) ?? document.body).dispatchEvent(event);
        return event.defaultPrevented;
      }, text);
      if (!handled && text)
        await this._page.keyboard.insertText(text);
      return true;
    }
    const cut = letter === 'x';
    const copied = await this._page.evaluate(cut => {
      const deepest = (root: Document | ShadowRoot): Element | null => {
        const active = root.activeElement;
        return active?.shadowRoot ? deepest(active.shadowRoot) ?? active : active;
      };
      const active = deepest(document);
      const field = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null;
      if (field instanceof HTMLInputElement && field.type === 'password')
        return { text: '', removeSelection: false };
      const text = field ? field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0) : String(window.getSelection() ?? '');
      const data = new DataTransfer();
      const event = new ClipboardEvent(cut ? 'cut' : 'copy', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'clipboardData', { value: data });
      (active ?? document.body).dispatchEvent(event);
      if (event.defaultPrevented)
        return { text: data.getData('text/plain'), removeSelection: false };
      return { text, removeSelection: cut && !!text && (!!field || !!(active as HTMLElement | null)?.isContentEditable) };
    }, cut);
    this._context.clipboard.write(copied.text);
    if (copied.removeSelection)
      await this._page.keyboard.press('Delete');
    return true;
  }

  private async _releaseAll() {
    for (const key of this._heldKeys.reverse())
      await this._page.keyboard.up(key).catch(() => {});
    for (const button of this._heldButtons)
      await this._page.mouse.up({ button }).catch(() => {});
    this._heldKeys = [];
    this._heldButtons.clear();
  }
}

export async function runInputList(page: playwright.Page, events: InputEvent[], context: InputContext) {
  await new InputRun(page, context).run(events);
}
