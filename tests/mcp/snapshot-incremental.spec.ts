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
import { tools } from '../../packages/playwright-core/lib/coreBundle';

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

// A page with a list of 5 cards. Each card has content, so one line for a card is much shorter than the card.
function cardsPage(script: string): string {
  return `
    <title>Cards</title>
    <ul>${Array.from({ length: 5 }, (_, i) => `<li aria-label="Card ${i}"><h2>Title ${i}</h2><p>First text ${i}</p><p>Second text ${i}</p><button>Open ${i}</button></li>`).join('')}</ul>
    <button>Action</button>
    <script>
      document.addEventListener('keydown', () => { ${script} });
    </script>
  `;
}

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

test('should mark moved nodes and list their siblings in the new order', async ({ startClient, server }) => {
  server.setContent('/', cardsPage(`
    const list = document.querySelector('ul');
    list.appendChild(list.firstElementChild);
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(new RegExp(`^${escapeRegExp(legend)}
- generic.* \\[ref=e1\\]:
  - list \\[ref=e2\\]:
    - listitem "Card 1" \\[ref=e8\\]:
    - listitem "Card 2" \\[ref=e13\\]:
    - listitem "Card 3" \\[ref=e18\\]:
    - listitem "Card 4" \\[ref=e23\\]:
    - <moved> listitem "Card 0" \\[ref=e3\\]:$`)),
  });
});

test('should list reordered nodes without refs in the new order', async ({ startClient, server }) => {
  // Elements that do not receive pointer events have no refs.
  server.setContent('/', `<style>body { pointer-events: none; }</style>` + listPage(`
    const group = document.querySelector('[role=group]');
    group.appendChild(group.firstElementChild);
  `) + `<div role="group" aria-label="Pair"><button>a</button><button>b</button></div>`, 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - group "Pair":\n    - <moved> button "b"\n    - button "a"$/),
  });
});

test('should list a removed node at the place where it was', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    const group = document.querySelector('[role=group]');
    group.children[1].remove();
    const button = document.createElement('button');
    button.textContent = 'x';
    group.appendChild(button);
  `) + `<div role="group" aria-label="Group"><button>a</button><button>b</button><button>c</button></div>`, 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  // The removed node was before "c", so it is before the node that was added after "c".
  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - group "Group" \[ref=e24\]:\n    - <removed> button "b" \[ref=e26\]\n    - <added> button "x" \[ref=e28\]$/),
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

const otherViews = [
  { name: 'a part of the page', arguments: { target: 'e2' } },
  { name: 'a limited depth', arguments: { depth: 3 } },
  { name: 'the json form', arguments: { _meta: { json: true } } },
];
for (const view of otherViews) {
  test(`should send the full snapshot after a snapshot of ${view.name}`, async ({ startClient, server }) => {
    server.setContent('/', listPage(''), 'text/html');
    const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
    await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

    // The client receives the new text in a snapshot that is not the snapshot of the whole page.
    await client.callTool({
      name: 'browser_evaluate',
      arguments: { function: `() => { document.querySelectorAll('li')[5].textContent = 'Updated'; }` },
    });
    const viewResponse = await client.callTool({ name: 'browser_snapshot', arguments: view.arguments });
    expect((viewResponse.content as any)[0].text).toContain('Updated');

    // The page goes back to the text of the first snapshot.
    await client.callTool({
      name: 'browser_evaluate',
      arguments: { function: `() => { document.querySelectorAll('li')[5].textContent = 'Item 5'; }` },
    });
    const response = await client.callTool(pressEnter);
    expect(response).toHaveResponse({
      snapshot: expect.stringContaining('- listitem [ref=e8]: Item 5'),
      inlineSnapshot: undefined,
    });
  });
}

test('should send the full snapshot after a dialog', async ({ startClient, server }) => {
  // Only the first key press changes the page and opens the dialog.
  server.setContent('/', listPage(`
    if (window.dialogShown)
      return;
    window.dialogShown = true;
    document.querySelectorAll('li')[5].textContent = 'Updated';
    setTimeout(() => alert('Alert'), 0);
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  // The page has no snapshot while the dialog is open.
  expect(await client.callTool(pressEnter)).toHaveResponse({
    modalState: `- ["alert" dialog with message "Alert"]: can be handled by browser_handle_dialog`,
    inlineSnapshot: undefined,
  });
  await client.callTool({ name: 'browser_handle_dialog', arguments: { accept: true } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    modalState: undefined,
    snapshot: expect.stringContaining('- listitem [ref=e8]: Updated'),
    inlineSnapshot: undefined,
  });
});

test('should send the full snapshot when the snapshots can not be compared', async () => {
  // Playwright does not make a snapshot of a page that is this deep in a test,
  // so the snapshot text is made here. The comparison refuses a tree of more than 500 levels.
  const deepSnapshot = (button: string) => [
    ...Array.from({ length: 600 }, (_, level) => `${'  '.repeat(level)}- list:`),
    `${'  '.repeat(600)}- listitem: Leaf`,
    `- ${button}`,
  ].join('\n');
  const tracker = new tools.SnapshotTracker();
  expect(tracker.update(deepSnapshot('button "Action"'))).toEqual({ kind: 'full' });
  // The only change is one line at the top level.
  expect(tracker.update(deepSnapshot('button "Action" [disabled]'))).toEqual({ kind: 'full' });
});

test('should send the changes inside an iframe', async ({ startClient, server }) => {
  // The button keeps its ref, because its role and its name stay the same.
  server.setContent('/frame', `<button onclick="this.setAttribute('aria-pressed', 'true')">Inner</button>`, 'text/html');
  server.setContent('/', listPage('') + `<iframe src="/frame"></iframe>`, 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  expect(await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } })).toHaveResponse({
    snapshot: expect.stringContaining('- button "Inner" [ref=f1e2]'),
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Inner button', target: 'f1e2' },
  })).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - <changed> iframe \[active\] \[ref=e24\]:\n    - <changed> button "Inner" \[active\] \[pressed\] \[ref=f1e2\]$/),
  });
});

test('should keep the boxes in the incremental snapshot', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    document.querySelectorAll('li')[5].textContent = 'Updated';
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental', '--snapshot-boxes'] });
  expect(await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } })).toHaveResponse({
    snapshot: expect.stringMatching(/- listitem \[ref=e8\] \[box=[\d,]+\]: Item 5/),
  });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(/\n  - list \[ref=e2\] \[box=[\d,]+\]:\n    - <changed> listitem \[ref=e8\] \[box=[\d,]+\]: Updated$/),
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
    document.querySelector('button').onclick = event => event.target.setAttribute('aria-pressed', 'true');
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  // The whole incremental snapshot, it has no line for the button.
  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(new RegExp(`^${escapeRegExp(legend)}
- generic.* \\[ref=e1\\]:
  - list \\[ref=e2\\]:
    - <changed> listitem \\[ref=e8\\]: Updated$`)),
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Action button', target: 'e23' },
  })).toHaveResponse({
    code: `await page.getByRole('button', { name: 'Action' }).click();`,
    inlineSnapshot: expect.stringContaining('- <changed> button "Action" [active] [pressed] [ref=e23]'),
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

test('should send an incremental snapshot with --recover-stale-refs', async ({ startClient, server }) => {
  server.setContent('/', listPage(`
    const item = document.createElement('li');
    item.textContent = 'New item';
    document.querySelector('ul').appendChild(item);
  `), 'text/html');
  // The recovery of stale refs takes the snapshot in a different way, the changes are the same.
  const { client } = await startClient({ args: ['--snapshot-mode=incremental', '--recover-stale-refs'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringMatching(new RegExp(`^${escapeRegExp(legend)}
- generic.* \\[ref=e1\\]:
  - list \\[ref=e2\\]:
    - <added> listitem \\[ref=e24\\]: New item$`)),
  });
  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`- <added> listitem [ref=e25]: New item`),
  });
});

test('should recover a stale ref of a node that is not in the incremental snapshot', async ({ startClient, server }) => {
  // The first key press adds an item. The second one puts a new button in the place of the button.
  server.setContent('/', listPage(`
    if (!window.pressed) {
      window.pressed = true;
      const item = document.createElement('li');
      item.textContent = 'New item';
      document.querySelector('ul').appendChild(item);
      return;
    }
    const button = document.createElement('button');
    button.textContent = 'Action';
    button.onclick = () => document.title = 'Clicked the new button';
    document.querySelector('button').replaceWith(button);
  `), 'text/html');
  const { client } = await startClient({ args: ['--snapshot-mode=incremental', '--recover-stale-refs'] });
  const first = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const ref = parseResponse(first, test.info().outputPath()).snapshot.match(/button "Action" \[ref=(e\d+)\]/)![1];

  // The response of the first key press has only the new item. The button of the full snapshot is known for the recovery.
  expect(await client.callTool(pressEnter)).toHaveResponse({
    inlineSnapshot: expect.not.stringContaining('button "Action"'),
  });
  await client.callTool({ name: 'browser_evaluate', arguments: { function: `() => document.dispatchEvent(new KeyboardEvent('keydown'))` } });

  const response = await client.callTool({ name: 'browser_click', arguments: { element: 'Action', target: ref } });
  expect(parseResponse(response).text).toContain(`- Ref ${ref} was not in the current page snapshot. The action used ref `);
  expect(response).toHaveResponse({
    page: expect.stringContaining('Clicked the new button'),
  });
});
