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

import { test, expect } from './harness';

import type { Page } from 'playwright';

// A button at a known place. The page records the point of each click.
const buttonPage = `
  <style>
    body { margin: 0; }
    button { position: absolute; left: 137px; top: 253px; width: 90px; height: 32px; }
  </style>
  <button>Target</button>
  <script>
    window.clicks = [];
    document.addEventListener('click', event => window.clicks.push({ x: event.clientX, y: event.clientY }));
  </script>
`;

// The test reads the cursor through the open shadow root of the overlay.
const options = { args: ['--show-cursor'], env: { PWTEST_UNDER_TEST: '1' } };

async function clickAndCursor(page: Page) {
  const clicks = await page.evaluate(() => (window as any).clicks);
  const cursor = await page.locator('x-pw-action-cursor').evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left, y: rect.top, visibility: element.style.visibility };
  });
  return { clicks, cursor };
}

test('--show-cursor puts the cursor at the click point in a tab of the browser of the user', async ({ connect, user }) => {
  user.definePage('Alpha', buttonPage);
  const client = await connect('worker', {}, options);
  await client.navigate('Alpha');
  const ref = (await client.snapshot()).match(/"Target" \[ref=(\w+)\]/)![1];
  await client.click(ref);

  const { clicks, cursor } = await clickAndCursor(user.pageOf('Alpha'));
  expect(clicks).toHaveLength(1);
  expect(cursor.visibility).toBe('visible');
  expect(Math.abs(cursor.x - clicks[0].x)).toBeLessThanOrEqual(1);
  expect(Math.abs(cursor.y - clicks[0].y)).toBeLessThanOrEqual(1);
});

test('--show-cursor puts the cursor at the click point when the user zoomed the tab', async ({ connect, user }) => {
  user.definePage('Alpha', buttonPage);
  const client = await connect('worker', {}, options);
  await client.navigate('Alpha');
  const page = user.pageOf('Alpha');
  await user.chrome(async (chrome, tabOf, title: string) => chrome.tabs.setZoom((await tabOf(title)).id, 1.5), 'Alpha');
  await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(1.5);
  const ref = (await client.snapshot()).match(/"Target" \[ref=(\w+)\]/)![1];
  await client.click(ref);

  const { clicks, cursor } = await clickAndCursor(page);
  expect(clicks).toHaveLength(1);
  expect(cursor.visibility).toBe('visible');
  expect(Math.abs(cursor.x - clicks[0].x)).toBeLessThanOrEqual(1);
  expect(Math.abs(cursor.y - clicks[0].y)).toBeLessThanOrEqual(1);
});
