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

// Returns the snapshot of a response, from the response text or from the file that the response links to.
function snapshotOf(response: any): string {
  const parsed = parseResponse(response, test.info().outputPath());
  return parsed.snapshot ?? parsed.inlineSnapshot ?? '';
}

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
- Ref e3 was not in the current page snapshot. The action used ref e4 instead: the only element in the same frame with the same role and name (button "Submit"). Check in the snapshot that e4 is the element you meant before you continue.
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

test('should not recover a stale ref when the shown snapshot had two elements with the same role and name', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<ul><li>Alice <button>Delete</button></li><li>Bob <button>Delete</button></li></ul>`), 'text/html');

  const navigateResponse = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  // The second button belongs to Bob.
  const bobsButton = snapshotOf(navigateResponse).match(/Bob[^]*button "Delete" \[ref=(e\d+)\]/)![1];
  await client.callTool(render(`<ul><li>Alice <button>Delete</button></li></ul>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Delete button of Bob', target: bobsButton },
  })).toHaveTextResponse(`### Error
Error: Ref ${bobsButton} not found in the current page snapshot. Try capturing new snapshot.`);

  const response = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  expect(snapshotOf(response)).toContain(`button "Delete"`);
  expect(snapshotOf(response)).not.toContain(`Clicked the button`);
});

test('should not recover a stale ref to an element inside a new dialog', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<button>Delete account</button>`), 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- button "Delete account" [ref=e3]`),
  });
  // The page replaces its content with a confirmation step that has a button with the same name.
  await client.callTool(render(`<div role="dialog"><p>This cannot be undone.</p><button>Delete account</button></div>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Delete account button', target: 'e3' },
  })).toHaveTextResponse(`### Error
Error: Ref e3 not found in the current page snapshot. Try capturing new snapshot.`);

  const response = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  expect(snapshotOf(response)).toContain(`- dialog`);
  expect(snapshotOf(response)).not.toContain(`Clicked the button`);
});

test('should not recover a stale ref when a named ancestor is different', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<section aria-label="Bob"><button>Delete</button></section>`), 'text/html');

  const navigateResponse = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(snapshotOf(navigateResponse)).toContain(`- region "Bob"`);
  const bobsButton = snapshotOf(navigateResponse).match(/button "Delete" \[ref=(e\d+)\]/)![1];
  // The only section now belongs to another person.
  await client.callTool(render(`<section aria-label="Alice"><button>Delete</button></section>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Delete button of Bob', target: bobsButton },
  })).toHaveTextResponse(`### Error
Error: Ref ${bobsButton} not found in the current page snapshot. Try capturing new snapshot.`);

  const response = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  expect(snapshotOf(response)).toContain(`- region "Alice"`);
  expect(snapshotOf(response)).not.toContain(`Clicked the button`);
});

test('should not recover a stale ref when the text of its table row is different', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<table><tr><td>Bob</td><td><button>Delete</button></td></tr></table>`), 'text/html');

  const navigateResponse = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const bobsButton = snapshotOf(navigateResponse).match(/cell "Bob"[^]*button "Delete" \[ref=(e\d+)\]/)![1];
  // The only row now belongs to another person.
  await client.callTool(render(`<table><tr><td>Alice</td><td><button>Delete</button></td></tr></table>`));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Delete button of Bob', target: bobsButton },
  })).toHaveTextResponse(`### Error
Error: Ref ${bobsButton} not found in the current page snapshot. Try capturing new snapshot.`);

  const response = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  expect(snapshotOf(response)).toContain(`- cell "Alice"`);
  expect(snapshotOf(response)).not.toContain(`Clicked the button`);
});

test('should recover a stale ref when its table row was replaced by an identical row', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  const content = `<table><tr><td>Bob</td><td><button>Delete</button></td></tr></table>`;
  server.setContent('/', formPage(content), 'text/html');

  const navigateResponse = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const bobsButton = snapshotOf(navigateResponse).match(/cell "Bob"[^]*button "Delete" \[ref=(e\d+)\]/)![1];
  await client.callTool(render(content));

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Delete button of Bob', target: bobsButton },
  })).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Delete' }).click();`,
    snapshot: expect.stringContaining(`Clicked the button of render 2`),
  });
});

test('should not recover a stale ref after a snapshot of a part of the page', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<section aria-label="Bob"><button>Delete</button></section>`) + `<button>Delete</button>`, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  // This snapshot shows one "Delete" button, and the page has two.
  const partResponse = await client.callTool({ name: 'browser_snapshot', arguments: { target: '#form' } });
  const bobsButton = snapshotOf(partResponse).match(/button "Delete" \[ref=(e\d+)\]/)![1];
  expect(snapshotOf(partResponse).match(/button "Delete"/g)).toHaveLength(1);
  await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: `() => document.getElementById('form').remove()` },
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Delete button of Bob', target: bobsButton },
  })).toHaveTextResponse(`### Error
Error: Ref ${bobsButton} not found in the current page snapshot. Try capturing new snapshot.`);
});

test('should recover a stale ref after the page navigated two times', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--recover-stale-refs'] });
  server.setContent('/', formPage(`<button>Submit</button>`), 'text/html');
  server.setContent('/first', `<title>First</title><button>Next</button>`, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX + '/first' } });
  const navigateResponse = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  // The main frame has a frame prefix in its refs after it navigated away from a document.
  const staleRef = snapshotOf(navigateResponse).match(/button "Submit" \[ref=(f\d+e\d+)\]/)![1];
  await client.callTool(render(`<button>Submit</button>`));

  const response = await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Submit button', target: staleRef },
  });
  expect(response).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Submit' }).click();`,
    snapshot: expect.stringContaining(`Clicked the button of render 2`),
  });
  expect(parseResponse(response).text).toMatch(new RegExp(`- Ref ${staleRef} was not in the current page snapshot\\. The action used ref f\\d+e\\d+ instead`));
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
  expect(parseResponse(response).text).toContain(`- Ref f1e3 was not in the current page snapshot. The action used ref f1e4 instead: the only element in the same frame with the same role and name (button "Submit").`);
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
    error: expect.stringMatching(/Timeout 500ms exceeded[^]*- Ref e3 was not in the current page snapshot\. The action used ref e4 instead/),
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
