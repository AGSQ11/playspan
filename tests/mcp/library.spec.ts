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
import child_process from 'child_process';
import fs from 'fs/promises';
import { test, expect } from './fixtures';

test('library can be used from CommonJS', { annotation: { type: 'issue', description: 'https://github.com/microsoft/playwright-mcp/issues/456' } }, async ({}, testInfo) => {
  const file = testInfo.outputPath('main.cjs');
  await fs.writeFile(file, `
    import('playwright-core/lib/coreBundle')
      .then(({ tools }) => tools.createConnection())
      .then(() => console.log('OK'));
 `);
  expect(child_process.execSync(`node ${file}`, { encoding: 'utf-8' })).toContain('OK');
});

test('createConnection runs the startup checks of the options', async () => {
  const { tools } = await import('../../packages/playwright-core/lib/coreBundle');
  await expect(tools.createConnection({ saveTrace: true, capabilities: ['auth'] })).rejects.toThrow('--save-trace is not supported with the "auth" capability');
  await expect(tools.createConnection({ saveTrace: true, sharedBrowserContext: true })).rejects.toThrow('--save-trace is not supported with --shared-browser-context.');
  await expect(tools.createConnection({ memoryDir: process.cwd() })).rejects.toThrow('--memory-dir cannot be the workspace root or a parent directory of it');
  await expect(tools.createConnection({ cursorDuration: 'fast' as any })).rejects.toThrow('cursorDuration must be a number of milliseconds');
  if (process.platform !== 'win32')
    await expect(tools.createConnection({ outputDir: '/' })).rejects.toThrow('--output-dir cannot point to a system directory');
});
