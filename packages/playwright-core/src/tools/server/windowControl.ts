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

// Window-level control of a session that has its own private display: a screenshot of the whole browser window
// (toolbar, native popups and prompts included) and OS-level input to it, like a person at that screen.

import { PNG } from '../../utilsBundle';
import { PlaySpanError } from './errors';
import { abortError, sleep } from './recording';
import { X11Client } from './x11Client';

import type { PrivateDisplay } from './privateDisplay';
import type { WindowInputEvent } from './protocol';

const keyPress = 2;
const keyRelease = 3;
const buttonPress = 4;
const buttonRelease = 5;
const motion = 6;
const buttons: Record<'left' | 'middle' | 'right', number> = { left: 1, middle: 2, right: 3 };
const wheelStep = 100;

const namedKeysyms: Record<string, number> = {
  Enter: 0xff0d, Tab: 0xff09, Escape: 0xff1b, Backspace: 0xff08, Delete: 0xffff, Insert: 0xff63,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  Home: 0xff50, End: 0xff57, PageUp: 0xff55, PageDown: 0xff56,
  Shift: 0xffe1, Control: 0xffe3, ControlOrMeta: 0xffe3, Alt: 0xffe9, Meta: 0xffeb,
  Space: 0x20, Equal: 0x3d, Minus: 0x2d, Plus: 0x2b,
};
for (let i = 1; i <= 12; i++)
  namedKeysyms[`F${i}`] = 0xffbe + i - 1;

/** The browser's own shortcuts on Linux. */
export const browserShortcuts: Record<string, string> = {
  zoomIn: 'Control+Equal',
  zoomOut: 'Control+Minus',
  zoomReset: 'Control+0',
  find: 'Control+f',
  back: 'Alt+ArrowLeft',
  forward: 'Alt+ArrowRight',
  reload: 'F5',
};

function keysymOf(key: string): number {
  if (namedKeysyms[key] !== undefined)
    return namedKeysyms[key];
  if ([...key].length === 1 && key.charCodeAt(0) >= 0x20 && key.charCodeAt(0) <= 0xff)
    return key.charCodeAt(0);
  throw new PlaySpanError('invalid_request', `The key "${key}" cannot be typed at the window`);
}

function splitCombination(key: string): string[] {
  return key.endsWith('++') ? [...key.slice(0, -2).split('+').filter(Boolean), '+'] : key.split('+');
}

export class WindowControl {
  private _client: X11Client | undefined;
  private _pointer = { x: 0, y: 0 };
  private _held: number[] = [];
  private _heldButtons = new Set<number>();

  constructor(private readonly _display: PrivateDisplay) {}

  private async _x11(): Promise<X11Client> {
    this._client ??= await X11Client.connect(this._display.display, this._display.xauthority);
    return this._client;
  }

  /** The whole browser window as PNG: the display holds nothing else. */
  async screenshot(): Promise<{ base64: string, width: number, height: number }> {
    const x11 = await this._x11();
    const { width, height } = x11.screen;
    const data = await x11.getImage(0, 0, width, height);
    const image = new PNG({ width, height });
    image.data = data;
    return { base64: PNG.sync.write(image).toString('base64'), width, height };
  }

  async shortcut(name: string, signal: AbortSignal) {
    const key = browserShortcuts[name];
    if (!key)
      throw new PlaySpanError('invalid_request', `Unknown browser shortcut "${name}"`);
    await this.perform([{ type: 'press', key }], signal);
  }

  async perform(events: WindowInputEvent[], signal: AbortSignal) {
    const x11 = await this._x11();
    try {
      for (let index = 0; index < events.length; index++) {
        if (signal.aborted)
          throw abortError(signal);
        try {
          await this._event(x11, events[index], signal);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new PlaySpanError(error instanceof PlaySpanError ? error.code : 'execution_error', `Window input event ${index} (${events[index].type}) failed: ${message}`, { sideEffect: index ? 'uncertain' : 'none', cause: error });
        }
      }
    } finally {
      for (const keycode of this._held.reverse())
        await x11.fakeInput(keyRelease, keycode).catch(() => {});
      for (const button of this._heldButtons)
        await x11.fakeInput(buttonRelease, button).catch(() => {});
      this._held = [];
      this._heldButtons.clear();
      await x11.sync().catch(() => {});
    }
  }

  private async _event(x11: X11Client, event: WindowInputEvent, signal: AbortSignal) {
    switch (event.type) {
      case 'mouseMove': {
        const steps = event.steps ?? Math.max(1, Math.round((event.durationMs ?? 0) / 16));
        const from = this._pointer;
        for (let i = 1; i <= steps; i++) {
          await x11.fakeInput(motion, 0, from.x + (event.x - from.x) * i / steps, from.y + (event.y - from.y) * i / steps);
          await sleep((event.durationMs ?? 0) / steps, signal);
        }
        this._pointer = { x: event.x, y: event.y };
        break;
      }
      case 'mouseDown':
        this._heldButtons.add(buttons[event.button ?? 'left']);
        await x11.fakeInput(buttonPress, buttons[event.button ?? 'left']);
        break;
      case 'mouseUp':
        this._heldButtons.delete(buttons[event.button ?? 'left']);
        await x11.fakeInput(buttonRelease, buttons[event.button ?? 'left']);
        break;
      case 'click':
        await x11.fakeInput(motion, 0, event.x, event.y);
        this._pointer = { x: event.x, y: event.y };
        for (let count = 0; count < (event.clickCount ?? 1); count++) {
          await x11.fakeInput(buttonPress, buttons[event.button ?? 'left']);
          await sleep(event.delayMs ?? 0, signal);
          await x11.fakeInput(buttonRelease, buttons[event.button ?? 'left']);
        }
        break;
      case 'wheel': {
        const turn = async (delta: number, negative: number, positive: number) => {
          for (let i = 0; i < Math.max(1, Math.round(Math.abs(delta) / wheelStep)); i++) {
            await x11.fakeInput(buttonPress, delta < 0 ? negative : positive);
            await x11.fakeInput(buttonRelease, delta < 0 ? negative : positive);
          }
        };
        if (event.deltaY)
          await turn(event.deltaY, 4, 5);
        if (event.deltaX)
          await turn(event.deltaX, 6, 7);
        break;
      }
      case 'keyDown':
        await this._key(x11, event.key, true);
        break;
      case 'keyUp':
        await this._key(x11, event.key, false);
        break;
      case 'press': {
        const keys = splitCombination(event.key);
        for (const key of keys)
          await this._key(x11, key, true);
        await sleep(event.delayMs ?? 0, signal);
        for (const key of keys.reverse())
          await this._key(x11, key, false);
        break;
      }
      case 'type':
        for (const character of event.text) {
          await this._key(x11, character, true);
          await this._key(x11, character, false);
          await sleep(event.delayMs ?? 0, signal);
        }
        break;
      case 'wait':
        await sleep(event.durationMs, signal);
        break;
    }
    await x11.sync();
  }

  // A key that needs Shift on this keyboard map (an upper-case letter, "+") gets Shift around it.
  private async _key(x11: X11Client, key: string, down: boolean) {
    const mapping = await x11.keycodeFor(keysymOf(key));
    if (!mapping)
      throw new PlaySpanError('invalid_request', `The key "${key}" is not on the display's keyboard`);
    const shift = mapping.shift ? (await x11.keycodeFor(namedKeysyms.Shift))?.keycode : undefined;
    if (down) {
      if (shift) {
        await x11.fakeInput(keyPress, shift);
        this._held.push(shift);
      }
      await x11.fakeInput(keyPress, mapping.keycode);
      this._held.push(mapping.keycode);
    } else {
      await x11.fakeInput(keyRelease, mapping.keycode);
      const index = this._held.lastIndexOf(mapping.keycode);
      if (index !== -1)
        this._held.splice(index, 1);
      if (shift) {
        await x11.fakeInput(keyRelease, shift);
        const shiftIndex = this._held.lastIndexOf(shift);
        if (shiftIndex !== -1)
          this._held.splice(shiftIndex, 1);
      }
    }
  }

  close() {
    this._client?.close();
  }
}
