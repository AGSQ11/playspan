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

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Page } from 'playwright';

const { resolveCLIConfigForMCP } = tools;

type Point = { x: number, y: number };

// A button at a known place. The page records the point of each mouse event, and where the cursor is at that time.
const eventLog = `
  <script>
    window.events = [];
    for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'wheel']) {
      document.addEventListener(type, event => {
        const cursor = window === top ? document.querySelector('x-pw-glass')?.shadowRoot?.querySelector('x-pw-action-cursor') : undefined;
        const rect = cursor?.style.visibility === 'visible' ? cursor.getBoundingClientRect() : undefined;
        window.events.push({
          type,
          target: event.target.id,
          x: event.clientX,
          y: event.clientY,
          cursor: rect ? { x: rect.left, y: rect.top } : null,
        });
      }, true);
    }
  </script>
`;

const buttonPage = `
  <title>Button</title>
  <style>
    body { margin: 0; }
    button { position: absolute; left: 137px; top: 253px; width: 90px; height: 32px; }
  </style>
  <button id="target">Target</button>
  ${eventLog}
`;

// The middle of the button of the button page.
const buttonCenter = { x: 182, y: 269 };

async function evaluate<T>(client: Client, func: string): Promise<T> {
  const response = await client.callTool({ name: 'browser_evaluate', arguments: { function: func } });
  return JSON.parse(parseResponse(response).result);
}

// The point of the tip of the cursor in the viewport, or null when the page shows no cursor.
async function cursorPoint(client: Client): Promise<Point | null> {
  return await evaluate(client, `() => {
    const cursor = document.querySelector('x-pw-glass')?.shadowRoot?.querySelector('x-pw-action-cursor');
    if (!cursor || cursor.style.visibility !== 'visible')
      return null;
    const rect = cursor.getBoundingClientRect();
    return { x: rect.left, y: rect.top };
  }`);
}

async function events(client: Client, type: string): Promise<(Point & { type: string, target: string, cursor: Point | null })[]> {
  const all = await evaluate<any[]>(client, `() => window.events`);
  return all.filter(event => event.type === type);
}

function expectNear(actual: Point | null | undefined, expected: Point) {
  expect(actual).toBeTruthy();
  expect(Math.abs(actual!.x - expected.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(actual!.y - expected.y)).toBeLessThanOrEqual(1);
}

async function navigate(client: Client, url: string) {
  return await client.callTool({ name: 'browser_navigate', arguments: { url } });
}

// The ref of the element with the given accessible name.
async function refOf(client: Client, name: string): Promise<string> {
  const response = parseResponse(await client.callTool({ name: 'browser_snapshot' }), test.info().outputPath());
  const snapshot: string = response.inlineSnapshot ?? response.snapshot;
  const line = snapshot.split('\n').find(line => line.includes(`"${name}"`));
  expect(line, snapshot).toBeTruthy();
  return line!.match(/\[ref=(\w+)\]/)![1];
}

async function clickTarget(client: Client, name = 'Target') {
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: name, target: await refOf(client, name) },
  })).toHaveResponse({
    code: expect.stringContaining('click()'),
  });
}

test('--show-cursor puts the tip of the cursor at the click point', async ({ startClient, server }) => {
  server.setContent('/', buttonPage, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await clickTarget(client);

  const [click] = await events(client, 'click');
  expectNear(click, buttonCenter);
  expectNear(await cursorPoint(client), click);
});

test('--show-cursor puts the cursor at the point of a double click', async ({ startClient, server }) => {
  server.setContent('/', buttonPage, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Target', target: await refOf(client, 'Target'), doubleClick: true },
  })).toHaveResponse({
    code: expect.stringContaining('dblclick()'),
  });

  const [doubleClick] = await events(client, 'dblclick');
  expect(doubleClick.target).toBe('target');
  expectNear(doubleClick.cursor, doubleClick);
});

test('--show-cursor puts the cursor at the click point with device scale factor 2', async ({ startClient, server }) => {
  server.setContent('/', buttonPage, 'text/html');
  const { client } = await startClient({
    args: ['--show-cursor'],
    config: { browser: { contextOptions: { deviceScaleFactor: 2, viewport: { width: 800, height: 600 } } } },
  });
  await navigate(client, server.PREFIX);
  expect(await evaluate(client, `() => devicePixelRatio`)).toBe(2);
  await clickTarget(client);

  const [click] = await events(client, 'click');
  expectNear(click, buttonCenter);
  expectNear(await cursorPoint(client), click);
});

test('--show-cursor puts the cursor at the click point after a scroll', async ({ startClient, server }) => {
  server.setContent('/', `<div style="height: 3000px; width: 3000px;"></div>${buttonPage.replace('top: 253px', 'top: 2500px').replace('left: 137px', 'left: 2000px')}`, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await clickTarget(client);

  expect(await evaluate(client, `() => scrollY > 0 && scrollX > 0`)).toBe(true);
  const [click] = await events(client, 'click');
  expect(click.target).toBe('target');
  expectNear(await cursorPoint(client), click);
});

for (const origin of ['same-origin', 'cross-origin'] as const) {
  test(`--show-cursor puts the cursor at the click point inside a ${origin} iframe`, async ({ startClient, server }) => {
    server.setContent('/frame', buttonPage, 'text/html');
    const frameURL = (origin === 'same-origin' ? server.PREFIX : server.CROSS_PROCESS_PREFIX) + '/frame';
    // The content of the iframe starts at (113 + 7, 70 + 7) in the viewport.
    server.setContent('/', `
      <title>Host</title>
      <style>body { margin: 0; }</style>
      <div style="height: 70px;"></div>
      <iframe src="${frameURL}" style="display: block; margin-left: 113px; border: 7px solid green; width: 400px; height: 400px;"></iframe>
    `, 'text/html');
    const { client } = await startClient({ args: ['--show-cursor'] });
    await navigate(client, server.PREFIX);
    await clickTarget(client);

    const response = await client.callTool({
      name: 'browser_evaluate',
      arguments: { function: `() => window.events.filter(event => event.type === 'click')`, element: 'Target', target: await refOf(client, 'Target') },
    });
    const [click] = JSON.parse(parseResponse(response).result);
    expect(click.target).toBe('target');
    // The click point is in the coordinates of the iframe, the cursor is in the coordinates of the top page.
    expectNear(await cursorPoint(client), { x: click.x + 120, y: click.y + 77 });
  });
}

test('--show-cursor starts the click after the cursor arrived', async ({ startClient, server }) => {
  server.setContent('/', `${buttonPage}<button id="other" style="left: 600px; top: 40px;">Other</button>`, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await clickTarget(client, 'Other');
  // The second click moves the cursor across the page.
  await clickTarget(client, 'Target');

  const [first, second] = await events(client, 'mousedown');
  expect(first.target).toBe('other');
  expectNear(first.cursor, first);
  expect(second.target).toBe('target');
  expectNear(second.cursor, second);
});

test('--show-cursor does not take the click from the element under the cursor', async ({ startClient, server }) => {
  server.setContent('/', buttonPage, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await clickTarget(client);
  // The cursor is over the button now.
  await clickTarget(client);

  const clicks = await events(client, 'click');
  expect(clicks.map(click => click.target)).toEqual(['target', 'target']);
  expectNear(clicks[1].cursor, clicks[1]);
  const cursor = await cursorPoint(client);
  expect(await evaluate(client, `() => document.elementFromPoint(${cursor!.x}, ${cursor!.y}).id`)).toBe('target');
});

test('--show-cursor does not change the aria snapshot', async ({ startClient, server }) => {
  server.setContent('/', buttonPage, 'text/html');
  const snapshots: string[] = [];
  for (const args of [['--show-cursor'], []]) {
    const { client } = await startClient({ args });
    await navigate(client, server.PREFIX);
    const clickResponse = await client.callTool({ name: 'browser_click', arguments: { element: 'Target', target: await refOf(client, 'Target') } });
    const snapshotResponse = await client.callTool({ name: 'browser_snapshot' });
    snapshots.push(parseResponse(clickResponse, test.info().outputPath()).snapshot + '\n' + parseResponse(snapshotResponse).inlineSnapshot);
    expect(await cursorPoint(client) !== null).toBe(!!args.length);
    await client.close();
  }
  expect(snapshots[0]).toContain('button "Target" [active]');
  expect(snapshots[0]).toBe(snapshots[1]);
});

test('--show-cursor does not change the layout of the page', async ({ startClient, server }) => {
  server.setContent('/', `<title>Layout</title><div style="height: 2000px;">Text</div><button id="target">Target</button>${eventLog}`, 'text/html');
  const layout = `() => ({
    width: document.documentElement.scrollWidth,
    height: document.documentElement.scrollHeight,
    body: JSON.stringify(document.body.getBoundingClientRect()),
    button: JSON.stringify(document.querySelector('button').getBoundingClientRect()),
  })`;
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await evaluate(client, `() => { window.scrollTo(0, 5000); return scrollY; }`);
  const before = await evaluate(client, layout);
  await clickTarget(client);

  expect(await cursorPoint(client)).toBeTruthy();
  expect(await evaluate(client, layout)).toEqual(before);
});

test('no cursor in the page without --show-cursor', async ({ client, server }) => {
  server.setContent('/', buttonPage, 'text/html');
  await navigate(client, server.PREFIX);
  await clickTarget(client);

  expect(await events(client, 'click')).toHaveLength(1);
  expect(await evaluate(client, `() => document.querySelectorAll('x-pw-glass').length`)).toBe(0);
});

test('--show-cursor keeps the cursor out of browser_take_screenshot', async ({ startClient, server }, testInfo) => {
  server.setContent('/', buttonPage, 'text/html');
  const screenshots: Buffer[] = [];
  for (const args of [['--show-cursor'], []]) {
    const { client } = await startClient({ args, config: { browser: { contextOptions: { viewport: { width: 800, height: 600 } } } } });
    await navigate(client, server.PREFIX);
    await clickTarget(client);
    const file = testInfo.outputPath(`screenshot-${screenshots.length}.png`);
    expect(await client.callTool({ name: 'browser_take_screenshot', arguments: { filename: file } })).toHaveResponse({
      code: expect.not.stringContaining('style'),
    });
    screenshots.push(await fs.promises.readFile(file));

    if (args.length) {
      // The cursor is in the page, and it is there again after the screenshot.
      expect(await cursorPoint(client)).toBeTruthy();
      const response = await client.callTool({
        name: 'browser_run_code_unsafe',
        arguments: { code: `async page => (await page.screenshot()).toString('base64')` },
      });
      const withCursor = Buffer.from(JSON.parse(parseResponse(response).result), 'base64');
      expect(withCursor.equals(screenshots[0])).toBe(false);
    }
    await client.close();
  }
  expect(screenshots[0].equals(screenshots[1])).toBe(true);
});

test('--show-cursor keeps the place of the cursor after a navigation', async ({ startClient, server }) => {
  server.setContent('/', buttonPage, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await clickTarget(client);
  const cursor = await cursorPoint(client);
  expectNear(cursor, buttonCenter);

  await navigate(client, server.HELLO_WORLD);
  expect(await cursorPoint(client)).toEqual(cursor);
});

test('--show-cursor shows the cursor in a popup', async ({ startClient, server }) => {
  server.setContent('/', `<title>Opener</title><a href="/popup" target="_blank">Open popup</a>`, 'text/html');
  server.setContent('/popup', buttonPage, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await client.callTool({ name: 'browser_click', arguments: { element: 'Open popup', target: await refOf(client, 'Open popup') } });
  expect(await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: 1 } })).toHaveResponse({
    result: expect.stringContaining('(current) [Button]'),
  });
  await clickTarget(client);

  const [click] = await events(client, 'click');
  expectNear(await cursorPoint(client), click);
});

test('--show-cursor shows the cursor in a popup that only browser_run_code_unsafe works with', async ({ startClient, server }) => {
  server.setContent('/', `<title>Opener</title><a href="/popup" target="_blank">Open popup</a>`, 'text/html');
  server.setContent('/popup', buttonPage, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  const response = await client.callTool({
    name: 'browser_run_code_unsafe',
    arguments: {
      code: `async page => {
        const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('a')]);
        await popup.click('button');
        return await popup.evaluate(() => window.events.filter(event => event.type === 'click'));
      }`,
    },
  });

  // The client did not select the tab of the popup.
  const [click] = JSON.parse(parseResponse(response).result);
  expect(click.target).toBe('target');
  expectNear(click.cursor, click);
});

for (const zoom of [0.5, 1.5]) {
  test(`--show-cursor puts the cursor at the click point with zoom ${zoom} on the root element`, async ({ startClient, server }) => {
    server.setContent('/', `<style>html { zoom: ${zoom}; }</style>${buttonPage}`, 'text/html');
    const { client } = await startClient({ args: ['--show-cursor'] });
    await navigate(client, server.PREFIX);
    await clickTarget(client);

    const [click] = await events(client, 'click');
    expect(click.target).toBe('target');
    // The click point and the cursor are in the pixels of the viewport.
    expectNear(click, { x: buttonCenter.x * zoom, y: buttonCenter.y * zoom });
    expectNear(click.cursor, click);
    expectNear(await cursorPoint(client), click);
  });
}

test('--show-cursor moves the cursor to the hover point', async ({ startClient, server }) => {
  server.setContent('/', `${buttonPage}<script>document.addEventListener('mousemove', event => window.lastMove = { x: event.clientX, y: event.clientY });</script>`, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await client.callTool({ name: 'browser_hover', arguments: { element: 'Target', target: await refOf(client, 'Target') } });

  const move = await evaluate<Point>(client, `() => window.lastMove`);
  expectNear(move, buttonCenter);
  expectNear(await cursorPoint(client), move);
});

test('--show-cursor moves the cursor from the start to the end of a drag', async ({ startClient, server }) => {
  server.setContent('/', `
    <title>Drag</title>
    <style>
      body { margin: 0; }
      div { position: absolute; width: 60px; height: 40px; background: lightblue; }
    </style>
    <div id="source" role="button" style="left: 50px; top: 80px;">Source</div>
    <div id="destination" role="button" style="left: 500px; top: 300px;">Destination</div>
    ${eventLog}
  `, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  expect(await client.callTool({
    name: 'browser_drag',
    arguments: { startElement: 'Source', startTarget: await refOf(client, 'Source'), endElement: 'Destination', endTarget: await refOf(client, 'Destination') },
  })).toHaveResponse({
    code: expect.stringContaining('dragTo'),
  });

  const [down] = await events(client, 'mousedown');
  expectNear(down, { x: 80, y: 100 });
  expectNear(down.cursor, down);
  const [up] = await events(client, 'mouseup');
  expectNear(up, { x: 530, y: 320 });
  expectNear(up.cursor, up);
  expectNear(await cursorPoint(client), up);
});

test.describe('vision', () => {
  test.use({ mcpCaps: ['vision'] });

  test('--show-cursor puts the cursor at the point of browser_mouse_click_xy', async ({ startClient, server }) => {
    server.setContent('/', buttonPage, 'text/html');
    const { client } = await startClient({ args: ['--show-cursor'] });
    await navigate(client, server.PREFIX);
    await client.callTool({ name: 'browser_mouse_click_xy', arguments: { x: 150.5, y: 260.25 } });

    const [click] = await events(client, 'click');
    expect(click.target).toBe('target');
    expectNear(click, { x: 150.5, y: 260.25 });
    expect(click.cursor).toEqual({ x: 150.5, y: 260.25 });
  });

  test('--show-cursor moves the cursor along browser_mouse_drag_xy', async ({ startClient, server }) => {
    server.setContent('/', buttonPage, 'text/html');
    const { client } = await startClient({ args: ['--show-cursor'], config: { cursorDuration: 80 } });
    await navigate(client, server.PREFIX);
    await client.callTool({ name: 'browser_mouse_drag_xy', arguments: { startX: 140, startY: 260, endX: 420, endY: 110 } });

    const [down] = await events(client, 'mousedown');
    expect(down.cursor).toEqual({ x: 140, y: 260 });
    const [up] = await events(client, 'mouseup');
    expect(up.cursor).toEqual({ x: 420, y: 110 });
  });

  test('--show-cursor keeps the cursor at the point of browser_mouse_wheel', async ({ startClient, server }) => {
    server.setContent('/', `<div style="height: 3000px;"></div>${buttonPage}`, 'text/html');
    const { client } = await startClient({ args: ['--show-cursor'] });
    await navigate(client, server.PREFIX);
    await client.callTool({ name: 'browser_mouse_move_xy', arguments: { x: 300, y: 200 } });
    await client.callTool({ name: 'browser_mouse_wheel', arguments: { deltaX: 0, deltaY: 100 } });

    await expect.poll(() => events(client, 'wheel')).toHaveLength(1);
    const [wheel] = await events(client, 'wheel');
    expect(wheel.cursor).toEqual({ x: wheel.x, y: wheel.y });
    expect(await cursorPoint(client)).toEqual({ x: 300, y: 200 });
  });
});

test('--show-cursor leaves the cursor in place for keyboard tools', async ({ startClient, server }) => {
  server.setContent('/', `${buttonPage}<input id="input" aria-label="Input" style="position: absolute; left: 500px; top: 500px;">`, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor'] });
  await navigate(client, server.PREFIX);
  await clickTarget(client);
  const cursor = await cursorPoint(client);
  expect(await client.callTool({
    name: 'browser_type',
    arguments: { element: 'Input', target: await refOf(client, 'Input'), text: 'Hello' },
  })).toHaveResponse({
    code: expect.stringContaining(`fill('Hello')`),
  });

  expect(await evaluate(client, `() => document.querySelector('input').value`)).toBe('Hello');
  expect(await cursorPoint(client)).toEqual(cursor);
});

test.describe('cdp', () => {
  // The test reads the page of the browser while a tool runs.
  async function attach({ cdpServer, startClient, server }: any, content: string, cursorDuration: number, args: string[] = []): Promise<{ client: Client, page: Page }> {
    server.setContent('/', content, 'text/html');
    const browserContext = await cdpServer.start();
    const [page] = browserContext.pages();
    await page.goto(server.PREFIX);
    const { client } = await startClient({ args: ['--show-cursor', `--cdp-endpoint=${cdpServer.endpoint}`, ...args], config: { cursorDuration } });
    return { client, page };
  }

  test('--show-cursor shows a press effect at the click point', async ({ cdpServer, startClient, server }) => {
    const { client, page } = await attach({ cdpServer, startClient, server }, buttonPage, 400);
    const click = client.callTool({ name: 'browser_click', arguments: { element: 'Target', target: await refOf(client, 'Target') } });
    const effect = page.locator('x-pw-screencast-point');
    await expect(effect).toBeAttached();
    const box = await effect.boundingBox();
    expectNear({ x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }, buttonCenter);
    expect(await page.evaluate(() => (window as any).events)).toEqual([]);

    await click;
    await expect(effect).not.toBeAttached();
    expect(await page.evaluate(() => (window as any).events.map(event => event.type))).toEqual(['mousedown', 'mouseup', 'click']);
  });

  test('--show-cursor shows no press effect for a hover', async ({ cdpServer, startClient, server }) => {
    const { client, page } = await attach({ cdpServer, startClient, server }, buttonPage, 400);
    const hover = client.callTool({ name: 'browser_hover', arguments: { element: 'Target', target: await refOf(client, 'Target') } });
    await expect(page.locator('x-pw-action-cursor')).toBeVisible();
    await expect(page.locator('x-pw-screencast-point')).not.toBeAttached();
    await hover;
  });

  test('cursorDuration sets the time of the cursor move', async ({ cdpServer, startClient, server }) => {
    const { client, page } = await attach({ cdpServer, startClient, server }, `${buttonPage}<button id="other" style="left: 600px; top: 40px;">Other</button>`, 330);
    await client.callTool({ name: 'browser_hover', arguments: { element: 'Other', target: await refOf(client, 'Other') } });
    const hover = client.callTool({ name: 'browser_hover', arguments: { element: 'Target', target: await refOf(client, 'Target') } });
    let durations: number[] = [];
    await expect.poll(async () => {
      durations = await page.locator('x-pw-action-cursor').evaluate(cursor => cursor.getAnimations().map(animation => animation.effect!.getTiming().duration as number));
      return durations;
    }, { intervals: [10] }).not.toEqual([]);
    expect(durations).toEqual([330]);
    await hover;
  });

  test('browser_video_hide_actions gives the cursor back to --show-cursor', async ({ cdpServer, startClient, server }) => {
    const { client, page } = await attach({ cdpServer, startClient, server }, buttonPage, 80, ['--caps=devtools']);
    // The first tool call attaches to the page of the browser.
    await client.callTool({ name: 'browser_snapshot' });
    expect(await client.callTool({ name: 'browser_video_show_actions', arguments: { cursor: 'none', duration: 100 } })).toHaveResponse({
      result: 'Action annotations enabled.',
    });
    await clickTarget(client);
    await expect(page.locator('x-pw-action-cursor')).toBeHidden();

    expect(await client.callTool({ name: 'browser_video_hide_actions' })).toHaveResponse({
      result: 'Action annotations disabled.',
    });
    await clickTarget(client);
    await expect(page.locator('x-pw-action-cursor')).toBeVisible();
    expect(await page.evaluate(() => (window as any).events.filter(event => event.type === 'click').map(event => !!event.cursor))).toEqual([false, true]);
  });
});

test('showCursor option from the environment and the INI config file', async ({}, testInfo) => {
  expect((await resolveCLIConfigForMCP({}, {})).showCursor).toBeUndefined();
  expect((await resolveCLIConfigForMCP({}, { PLAYWRIGHT_MCP_SHOW_CURSOR: 'true' })).showCursor).toBe(true);

  const configFile = testInfo.outputPath('config.ini');
  await fs.promises.writeFile(configFile, 'showCursor = true\ncursorDuration = 300\n');
  const config = await resolveCLIConfigForMCP({ config: configFile }, {});
  expect(config.showCursor).toBe(true);
  expect(config.cursorDuration).toBe(300);
});

test('cursorDuration that is not a number is an error', async ({}, testInfo) => {
  const jsonFile = testInfo.outputPath('config.json');
  await fs.promises.writeFile(jsonFile, JSON.stringify({ showCursor: true, cursorDuration: 'fast' }));
  await expect(resolveCLIConfigForMCP({ config: jsonFile }, {})).rejects.toThrow('cursorDuration must be a number of milliseconds, the value is "fast".');

  const iniFile = testInfo.outputPath('config.ini');
  await fs.promises.writeFile(iniFile, 'showCursor = true\ncursorDuration = fast\n');
  await expect(resolveCLIConfigForMCP({ config: iniFile }, {})).rejects.toThrow(/cursorDuration/);
});

test('--show-cursor puts the cursor at the click point with --settle-mode=dom', async ({ startClient, server }) => {
  // The click starts an update that ends after 600ms. The move of the cursor is not a change of the page.
  server.setContent('/', `
    ${buttonPage}
    <div id="status"></div>
    <script>
      document.getElementById('target').addEventListener('click', () => {
        let step = 0;
        const timer = setInterval(() => {
          const status = document.getElementById('status');
          if (++step < 12) {
            status.textContent = 'Loading ' + step;
            return;
          }
          clearInterval(timer);
          status.innerHTML = '<h1>Loaded</h1>';
        }, 50);
      });
    </script>
  `, 'text/html');
  const { client } = await startClient({ args: ['--show-cursor', '--settle-mode=dom'] });
  await navigate(client, server.PREFIX);

  const start = Date.now();
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Target', target: await refOf(client, 'Target') },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Loaded" [level=1]`),
  });
  // The cursor stays in the page and does not keep the settle wait open until its cap.
  expect(Date.now() - start).toBeLessThan(4000);

  const [click] = await events(client, 'click');
  expectNear(click, buttonCenter);
  expectNear(await cursorPoint(client), click);
});
