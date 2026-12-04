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

import * as z from 'zod';

import { defineTabTool } from './tool';
import { optionalElementSchema } from './snapshot';
import { extractContentInPage, frameMarkerRegex } from './extractContentInPage';

import type * as playwright from '../../..';
import type { ExtractedTable, ExtractFormat } from './extractContentInPage';

// Content of nested frames is read up to this depth, and for this many child frames in total.
const maxFrameDepth = 5;
const maxChildFrames = 30;

type ExtractState = {
  format: ExtractFormat;
  childFrames: number;
  skippedFrames: number;
};

type FrameContent = {
  root: string;
  content: string;
  tables: ExtractedTable[];
};

const extractContent = defineTabTool({
  capability: 'core',
  schema: {
    name: 'browser_extract_content',
    title: 'Extract page content',
    description: 'Extract the readable content of the current page, or of one element, as Markdown, plain text, or table data. Use it to read an article, a list or a table, it is cheaper than the accessibility snapshot and needs no code. Hidden elements are skipped, open shadow roots and iframes are included. The result has no element refs, use browser_snapshot to act on the page.',
    inputSchema: optionalElementSchema.extend({
      format: z.enum(['markdown', 'text', 'tables']).optional().describe('Result format. "markdown" (the default) keeps headings, lists, links with absolute URLs, emphasis, code, quotes, images and tables. "text" is plain text without links. "tables" returns each table as JSON with "headers" and "rows" of cell text.'),
      filename: z.string().optional().describe('File name to save the content to. Relative file names are resolved against the workspace root. If not provided, the content is returned as text.'),
    }),
    type: 'readOnly',
  },

  handle: async (tab, params, response) => {
    const format: ExtractFormat = params.format ?? 'markdown';
    const state: ExtractState = { format, childFrames: 0, skippedFrames: 0 };

    let result: FrameContent;
    if (params.target) {
      const { locator } = await tab.targetLocator({ target: params.target, element: params.element });
      const handle = await locator.elementHandle(tab.actionTimeoutOptions);
      try {
        const frame = await handle.ownerFrame();
        if (!frame)
          throw new Error('The target element is not attached to a frame.');
        result = await extractFromFrame(frame, handle, state, 0);
      } finally {
        handle.dispose().catch(() => {});
      }
    } else {
      result = await extractFromFrame(tab.page.mainFrame(), null, state, 0);
    }

    response.addTextResult(`Content root: ${result.root}`);
    if (state.skippedFrames)
      response.addTextResult(`Not included: ${state.skippedFrames} iframe(s) over the limit of ${maxChildFrames} iframes or ${maxFrameDepth} nesting levels.`);

    if (format === 'tables') {
      response.addTextResult(`Tables: ${result.tables.length}`);
      await response.addResult('Extracted tables', formatTables(result.tables), { prefix: 'tables', ext: 'json', suggestedFilename: params.filename });
      return;
    }
    if (!result.content) {
      response.addTextResult('No readable content found.');
      return;
    }
    if (!params.filename)
      response.addTextResult('');
    await response.addResult('Extracted content', result.content, { prefix: 'content', ext: format === 'markdown' ? 'md' : 'txt', suggestedFilename: params.filename });
  },
});

async function extractFromFrame(frame: playwright.Frame, root: playwright.ElementHandle | null, state: ExtractState, depth: number): Promise<FrameContent> {
  // The page function cannot reach into a cross-origin iframe, so each child frame is read on its own
  // and put in the place of its iframe element.
  const childFrames = frame.childFrames();
  const frameElements = await Promise.all(childFrames.map(child => child.frameElement().catch(() => null)));
  let pageResult;
  try {
    pageResult = await frame.evaluate(extractContentInPage, { root, bodyOnly: depth > 0, format: state.format, frames: frameElements });
  } finally {
    for (const element of frameElements)
      element?.dispose().catch(() => {});
  }

  const children = new Map<number, FrameContent | undefined>();
  const childIndexes = new Set<number>();
  for (const table of pageResult.tables) {
    if ('frame' in table)
      childIndexes.add(table.frame);
  }
  for (const index of childIndexes) {
    if (depth + 1 > maxFrameDepth || state.childFrames >= maxChildFrames) {
      state.skippedFrames++;
      continue;
    }
    state.childFrames++;
    // A frame that navigates or detaches during the call has no content.
    children.set(index, await extractFromFrame(childFrames[index], null, state, depth + 1).catch(() => undefined));
  }

  const tables: ExtractedTable[] = [];
  for (const table of pageResult.tables) {
    if ('frame' in table)
      tables.push(...children.get(table.frame)?.tables ?? []);
    else
      tables.push(table);
  }
  const content = pageResult.content.replace(frameMarkerRegex, (_, separator, index) => {
    const childContent = children.get(+index)?.content;
    return childContent ? separator + childContent : '';
  }).trim();
  return { root: pageResult.root, content, tables };
}

// JSON with one table row on a line, it costs fewer tokens than the default indentation.
function formatTables(tables: ExtractedTable[]): string {
  if (!tables.length)
    return '[]';
  const cells = (row: string[]) => '[' + row.map(cell => JSON.stringify(cell)).join(', ') + ']';
  const formatted = tables.map(table => {
    const lines = ['  {'];
    if (table.caption)
      lines.push(`    "caption": ${JSON.stringify(table.caption)},`);
    lines.push(`    "headers": ${cells(table.headers)},`);
    lines.push(table.rows.length ? `    "rows": [\n${table.rows.map(row => '      ' + cells(row)).join(',\n')}\n    ]` : `    "rows": []`);
    lines.push('  }');
    return lines.join('\n');
  });
  return `[\n${formatted.join(',\n')}\n]`;
}

export default [
  extractContent,
];
