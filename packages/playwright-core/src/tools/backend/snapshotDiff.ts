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

import { eventsHelper } from '@utils/eventsHelper';

import type { Disposable } from '@isomorphic/disposable';
import type * as playwright from '../../..';

// A diff is sent only when it is at most this fraction of the full snapshot.
const kMaxDiffRatio = 0.5;
// A larger diff is not sent inline, the full snapshot goes to a file instead.
const kMaxInlineDiffSize = 10000;
// A deeper snapshot is not compared, the full snapshot is sent instead.
const kMaxDiffDepth = 500;

export const incrementalSnapshotLegend = '# Incremental snapshot: only the changes since the previous snapshot of this page. Nodes that are not listed did not change, their refs still work.';
export const unchangedSnapshotMessage = 'No changes since the previous snapshot.';

export type IncrementalSnapshot =
  { kind: 'full' } |
  { kind: 'unchanged' } |
  { kind: 'diff', text: string };

type SnapshotNode = {
  // The line without the indentation.
  line: string;
  indent: number;
  ref: string | undefined;
  children: SnapshotNode[];
  // Two nodes have the same signature when their subtrees have the same text.
  signature: number;
};

/**
 * Keeps the last whole-page snapshot that was sent for a tab, and produces
 * the incremental snapshot for the next one.
 */
export class SnapshotTracker {
  // Changes with each new document in the main frame.
  private _documentId = 0;
  private _navigationPending = false;
  private _last: { text: string, documentId: number } | undefined;

  listen(page: playwright.Page): Disposable[] {
    return [
      eventsHelper.addEventListener(page, 'request', request => {
        if (!isMainFrameNavigation(page, request))
          return;
        ++this._documentId;
        this._navigationPending = true;
      }),
      eventsHelper.addEventListener(page, 'domcontentloaded', () => {
        // The navigation request already announced this document.
        if (!this._navigationPending)
          ++this._documentId;
        this._navigationPending = false;
      }),
    ];
  }

  remember(snapshot: string) {
    this._last = { text: snapshot, documentId: this._documentId };
  }

  // The client received a view of the page that can not be compared with, the next snapshot is the full one.
  forget() {
    this._last = undefined;
  }

  update(snapshot: string): IncrementalSnapshot {
    const last = this._last;
    this.remember(snapshot);
    if (!last || last.documentId !== this._documentId)
      return { kind: 'full' };
    let lines: string[];
    try {
      lines = diffAriaSnapshots(last.text, snapshot);
    } catch {
      // The full snapshot is always correct.
      return { kind: 'full' };
    }
    if (!lines.length)
      return { kind: 'unchanged' };
    const text = lines.join('\n');
    if (text.length > kMaxInlineDiffSize || text.length > snapshot.length * kMaxDiffRatio)
      return { kind: 'full' };
    return { kind: 'diff', text };
  }
}

function isMainFrameNavigation(page: playwright.Page, request: playwright.Request): boolean {
  if (!request.isNavigationRequest())
    return false;
  try {
    return request.frame() === page.mainFrame();
  } catch {
    // The frame of a navigation request is not always available, assume the main frame.
    return true;
  }
}

/**
 * Compares two aria snapshots in the YAML text form. Returns the lines of the
 * new snapshot that changed, under the lines of their ancestors:
 * - `<added>` marks a new node, its whole subtree follows;
 * - `<changed>` marks a node whose own line changed;
 * - `<moved>` marks a node that was elsewhere before, its whole subtree follows
 *   when it came from another parent;
 * - `<removed>` marks a node that is gone together with its subtree.
 * The lines of one parent are in the order of the new snapshot. When the order
 * of the children changed, all children of that parent are listed.
 * Returns no lines when the snapshots are the same.
 * Throws when a snapshot is too deep to compare.
 */
export function diffAriaSnapshots(from: string, to: string): string[] {
  if (from === to)
    return [];
  const signatures = new Map<string, number>();
  const fromRoot = parseSnapshot(from, signatures);
  const toRoot = parseSnapshot(to, signatures);
  const result: string[] = [];
  diffChildren(fromRoot, toRoot, { fromRefs: collectRefs(fromRoot), toRefs: collectRefs(toRoot) }, result);
  return result;
}

function parseSnapshot(text: string, signatures: Map<string, number>): SnapshotNode {
  const root: SnapshotNode = { line: '', indent: -1, ref: undefined, children: [], signature: 0 };
  const stack = [root];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimStart();
    if (!line)
      continue;
    const indent = rawLine.length - line.length;
    while (stack[stack.length - 1].indent >= indent)
      stack.pop();
    if (stack.length > kMaxDiffDepth)
      throw new Error('The snapshot is too deep to compare');
    const node: SnapshotNode = { line, indent, ref: refOf(line), children: [], signature: 0 };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  sign(root, signatures);
  return root;
}

function sign(node: SnapshotNode, signatures: Map<string, number>): number {
  const key = node.line + '\n' + node.children.map(child => sign(child, signatures)).join(',');
  let signature = signatures.get(key);
  if (signature === undefined) {
    signature = signatures.size + 1;
    signatures.set(key, signature);
  }
  node.signature = signature;
  return signature;
}

// The ref is taken only from the attributes that follow the role and the name,
// so that a text of the page that looks like a ref is not used.
function refOf(line: string): string | undefined {
  const attributes = line.match(/^- '?[a-z]+(?: "(?:[^"\\]|\\.)*")?((?: \[[^\]]*\])*)/)?.[1];
  return attributes?.match(/\[ref=([^\]]+)\]/)?.[1];
}

function collectRefs(node: SnapshotNode, refs = new Set<string>()): Set<string> {
  if (node.ref)
    refs.add(node.ref);
  for (const child of node.children)
    collectRefs(child, refs);
  return refs;
}

type DiffContext = {
  fromRefs: Set<string>;
  toRefs: Set<string>;
};

function diffChildren(from: SnapshotNode, to: SnapshotNode, context: DiffContext, result: string[]) {
  // A node with a ref is the same node while it has the ref, other nodes are matched by their text.
  const keyOf = (node: SnapshotNode) => node.ref ? 'ref=' + node.ref : node.line;
  const fromByKey = new Map<string, SnapshotNode[]>();
  for (const child of from.children) {
    const key = keyOf(child);
    const nodes = fromByKey.get(key);
    if (nodes)
      nodes.push(child);
    else
      fromByKey.set(key, [child]);
  }
  const matches = new Map<SnapshotNode, SnapshotNode>();
  for (const child of to.children) {
    const match = fromByKey.get(keyOf(child))?.shift();
    if (match)
      matches.set(child, match);
  }

  // Matched nodes that changed their order are reported as moved.
  const fromIndexes = new Map(from.children.map((child, index) => [child, index]));
  const matched = to.children.filter(child => matches.has(child));
  const inOrderPositions = longestIncreasingSubsequence(matched.map(child => fromIndexes.get(matches.get(child)!)!));
  const inOrder = new Set(matched.filter((child, index) => inOrderPositions.has(index)));
  // All children are listed when their order changed, a part of them does not show the new order.
  const reordered = inOrder.size < matched.length;
  const matchedFrom = new Set(matches.values());

  let fromCursor = 0;
  const addRemoved = (end: number) => {
    for (; fromCursor < end; ++fromCursor) {
      const child = from.children[fromCursor];
      if (matchedFrom.has(child))
        continue;
      // The node is reported as moved at its new place.
      if (child.ref && context.toRefs.has(child.ref))
        continue;
      result.push(renderLine(child, '<removed>', child.children.length ? child.line.replace(/:$/, '') : child.line));
    }
  };

  for (const child of to.children) {
    const match = matches.get(child);
    if (!match) {
      result.push(renderLine(child, child.ref && context.fromRefs.has(child.ref) ? '<moved>' : '<added>'));
      addSubtree(child, result);
      continue;
    }
    // A removed node is listed before the next node that kept its place, this is where it was.
    const moved = !inOrder.has(child);
    if (!moved)
      addRemoved(fromIndexes.get(match)!);
    const changed = match.signature !== child.signature;
    if (!changed && !reordered)
      continue;
    result.push(renderLine(child, moved ? '<moved>' : match.line === child.line ? undefined : '<changed>'));
    if (changed)
      diffChildren(match, child, context, result);
  }
  addRemoved(from.children.length);
}

function addSubtree(node: SnapshotNode, result: string[]) {
  for (const child of node.children) {
    result.push(renderLine(child));
    addSubtree(child, result);
  }
}

function renderLine(node: SnapshotNode, marker?: string, line: string = node.line): string {
  const indent = ' '.repeat(node.indent);
  if (!marker)
    return indent + line;
  // The marker goes inside the quotes of a quoted key.
  const prefix = line.startsWith(`- '`) ? `- '` : line.startsWith('- ') ? '- ' : '';
  return `${indent}${prefix}${marker} ${line.substring(prefix.length)}`;
}

// Returns the positions of the values that form the longest increasing subsequence.
function longestIncreasingSubsequence(values: number[]): Set<number> {
  // tails[k] is the position of the smallest last value of an increasing subsequence of length k + 1.
  const tails: number[] = [];
  const previous: number[] = [];
  for (let i = 0; i < values.length; ++i) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]] < values[i])
        low = middle + 1;
      else
        high = middle;
    }
    previous[i] = low ? tails[low - 1] : -1;
    tails[low] = i;
  }
  const result = new Set<number>();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i !== -1; i = previous[i])
    result.add(i);
  return result;
}
