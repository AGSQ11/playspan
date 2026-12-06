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

import { escapeHTML } from '@isomorphic/stringUtils';

import type { AriaNodeJSON } from '@isomorphic/ariaSnapshot';
import type { Tab } from './tab';

type Point = { x: number, y: number };
type Rect = { x: number, y: number, width: number, height: number };

export type ElementLabel = {
  ref: string;
  role: string;
  name: string;
  // The visible part of the element, in CSS pixels of the page viewport.
  box: Rect;
};

export type ElementLabels = {
  labels: ElementLabel[];
  // Number of interactive elements visible in the viewport, it is larger than labels.length when the cap cuts.
  total: number;
  dispose: () => Promise<void>;
};

type Candidate = {
  label: ElementLabel;
  // The top left corner of the document of the element, in CSS pixels of the page viewport.
  origin: Point;
  // The iframe elements around the element, the outermost one first, each with the origin of its own document.
  iframes: { ref: string, origin: Point }[];
};

// More labels than this make the screenshot hard to read.
export const maxElementLabels = 100;

// The number of elements that are checked at the same time, and the time limit for one check.
const hitTestBatchSize = 50;
const hitTestTimeout = 2000;

// An element is interactive when it has a ref in the snapshot, is not disabled, and either has one of
// these roles or is the outermost node with [cursor=pointer].
const interactiveRoles = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'switch', 'slider', 'spinbutton', 'option', 'treeitem',
]);

// Dark colors, the ref is white text on them.
const labelColors = ['#d00000', '#0057d9', '#00732a', '#a400a4', '#a34f00', '#00707d'];
const labelHeight = 12;
const labelCharWidth = 6.1;

// Draws a box with the ref on each interactive element that is visible in the viewport.
// The caller must dispose the result to remove the boxes.
export async function showElementLabels(tab: Tab): Promise<ElementLabels> {
  // The snapshot also makes the refs current, so the labels work with the other tools.
  const snapshot = await tab.page.ariaSnapshotJSON({ mode: 'ai', boxes: true });
  const viewport = await tab.page.evaluate(() => ({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }));

  const candidates: Candidate[] = [];
  const visit = async (nodes: (AriaNodeJSON | string)[], origin: Point, clip: Rect, iframes: Candidate['iframes']) => {
    for (const node of nodes) {
      if (typeof node === 'string')
        continue;
      const box = node.box ? intersect({ ...node.box, x: node.box.x + origin.x, y: node.box.y + origin.y }, clip) : undefined;
      if (node.role === 'iframe') {
        if (!node.ref || !box || !node.children?.length)
          continue;
        // Boxes in a child frame are relative to the content area of its iframe element.
        const content = await iframeContentRect(tab, node.ref);
        const childClip = content && intersect({ ...content, x: content.x + origin.x, y: content.y + origin.y }, clip);
        if (content && childClip)
          await visit(node.children, { x: content.x + origin.x, y: content.y + origin.y }, childClip, [...iframes, { ref: node.ref, origin }]);
        continue;
      }
      if (node.ref && box && !node.disabled && (interactiveRoles.has(node.role) || node.cursor === 'pointer'))
        candidates.push({ label: { ref: node.ref, role: node.role, name: nodeName(node), box }, origin, iframes });
      if (node.children)
        await visit(node.children, origin, clip, iframes);
    }
  };
  await visit(snapshot, { x: 0, y: 0 }, viewport, []);

  // An element that a different element covers, for example a control below a modal dialog, gets no label.
  const all: ElementLabel[] = [];
  for (let i = 0; i < candidates.length; i += hitTestBatchSize) {
    const batch = candidates.slice(i, i + hitTestBatchSize);
    const onTop = await Promise.all(batch.map(candidate => isOnTop(tab, candidate)));
    all.push(...batch.filter((candidate, index) => onTop[index]).map(candidate => candidate.label));
  }

  const labels = all.slice(0, maxElementLabels);
  if (!labels.length)
    return { labels, total: all.length, dispose: async () => {} };

  const overlay = await tab.page.screencast.showOverlay(renderLabels(labels, viewport));
  // The overlay is in a closed shadow tree, so only its host element can be seen from here. When the
  // host is not there or is not shown, the screenshot would have no labels.
  const hostIsShown = await tab.page.evaluate(() => [...document.querySelectorAll('x-pw-glass')].some(host => host.isConnected && host.matches(':popover-open'))).catch(() => false);
  if (!hostIsShown) {
    await overlay.dispose().catch(() => {});
    throw new Error('The labels could not be drawn on this page, so no screenshot was taken. Take the screenshot without labels, and use browser_snapshot to get the refs.');
  }
  return { labels, total: all.length, dispose: () => overlay.dispose() };
}

// Tells if the element is the top element at the center of its visible box, in its own document
// and, for an element in an iframe, in each document above it.
async function isOnTop(tab: Tab, candidate: Candidate): Promise<boolean> {
  const { box, ref } = candidate.label;
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const checks = candidate.iframes.map(iframe => hitTest(tab, iframe.ref, { x: center.x - iframe.origin.x, y: center.y - iframe.origin.y }, false));
  checks.push(hitTest(tab, ref, { x: center.x - candidate.origin.x, y: center.y - candidate.origin.y }, true));
  return (await Promise.all(checks)).every(result => result);
}

async function hitTest(tab: Tab, ref: string, point: Point, allowOtherPoints: boolean): Promise<boolean> {
  // The element of a ref from this snapshot is there, but do not wait long when the page removed it.
  return await tab.page.getByRef(ref).evaluate(isTopElementInPage, { point, allowOtherPoints }, { timeout: hitTestTimeout }).catch(() => false);
}

// Runs in the page, so it cannot use anything from this file.
function isTopElementInPage(element: Element, arg: { point: { x: number, y: number }, allowOtherPoints: boolean }): boolean {
  const points = [arg.point];
  const view = element.ownerDocument.defaultView;
  const rects = [...element.getClientRects()];
  if (arg.allowOtherPoints && view && rects.length > 1) {
    // An inline element on two or more lines can have a box whose center is not in the element.
    for (const rect of [rects[0], rects[rects.length - 1]]) {
      const left = Math.max(rect.left, 0);
      const right = Math.min(rect.right, view.innerWidth);
      const top = Math.max(rect.top, 0);
      const bottom = Math.min(rect.bottom, view.innerHeight);
      if (right > left && bottom > top)
        points.push({ x: (left + right) / 2, y: (top + bottom) / 2 });
    }
  }
  for (const point of points) {
    let hit = element.ownerDocument.elementFromPoint(point.x, point.y);
    // The document gives the host of a shadow tree, the top element is inside of it.
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || inner === hit)
        break;
      hit = inner;
    }
    // A click on a label element goes to its control.
    if (hit?.closest('label')?.control === element)
      return true;
    for (let node: Node | null = hit; node; node = node.parentNode ?? (node as Partial<ShadowRoot>).host ?? null) {
      if (node === element)
        return true;
    }
  }
  return false;
}

// The names of the elements come from the web page, `markUntrusted` marks the lines that have them.
export function renderLabelList(result: ElementLabels, markUntrusted: (text: string) => string): string[] {
  if (!result.labels.length)
    return ['No interactive elements are visible in the viewport, no labels were drawn.'];
  const lines = ['Labels (ref — role "name"):'];
  lines.push(markUntrusted(result.labels.map(label => `- ${label.ref} — ${label.role}${label.name ? ` ${JSON.stringify(label.name)}` : ''}`).join('\n')));
  if (result.total > result.labels.length)
    lines.push(`Only the first ${result.labels.length} of ${result.total} interactive elements have a label. Scroll or zoom in to see the others.`);
  return lines;
}

async function iframeContentRect(tab: Tab, ref: string): Promise<Rect | undefined> {
  return await tab.page.getByRef(ref).evaluate(element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      x: rect.x + element.clientLeft + parseFloat(style.paddingLeft),
      y: rect.y + element.clientTop + parseFloat(style.paddingTop),
      width: element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    };
  }, undefined, tab.actionTimeoutOptions).catch(() => undefined);
}

function intersect(a: Rect, b: Rect): Rect | undefined {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width >= 1 && height >= 1 ? { x, y, width, height } : undefined;
}

function nodeName(node: AriaNodeJSON): string {
  const text = node.name || node.text || (node.children ?? []).filter(child => typeof child === 'string').join(' ');
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 80 ? oneLine.substring(0, 79) + '…' : oneLine;
}

// The labels are a user overlay in the glass pane of the page: it is above the page, takes no pointer
// events, is not a part of the page layout, and is not in the accessibility tree.
// The overlay is SVG with presentation attributes only, because the Content Security Policy of a page
// can block inline styles. The glass pane styles collapse an svg element to zero height, except
// for the one inside x-pw-labels, which covers the viewport and does not clip.
function renderLabels(labels: ElementLabel[], viewport: Rect): string {
  const shapes: string[] = [];
  labels.forEach((label, index) => {
    const color = labelColors[index % labelColors.length];
    const { x, y, width, height } = label.box;
    shapes.push(`<rect x="${round(x + 0.5)}" y="${round(y + 0.5)}" width="${round(Math.max(width - 1, 0))}" height="${round(Math.max(height - 1, 0))}" fill="none" stroke="${color}" stroke-width="1"/>`);
    const textWidth = Math.ceil(label.ref.length * labelCharWidth) + 4;
    // The ref goes above the top left corner of the box. When there is no room above, it goes below the box,
    // and inside the box as the last option.
    const labelX = Math.max(0, Math.min(x, viewport.width - textWidth));
    const labelY = y >= labelHeight ? y - labelHeight : y + height + labelHeight <= viewport.height ? y + height : y;
    shapes.push(`<rect x="${round(labelX)}" y="${round(labelY)}" width="${textWidth}" height="${labelHeight}" fill="${color}"/>`);
    shapes.push(`<text x="${round(labelX + 2)}" y="${round(labelY + labelHeight - 3)}" fill="#ffffff" font-family="monospace" font-size="10" font-weight="bold">${escapeHTML(label.ref)}</text>`);
  });
  return `<x-pw-labels aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" pointer-events="none" shape-rendering="crispEdges">${shapes.join('')}</svg></x-pw-labels>`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
