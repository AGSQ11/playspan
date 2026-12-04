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

// Returns the ref of the only element with the same role and name in the same frame.
export function findReplacementRef(snapshot: AriaSnapshotJSON, stale: RefDescription): string | undefined {
  const prefix = framePrefix(stale.ref);
  const matches: AriaNodeJSON[] = [];
  // An element without a ref cannot tell its frame, the first ref in the frame does that.
  const visit = (nodes: (AriaNodeJSON | string)[] | undefined, frame: { prefix?: string }) => {
    const matchesInFrame: AriaNodeJSON[] = [];
    const visitNode = (node: AriaNodeJSON | string) => {
      if (typeof node === 'string')
        return;
      if (node.ref && frame.prefix === undefined)
        frame.prefix = framePrefix(node.ref);
      if (node.role === stale.role && (node.name ?? '') === stale.name)
        matchesInFrame.push(node);
      if (node.role === 'iframe')
        visit(node.children, {});
      else
        (node.children ?? []).forEach(visitNode);
    };
    (nodes ?? []).forEach(visitNode);
    // A frame without any ref could be the frame of the stale ref, so its elements count as well.
    if (frame.prefix === undefined || frame.prefix === prefix)
      matches.push(...matchesInFrame);
  };
  visit(snapshot, { prefix: '' });
  if (matches.length !== 1 || !matches[0].ref || framePrefix(matches[0].ref) !== prefix)
    return undefined;
  return matches[0].ref;
}

export function recoveredRefNote(stale: RefDescription, ref: string): string {
  return `- Ref ${stale.ref} was not in the current page snapshot. The element was matched again by role and name (${stale.role} ${JSON.stringify(stale.name)}) and is now ref ${ref}.`;
}
