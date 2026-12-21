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

// Input a person gives at the window of a headed browser, as opposed to input the server dispatches for the agent
// or for a viewer. Both kinds reach the page as trusted events, so the server tells them apart by time: while it
// dispatches input itself, and for a short time after, a trusted event is its own.
export type WindowInput = { page: playwright.Page, kind: 'pointer' | 'key' | 'wheel', key?: string };

const bindingName = '__playspanWindowInput';
// An event can reach the binding a little after the dispatch that caused it has returned.
const dispatchEchoMs = 400;

// The init script takes the binding into its own scope and removes it from the page, so page scripts that run
// later cannot report input. A page that still manages to call it can only hand control to the person, which
// stops the agent and never gives the agent more rights.
const initScript = `(() => {
  const report = globalThis[${JSON.stringify(bindingName)}];
  if (typeof report !== 'function')
    return;
  try { delete globalThis[${JSON.stringify(bindingName)}]; } catch {}
  const send = (kind, key) => { try { void report(kind, key).catch(() => {}); } catch {} };
  addEventListener('pointerdown', event => { if (event.isTrusted) send('pointer'); }, true);
  addEventListener('wheel', event => { if (event.isTrusted) send('wheel'); }, { capture: true, passive: true });
  addEventListener('keydown', event => {
    if (event.isTrusted)
      send('key', event.key.length === 1 || event.key === 'Backspace' ? event.key : 'Other');
  }, true);
})();`;

export async function installWindowInput(context: playwright.BrowserContext, onInput: (input: WindowInput) => void) {
  await context.exposeBinding(bindingName, (source, kind: unknown, key: unknown) => {
    if (kind !== 'pointer' && kind !== 'key' && kind !== 'wheel')
      return;
    onInput({ page: source.page, kind, ...(typeof key === 'string' ? { key: key.slice(0, 16) } : {}) });
  });
  await context.addInitScript(initScript);
}

export class DispatchFence {
  private _active = 0;
  private _quietUntil = 0;

  begin(): () => void {
    this._active++;
    let released = false;
    return () => {
      if (released)
        return;
      released = true;
      this._active--;
      this._quietUntil = Date.now() + dispatchEchoMs;
    };
  }

  isDispatching(now = Date.now()): boolean {
    return this._active > 0 || now < this._quietUntil;
  }
}
