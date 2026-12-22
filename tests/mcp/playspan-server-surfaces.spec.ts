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

import { test, expect } from './playspan-server-fixtures';

const chromiumOnly = (mcpBrowser: string | undefined) => !mcpBrowser || mcpBrowser === 'chromium';

test('reports the tab a page opens', async ({ playspan, server }) => {
  server.setContent('/opener', '<a id=open href="/popup" target=_blank>Open</a>', 'text/html');
  server.setContent('/popup', '<title>Popup</title>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/opener' });
  const waiting = playspan.command(session, { method: 'playwright', action: { name: 'waitForEvent', event: 'popup', timeoutMs: 10_000 } });
  await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: '#open', operation: 'click' } });
  const popup = (await waiting).body.value;
  expect(popup.tabId).toMatch(/^tab_/);
  const tabs = (await playspan.command(session, { method: 'list' })).body.tabs;
  expect(tabs.find((tab: any) => tab.tabId === popup.tabId)).toMatchObject({ openedBy: 'page' });
});

test('prints a tab to PDF on Chromium', async ({ playspan, server, mcpBrowser }) => {
  server.setContent('/print', '<title>Print</title><h1>Synthetic report</h1>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/print' });
  const result = await playspan.command(session, { method: 'pdf', format: 'A4', printBackground: true });
  if (!chromiumOnly(mcpBrowser)) {
    expect(result.body.error.code).toBe('capability_unsupported');
    return;
  }
  expect(result.body.pdf.sizeBytes).toBeGreaterThan(500);
  expect(Buffer.from(result.body.pdf.base64, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
});

test('grants and clears permissions of the session', async ({ playspan, server, mcpBrowser }) => {
  test.skip(!chromiumOnly(mcpBrowser), 'permission names differ per engine');
  server.setContent('/perm', '<title>Permissions</title>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/perm' });
  const state = async () => (await playspan.command(session, { method: 'evaluate', expression: 'navigator.permissions.query({ name: "geolocation" }).then(s => s.state)' })).body.value;
  expect(await state()).toBe('prompt');
  expect((await playspan.command(session, { method: 'grantPermissions', permissions: ['geolocation'], origin: server.PREFIX })).body.ok).toBe(true);
  expect(await state()).toBe('granted');
  await playspan.command(session, { method: 'clearPermissions' });
  expect(await state()).toBe('prompt');
});

test('turns an HTTP sign-in into an auth dialog the agent answers', async ({ playspan, server }) => {
  server.setAuth('/private', 'synthetic-user', 'synthetic-pass');
  server.setContent('/private', '<title>Inside</title>', 'text/html');
  const session = await playspan.createSession();
  const refused = await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/private' });
  expect(refused.body.ok).toBe(false);
  expect(refused.body.error.message).toContain('"auth" dialog');
  const dialog = (await playspan.command(session, { method: 'getDialog' })).body.dialog;
  expect(dialog).toMatchObject({ type: 'auth', url: server.PREFIX + '/private' });
  const missing = await playspan.command(session, { method: 'handleDialog', accept: true });
  expect(missing.body.error.code).toBe('invalid_request');
  const answered = await playspan.command(session, { method: 'handleDialog', accept: true, username: 'synthetic-user', password: 'synthetic-pass' });
  expect(answered.body.state.title).toBe('Inside');
  expect(JSON.stringify(answered.body)).not.toContain('synthetic-pass');
  expect((await playspan.command(session, { method: 'getDialog' })).body.dialog).toBe(null);
  // The session keeps the credentials for that origin.
  expect((await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/private' })).body.ok).toBe(true);
});

test('turns a certificate error into a certificate dialog', async ({ playspan, httpsServer, mcpBrowser }) => {
  httpsServer.setContent('/secure', '<title>Self signed</title>', 'text/html');
  const session = await playspan.createSession();
  const refused = await playspan.command(session, { method: 'navigate', url: httpsServer.PREFIX + '/secure' });
  expect(refused.body.ok).toBe(false);
  expect(refused.body.error.message).toContain('"certificate" dialog');
  expect((await playspan.command(session, { method: 'getDialog' })).body.dialog).toMatchObject({ type: 'certificate' });
  const answered = await playspan.command(session, { method: 'handleDialog', accept: true });
  if (!chromiumOnly(mcpBrowser)) {
    expect(answered.body.error.code).toBe('capability_unsupported');
    return;
  }
  expect(answered.body.state.title).toBe('Self signed');
  // The exception belongs to that host: another host with a bad certificate asks again, and dismissing leaves it refused.
  const other = await playspan.command(session, { method: 'navigate', url: httpsServer.CROSS_PROCESS_PREFIX + '/secure' });
  expect(other.body.ok).toBe(false);
  expect((await playspan.command(session, { method: 'getDialog' })).body.dialog).toMatchObject({ type: 'certificate' });
  expect((await playspan.command(session, { method: 'handleDialog', accept: false })).body.ok).toBe(true);
  expect((await playspan.command(session, { method: 'getDialog' })).body.dialog).toBe(null);
});
