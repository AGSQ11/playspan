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

import { test, expect } from './cli-fixtures';

// The command line has no MCP client, so there is nobody to ask. A gated command must not run.
async function writeRequireApproval(requireApproval: string[]) {
  await fs.promises.writeFile(test.info().outputPath('.playwright', 'cli.config.json'), JSON.stringify({ requireApproval }, null, 2));
}

test('gated command does not run from the command line', async ({ cli, server }) => {
  await writeRequireApproval(['browser_click']);
  server.setContent('/', `<title>Title</title><button onclick="this.textContent = 'Clicked'">Submit</button>`, 'text/html');
  await cli('open', server.PREFIX);

  const { output, exitCode } = await cli('click', 'e2');
  expect(output).toContain('Tool "browser_click" was not run. It requires approval from the user (--require-approval), and there is no MCP client that can show the request to the user. A tool that requires approval cannot run from the command line.');
  expect(exitCode).toBe(1);

  const { output: buttonText } = await cli('eval', `() => document.querySelector('button').textContent`);
  expect(buttonText).toContain('"Submit"');
});

test('gate on webmcp_* applies to webmcp-call', async ({ cli, server }) => {
  await writeRequireApproval(['webmcp_*']);
  await cli('open', server.HELLO_WORLD);

  const { output, exitCode } = await cli('webmcp-call', 'buy');
  expect(output).toContain('Tool "browser_webmcp_call" was not run. It requires approval from the user (--require-approval)');
  expect(exitCode).toBe(1);
});
