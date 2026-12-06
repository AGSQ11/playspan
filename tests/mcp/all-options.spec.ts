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

import fs from 'fs';
import path from 'path';

import { test, expect } from './fixtures';

test('a session with all the new options of the server completes without an error', async ({ startClient, server }, testInfo) => {
  const secretsFile = testInfo.outputPath('secrets.env');
  await fs.promises.writeFile(secretsFile, 'X-PASSWORD=password123');
  const memoryDir = testInfo.outputPath('memory');
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({
    args: [
      '--snapshot-mode=incremental',
      '--max-response-size=20000',
      '--mark-untrusted',
      '--settle-mode=dom',
      '--recover-stale-refs',
      `--memory-dir=${memoryDir}`,
      '--save-trace',
      '--show-cursor',
      // No "auth" capability: the server does not start with it and --save-trace together.
      '--caps=vision,network,storage,testing,devtools,pdf,config',
      `--secrets=${secretsFile}`,
      `--output-dir=${outputDir}`,
    ],
  });
  server.setContent('/', `
    <title>Shop</title>
    <main>
      <h1>Shop</h1>
      <p>Text of the article.</p>
      <ul>${Array.from({ length: 20 }, (_, i) => `<li>Item ${i}</li>`).join('')}</ul>
      <input aria-label="Coupon">
      <button onclick="document.getElementById('status').textContent = 'Added ' + document.querySelector('input').value">Add</button>
      <div id="status"></div>
    </main>
  `, 'text/html');

  // Each call must give a response that is not an error.
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const response = await client.callTool({ name, arguments: args });
    const text = (response.content as { type: string, text?: string }[]).find(part => part.type === 'text')?.text ?? '';
    expect(response.isError, `${name}:\n${text}`).toBeFalsy();
    expect(text, name).not.toContain('### Error');
    return text;
  };

  // A write is for the site of the current page, so the first visit saves the notes.
  await call('browser_navigate', { url: server.PREFIX });
  await call('browser_memory_write', { origin: server.PREFIX, text: '- The coupon field is above the button.' });
  // The notes of the site come with the next navigation, inside the marks.
  const navigated = await call('browser_navigate', { url: server.PREFIX });
  expect(navigated).toMatch(/Site memory for \S+\n.*\n\[UNTRUSTED: [^\n]*\n> - The coupon field is above the button\.\n\[\/UNTRUSTED [0-9a-f]{12}\]/);

  const snapshot = await call('browser_snapshot');
  const textbox = snapshot.match(/textbox "Coupon" \[ref=(\w+)\]/)![1];
  const button = snapshot.match(/button "Add" \[ref=(\w+)\]/)![1];

  await call('browser_type', { element: 'Coupon', target: textbox, text: 'SALE' });
  // The response of the click has only the change of the page.
  const clicked = await call('browser_click', { element: 'Add', target: button });
  expect(clicked).toContain('Incremental snapshot: only the changes since the previous snapshot of this page.');
  expect(clicked).toContain('Added SALE');
  expect(clicked).not.toContain('Item 19');

  expect(await call('browser_snapshot')).toContain('Added SALE');
  expect(await call('browser_extract_content')).toContain('Text of the article.');

  const screenshot = await call('browser_take_screenshot', { labels: true });
  expect(screenshot).toContain(`- ${textbox} — textbox "Coupon"`);
  expect(screenshot).toContain(`- ${button} — button "Add"`);

  await call('browser_memory_write', { origin: server.PREFIX, text: '- The button adds the coupon.' });
  expect(await call('browser_memory_read')).toContain('> - The coupon field is above the button.\n> - The button adds the coupon.');

  expect(await call('browser_close')).toMatch(/- \[Trace\]\(.*traces[\\/]trace-\d+\.trace\)/);
  const traces = (await fs.promises.readdir(path.join(outputDir, 'traces'))).filter(file => file.endsWith('.trace'));
  expect(traces).toHaveLength(1);
  expect(stderr()).toContain(`Trace saved: ${path.join(outputDir, 'traces', traces[0])}`);
});
