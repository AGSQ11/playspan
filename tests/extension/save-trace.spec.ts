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

import fs from 'fs/promises';
import path from 'path';

import { test, expect } from './harness';

test('--save-trace saves the trace of the tabs that the client controls', async ({ connect, user }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const client = await connect('worker', {}, { args: ['--save-trace', `--output-dir=${outputDir}`] });
  await client.navigate('Alpha');
  await client.mcp.callTool({ name: 'browser_close' });

  const tracesDir = path.join(outputDir, 'traces');
  const traces = (await fs.readdir(tracesDir)).filter(file => file.endsWith('.trace'));
  expect(traces).toEqual([expect.stringMatching(/^trace-\d+\.trace$/)]);
  expect(client.stderr()).toContain(`Trace saved: ${path.join(tracesDir, traces[0])}`);
  expect(await fs.readFile(path.join(tracesDir, traces[0]), 'utf-8')).toContain(user.urlOf('Alpha'));
});
