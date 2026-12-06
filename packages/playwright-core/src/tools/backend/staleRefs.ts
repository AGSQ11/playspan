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

import type { AriaNodeJSON, AriaSnapshotJSON } from '@isomorphic/ariaSnapshot';

export type RefDescription = {
  ref: string;
  role: string;
  name: string;
};

// ARIA does not allow an accessible name on these roles, so a name does not identify such an element.
const kRolesWithoutIdentity = new Set(['caption', 'code', 'deletion', 'emphasis', 'generic', 'insertion', 'paragraph', 'strong', 'subscript', 'superscript']);

// A frame gives the same prefix to all its refs: "f3" in "f3e12", empty for the main frame.
function framePrefix(ref: string): string {
  return ref.match(/^(f\d+)?e\d+$/)?.[1] ?? '';
}

function forEachNode(nodes: (AriaNodeJSON | string)[] | undefined, visitor: (node: AriaNodeJSON) => void) {
  for (const node of nodes ?? []) {
    if (typeof node === 'string')
      continue;
    visitor(node);
    forEachNode(node.children, visitor);
  }
}

export function describeRef(snapshot: AriaSnapshotJSON, ref: string): RefDescription | undefined {
  let result: RefDescription | undefined;
  forEachNode(snapshot, node => {
    if (node.ref === ref)
      result = { ref, role: node.role, name: node.name ?? '' };
  });
  return result;
}

// Only an element with an accessible name and a role that can carry a name is matched again.
export function canRecoverRef(description: RefDescription): boolean {
  return !!description.name && description.role !== 'iframe' && description.role !== 'text' && !kRolesWithoutIdentity.has(description.role);
}

type Match = {
  ref: string | undefined;
  // What is around the element: the ancestors that have a name, each dialog,
  // and the text of the nearest list item or table row.
  context: string;
};

type Context = {
  ancestors: string[];
  item?: string;
};

const kDialogRoles = new Set(['dialog', 'alertdialog']);
// One of many items that often have the same controls, for example a "Delete" button in each row.
const kItemRoles = new Set(['article', 'listitem', 'row', 'treeitem']);

function textOf(node: AriaNodeJSON): string {
  const parts: string[] = [];
  if (node.name)
    parts.push(node.name);
  for (const child of node.children ?? [])
    parts.push(typeof child === 'string' ? child : textOf(child));
  return parts.join(' ');
}

// Returns the only element with the same role and name in the frame of the stale ref.
function findOnlyMatch(snapshot: AriaSnapshotJSON, stale: RefDescription): Match | undefined {
  const prefix = framePrefix(stale.ref);
  const matches: Match[] = [];
  // An element without a ref cannot tell its frame, the first ref in the frame does that.
  // The main frame is not special: its prefix changes when it navigates.
  const visit = (nodes: (AriaNodeJSON | string)[] | undefined, frame: { prefix?: string }, context: Context) => {
    const matchesInFrame: Match[] = [];
    const visitNode = (node: AriaNodeJSON | string, context: Context) => {
      if (typeof node === 'string')
        return;
      if (node.ref && frame.prefix === undefined)
        frame.prefix = framePrefix(node.ref);
      if (node.role === stale.role && (node.name ?? '') === stale.name)
        matchesInFrame.push({ ref: node.ref, context: JSON.stringify(context) });
      const childContext = { ...context };
      if (node.name || kDialogRoles.has(node.role))
        childContext.ancestors = [...context.ancestors, `${node.role} ${JSON.stringify(node.name ?? '')}`];
      if (kItemRoles.has(node.role))
        childContext.item = textOf(node);
      if (node.role === 'iframe')
        visit(node.children, {}, childContext);
      else
        (node.children ?? []).forEach(child => visitNode(child, childContext));
    };
    (nodes ?? []).forEach(node => visitNode(node, context));
    // A frame without any ref could be the frame of the stale ref, so its elements count as well.
    if (frame.prefix === undefined || frame.prefix === prefix)
      matches.push(...matchesInFrame);
  };
  visit(snapshot, {}, { ancestors: [] });
  if (matches.length !== 1 || !matches[0].ref || framePrefix(matches[0].ref) !== prefix)
    return undefined;
  return matches[0];
}

// Returns the ref of the element that replaced the element of the stale ref. The role and name must
// identify one element only in the snapshot that was shown, and one element only in the fresh snapshot.
// The two elements must have the same named ancestors and the same dialogs around them, and the same
// text in their list item or table row: a button of the row of a different record, or of a new
// confirmation dialog, is a different button.
export function findReplacementRef(shown: AriaSnapshotJSON, fresh: AriaSnapshotJSON, stale: RefDescription): string | undefined {
  const before = findOnlyMatch(shown, stale);
  if (!before || before.ref !== stale.ref)
    return undefined;
  const after = findOnlyMatch(fresh, stale);
  if (!after || after.context !== before.context)
    return undefined;
  return after.ref;
}

export function recoveredRefNote(stale: RefDescription, ref: string): string {
  return `- Ref ${stale.ref} was not in the current page snapshot. The action used ref ${ref} instead: the only element in the same frame with the same role and name (${stale.role} ${JSON.stringify(stale.name)}). Check in the snapshot that ${ref} is the element you meant before you continue.`;
}
