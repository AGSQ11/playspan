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

import { actionCursorMaxMoveDuration, actionCursorMinMoveDuration, actionCursorMoveRatio } from '@isomorphic/actionCursor';

import type * as playwright from '../../..';

type ActionOptions = NonNullable<Parameters<playwright.Screencast['showActions']>[0]>;

// Tools that press a mouse button at the action point. The action waits for the cursor and shows the press effect.
const pressTools = new Set(['browser_click', 'browser_check', 'browser_uncheck', 'browser_mouse_click_xy', 'browser_mouse_down']);
// Other tools that can move the pointer. The action waits for the cursor.
const moveTools = new Set(['browser_hover', 'browser_drag', 'browser_drop', 'browser_mouse_move_xy', 'browser_mouse_drag_xy', 'browser_fill_form', 'browser_run_code_unsafe']);

const defaultMoveDuration = 250;

// The tools of the 'still' mode do not wait for the cursor: keyboard tools, the mouse wheel, and tools that do not use the pointer.
type Mode = 'press' | 'move' | 'still';

// Shows the mouse cursor of the `showCursor` config option. The cursor is the one of the action overlay
// of the page, so the server input layer gives it the point of each pointer action.
export class Cursor {
  private _options: Record<Mode, ActionOptions>;
  // The mode of the tool that runs now. All pages have it, because a tool can work with a page that is not the current tab.
  private _mode: Mode = 'still';
  private _pages = new Set<playwright.Page>();
  private _modes = new WeakMap<playwright.Page, Mode>();
  // Pages whose action overlay is under the control of the browser_video_show_actions tool.
  private _released = new WeakSet<playwright.Page>();

  constructor(moveDuration: number = defaultMoveDuration) {
    moveDuration = Math.max(actionCursorMinMoveDuration, Math.min(actionCursorMaxMoveDuration, moveDuration));
    // The action starts when the overlay goes away. The cursor arrives before that, and then the press effect plays.
    const duration = Math.round(moveDuration / actionCursorMoveRatio);
    const cursorOnly: ActionOptions = { cursor: 'pointer', style: { title: 'display: none' } };
    const pressEffect = [
      'width: 28px',
      'height: 28px',
      'box-sizing: border-box',
      'border-radius: 50%',
      'border: 2px solid rgba(0, 110, 255, 0.9)',
      'background: rgba(0, 110, 255, 0.3)',
      // Stay hidden while the cursor moves, then fade out until the action starts.
      'opacity: 0',
      `animation: pw-fade-out ${duration - moveDuration}ms ease-out ${moveDuration}ms`,
    ].join('; ');
    this._options = {
      press: { ...cursorOnly, duration, style: { ...cursorOnly.style, point: pressEffect } },
      move: { ...cursorOnly, duration },
      still: { ...cursorOnly, duration: 0 },
    };
  }

  // Call for each page of the context. The overlay of the page shows the cursor from the first pointer action there.
  attach(page: playwright.Page) {
    this._pages.add(page);
    page.once('close', () => this._pages.delete(page));
    void this._apply(page);
  }

  // Call before a tool runs.
  async prepare(toolName: string) {
    this._mode = pressTools.has(toolName) ? 'press' : moveTools.has(toolName) ? 'move' : 'still';
    await Promise.all([...this._pages].map(page => this._apply(page)));
  }

  private async _apply(page: playwright.Page) {
    const mode = this._mode;
    if (this._released.has(page) || this._modes.get(page) === mode)
      return;
    this._modes.set(page, mode);
    await page.screencast.showActions(this._options[mode]).catch(() => {
      if (this._modes.get(page) === mode)
        this._modes.delete(page);
    });
  }

  // The browser_video_show_actions tool sets the action overlay of the page until browser_video_hide_actions.
  release(page: playwright.Page) {
    this._released.add(page);
  }

  claim(page: playwright.Page) {
    this._released.delete(page);
    this._modes.delete(page);
    void this._apply(page);
  }

  // Keeps the cursor out of the screenshots that go to the model.
  screenshotOptions(): Pick<playwright.PageScreenshotOptions, 'style'> {
    return { style: 'x-pw-glass::part(action-cursor) { visibility: hidden !important; }' };
  }
}
