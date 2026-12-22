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

// Runs one page command. The mapping of each command to Playwright calls follows the CodeSpan managed browser
// adapter (apps/codespan-cli/packages/adapters/src/browser/page-command.ts and playwright-command.ts, Apache-2.0).
// Differences: engine-neutral page state, page JavaScript runs only through `evaluate` (refused in private mode by
// the session, its result cleaned of sensitive field values), and every text or image result leaves out sensitive
// field values.

import { PlaySpanError } from './errors';
import { rememberPointer } from './inputSequence';
import { capturePageSnapshot, redactText, resolveSnapshotElement, resolveSnapshotPoint, sensitiveFieldSelector, sensitiveValues } from './pageSnapshot';

import type * as playwright from '../../..';
import type { z } from 'zod';
import type { Command, CommandResult, playwrightActionSchema } from './protocol';

export type PageResult = Omit<CommandResult, 'control' | 'browserGeneration' | 'openTabIds' | 'elapsedMs' | 'tabId'>;
type PlaywrightAction = z.infer<typeof playwrightActionSchema>;
type Modifier = 'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift';

const navigationTimeoutMs = 30_000;
const actionTimeoutMs = 3_000;

export type PageCommandContext = {
  engine: 'chromium' | 'firefox' | 'webkit';
  isBlockedUrl(url: string): Promise<boolean>;
};

export function isNavigableUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' || url.href === 'about:blank';
  } catch {
    return false;
  }
}

function boundedTimeout(value?: number): number {
  if (value === undefined)
    return actionTimeoutMs;
  return Math.min(actionTimeoutMs, Math.max(1, Math.floor(value)));
}

function normalizedModifier(modifier: Modifier): 'Alt' | 'Control' | 'Meta' | 'Shift' {
  return modifier === 'ControlOrMeta' ? (process.platform === 'darwin' ? 'Meta' : 'Control') : modifier;
}

async function withModifiers(page: playwright.Page, modifiers: Modifier[] | undefined, action: () => Promise<unknown>) {
  const keys = (modifiers ?? []).map(normalizedModifier);
  for (const key of keys)
    await page.keyboard.down(key);
  try {
    await action();
  } finally {
    for (const key of keys.reverse())
      await page.keyboard.up(key);
  }
}

async function elementForRef(page: playwright.Page, ref: string): Promise<playwright.ElementHandle<Element>> {
  const element = await resolveSnapshotElement(page, ref);
  if (!element)
    throw new PlaySpanError('ref_not_found', `Element ref "${ref}" is stale or unknown. Take a fresh snapshot.`);
  return element;
}

async function pointFor(page: playwright.Page, ref: string | undefined, point: { x: number, y: number } | undefined): Promise<{ x: number, y: number }> {
  if (ref) {
    const resolved = await resolveSnapshotPoint(page, ref);
    if (!resolved)
      throw new PlaySpanError('ref_not_found', `Element ref "${ref}" is stale or unknown. Take a fresh snapshot.`);
    return resolved;
  }
  if (point)
    return point;
  throw new PlaySpanError('invalid_request', 'The action needs a ref or x and y coordinates');
}

export async function readPageState(page: playwright.Page, engine: PageCommandContext['engine']) {
  let canGoBack = false;
  let canGoForward = false;
  if (engine === 'chromium') {
    const client = await page.context().newCDPSession(page).catch(() => undefined);
    if (client) {
      try {
        const history = await client.send('Page.getNavigationHistory') as { currentIndex?: number, entries?: unknown[] };
        const currentIndex = history.currentIndex ?? 0;
        canGoBack = currentIndex > 0;
        canGoForward = currentIndex + 1 < (history.entries?.length ?? 1);
      } finally {
        await client.detach().catch(() => {});
      }
    }
  } else {
    // Firefox and WebKit have no history API in Playwright: back is known from the history length, forward is not.
    canGoBack = await page.evaluate(() => window.history.length > 1).catch(() => false);
  }
  const viewport = page.viewportSize();
  const scroll = await page.evaluate(() => ({ scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) })).catch(() => ({ scrollX: 0, scrollY: 0 }));
  return {
    url: page.url(),
    title: await page.title().catch(() => ''),
    canGoBack,
    canGoForward,
    ...scroll,
    ...(viewport ? { viewportWidth: viewport.width, viewportHeight: viewport.height } : {}),
  };
}

// The AI cursor is for the people watching; a screenshot for the agent leaves it out so it never covers the page.
const hideAiCursorStyle = 'x-pw-glass::part(action-cursor) { visibility: hidden !important; }';

async function screenshot(page: playwright.Page, options: { fullPage?: boolean, clip?: { x: number, y: number, width: number, height: number } }, element?: playwright.ElementHandle<Element>): Promise<PageResult> {
  // Sensitive fields are painted over, so a screenshot cannot show what the snapshot hides.
  const mask = [page.locator(sensitiveFieldSelector)];
  const image = element ? await element.screenshot({ type: 'png', mask, style: hideAiCursorStyle }) : await page.screenshot({ type: 'png', fullPage: options.fullPage, clip: options.clip, mask, style: hideAiCursorStyle });
  return { ok: true, image: { base64: image.toString('base64'), mimeType: 'image/png' } };
}

async function pressKeys(page: playwright.Page, keys: string[]) {
  const normalized = keys.map(key => key === 'ControlOrMeta' ? (process.platform === 'darwin' ? 'Meta' : 'Control') : key);
  const modifiers = normalized.slice(0, -1);
  for (const key of modifiers)
    await page.keyboard.down(key);
  try {
    await page.keyboard.press(normalized.at(-1) ?? '');
  } finally {
    for (const key of modifiers.reverse())
      await page.keyboard.up(key);
  }
}

async function dragPath(page: playwright.Page, path: { x: number, y: number }[]) {
  const [first, ...rest] = path;
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  try {
    for (const point of rest)
      await page.mouse.move(point.x, point.y, { steps: 4 });
  } finally {
    await page.mouse.up();
  }
}

async function navigate(page: playwright.Page, url: string, context: PageCommandContext): Promise<PageResult> {
  if (!isNavigableUrl(url))
    throw new PlaySpanError('website_blocked', 'Only http, https and about:blank addresses can be opened');
  if (await context.isBlockedUrl(url))
    throw new PlaySpanError('website_blocked', 'The worker\'s network policy does not allow this address (private or local network)');
  await page.goto(url, { timeout: navigationTimeoutMs, waitUntil: 'load' });
  return { ok: true, state: await readPageState(page, context.engine) };
}

async function redacted<T>(page: playwright.Page, value: T): Promise<T> {
  const values = await sensitiveValues(page);
  if (!values.length)
    return value;
  if (typeof value === 'string')
    return redactText(value, values) as T;
  if (Array.isArray(value))
    return value.map(item => typeof item === 'string' ? redactText(item, values) : item) as T;
  return value;
}

// Page script results can nest the values of sensitive fields anywhere.
async function redactedDeep<T>(page: playwright.Page, value: T): Promise<T> {
  const values = await sensitiveValues(page);
  if (!values.length)
    return value;
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string')
      return redactText(item, values);
    if (Array.isArray(item))
      return item.map(visit);
    if (item && typeof item === 'object')
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry)]));
    return item;
  };
  return visit(value) as T;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PlaySpanError('timeout', `${what} did not finish within ${timeoutMs} ms; it may have taken effect`, { sideEffect: 'uncertain' })), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer)
      clearTimeout(timer);
  }
}

const evaluateTimeoutMs = 30_000;

// Runs page JavaScript in the page. The source is evaluated inside the page, never in the worker: a function source
// is turned into a function there and called with the argument (and the element, for a locator).
export async function evaluateInPage(page: playwright.Page, expression: string, kind: 'string' | 'function', arg: unknown, timeoutMs: number | undefined, element?: playwright.Locator): Promise<unknown> {
  const timeout = Math.min(evaluateTimeoutMs, Math.max(1, timeoutMs ?? evaluateTimeoutMs));
  let run: Promise<unknown>;
  if (element)
    run = element.evaluate((node, { source, arg }) => (0, eval)('(' + source + ')')(node, arg), { source: expression, arg }, { timeout: Math.min(timeout, actionTimeoutMs) });
  else if (kind === 'function')
    run = page.evaluate(({ source, arg }) => (0, eval)('(' + source + ')')(arg), { source: expression, arg });
  else
    run = page.evaluate(expression);
  return await redactedDeep(page, await withTimeout(run, timeout, 'The page script'));
}

async function runLocator(page: playwright.Page, action: Extract<PlaywrightAction, { name: 'locator' }>): Promise<unknown> {
  const locator = page.locator(action.selector);
  const timeout = boundedTimeout(action.timeoutMs);
  const modifiers = (action.modifiers ?? []).map(normalizedModifier);
  switch (action.operation) {
    case 'allTextContents':
      return await redacted(page, await locator.allTextContents());
    case 'count':
      return await locator.count();
    case 'getAttribute':
      return await redacted(page, await locator.getAttribute(action.attribute ?? '', { timeout }));
    case 'innerText':
      return await redacted(page, await locator.innerText({ timeout }));
    case 'isEnabled':
      return await locator.isEnabled({ timeout });
    case 'isVisible':
      return await locator.isVisible();
    case 'textContent':
      return await redacted(page, await locator.textContent({ timeout }));
    case 'click':
      await locator.click({ button: action.button, force: action.force, modifiers, timeout });
      return undefined;
    case 'dblclick':
      await locator.dblclick({ button: action.button, force: action.force, modifiers, timeout });
      return undefined;
    case 'fill':
      if (action.replace === false)
        await locator.pressSequentially(String(action.value ?? ''), { timeout });
      else
        await locator.fill(String(action.value ?? ''), { timeout });
      return undefined;
    case 'press':
      await locator.press(String(action.value ?? ''), { timeout });
      return undefined;
    case 'selectOption': {
      const selections = (action.selections ?? []).map(selection => selection.index !== undefined ? { index: selection.index } : selection.label !== undefined ? { label: selection.label } : { value: selection.value ?? '' });
      await locator.selectOption(selections, { timeout });
      return undefined;
    }
    case 'setChecked':
      await locator.setChecked(action.checked ?? true, { force: action.force, timeout });
      return undefined;
    case 'waitFor':
      await locator.waitFor({ state: action.state ?? 'visible', timeout });
      return undefined;
    case 'evaluate':
      if (!action.expression)
        throw new PlaySpanError('invalid_request', 'Locator evaluate needs an expression');
      return await evaluateInPage(page, action.expression, 'function', action.arg, action.timeoutMs, locator);
    case 'downloadMedia':
      throw new PlaySpanError('capability_unsupported', 'downloadMedia is handled by the session');
  }
}

async function runPlaywrightAction(page: playwright.Page, action: PlaywrightAction): Promise<PageResult> {
  switch (action.name) {
    case 'domSnapshot':
      return { ok: true, value: await redacted(page, await page.locator('html').ariaSnapshot({ timeout: actionTimeoutMs })) };
    case 'elementInfo':
    case 'elementScreenshot': {
      const box = await page.evaluate(({ x, y, includeNonInteractable }) => {
        const element = document.elementsFromPoint(x, y).find(candidate => includeNonInteractable || candidate.matches('a,button,input,select,textarea,[role],[tabindex]'));
        if (!element)
          return undefined;
        const rect = element.getBoundingClientRect();
        const text = ((element as HTMLElement).innerText || element.textContent || '').trim().slice(0, 200);
        return { tagName: element.tagName.toLowerCase(), role: element.getAttribute('role'), visibleText: text || null, ariaName: element.getAttribute('aria-label') || text || null, testId: element.getAttribute('data-testid'), boundingBox: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
      }, action);
      if (!box)
        throw new PlaySpanError('ref_not_found', 'No matching element at that point');
      if (action.name === 'elementInfo')
        return { ok: true, value: { ...box, visibleText: box.visibleText ? await redacted(page, box.visibleText) : null, ariaName: box.ariaName ? await redacted(page, box.ariaName) : null } };
      return await screenshot(page, { clip: box.boundingBox.width > 0 && box.boundingBox.height > 0 ? box.boundingBox : undefined });
    }
    case 'waitForLoadState':
      if ((action.state ?? 'load') === 'networkidle')
        throw new PlaySpanError('capability_unsupported', 'waitForLoadState does not support networkidle');
      await page.waitForLoadState(action.state ?? 'load', { timeout: boundedTimeout(action.timeoutMs) });
      return { ok: true };
    case 'waitForURL':
      if (action.waitUntil === 'networkidle')
        throw new PlaySpanError('capability_unsupported', 'waitForURL does not support networkidle');
      await page.waitForURL(action.url, { timeout: boundedTimeout(action.timeoutMs), waitUntil: action.waitUntil ?? 'load' });
      return { ok: true };
    case 'locator': {
      const value = await runLocator(page, action);
      return value === undefined ? { ok: true } : { ok: true, value };
    }
    case 'evaluate':
      return { ok: true, value: await evaluateInPage(page, action.expression, action.expressionKind, action.arg, action.timeoutMs) };
    case 'waitForEvent':
    case 'fileChooserSetFiles':
      throw new PlaySpanError('capability_unsupported', `${action.name} is handled by the session`);
  }
}

// Commands that act on tabs, downloads and files are handled by the session; this runs the commands of one page.
export async function executePageCommand(page: playwright.Page, command: Command, context: PageCommandContext): Promise<PageResult> {
  switch (command.method) {
    case 'navigate':
      return await navigate(page, command.url, context);
    case 'back':
      await page.goBack({ timeout: navigationTimeoutMs, waitUntil: 'load' });
      return { ok: true, state: await readPageState(page, context.engine) };
    case 'forward':
      await page.goForward({ timeout: navigationTimeoutMs, waitUntil: 'load' });
      return { ok: true, state: await readPageState(page, context.engine) };
    case 'reload':
      await page.reload({ timeout: navigationTimeoutMs, waitUntil: 'load' });
      return { ok: true, state: await readPageState(page, context.engine) };
    case 'getState':
      return { ok: true, state: await readPageState(page, context.engine) };
    case 'snapshot':
      return { ok: true, snapshot: await capturePageSnapshot(page, command.maxElements, command.includeHidden) };
    case 'screenshot':
      return await screenshot(page, { fullPage: command.fullPage, clip: command.clip }, command.ref ? await elementForRef(page, command.ref) : undefined);
    case 'click': {
      const point = await pointFor(page, command.ref, command.x !== undefined && command.y !== undefined ? { x: command.x, y: command.y } : undefined);
      await withModifiers(page, command.modifiers, () => page.mouse.click(point.x, point.y, { button: command.button, clickCount: command.doubleClick ? 2 : 1 }));
      rememberPointer(page, point.x, point.y);
      return { ok: true };
    }
    case 'fill':
      await (await elementForRef(page, command.ref)).fill(command.value);
      return { ok: true };
    case 'type':
      if (command.ref)
        await (await elementForRef(page, command.ref)).focus();
      await page.keyboard.type(command.text);
      return { ok: true };
    case 'press':
      if (command.ref)
        await (await elementForRef(page, command.ref)).press(command.key);
      else
        await withModifiers(page, command.modifiers, () => page.keyboard.press(command.key));
      return { ok: true };
    case 'cuaKeypress':
      await pressKeys(page, command.keys);
      return { ok: true };
    case 'scroll':
      if (command.ref)
        await (await elementForRef(page, command.ref)).scrollIntoViewIfNeeded();
      await page.mouse.wheel(command.x ?? 0, command.y ?? 0);
      return { ok: true };
    case 'cuaScroll':
      await withModifiers(page, command.modifiers, async () => {
        await page.mouse.move(command.x, command.y);
        await page.mouse.wheel(command.scrollX, command.scrollY);
      });
      return { ok: true };
    case 'hover': {
      const point = await pointFor(page, command.ref, command.x !== undefined && command.y !== undefined ? { x: command.x, y: command.y } : undefined);
      await withModifiers(page, command.modifiers, () => page.mouse.move(point.x, point.y));
      rememberPointer(page, point.x, point.y);
      return { ok: true };
    }
    case 'select':
      await (await elementForRef(page, command.ref)).selectOption(command.values);
      return { ok: true };
    case 'check':
      await (await elementForRef(page, command.ref)).setChecked(command.checked ?? true);
      return { ok: true };
    case 'drag': {
      const from = await pointFor(page, command.fromRef, command.from);
      const to = await pointFor(page, command.toRef, command.to);
      await withModifiers(page, command.modifiers, () => dragPath(page, [from, to]));
      return { ok: true };
    }
    case 'cuaDrag':
      await withModifiers(page, command.modifiers, () => dragPath(page, command.path));
      return { ok: true };
    case 'elementInfo': {
      const snapshot = await capturePageSnapshot(page);
      return { ok: true, element: snapshot.elements.find(element => command.x >= element.rect.x && command.x <= element.rect.x + element.rect.width && command.y >= element.rect.y && command.y <= element.rect.y + element.rect.height) };
    }
    case 'waitFor': {
      const timeout = boundedTimeout(command.timeoutMs);
      if (command.selector)
        await page.locator(command.selector).waitFor({ timeout, state: 'visible' });
      else if (command.text)
        await page.getByText(command.text).first().waitFor({ timeout, state: 'visible' });
      else if (command.textGone)
        await page.getByText(command.textGone).first().waitFor({ timeout, state: 'hidden' });
      else
        throw new PlaySpanError('invalid_request', 'waitFor needs selector, text or textGone');
      return { ok: true };
    }
    case 'playwright':
      return await runPlaywrightAction(page, command.action);
    case 'playwrightWaitForTimeout':
      await page.waitForTimeout(Math.min(command.timeoutMs, 30_000));
      return { ok: true };
    case 'browserViewportSet':
      await page.setViewportSize({ width: command.width, height: command.height });
      return { ok: true };
    case 'browserViewportReset':
      await page.setViewportSize({ width: 1280, height: 720 });
      return { ok: true };
    case 'evaluate':
      return { ok: true, value: await evaluateInPage(page, command.expression, 'string', undefined, undefined) };
    case 'domCuaScroll': {
      const anchor = command.nodeId ? await pointFor(page, command.nodeId, undefined) : await page.evaluate(() => ({ x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) }));
      await page.mouse.move(anchor.x, anchor.y);
      await page.mouse.wheel(command.scrollX, command.scrollY);
      return { ok: true };
    }
    default:
      throw new PlaySpanError('capability_unsupported', `Command "${command.method}" is not a page command`);
  }
}

// Commands that only read; the session lets them run without a human-control check of the page state changing.
export const readOnlyMethods = new Set<Command['method']>(['snapshot', 'screenshot', 'getState', 'elementInfo', 'getDialog', 'list', 'downloads', 'waitFor', 'playwrightWaitForTimeout']);

export function isReadOnlyCommand(command: Command): boolean {
  if (readOnlyMethods.has(command.method))
    return true;
  if (command.method === 'playwright') {
    const action = command.action;
    if (action.name === 'locator')
      return ['allTextContents', 'count', 'getAttribute', 'innerText', 'isEnabled', 'isVisible', 'textContent', 'waitFor'].includes(action.operation);
    // A page script and setting files act on the page.
    return action.name !== 'evaluate' && action.name !== 'fileChooserSetFiles';
  }
  // The agent's clipboard is session state, not the page.
  return ['recordingStatus', 'setAiCursor', 'clipboardRead', 'clipboardWrite', 'pdf', 'windowScreenshot'].includes(command.method);
}
