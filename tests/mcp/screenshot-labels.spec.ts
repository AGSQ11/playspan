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
import { PNG } from '../../packages/playwright-core/lib/utilsBundle';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

// The color of the first label.
const firstLabelColor = [0xd0, 0x00, 0x00];

async function takeScreenshot(client: Client, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name: 'browser_take_screenshot', arguments: args });
  const response = parseResponse(result);
  expect(response.isError).toBeFalsy();
  const image = PNG.sync.read(Buffer.from(response.attachments[0].data, 'base64'));
  const pixel = (x: number, y: number) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];
  return { result: response.result as string, code: response.code as string, image, pixel };
}

function labelLines(result: string): string[] {
  return result.split('\n').filter(line => /^- (f\d+)?e\d+ — /.test(line));
}

test('browser_take_screenshot (labels) lists the interactive elements with their refs', async ({ client, server }) => {
  server.setContent('/', `
    <title>Labels</title>
    <h1>Shop</h1>
    <button onclick="document.title = 'clicked'">Buy</button>
    <a href="/cart">Cart</a>
    <input type="text" aria-label="Coupon">
    <label><input type="checkbox"> Gift</label>
    <button disabled>Disabled</button>
    <div style="cursor: pointer" onclick="">Clickable card</div>
    <p>Plain text</p>
    <button style="position: absolute; top: 3000px">Below the viewport</button>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { result } = await takeScreenshot(client, { labels: true });
  const lines = labelLines(result);
  expect(lines.map(line => line.replace(/^- (f\d+)?e\d+ /, ''))).toEqual([
    '— button "Buy"',
    '— link "Cart"',
    '— textbox "Coupon"',
    '— checkbox "Gift"',
    '— generic "Clickable card"',
  ]);
  expect(result).toContain('Labels (ref — role "name"):');

  // The refs are the refs of the page snapshot.
  const snapshot = parseResponse(await client.callTool({ name: 'browser_snapshot' })).inlineSnapshot as string;
  const refs = lines.map(line => /^- (\S+) /.exec(line)![1]);
  expect(snapshot).toContain(`button "Buy" [ref=${refs[0]}]`);
  expect(snapshot).toContain(`link "Cart" [ref=${refs[1]}]`);
  expect(snapshot).toContain(`textbox "Coupon" [ref=${refs[2]}]`);

  // A ref from the labels works with the other tools.
  expect(await client.callTool({ name: 'browser_click', arguments: { target: refs[0] } })).toHaveResponse({
    page: expect.stringContaining('Page Title: clicked'),
  });
});

test('browser_take_screenshot (labels) draws a box on the element', async ({ client, server }) => {
  server.setContent('/', `
    <body style="margin: 0; background: white">
      <button style="position: absolute; left: 100px; top: 50px; width: 200px; height: 40px; border: none; background: white">Buy</button>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const plain = await takeScreenshot(client);
  expect(plain.pixel(100, 70)).toEqual([255, 255, 255]);

  const labeled = await takeScreenshot(client, { labels: true });
  // The four sides of the box.
  expect(labeled.pixel(100, 70)).toEqual(firstLabelColor);
  expect(labeled.pixel(299, 70)).toEqual(firstLabelColor);
  expect(labeled.pixel(200, 50)).toEqual(firstLabelColor);
  expect(labeled.pixel(200, 89)).toEqual(firstLabelColor);
  // The ref is above the top left corner of the box.
  expect(labeled.pixel(101, 39)).toEqual(firstLabelColor);
  // Outside of the box nothing changes.
  expect(labeled.pixel(400, 300)).toEqual([255, 255, 255]);
});

test('browser_take_screenshot (labels) draws a box on the element when the root element has a zoom', async ({ client, server }) => {
  server.setContent('/', `
    <html style="zoom: 1.5">
      <body style="margin: 0; background: white">
        <button style="position: absolute; left: 100px; top: 50px; width: 200px; height: 40px; border: none; background: white">Buy</button>
      </body>
    </html>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  // The button is at 150,75 in the viewport, with a size of 300x60.
  const plain = await takeScreenshot(client);
  expect(plain.pixel(150, 105)).toEqual([255, 255, 255]);

  const labeled = await takeScreenshot(client, { labels: true });
  // The four sides of the box.
  expect(labeled.pixel(150, 105)).toEqual(firstLabelColor);
  expect(labeled.pixel(449, 105)).toEqual(firstLabelColor);
  expect(labeled.pixel(300, 75)).toEqual(firstLabelColor);
  expect(labeled.pixel(300, 134)).toEqual(firstLabelColor);
  // The ref is above the top left corner of the box.
  expect(labeled.pixel(151, 64)).toEqual(firstLabelColor);
  // No box at the place that the element has without the zoom, and nothing outside of the box.
  expect(labeled.pixel(100, 60)).toEqual([255, 255, 255]);
  expect(labeled.pixel(600, 400)).toEqual([255, 255, 255]);
});

test('browser_take_screenshot (labels) draws on a page that blocks inline styles', async ({ client, server }) => {
  server.setRoute('/', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': `default-src 'none'` });
    res.end(`<!DOCTYPE html><body bgcolor="white"><button>Buy</button></body>`);
  });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const snapshot = parseResponse(await client.callTool({ name: 'browser_snapshot', arguments: { boxes: true } })).inlineSnapshot as string;
  const [x, y, , height] = /button "Buy" .*\[box=(\d+),(\d+),(\d+),(\d+)\]/.exec(snapshot)!.slice(1).map(Number);

  const labeled = await takeScreenshot(client, { labels: true });
  expect(labeled.pixel(x, y + Math.floor(height / 2))).toEqual(firstLabelColor);
});

test('browser_take_screenshot (labels) removes the labels after the call', async ({ client, server }) => {
  server.setContent('/', `
    <body style="margin: 0">
      <button style="position: absolute; left: 100px; top: 50px; width: 200px; height: 40px">Buy</button>
      <a href="/cart" style="position: absolute; left: 100px; top: 150px">Cart</a>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const snapshotBefore = parseResponse(await client.callTool({ name: 'browser_snapshot', arguments: { boxes: true } })).inlineSnapshot;
  const before = await takeScreenshot(client);
  const labeled = await takeScreenshot(client, { labels: true });
  const after = await takeScreenshot(client);
  const snapshotAfter = parseResponse(await client.callTool({ name: 'browser_snapshot', arguments: { boxes: true } })).inlineSnapshot;

  expect(labeled.image.data.equals(before.image.data)).toBe(false);
  expect(after.image.data.equals(before.image.data)).toBe(true);
  // The same refs at the same places, and no label in the tree.
  expect(snapshotAfter).toBe(snapshotBefore);
});

test('browser_take_screenshot (labels) leaves the default output as it is', async ({ client, server }) => {
  server.setContent('/', `<button>Buy</button>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const normalize = (text: string) => text.replace(/page-[\dTZ-]+\.png/g, 'page-<timestamp>.png');
  const byDefault = await takeScreenshot(client);
  const withoutLabels = await takeScreenshot(client, { labels: false });
  expect(normalize(byDefault.result)).toBe('- [Screenshot of viewport](.playwright-mcp/page-<timestamp>.png)');
  expect(normalize(withoutLabels.result)).toBe(normalize(byDefault.result));
  expect(normalize(withoutLabels.code)).toBe(normalize(byDefault.code));
  expect(withoutLabels.image.data.equals(byDefault.image.data)).toBe(true);
});

test('browser_take_screenshot (labels) labels elements in an iframe', async ({ client, server }) => {
  server.setContent('/frame.html', `
    <body style="margin: 0; background: white">
      <button style="position: absolute; left: 20px; top: 30px; width: 100px; height: 40px; border: none; background: white">In frame</button>
    </body>
  `, 'text/html');
  server.setContent('/', `
    <body style="margin: 0; background: white">
      <iframe src="/frame.html" style="position: absolute; left: 100px; top: 100px; width: 300px; height: 200px; border: 5px solid white; padding: 0"></iframe>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const labeled = await takeScreenshot(client, { labels: true });
  expect(labelLines(labeled.result)).toEqual([expect.stringMatching(/^- f\d+e\d+ — button "In frame"$/)]);
  // The iframe content starts at 105, 105, the button is at 20, 30 in it.
  expect(labeled.pixel(125, 155)).toEqual(firstLabelColor);
  expect(labeled.pixel(224, 155)).toEqual(firstLabelColor);

  const ref = /^- (\S+) /.exec(labelLines(labeled.result)[0])![1];
  expect(await client.callTool({ name: 'browser_click', arguments: { target: ref } })).toHaveResponse({
    code: expect.stringContaining(`getByRole('button', { name: 'In frame' }).click()`),
  });
});

test('browser_take_screenshot (labels) caps the number of labels', async ({ client, server }) => {
  server.setContent('/', `
    <body style="margin: 0">
      <script>
        for (let i = 0; i < 130; i++) {
          const button = document.createElement('button');
          button.textContent = 'B' + i;
          button.style.cssText = 'width: 60px; height: 20px; padding: 0; margin: 2px';
          document.body.appendChild(button);
        }
      </script>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { result } = await takeScreenshot(client, { labels: true });
  const lines = labelLines(result);
  expect(lines).toHaveLength(100);
  expect(lines[99]).toContain('button "B99"');
  expect(result).toContain('Only the first 100 of 130 interactive elements have a label.');
});

test('browser_take_screenshot (labels) gives no label to an element below a modal', async ({ client, server }) => {
  server.setContent('/', `
    <body style="margin: 0">
      <button>Below the modal</button>
      <a href="/cart">Cart</a>
      <div style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5)">
        <button style="position: absolute; left: 300px; top: 200px">Close</button>
      </div>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { result } = await takeScreenshot(client, { labels: true });
  expect(labelLines(result)).toEqual([expect.stringMatching(/^- e\d+ — button "Close"$/)]);
});

test('browser_take_screenshot (labels) gives no label to an element in a covered iframe', async ({ client, server }) => {
  server.setContent('/frame.html', `<button>In frame</button>`, 'text/html');
  server.setContent('/', `
    <body style="margin: 0">
      <iframe src="/frame.html" style="position: absolute; left: 100px; top: 100px; width: 300px; height: 200px"></iframe>
      <div style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5)"></div>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { result } = await takeScreenshot(client, { labels: true });
  expect(labelLines(result)).toEqual([]);
  expect(result).toContain('No interactive elements are visible in the viewport, no labels were drawn.');
});

test('browser_take_screenshot (labels) keeps the label of a control below its label element', async ({ client, server }) => {
  server.setContent('/', `
    <body style="margin: 0">
      <label>
        <input type="checkbox" style="position: absolute; left: 0; top: 0; width: 20px; height: 20px; margin: 0; opacity: 0">
        <span style="position: relative; display: inline-block; width: 100px; height: 20px">Gift</span>
      </label>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { result } = await takeScreenshot(client, { labels: true });
  expect(labelLines(result)).toEqual([expect.stringMatching(/^- e\d+ — checkbox "Gift"$/)]);
});

test('browser_take_screenshot (labels) keeps the label of a link that goes over two lines', async ({ client, server }) => {
  // The first part of the link is at the end of line one, the second part is at the start of line two.
  // The center of the box around the two parts is not in the link.
  server.setContent('/', `
    <body style="margin: 0">
      <p style="margin: 0; width: 200px; line-height: 20px; font-size: 10px">
        <span style="display: inline-block; width: 150px; height: 20px"></span><a href="/next"><span style="display: inline-block; width: 40px; height: 20px">A</span> <span style="display: inline-block; width: 40px; height: 20px">B</span></a>
      </p>
    </body>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { result } = await takeScreenshot(client, { labels: true });
  expect(labelLines(result)).toEqual([expect.stringMatching(/^- e\d+ — link "A B"$/)]);
});

test('browser_take_screenshot (labels) fails when the page removes the overlay', async ({ client, server }) => {
  server.setContent('/', `
    <button>Buy</button>
    <script>
      new MutationObserver(() => {
        for (const host of document.querySelectorAll('x-pw-glass'))
          host.remove();
      }).observe(document.documentElement, { childList: true });
    </script>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool({
    name: 'browser_take_screenshot',
    arguments: { labels: true },
  })).toHaveResponse({
    error: expect.stringContaining('The labels could not be drawn on this page, so no screenshot was taken. Take the screenshot without labels, and use browser_snapshot to get the refs.'),
    isError: true,
  });
});

test('browser_take_screenshot (labels) does not add the overlay when there is nothing to label', async ({ client, server }) => {
  server.setContent('/', `<p>Plain text</p>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const { result } = await takeScreenshot(client, { labels: true });
  expect(result).toContain('No interactive elements are visible in the viewport, no labels were drawn.');
  expect(await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: `() => document.querySelectorAll('x-pw-glass').length` },
  })).toHaveResponse({
    result: '0',
  });
});

test('browser_take_screenshot (labels with fullPage should error)', async ({ client, server }) => {
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  expect(await client.callTool({
    name: 'browser_take_screenshot',
    arguments: { labels: true, fullPage: true },
  })).toHaveResponse({
    error: expect.stringContaining('labels can only be used with a viewport screenshot, not with fullPage or element screenshots.'),
    isError: true,
  });
});

test('browser_take_screenshot (labels with element should error)', async ({ client, server }) => {
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });

  expect(await client.callTool({
    name: 'browser_take_screenshot',
    arguments: { labels: true, target: 'body' },
  })).toHaveResponse({
    error: expect.stringContaining('labels can only be used with a viewport screenshot, not with fullPage or element screenshots.'),
    isError: true,
  });
});

test('browser_take_screenshot (labels) shows the labels and hides the cursor with --show-cursor', async ({ startClient, server }) => {
  server.setContent('/', `
    <body style="margin: 0; background: white">
      <button style="position: absolute; left: 100px; top: 50px; width: 200px; height: 40px; border: none; background: white; color: white">Buy</button>
    </body>
  `, 'text/html');
  const images: Buffer[] = [];
  for (const args of [['--show-cursor'], []]) {
    const { client } = await startClient({ args, config: { browser: { contextOptions: { viewport: { width: 800, height: 600 } } } } });
    await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
    // The click puts the cursor in the middle of the button.
    expect(await client.callTool({ name: 'browser_click', arguments: { element: 'Buy', target: 'button' } })).toHaveResponse({ isError: undefined });
    if (args.length) {
      const cursor = parseResponse(await client.callTool({
        name: 'browser_evaluate',
        arguments: { function: `() => document.querySelector('x-pw-glass')?.shadowRoot?.querySelector('x-pw-action-cursor')?.style.visibility` },
      })).result;
      expect(cursor).toBe('"visible"');
    }

    const labeled = await takeScreenshot(client, { labels: true });
    expect(labelLines(labeled.result)).toEqual([expect.stringMatching(/^- e\d+ — button "Buy"$/)]);
    // The box of the label.
    expect(labeled.pixel(100, 70)).toEqual(firstLabelColor);
    expect(labeled.pixel(200, 89)).toEqual(firstLabelColor);
    // The place of the cursor, inside the box.
    expect(labeled.pixel(203, 73)).toEqual([255, 255, 255]);
    images.push(labeled.image.data);
    await client.close();
  }
  // The screenshot is the same with and without the cursor in the page.
  expect(images[0].equals(images[1])).toBe(true);
});
