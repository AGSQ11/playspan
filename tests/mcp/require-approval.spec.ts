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
import { spawnSync } from 'child_process';

import { test, expect, mcpServerPath, parseResponse } from './fixtures';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { ElicitRequest } from '@modelcontextprotocol/sdk/types.js';
import type { TestServer } from '../config/testserver';

// The button changes its name when a click reaches it.
async function openPageWithButton(client: Client, server: TestServer) {
  server.setContent('/', `<title>Title</title><button onclick="this.textContent = 'Clicked'">Submit</button>`, 'text/html');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
}

test('gated tool runs after the user accepts', async ({ startClient, server }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_click'],
    elicitation: params => {
      requests.push(params);
      return { action: 'accept' };
    },
  });
  await openPageWithButton(client, server);

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  })).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Submit' }).click();`,
    snapshot: expect.stringContaining(`button "Clicked"`),
  });
  expect(requests).toEqual([expect.objectContaining({
    mode: 'form',
    message: `Approve the tool call "browser_click"?

Tool: browser_click
Arguments: {
  "element": "Submit",
  "target": "e2"
}
Page URL: ${server.PREFIX}/`,
    requestedSchema: { type: 'object', properties: {} },
  })]);
});

test('gated tool does not run when the user declines', async ({ startClient, server }) => {
  const { client } = await startClient({
    args: ['--require-approval=browser_click'],
    elicitation: () => ({ action: 'decline' }),
  });
  await openPageWithButton(client, server);

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  })).toHaveResponse({
    error: 'Tool "browser_click" was not run. It requires approval from the user (--require-approval), and the user declined the request.',
    isError: true,
  });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`button "Submit"`),
  });
});

test('gated tool does not run when the user dismisses the request', async ({ startClient, server }) => {
  const { client } = await startClient({
    args: ['--require-approval=browser_click'],
    elicitation: () => ({ action: 'cancel' }),
  });
  await openPageWithButton(client, server);

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  })).toHaveResponse({
    error: 'Tool "browser_click" was not run. It requires approval from the user (--require-approval), and the user dismissed the request without a decision.',
    isError: true,
  });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`button "Submit"`),
  });
});

test('gated tool does not run when the client does not support elicitation', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--require-approval=browser_click'] });
  await openPageWithButton(client, server);

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  })).toHaveResponse({
    error: 'Tool "browser_click" was not run. It requires approval from the user (--require-approval), and this MCP client does not support elicitation, so the request cannot be sent. Tell the user about it.',
    isError: true,
  });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`button "Submit"`),
  });
});

test('gated tool does not run when the user does not answer in time', async ({ startClient, server }) => {
  const { client } = await startClient({
    args: ['--require-approval=browser_click'],
    elicitation: () => new Promise(() => {}),
    env: { PLAYWRIGHT_MCP_ELICITATION_TIMEOUT_MS: '500' },
  });
  await openPageWithButton(client, server);

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  })).toHaveResponse({
    error: 'Tool "browser_click" was not run. It requires approval from the user (--require-approval), and the user gave no decision within 500 milliseconds.',
    isError: true,
  });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`button "Submit"`),
  });
});

test('gated tool does not run when the client answers with an error', async ({ startClient, server }) => {
  const { client } = await startClient({
    args: ['--require-approval=browser_click'],
    elicitation: () => {
      throw new Error('The form is broken');
    },
  });
  await openPageWithButton(client, server);

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  })).toHaveResponse({
    error: expect.stringMatching(/^Tool "browser_click" was not run\. It requires approval from the user \(--require-approval\), and the request failed: .*The form is broken/),
    isError: true,
  });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`button "Submit"`),
  });
});

test('approval request shows secrets by name', async ({ startClient, server }) => {
  const secretsFile = test.info().outputPath('secrets.env');
  await fs.promises.writeFile(secretsFile, 'X-PASSWORD=password123');
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_type', '--secrets', secretsFile],
    elicitation: params => {
      requests.push(params);
      return { action: 'accept' };
    },
  });
  server.setContent('/', `<input type="password">`, 'text/html');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  await client.callTool({
    name: 'browser_type',
    arguments: { element: 'Password', target: 'e2', text: 'password123' },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0].message).toContain(`"text": "<secret>X-PASSWORD</secret>"`);
  expect(requests[0].message).not.toContain('password123');
});

test('approval request hides the redacted URL parameters', async ({ startClient, server }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_click', '--redact-url-params=access_token'],
    elicitation: params => {
      requests.push(params);
      return { action: 'accept' };
    },
  });
  server.setContent('/callback', `<button>Submit</button>`, 'text/html');
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX + '/callback?access_token=abc123' },
  });

  await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0].message).toContain(`Page URL: ${server.PREFIX}/callback?access_token=<redacted>`);
  expect(requests[0].message).not.toContain('abc123');
});

test('tool that is not in the list runs without a request', async ({ startClient, server }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_type'],
    elicitation: params => {
      requests.push(params);
      return { action: 'decline' };
    },
  });
  await openPageWithButton(client, server);

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`button "Clicked"`),
  });
  expect(requests).toEqual([]);
});

test('name with a star gates all tools with the prefix', async ({ startClient, server }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_navigate*'],
    elicitation: params => {
      requests.push(params);
      return { action: 'decline' };
    },
  });

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.HELLO_WORLD },
  })).toHaveResponse({
    error: expect.stringContaining('Tool "browser_navigate" was not run.'),
    isError: true,
  });
  expect(await client.callTool({
    name: 'browser_navigate_back',
  })).toHaveResponse({
    error: expect.stringContaining('Tool "browser_navigate_back" was not run.'),
    isError: true,
  });
  expect(requests.map(request => request.message.split('\n')[0])).toEqual([
    'Approve the tool call "browser_navigate"?',
    'Approve the tool call "browser_navigate_back"?',
  ]);
  expect(requests[0].message).toContain('Page URL: no open page');
});

test('gate does not ask for a call with invalid arguments', async ({ startClient }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_navigate'],
    elicitation: params => {
      requests.push(params);
      return { action: 'accept' };
    },
  });

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: {},
  })).toHaveResponse({
    error: expect.stringContaining('Invalid arguments for tool "browser_navigate"'),
    isError: true,
  });
  expect(requests).toEqual([]);
});

test('browser_ask_human is not gated', async ({ startClient }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_*'],
    elicitation: params => {
      requests.push(params);
      return { action: 'accept', content: { answer: 'Yes' } };
    },
  });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Continue?' },
  })).toHaveResponse({
    result: 'The user answered: Yes',
  });
  expect(requests.map(request => request.message)).toEqual(['Continue?']);
});

test('server does not start when a name matches no tool', async () => {
  const result = spawnSync('node', [...mcpServerPath, '--require-approval=browser_click,browser_clik'], { encoding: 'utf-8', input: '' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('--require-approval: "browser_clik" does not match any tool.');
});

test('require-approval is read from the environment', async ({ startClient }) => {
  const { client } = await startClient({
    args: ['--caps=config'],
    env: { PLAYWRIGHT_MCP_REQUIRE_APPROVAL: 'browser_click,browser_cookie_*' },
  });

  const config = JSON.parse(parseResponse(await client.callTool({ name: 'browser_get_config' })).result);
  expect(config.requireApproval).toEqual(['browser_click', 'browser_cookie_*']);
});
