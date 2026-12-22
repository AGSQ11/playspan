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

import { execFileSync } from 'child_process';

import { test, expect } from './playspan-server-fixtures';

// Window-level control needs a headed Chromium session with its own private display (Linux, Xvfb). Each session
// starts its own display, so these tests need no display of their own.
const hasXvfb = (() => {
  try {
    execFileSync('which', ['Xvfb'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test.skip(process.platform !== 'linux' || !hasXvfb, 'private displays need Linux and Xvfb');
test.use({ playspanOptions: { headless: false, privateDisplays: true } });

function pngSize(base64: string) {
  const png = Buffer.from(base64, 'base64');
  return { signature: png.subarray(1, 4).toString(), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

test('shows the whole browser window and gives it OS-level input', async ({ playspan, server, mcpBrowser }) => {
  test.skip(!!mcpBrowser && mcpBrowser !== 'chromium', 'window control is checked on Chromium');
  server.setContent('/window', '<title>Window</title><style>body{margin:0}</style><input id=field style="position:absolute;left:40px;top:40px;width:300px;height:40px">', 'text/html');
  const info = (await playspan.call('GET', '/v1/server')).body;
  expect(info.features).toContain('window-control');
  const session = await playspan.createSession({ viewport: { width: 800, height: 600 } });
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/window' });

  const shot = await playspan.command(session, { method: 'windowScreenshot' });
  expect(shot.body.image.mimeType).toBe('image/png');
  // The display is the window: the page area plus the browser's own toolbar.
  expect(pngSize(shot.body.image.base64)).toEqual({ signature: 'PNG', width: 800, height: 690 });

  // The window fills the display, so the page starts where the display's height exceeds the page's.
  const innerHeight = (await playspan.command(session, { method: 'evaluate', expression: 'window.innerHeight' })).body.value;
  const top = pngSize(shot.body.image.base64).height - innerHeight;
  const typed = await playspan.command(session, { method: 'windowInput', events: [
    { type: 'click', x: 100, y: top + 60 },
    { type: 'type', text: 'Hello A+' },
    { type: 'press', key: 'Enter' },
  ] });
  expect(typed.body.ok).toBe(true);
  const value = (await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#field").value' })).body.value;
  expect(value).toBe('Hello A+');
});

test('zooms the page with the browser shortcut', async ({ playspan, server, mcpBrowser }) => {
  test.skip(!!mcpBrowser && mcpBrowser !== 'chromium', 'window control is checked on Chromium');
  server.setContent('/zoom', '<title>Zoom</title>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/zoom' });
  const ratio = async () => (await playspan.command(session, { method: 'evaluate', expression: 'window.devicePixelRatio' })).body.value;
  const before = await ratio();
  expect((await playspan.command(session, { method: 'browserShortcut', name: 'zoomIn' })).body.ok).toBe(true);
  await expect.poll(ratio).toBeGreaterThan(before);
  await playspan.command(session, { method: 'browserShortcut', name: 'zoomReset' });
  await expect.poll(ratio).toBe(before);
});

test('refuses window control without a private display', async ({ startPlaySpan, mcpBrowser }) => {
  test.skip(!!mcpBrowser && mcpBrowser !== 'chromium', 'window control is checked on Chromium');
  const playspan = await startPlaySpan({ headless: true, privateDisplays: false });
  const session = await playspan.createSession();
  const refused = await playspan.command(session, { method: 'windowScreenshot' });
  expect(refused.body.error.code).toBe('capability_unsupported');
  expect((await playspan.call('GET', '/v1/server')).body.features).not.toContain('window-control');
});
