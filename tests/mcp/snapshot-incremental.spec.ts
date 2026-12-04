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

import { test, expect, parseResponse } from './fixtures';

const legend = '# Incremental snapshot: only the changes since the previous snapshot of this page. Nodes that are not listed did not change, their refs still work.';

// A page with a list of 20 items and a button. The page runs the script when the Enter key is pressed.
// The Enter key does not move the focus, so only the script changes the page.
function listPage(script: string): string {
  return `
    <title>List</title>
    <ul>${Array.from({ length: 20 }, (_, i) => `<li>Item ${i}</li>`).join('')}</ul>
    <button>Action</button>
    <script>
      document.addEventListener('keydown', () => { ${script} });
    </script>
  `;
}

const pressEnter = { name: 'browser_press_key', arguments: { key: 'Enter' } };

test('should send the full snapshot as the first snapshot of a tab', async ({ startClient, server }) => {
  server.setContent('/', listPage(''), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });

  const response = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(response).toHaveResponse({
    snapshot: expect.stringContaining(`- listitem [ref=e3]: Item 0`),
    inlineSnapshot: undefined,
  });
  expect(parseResponse(response, test.info().outputPath()).snapshot).toContain(`- listitem [ref=e22]: Item 19`);
});

test('should send only the added nodes and their ancestors', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    const item = document.createElement('li');
    item.textContent = 'New item';
    document.querySelector('ul').appendChild(item);
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(new RegExp(`^${escapeRegExp(legend)}
- generic.* \\[ref=e1\\]:
  - list \\[ref=e2\\]:
    - <added> listitem \\[ref=e24\\]: New item$`)),
  });
});

test('should mark removed nodes', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelector('li').remove();
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - list \[ref=e2\]:\n    - <removed> listitem \[ref=e3\]: Item 0$/),
  });
});

test('should mark nodes with a changed state', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelector('button').disabled = true;
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - <changed> button "Action" \[disabled\] \[ref=e23\]$/),
  });
});

test('should mark nodes with a changed text', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelectorAll('li')[5].textContent = 'Updated';
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - list \[ref=e2\]:\n    - <changed> listitem \[ref=e8\]: Updated$/),
  });
});

test('should mark moved nodes', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    const list = document.querySelector('ul');
    list.appendChild(list.firstElementChild);
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - list \[ref=e2\]:\n    - <moved> listitem \[ref=e3\]: Item 0$/),
  });
});

test('should not include the nodes that did not change', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelectorAll('li')[5].textContent = 'Updated';
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { inlineSnapshot } = parseResponse(await client.callTool(pressEnter));
  expect(inlineSnapshot).not.toContain('Item 4');
  expect(inlineSnapshot).not.toContain('button "Action"');
});

test('should say in one line that nothing changed', async ({ startClient, server }) => {
  server.setContent('/', listPage(''), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: 'No changes since the previous snapshot.',
  });
});

test('should compare with the previous incremental snapshot', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    const item = document.createElement('li');
    item.textContent = 'New item ' + document.querySelectorAll('li').length;
    document.querySelector('ul').appendChild(item);
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool(pressEnter);

  const { inlineSnapshot } = parseResponse(await client.callTool(pressEnter));
  expect(inlineSnapshot).toContain('- <added> listitem [ref=e25]: New item 21');
  expect(inlineSnapshot).not.toContain('New item 20');
});

test('should send the full snapshot after a navigation to a new document', async ({ startClient, server }) => {
  // Elements that do not receive pointer events have no refs, so the two documents have the same snapshot text.
  const page = `<style>body { pointer-events: none; }</style>` + listPage('');
  server.setContent('/', page, 'text/html');
  server.setContent('/next', page, 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: 'No changes since the previous snapshot.',
  });

  expect(await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: `() => { location.href = '/next'; }` },
  })).not.toHaveResponse({ snapshot: expect.anything() });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    page: expect.stringContaining(`- Page URL: ${server.PREFIX}/next`),
    snapshot: expect.stringContaining('- listitem: Item 19'),
    inlineSnapshot: undefined,
  });
});

test('should send an incremental snapshot after a navigation in the same document', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    history.pushState({}, '', '/pushed');
    document.querySelectorAll('li')[5].textContent = 'Updated';
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    page: expect.stringContaining(`- Page URL: ${server.PREFIX}/pushed`),
    inlineSnapshot: expect.stringContaining('- <changed> listitem [ref=e8]: Updated'),
  });
});

test('should send the full snapshot when the diff is not clearly smaller', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    for (const item of document.querySelectorAll('li'))
      item.textContent = 'Updated ' + item.textContent;
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const response = await client.callTool(pressEnter);
  expect(response).toHaveResponse({
    snapshot: expect.stringContaining('- listitem [ref=e3]: Updated Item 0'),
    inlineSnapshot: undefined,
  });
  const { snapshot } = parseResponse(response, test.info().outputPath());
  expect(snapshot).toContain('- button "Action" [ref=e23]');
  expect(snapshot).not.toContain('<changed>');
});

test('should return the full snapshot from browser_snapshot', async ({ startClient, server }) => {
  server.setContent('/', listPage(''), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool(pressEnter);

  const { inlineSnapshot } = parseResponse(await client.callTool({ name: 'browser_snapshot' }));
  expect(inlineSnapshot).toContain('- listitem [ref=e3]: Item 0');
  expect(inlineSnapshot).toContain('- listitem [ref=e22]: Item 19');
  expect(inlineSnapshot).toContain('- button "Action" [ref=e23]');
  expect(inlineSnapshot).not.toContain('Incremental snapshot');
});

test('should compare with the snapshot from browser_snapshot', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelector('button').disabled = true;
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: `() => { document.querySelectorAll('li')[5].textContent = 'Updated'; }` },
  });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    inlineSnapshot: expect.stringContaining('- listitem [ref=e8]: Updated'),
  });

  const { inlineSnapshot } = parseResponse(await client.callTool(pressEnter));
  expect(inlineSnapshot).toContain('- <changed> button "Action" [disabled] [ref=e23]');
  expect(inlineSnapshot).not.toContain('Updated');
});

test('should not compare with a partial snapshot from browser_snapshot', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelectorAll('li')[5].textContent = 'Updated';
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({ name: 'browser_snapshot', arguments: { target: 'e23' } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - list \[ref=e2\]:\n    - <changed> listitem \[ref=e8\]: Updated$/),
  });
});

test('should resolve a ref of an added node', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    const button = document.createElement('button');
    button.textContent = 'Added';
    button.onclick = () => button.textContent = 'Clicked';
    document.body.appendChild(button);
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { inlineSnapshot } = parseResponse(await client.callTool(pressEnter));
  const ref = inlineSnapshot!.match(/<added> button "Added" \[ref=(\w+)\]/)![1];
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Added button', target: ref },
  })).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Added' }).click();`,
    inlineSnapshot: expect.stringContaining('button "Clicked"'),
  });
});

test('should resolve a ref of a node that is not in the incremental snapshot', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelectorAll('li')[5].textContent = 'Updated';
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool(pressEnter)).not.toHaveResponse({
    inlineSnapshot: expect.stringContaining('button "Action"'),
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Action button', target: 'e23' },
  })).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Action' }).click();`,
  });
});

test('should compare with the previous snapshot of the same tab', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelectorAll('li')[5].textContent = 'Updated';
  `), 'text/html');
  server.setContent('/other', '<title>Other</title><button>Other</button>', 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool({
    name: 'browser_tabs',
    arguments: { action: 'new', url: server.PREFIX + '/other' },
  })).toHaveResponse({
    snapshot: expect.stringContaining('- button "Other" [ref=e2]'),
    inlineSnapshot: undefined,
  });
  await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: 0 } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - list \[ref=e2\]:\n    - <changed> listitem \[ref=e8\]: Updated$/),
  });
});

test('should respect snapshot.mode=incremental in the config file', async ({ startClient, server }) => {
  server.setContent('/', listPage(''), 'text/html');
  const { client } = await startClient({ config: { snapshot: { mode: 'incremental' } } });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: 'No changes since the previous snapshot.',
  });
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
