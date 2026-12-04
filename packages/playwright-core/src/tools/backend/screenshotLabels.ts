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

// More labels than this make the screenshot hard to read.
export const maxElementLabels = 100;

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

  const all: ElementLabel[] = [];
  const visit = async (nodes: (AriaNodeJSON | string)[], origin: { x: number, y: number }, clip: Rect) => {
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
          await visit(node.children, { x: content.x + origin.x, y: content.y + origin.y }, childClip);
        continue;
      }
      if (node.ref && box && !node.disabled && (interactiveRoles.has(node.role) || node.cursor === 'pointer'))
        all.push({ ref: node.ref, role: node.role, name: nodeName(node), box });
      if (node.children)
        await visit(node.children, origin, clip);
    }
  };
  await visit(snapshot, { x: 0, y: 0 }, viewport);

  const labels = all.slice(0, maxElementLabels);
  const overlay = await tab.page.screencast.showOverlay(renderLabels(labels, viewport));
  return { labels, total: all.length, dispose: () => overlay.dispose() };
}

export function renderLabelList(result: ElementLabels): string[] {
  if (!result.labels.length)
    return ['No interactive elements are visible in the viewport, no labels were drawn.'];
  const lines = ['Labels (ref — role "name"):'];
  for (const label of result.labels)
    lines.push(`- ${label.ref} — ${label.role}${label.name ? ` ${JSON.stringify(label.name)}` : ''}`);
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
// for the one inside x-pw-action-cursor, which is at the top left corner and does not clip.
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
  return `<x-pw-action-cursor aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" pointer-events="none" shape-rendering="crispEdges">${shapes.join('')}</svg></x-pw-action-cursor>`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
