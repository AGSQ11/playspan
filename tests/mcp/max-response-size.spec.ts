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

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

// Returns 200 lines of 49 characters each from the page.
const longResult = { name: 'browser_evaluate', arguments: { function: `() => Array.from({ length: 200 }, (_, i) => 'line ' + String(i).padStart(3, '0') + ' ' + 'x'.repeat(40)).join('\\n')`, format: 'string' } };

async function callForText(client: Client, tool: { name: string, arguments?: Record<string, unknown> }): Promise<string> {
  const response = await client.callTool(tool);
  return (response.content as { type: string, text: string }[])[0].text;
}

function fullResponseFile(text: string): string {
  const link = text.match(/- \[Full response\]\(([^)]+)\)/)![1];
  return path.resolve(test.info().outputPath(), link);
}

test('should not truncate the response by default', async ({ client, server }) => {
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const text = await callForText(client, longResult);
  expect(text).toContain('line 199 ');
  expect(text).not.toContain('Response truncated');
});

test('should not truncate a response that is within --max-response-size', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--max-response-size=20000'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const text = await callForText(client, longResult);
  expect(text).toContain('line 199 ');
  expect(text).not.toContain('Response truncated');
});

test('should return the first part of a response that is longer than --max-response-size', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--max-response-size=2000'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const text = await callForText(client, longResult);
  const [head, note] = text.split('\n### Response truncated\n');
  expect(head.length).toBeLessThanOrEqual(2000);
  expect(head).toMatch(/^### Result\nline 000 x+\nline 001 /);
  expect(head).not.toContain('line 199 ');
  expect(note).toBeTruthy();
});

test('should report the total size of a truncated response', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--max-response-size=2000'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const text = await callForText(client, longResult);
  const [head] = text.split('\n### Response truncated\n');
  const full = await fs.promises.readFile(fullResponseFile(text), 'utf-8');
  expect(text).toContain(`- The response has ${full.length} characters, only the first ${head.length} are shown.`);
});

test('should save the full text of a truncated response to a file', async ({ startClient, server }) => {
  const outputDir = test.info().outputPath('output');
  const { client } = await startClient({ args: ['--max-response-size=2000'], config: { outputDir } });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const text = await callForText(client, longResult);
  const file = fullResponseFile(text);
  expect(path.dirname(file)).toBe(outputDir);
  expect(path.basename(file)).toMatch(/^full-response-.*\.md$/);
  const full = await fs.promises.readFile(file, 'utf-8');
  expect(full).toMatch(/^### Result\nline 000 /);
  expect(full).toContain('line 199 ');
  expect(full).toContain('### Ran Playwright code');
});

test('should give hints to narrow the request in a truncated response', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--max-response-size=2000'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const text = await callForText(client, longResult);
  expect(text).toContain('browser_find');
  expect(text).toContain('"target" or "depth" parameters of browser_snapshot');
  expect(text).toContain('"filename" parameter');
});

test('should close a code block that was cut by --max-response-size', async ({ startClient, server }) => {
  server.setContent('/', `<ul>${Array.from({ length: 200 }, (_, i) => `<li>Item ${i}</li>`).join('')}</ul>`, 'text/html');
  const { client } = await startClient({ args: ['--max-response-size=2000'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const text = await callForText(client, { name: 'browser_snapshot' });
  expect(text).toContain('### Snapshot\n```yaml\n');
  expect(text).toMatch(/- listitem \[ref=e\d+\]: Item \d+\n```\n### Response truncated\n/);
});

test('should redact secrets in the inline part and in the file of a truncated response', async ({ startClient, server }) => {
  const secretsFile = test.info().outputPath('secrets.env');
  await fs.promises.writeFile(secretsFile, 'X-PASSWORD=password123');
  const { client } = await startClient({ args: ['--secrets', secretsFile, '--max-response-size=2000'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const text = await callForText(client, {
    name: 'browser_evaluate',
    arguments: { function: `() => Array.from({ length: 200 }, (_, i) => 'line ' + i + ' password123').join('\\n')`, format: 'string' },
  });
  const full = await fs.promises.readFile(fullResponseFile(text), 'utf-8');
  expect(text).toContain('line 0 <secret>X-PASSWORD</secret>');
  expect(text).not.toContain('password123');
  expect(full).toContain('line 199 <secret>X-PASSWORD</secret>');
  expect(full).not.toContain('password123');
});

test('should not truncate images with --max-response-size', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--max-response-size=50'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  const response = await client.callTool({ name: 'browser_take_screenshot' });
  const [text, image] = response.content as { type: string, text: string, data: string, mimeType: string }[];
  expect(text.text).toContain('### Response truncated');
  expect(image.mimeType).toBe('image/png');
  // A complete PNG ends with the IEND chunk.
  expect(Buffer.from(image.data, 'base64').subarray(-8, -4).toString('latin1')).toBe('IEND');
});

test('should keep the file of the truncated response when --output-max-size evicts files', async ({ startClient, server }) => {
  const outputDir = test.info().outputPath('output');
  const { client } = await startClient({ config: { outputDir, outputMaxSize: 100, maxResponseSize: 2000 } });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  await callForText(client, longResult);
  const text = await callForText(client, longResult);
  expect(fs.readdirSync(outputDir)).toEqual([path.basename(fullResponseFile(text))]);
});

test('should respect PLAYWRIGHT_MCP_MAX_RESPONSE_SIZE', async ({ startClient, server }) => {
  const { client } = await startClient({ env: { PLAYWRIGHT_MCP_MAX_RESPONSE_SIZE: '2000' } });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  expect(await callForText(client, longResult)).toContain('### Response truncated');
});

test('should respect maxResponseSize in the ini config file', async ({ startClient, server }) => {
  const { client } = await startClient({ config: `maxResponseSize = 2000` });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  expect(await callForText(client, longResult)).toContain('### Response truncated');
});
