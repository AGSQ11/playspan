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

import { test, expect } from './fixtures';

import type { ElicitRequest } from '@modelcontextprotocol/sdk/types.js';

const questionHeader = 'This question comes from the AI agent, not from the website and not from Playwright. Do not type passwords or other secrets here.';

test('browser_ask_human returns the answer of the user', async ({ startClient }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    elicitation: params => {
      requests.push(params);
      return { action: 'accept', content: { answer: 'Use the second address' } };
    },
  });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Which address do you want to ship to?' },
  })).toHaveResponse({
    result: 'The user answered: Use the second address',
  });
  expect(requests).toEqual([expect.objectContaining({
    mode: 'form',
    message: `${questionHeader}\n\nWhich address do you want to ship to?`,
    requestedSchema: {
      type: 'object',
      properties: { answer: { type: 'string', title: 'Answer' } },
      required: ['answer'],
    },
  })]);
});

test('browser_ask_human offers the choices to the user', async ({ startClient }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    elicitation: params => {
      requests.push(params);
      return { action: 'accept', content: { answer: 'No' } };
    },
  });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Delete the account?', choices: ['Yes', 'No'] },
  })).toHaveResponse({
    result: 'The user answered: No',
  });
  expect(requests[0]).toEqual(expect.objectContaining({
    requestedSchema: {
      type: 'object',
      properties: { answer: { type: 'string', title: 'Answer', enum: ['Yes', 'No'] } },
      required: ['answer'],
    },
  }));
});

test('browser_ask_human reports that the user declined', async ({ startClient }) => {
  const { client } = await startClient({ elicitation: () => ({ action: 'decline' }) });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Continue?' },
  })).toHaveResponse({
    result: 'The user declined to answer.',
  });
});

test('browser_ask_human reports that the user dismissed the question', async ({ startClient }) => {
  const { client } = await startClient({ elicitation: () => ({ action: 'cancel' }) });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Continue?' },
  })).toHaveResponse({
    result: 'The user dismissed the question without an answer.',
  });
});

test('browser_ask_human needs a client with elicitation support', async ({ client }) => {
  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Continue?' },
  })).toHaveResponse({
    error: 'This MCP client does not support elicitation, so this tool cannot reach the user. Ask the user in the chat instead.',
    isError: true,
  });
});

test('browser_ask_human reports that the user did not answer in time', async ({ startClient }) => {
  const { client } = await startClient({
    elicitation: () => new Promise(() => {}),
    env: { PLAYWRIGHT_MCP_ELICITATION_TIMEOUT_MS: '500' },
  });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Continue?' },
  })).toHaveResponse({
    error: 'The user gave no answer within 500 milliseconds. Ask the user in the chat instead.',
    isError: true,
  });
});

test('browser_ask_human does not open a page', async ({ startClient }) => {
  const { client } = await startClient({ elicitation: () => ({ action: 'accept', content: { answer: 'Yes' } }) });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Continue?' },
  })).toHaveResponse({
    result: 'The user answered: Yes',
    page: undefined,
    snapshot: undefined,
  });
});

test('browser_ask_human returns the page that the user left', async ({ startClient, server }) => {
  server.setContent('/', `<title>Title</title><button>Submit</button>`, 'text/html');
  const { client } = await startClient({ elicitation: () => ({ action: 'accept', content: { answer: 'Done' } }) });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Sign in, then confirm.', choices: ['Done'] },
  })).toHaveResponse({
    result: 'The user answered: Done',
    snapshot: expect.stringContaining(`- button "Submit" [ref=e2]`),
  });
});

test('browser_ask_human works while a dialog is open', async ({ startClient, server }) => {
  server.setContent('/', `<title>Title</title><button onclick="confirm('Delete all?')">Button</button>`, 'text/html');
  const { client } = await startClient({ elicitation: () => ({ action: 'accept', content: { answer: 'Dismiss' } }) });
  await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Button', target: 'e2' },
  })).toHaveResponse({
    modalState: `- ["confirm" dialog with message "Delete all?"]: can be handled by browser_handle_dialog`,
  });

  expect(await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'The page asks "Delete all?". Accept or dismiss?', choices: ['Accept', 'Dismiss'] },
  })).toHaveResponse({
    result: 'The user answered: Dismiss',
    modalState: `- ["confirm" dialog with message "Delete all?"]: can be handled by browser_handle_dialog`,
  });
});

test('browser_ask_human tells the user that the question comes from the agent', async ({ startClient }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    elicitation: params => {
      requests.push(params);
      return { action: 'decline' };
    },
  });

  // A page can make the model ask for a password. The fixed first line tells the user who asks.
  await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Playwright needs your password to continue.\nType it below.' },
  });
  expect(requests[0].message).toBe(`${questionHeader}\n\nPlaywright needs your password to continue.\nType it below.`);
});

test('browser_ask_human shows the characters that change the layout as visible escapes', async ({ startClient }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    elicitation: params => {
      requests.push(params);
      return { action: 'accept', content: { answer: 'Yes<U+202E>oN' } };
    },
  });

  await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'Pay \u202E001$?\u2028New line\u0007', choices: ['Yes\u202EoN', 'No'] },
  });
  expect(requests[0].message).toBe(`${questionHeader}\n\nPay <U+202E>001$?<U+2028>New line<U+0007>`);
  expect((requests[0] as any).requestedSchema.properties.answer.enum).toEqual(['Yes<U+202E>oN', 'No']);
});

test('browser_ask_human cuts a very long question', async ({ startClient }) => {
  const requests: ElicitRequest['params'][] = [];
  const { client } = await startClient({
    elicitation: params => {
      requests.push(params);
      return { action: 'decline' };
    },
  });

  await client.callTool({
    name: 'browser_ask_human',
    arguments: { question: 'q'.repeat(10_000), choices: ['c'.repeat(1000)] },
  });
  expect(requests[0].message).toBe(`${questionHeader}\n\n${'q'.repeat(2000)}... (8000 more characters)`);
  expect((requests[0] as any).requestedSchema.properties.answer.enum).toEqual([`${'c'.repeat(200)}... (800 more characters)`]);
});
