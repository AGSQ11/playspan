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

import { test, expect, parseResponse } from './fixtures';
import { tools } from '../../packages/playwright-core/lib/coreBundle';

const { resolveCLIConfigForMCP } = tools;

// render(html) replaces the content of the form with new elements. Each new button says which render made it.
const formPage = (content: string) => `
  <title>Form</title>
  <div id=form></div>
  <div id=log></div>
  <script>
    let generation = 0;
    function render(html) {
      const form = document.getElementById('form');
      form.innerHTML = html;
      const madeBy = ++generation;
      for (const button of form.querySelectorAll('button'))
        button.addEventListener('click', () => document.getElementById('log').textContent = 'Clicked the button of render ' + madeBy);
    }
    render(${JSON.stringify(content)});
  </script>
`;

const render = (content: string) => ({
  name: 'browser_evaluate',
  arguments: { function: `() => render(${JSON.stringify(content)})` },
});

test('should recover a stale ref when the element was replaced by an identical element', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- button "Submit" [ref=e3]`),
  });
  await client.callTool(render(`<button>Submit</button>`));

  const response = await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'e3' },
  });
  expect(response).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Submit' }).click();`,
    snapshot: expect.stringContaining(`Clicked the button of render 2`),
  });
  expect(parseResponse(response).text).toContain(`### Recovered refs
- Ref e3 was not in the current page snapshot. The element was matched again by role and name (button "Submit") and is now ref e4.
`);
});

test('should not recover a stale ref when two elements have the same role and name', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool(render(`<button>Submit</button><button>Submit</button>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'e3' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should not recover a stale ref when one of two matching elements cannot be clicked', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  // An element that does not receive pointer events has no ref in the snapshot.
  await client.callTool(render(`<button>Submit</button><button style="pointer-events: none">Submit</button>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'e3' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should not recover a stale ref when the element was removed', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool(render(`<button>Cancel</button>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'e3' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should not recover a stale ref without the flag', async ({ client, server }) => {
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool(render(`<button>Submit</button>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'e3' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should not recover a stale ref of an element without an accessible name', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<input type=text>`), 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- textbox [ref=e3]`),
  });
  await client.callTool(render(`<input type=text>`));

  expect(await client.callTool({
    name: 'browser_type',
    arguments: { element: 'Text field', target: 'e3', text: 'Hello' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should not recover a stale ref of an element with a generic role', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  const content = `<div aria-label="Panel" style="width: 100px; height: 100px;"><button>Submit</button></div>`;
  server.setContent('/', formPage(content), 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- generic "Panel" [ref=e3]`),
  });
  await client.callTool(render(content));

  expect(await client.callTool({
    name: 'browser_hover',
    arguments: { element: 'Panel', target: 'e3' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should recover a stale ref only inside its frame', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/frame', formPage(`<button>Submit</button>`), 'text/html');
  server.setContent('/', `<button>Submit</button><iframe src="/frame"></iframe>`, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- button "Submit" [ref=f1e3]`),
  });
  await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: `() => window.frames[0].render('<button>Submit</button>')` },
  });

  const response = await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'f1e3' },
  });
  expect(response).toHaveResponse({
    code: `await page.locator('iframe').contentFrame().getByRole('button', { name: 'Submit' }).click();`,
    snapshot: expect.stringContaining(`Clicked the button of render 2`),
  });
  expect(parseResponse(response).text).toContain(`- Ref f1e3 was not in the current page snapshot. The element was matched again by role and name (button "Submit") and is now ref f1e4.`);
});

test('should not recover a stale ref on a page with another URL', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');
  server.setContent('/other', formPage(`<button>Submit</button>`), 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: `() => { window.location.href = '/other'; }` },
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'e3' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should report a recovered ref when the action fails', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs', '--timeout-action=500'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool(render(`<button disabled>Submit</button>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: 'e3' },
  })).toHaveResponse({
    error: expect.stringMatching(/Timeout 500ms exceeded[^]*- Ref e3 was not in the current page snapshot\. The element was matched again by role and name \(button "Submit"\) and is now ref e4\./),
    isError: true,
  });
});

test('should not report a recovered ref in the next response', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs', '--timeout-action=500'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool(render(`<button disabled>Submit</button>`));
  await client.callTool({ name: 'browser_click', arguments: { element: 'Submit button', target: 'e3' } });

  const response = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  expect(parseResponse(response).text).not.toContain(`Ref e3`);
});

test('stale ref recovery should be off by default', async () => {
  const config = await resolveCLIConfigForMCP({}, {});
  expect(config.recoverStaleRefs).toBeUndefined();
});

test('stale ref recovery should come from the cli option, the env variable and the ini file', async ({}, testInfo) => {
  expect((await resolveCLIConfigForMCP({ recoverStaleRefs: true }, {})).recoverStaleRefs).toBe(true);
  expect((await resolveCLIConfigForMCP({}, { PLAYWRIGHT_MCP_RECOVER_STALE_REFS: 'true' })).recoverStaleRefs).toBe(true);

  const configFile = testInfo.outputPath('config.ini');
  await fs.promises.writeFile(configFile, 'recoverStaleRefs = true\n');
  expect((await resolveCLIConfigForMCP({ config: configFile }, {})).recoverStaleRefs).toBe(true);
});
