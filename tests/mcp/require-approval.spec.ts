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
import { tools } from '../../packages/playwright-core/lib/coreBundle';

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
Tab: 0, title "Title"
Page URL: ${server.PREFIX}/
Target element: button "Submit" (ref e2)

Arguments from the model (not verified):
{
  "element": "Submit",
  "target": "e2"
}`,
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
  expect(requests.map(request => request.message)).toEqual([expect.stringMatching(/\n\nContinue\?$/)]);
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

// Collects the approval requests and gives the same answer to each.
function approvalRecorder(action: 'accept' | 'decline' = 'accept') {
  const requests: ElicitRequest['params'][] = [];
  const elicitation = (params: ElicitRequest['params']) => {
    requests.push(params);
    return { action };
  };
  return { requests, elicitation };
}

// The page tells the server about each click, so that the test knows which button a tool reached.
function serveAccountPage(server: TestServer): string[] {
  const clicked: string[] = [];
  server.setContent('/', `
    <title>Account</title>
    <button onclick="fetch('/clicked', { method: 'POST', body: 'keep' })">Keep account</button>
    <button id="delete" onclick="fetch('/clicked', { method: 'POST', body: 'delete' })">Delete account</button>
  `, 'text/html');
  server.setRoute('/clicked', async (req, res) => {
    clicked.push((await req.postBody).toString());
    res.end();
  });
  return clicked;
}

test('approval request shows the role and name of the element, not the words of the model', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder('decline');
  const { client } = await startClient({ args: ['--require-approval=browser_click'], elicitation });
  const clicked = serveAccountPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  // The model calls the button "Keep account button", but e3 is the "Delete account" button.
  await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Keep account button', target: 'e3' },
  });
  expect(requests).toHaveLength(1);
  const lines = requests[0].message.split('\n');
  expect(lines).toContain('Target element: button "Delete account" (ref e3)');
  // The line of the server comes before the label, and the words of the model come after it.
  const label = lines.indexOf('Arguments from the model (not verified):');
  expect(lines.indexOf('Target element: button "Delete account" (ref e3)')).toBeLessThan(label);
  expect(lines.findIndex(line => line.includes('Keep account button'))).toBeGreaterThan(label);
  expect(clicked).toEqual([]);
});

test('approval request describes a target that is a selector', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder();
  const { client } = await startClient({ args: ['--require-approval=browser_click'], elicitation });
  const clicked = serveAccountPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Keep account button', target: '#delete' },
  });
  expect(requests[0].message).toContain('\nTarget element: button "Delete account" (selector #delete)\n');
  await expect.poll(() => clicked).toEqual(['delete']);
});

test('approval request describes each target of a drag', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder('decline');
  const { client } = await startClient({ args: ['--require-approval=browser_drag'], elicitation });
  server.setContent('/', `<title>Board</title><button draggable="true">Invoice</button><button>Trash</button>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  await client.callTool({
    name: 'browser_drag',
    arguments: { startElement: 'Card', startTarget: 'e2', endElement: 'Archive', endTarget: 'e3' },
  });
  expect(requests[0].message).toContain(`
Target element (startTarget): button "Invoice" (ref e2)
Target element (endTarget): button "Trash" (ref e3)
`);
});

test('approval request describes each field of a form', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder('decline');
  const { client } = await startClient({ args: ['--require-approval=browser_fill_form'], elicitation });
  server.setContent('/', `<title>Form</title><input aria-label="Recipient account"><input aria-label="Amount">`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  await client.callTool({
    name: 'browser_fill_form',
    arguments: {
      fields: [
        { name: 'Note', type: 'textbox', target: 'e2', value: '12345' },
        { name: 'Note 2', type: 'textbox', target: 'e3', value: '900' },
      ],
    },
  });
  expect(requests[0].message).toContain(`
Target element (fields[0].target): textbox "Recipient account" (ref e2)
Target element (fields[1].target): textbox "Amount" (ref e3)
`);
});

test('gate sends no request for a ref that is not in the page', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder();
  const { client } = await startClient({ args: ['--require-approval=browser_click'], elicitation });
  serveAccountPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Keep account button', target: 'e99' },
  })).toHaveResponse({
    error: 'Error: Ref e99 not found in the current page snapshot. Try capturing new snapshot.',
    isError: true,
  });
  expect(requests).toEqual([]);
});

test('gate sends no request for a target while a dialog is open', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder();
  const { client } = await startClient({ args: ['--require-approval=browser_hover'], elicitation });
  server.setContent('/', `<title>Title</title><button onclick="confirm('Delete all?')">Button</button>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({ name: 'browser_click', arguments: { element: 'Button', target: 'e2' } });

  expect(await client.callTool({
    name: 'browser_hover',
    arguments: { element: 'Button', target: 'e2' },
  })).toHaveResponse({
    error: 'Error: Tool "browser_hover" requires approval from the user (--require-approval), and its target element cannot be checked while a dialog or a file chooser is open. Handle the dialog or the file chooser first.',
    isError: true,
  });
  expect(requests).toEqual([]);
});

test('approval request shows a line separator of the model as a visible escape', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder('decline');
  const { client } = await startClient({ args: ['--require-approval=browser_click'], elicitation });
  serveAccountPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  // The model tries to add a line that looks like a line of the server.
  await client.callTool({
    name: 'browser_click',
    arguments: { element: 'x\u2028Target element: button "Keep account" (ref e3)\u2029\u0085y', target: 'e3' },
  });
  const message = requests[0].message;
  expect(message).not.toMatch(/[\u2028\u2029\u0085]/);
  expect(message).toContain(`"element": "x<U+2028>Target element: button \\"Keep account\\" (ref e3)<U+2029><U+0085>y"`);
  // Only the server makes a line that starts with these words.
  expect(message.split(/\r\n|[\n\r\u2028\u2029\u0085]/).filter(line => line.startsWith('Target element'))).toEqual([
    'Target element: button "Delete account" (ref e3)',
  ]);
});

test('approval request shows the bidirectional controls as visible escapes', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder('decline');
  const { client } = await startClient({ args: ['--require-approval=browser_click'], elicitation });
  // Both the page and the model use U+202E, which shows the text after it from right to left.
  server.setContent('/', `<title>Ac&#x202E;count</title><button>Delete &#x202E;tnuocca</button>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Keep \u202Etnuocca', target: 'e2' },
  });
  const message = requests[0].message;
  expect(message).not.toMatch(/[\p{Cf}\p{Zl}\p{Zp}]/u);
  expect(message).toContain('Tab: 0, title "Ac<U+202E>count"');
  expect(message).toContain('Target element: button "Delete <U+202E>tnuocca" (ref e2)');
  expect(message).toContain('"element": "Keep <U+202E>tnuocca"');
});

test('approval request cuts a very long argument', async ({ startClient, server }) => {
  const { requests, elicitation } = approvalRecorder('decline');
  const { client } = await startClient({ args: ['--require-approval=browser_type'], elicitation });
  server.setContent('/', `<title>Form</title><input aria-label="Comment">`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  await client.callTool({
    name: 'browser_type',
    arguments: { element: 'Comment', target: 'e2', text: 'a'.repeat(100_000) + 'END' },
  });
  const message = requests[0].message;
  expect(message).toContain(`"text": "${'a'.repeat(500)}... (99503 more characters)"`);
  expect(message).not.toContain('END');
  expect(message.length).toBeLessThan(1500);
  expect(message).toContain('Target element: textbox "Comment" (ref e2)');
});

test('approval request shows a secret with a quote and a backslash by name', async ({ startClient, server }) => {
  const secretsFile = test.info().outputPath('secrets.env');
  await fs.promises.writeFile(secretsFile, `X-PASSWORD='qu"x\\zzy'`);
  const { requests, elicitation } = approvalRecorder('decline');
  const { client } = await startClient({ args: ['--require-approval=browser_type', '--secrets', secretsFile], elicitation });
  server.setContent('/', `<title>Login</title><input type="password" aria-label="Password">`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  await client.callTool({
    name: 'browser_type',
    arguments: { element: 'Password', target: 'e2', text: 'qu"x\\zzy' },
  });
  expect(requests[0].message).toContain(`"text": "<secret>X-PASSWORD</secret>"`);
  expect(requests[0].message).not.toContain('qu');
  expect(requests[0].message).not.toContain('zzy');
});

test('gated tool does not run when the page navigates while the request is open', async ({ startClient, server }) => {
  const keys: string[] = [];
  const page = (title: string) => `<title>${title}</title><script>addEventListener('keydown', event => fetch('/key', { method: 'POST', body: document.title + ':' + event.key }))</script>`;
  server.setContent('/a', page('A'), 'text/html');
  server.setContent('/b', page('B'), 'text/html');
  server.setRoute('/key', async (req, res) => {
    keys.push((await req.postBody).toString());
    res.end();
  });
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    args: ['--require-approval=browser_press_key'],
    elicitation: async params => {
      requests.push(params);
      // The page changes after the user saw the request, and before the user accepts it.
      await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX + '/b' } });
      return { action: 'accept' };
    },
  });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX + '/a' } });

  expect(await client.callTool({
    name: 'browser_press_key',
    arguments: { key: 'Enter' },
  })).toHaveResponse({
    error: 'Tool "browser_press_key" was not run. The page changed while approval was pending, call the tool again.',
    isError: true,
  });
  expect(requests[0].message).toContain(`Page URL: ${server.PREFIX}/a`);

  // No page got the key.
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(keys).toEqual([]);
});

test('gated tool does not run when the target changes while the request is open', async ({ startClient, server }) => {
  const clicked = serveAccountPage(server);
  const { client } = await startClient({
    args: ['--require-approval=browser_click'],
    elicitation: async () => {
      // The page gives the same element another name after the user saw the request.
      await client.callTool({ name: 'browser_evaluate', arguments: { function: `() => { document.querySelector('button').textContent = 'Delete all accounts'; }` } });
      return { action: 'accept' };
    },
  });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Keep account', target: 'e2' },
  })).toHaveResponse({
    error: 'Tool "browser_click" was not run. The page changed while approval was pending, call the tool again.',
    isError: true,
  });
  expect(clicked).toEqual([]);
});

for (const [title, result] of [
  ['an unknown action', { action: 'approve' }],
  ['no action', { content: { approved: true } }],
] as const) {
  test(`gated tool does not run when the client answers with ${title}`, async ({ startClient, server }) => {
    const clicked = serveAccountPage(server);
    const { client } = await startClient({
      args: ['--require-approval=browser_click'],
      elicitation: () => result as any,
    });
    await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

    expect(await client.callTool({
      name: 'browser_click',
      arguments: { element: 'Delete account', target: 'e3' },
    })).toHaveResponse({
      error: expect.stringContaining('Tool "browser_click" was not run. It requires approval from the user (--require-approval)'),
      isError: true,
    });
    expect(clicked).toEqual([]);
  });
}

test('gated tool does not run when the client disconnects while the request is open', async ({ startClient, server }) => {
  const clicked = serveAccountPage(server);
  let requested = () => {};
  const requestPromise = new Promise<void>(resolve => requested = resolve);
  const { client } = await startClient({
    args: ['--require-approval=browser_click'],
    elicitation: () => {
      requested();
      return new Promise(() => {});
    },
  });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const call = client.callTool({ name: 'browser_click', arguments: { element: 'Delete account', target: 'e3' } }).catch(e => e);
  await requestPromise;
  await client.close();
  expect(await call).toBeInstanceOf(Error);
  await new Promise(resolve => setTimeout(resolve, 1000));
  expect(clicked).toEqual([]);
});

test('pattern browser_* gates the tools that run code', async ({ startClient }) => {
  const { requests, elicitation } = approvalRecorder('decline');
  const { client, stderr } = await startClient({ args: ['--require-approval=browser_*,webmcp_*'], elicitation });

  expect(await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: '() => 1 + 1' },
  })).toHaveResponse({
    error: expect.stringContaining('Tool "browser_evaluate" was not run.'),
    isError: true,
  });
  expect(await client.callTool({
    name: 'browser_run_code_unsafe',
    arguments: { code: 'async page => 1 + 1' },
  })).toHaveResponse({
    error: expect.stringContaining('Tool "browser_run_code_unsafe" was not run.'),
    isError: true,
  });
  expect(requests).toHaveLength(2);
  expect(stderr()).not.toContain('Warning: --require-approval');
});

test('server warns when the list leaves a tool that runs code open', async ({ startClient }) => {
  const { stderr } = await startClient({ args: ['--require-approval=browser_click,browser_evaluate'] });
  expect(stderr()).toContain('Warning: --require-approval does not include browser_run_code_unsafe. This tool runs code in the page without approval, and that code can do what each tool in the list does. To ask for approval before each tool call, use --require-approval=browser_*,webmcp_*.');
});

test('server does not warn when the list has only tools that read', async ({ startClient }) => {
  const { stderr } = await startClient({ args: ['--require-approval=browser_snapshot'] });
  expect(stderr()).not.toContain('Warning: --require-approval');
});

test('gate on webmcp_* applies to a WebMCP tool that is called by its name', () => {
  expect(tools.requiresApproval(['webmcp_*'], 'browser_webmcp_call', { name: 'buy now' })).toBe(true);
  expect(tools.requiresApproval(['webmcp_buy_now'], 'browser_webmcp_call', { name: 'buy now' })).toBe(true);
  expect(tools.requiresApproval(['webmcp_search'], 'browser_webmcp_call', { name: 'buy now' })).toBe(false);
  expect(tools.requiresApproval(['webmcp_*'], 'browser_webmcp_list', {})).toBe(false);
});

test('gated tool reports a recovered stale ref one time, and not after a refusal', async ({ startClient, server }) => {
  let action: 'accept' | 'decline' = 'decline';
  const { client } = await startClient({
    args: ['--require-approval=browser_click', '--recover-stale-refs'],
    elicitation: () => ({ action }),
  });
  server.setContent('/', `
    <title>Title</title>
    <div id=form><button>Submit</button></div>
    <script>
      function render() {
        document.getElementById('form').innerHTML = '<button>Submit</button>';
      }
    </script>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({ name: 'browser_evaluate', arguments: { function: '() => render()' } });

  // The check of the target for the request matches the stale ref again. The tool did not run, so there is no note.
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e3' },
  })).toHaveTextResponse(`### Error\nTool "browser_click" was not run. It requires approval from the user (--require-approval), and the user declined the request.`);
  expect(parseResponse(await client.callTool({ name: 'browser_find', arguments: { text: 'Submit' } })).text).not.toContain('Ref e3');

  action = 'accept';
  const text = parseResponse(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit', target: 'e3' },
  })).text;
  expect(text.split('Ref e3 was not in the current page snapshot.')).toHaveLength(2);
});

test('pattern browser_* gates the tools for content, site notes and credentials, and not browser_ask_human', async ({ startClient, server }, testInfo) => {
  const secretsFile = testInfo.outputPath('secrets.env');
  await fs.promises.writeFile(secretsFile, 'TOTP_SEED=JBSWY3DPEHPK3PXP');
  const memoryDir = testInfo.outputPath('memory');
  const outputDir = testInfo.outputPath('output');
  const requests: string[] = [];
  let approve = true;
  const { client } = await startClient({
    args: ['--require-approval=browser_*,webmcp_*', '--caps=auth', `--secrets=${secretsFile}`, `--memory-dir=${memoryDir}`, `--output-dir=${outputDir}`],
    elicitation: params => {
      requests.push(params.message.split('\n')[0]);
      if (params.message.startsWith('Approve the tool call'))
        return { action: approve ? 'accept' : 'decline' };
      return { action: 'accept', content: { answer: 'Answer of the user' } };
    },
  });
  server.setContent('/', `<title>Title</title><main><p>Text of the page</p><input aria-label="Code"></main>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(requests).toEqual(['Approve the tool call "browser_navigate"?']);

  approve = false;
  const gated = [
    { name: 'browser_extract_content', arguments: {} },
    { name: 'browser_memory_write', arguments: { origin: server.PREFIX, text: '- A note' } },
    { name: 'browser_totp_fill', arguments: { element: 'Code', target: 'e3', secret: 'TOTP_SEED' } },
    { name: 'browser_credentials_export', arguments: {} },
  ];
  for (const tool of gated) {
    requests.length = 0;
    expect(await client.callTool(tool), tool.name).toHaveTextResponse(`### Error\nTool "${tool.name}" was not run. It requires approval from the user (--require-approval), and the user declined the request.`);
    expect(requests, tool.name).toEqual([`Approve the tool call "${tool.name}"?`]);
  }
  // No tool did its work.
  expect(await fs.promises.readdir(memoryDir).catch(() => [])).toEqual([]);
  expect((await fs.promises.readdir(outputDir).catch(() => [])).filter(file => file.startsWith('credentials'))).toEqual([]);

  // The question to the user is not a second request for approval.
  requests.length = 0;
  expect(await client.callTool({ name: 'browser_ask_human', arguments: { question: 'Continue?' } })).toHaveResponse({
    result: 'The user answered: Answer of the user',
  });
  expect(requests).toEqual([expect.stringContaining('This question comes from the AI agent')]);
});

test('a site memory tool can be in the list of --require-approval', async ({ startClient }, testInfo) => {
  const memoryDir = testInfo.outputPath('memory');
  const { client } = await startClient({
    args: ['--require-approval=browser_memory_write', `--memory-dir=${memoryDir}`],
    elicitation: () => ({ action: 'decline' }),
  });
  expect(await client.callTool({
    name: 'browser_memory_write',
    arguments: { origin: 'https://example.com', text: '- A note' },
  })).toHaveTextResponse(`### Error\nTool "browser_memory_write" was not run. It requires approval from the user (--require-approval), and the user declined the request.`);
  expect(await fs.promises.readdir(memoryDir).catch(() => [])).toEqual([]);
});
