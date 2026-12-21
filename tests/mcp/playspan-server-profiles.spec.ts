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

const cookiePage = '<script>document.cookie = "visited=yes; max-age=3600"</script><title>Cookie</title>';
const readCookie = { method: 'playwright', action: { name: 'locator', selector: 'body', operation: 'getAttribute', attribute: 'data-cookie' } };

test('keeps a persistent profile between sessions', async ({ playspan, server }) => {
  server.setContent('/set', cookiePage, 'text/html');
  server.setContent('/read', '<body><script>document.body.dataset.cookie = document.cookie</script></body>', 'text/html');
  const profile = await playspan.call('POST', '/v1/profiles', { name: 'Work', description: 'Test profile' });
  expect(profile.status).toBe(201);
  const first = await playspan.createSession({ profile: { mode: 'persistent', profileId: profile.body.id } });
  await playspan.command(first, { method: 'navigate', url: server.PREFIX + '/set' });
  await playspan.call('DELETE', `/v1/sessions/${first.id}`);
  const second = await playspan.createSession({ profile: { mode: 'persistent', profileId: profile.body.id } });
  await playspan.command(second, { method: 'navigate', url: server.PREFIX + '/read' });
  const cookie = await playspan.command(second, readCookie);
  expect(cookie.body.value).toContain('visited=yes');
});

test('refuses a second session on a profile that is in use', async ({ playspan }) => {
  const profile = await playspan.call('POST', '/v1/profiles', { name: 'Personal' });
  await playspan.createSession({ profile: { mode: 'persistent', profileId: profile.body.id } });
  const second = await playspan.call('POST', '/v1/sessions', { profile: { mode: 'persistent', profileId: profile.body.id } });
  expect(second.status).toBe(409);
  expect(second.body.error.code).toBe('profile_locked');
  const listed = await playspan.call('GET', '/v1/profiles');
  expect(listed.body.profiles[0]).toEqual(expect.objectContaining({ name: 'Personal', inUse: true }));
  const deleted = await playspan.call('DELETE', `/v1/profiles/${profile.body.id}`);
  expect(deleted.body.error.code).toBe('profile_locked');
});

test('keeps profiles of one subject away from another', async ({ playspan }) => {
  const profile = await playspan.call('POST', '/v1/profiles', { name: 'Private' });
  const other = await playspan.call('GET', '/v1/profiles', undefined, { 'playspan-subject': 'user:bob' });
  expect(other.body.profiles).toEqual([]);
  const session = await playspan.call('POST', '/v1/sessions', { profile: { mode: 'persistent', profileId: profile.body.id } }, { 'playspan-subject': 'user:bob' });
  expect(session.body.error.code).toBe('profile_not_found');
});

test('renames, clears and deletes a profile', async ({ playspan, server }) => {
  server.setContent('/set', cookiePage, 'text/html');
  server.setContent('/read', '<body><script>document.body.dataset.cookie = document.cookie</script></body>', 'text/html');
  const profile = await playspan.call('POST', '/v1/profiles', { name: 'Temporary' });
  const renamed = await playspan.call('PATCH', `/v1/profiles/${profile.body.id}`, { name: 'Development' });
  expect(renamed.body.name).toBe('Development');
  const session = await playspan.createSession({ profile: { mode: 'persistent', profileId: profile.body.id } });
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/set' });
  const host = new URL(server.PREFIX).hostname;
  const cleared = await playspan.call('POST', `/v1/profiles/${profile.body.id}/clear`, { sites: [host] });
  expect(cleared.body.cleared.cookies).toBe(true);
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/read' });
  expect((await playspan.command(session, readCookie)).body.value).toBe('');
  await playspan.call('DELETE', `/v1/sessions/${session.id}`);
  const all = await playspan.call('POST', `/v1/profiles/${profile.body.id}/clear`, {});
  expect(all.body.cleared).toEqual({ cookies: true, storage: true, cache: true });
  const deleted = await playspan.call('DELETE', `/v1/profiles/${profile.body.id}`);
  expect(deleted.body.deleted).toBe(true);
  expect((await playspan.call('GET', '/v1/profiles')).body.profiles).toEqual([]);
});

test('blocks private network addresses unless the administrator allows them', async ({ startPlaySpan, server }) => {
  const playspan = await startPlaySpan({ network: { allowPrivateNetworks: false, allowedPrivateHosts: [] } });
  const session = await playspan.createSession();
  const result = await playspan.command(session, { method: 'navigate', url: server.EMPTY_PAGE });
  expect(result.body.error.code).toBe('website_blocked');
  const allowed = await startPlaySpan({ network: { allowPrivateNetworks: false, allowedPrivateHosts: [new URL(server.PREFIX).host] } });
  const other = await allowed.createSession();
  expect((await allowed.command(other, { method: 'navigate', url: server.EMPTY_PAGE })).status).toBe(200);
});

test('uploads a file and sets it on a file input', async ({ playspan, server }) => {
  server.setContent('/upload', '<input type=file id=f aria-label=File onchange="document.title=this.files[0].name+\':\'+this.files[0].size">', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/upload' });
  const response = await fetch(`${playspan.url}/v1/sessions/${session.id}/uploads?name=${encodeURIComponent('../report.txt')}`, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice' },
    body: 'hello',
  });
  const upload = await response.json();
  expect(upload.name).toBe('report.txt');
  const snapshot = await playspan.command(session, { method: 'snapshot' });
  const input = snapshot.body.snapshot.elements.find(element => element.name === 'File');
  const set = await playspan.command(session, { method: 'setInputFiles', ref: input.ref, uploadIds: [upload.uploadId] });
  expect(set.status).toBe(200);
  expect((await playspan.command(session, { method: 'getState' })).body.state.title).toBe('report.txt:5');
});

test('lists and serves a finished download', async ({ playspan, server }) => {
  server.setRoute('/file.csv', (request, response) => {
    response.setHeader('content-type', 'text/csv');
    response.setHeader('content-disposition', 'attachment; filename=data.csv');
    response.end('a,b\n1,2\n');
  });
  server.setContent('/download', `<a href="/file.csv" id=d>Get</a>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/download' });
  await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: '#d', operation: 'click' } });
  await expect.poll(async () => (await playspan.command(session, { method: 'downloads' })).body.downloads?.[0]?.state).toBe('completed');
  const download = (await playspan.command(session, { method: 'downloads' })).body.downloads[0];
  expect(download.suggestedFilename).toBe('data.csv');
  const file = await fetch(`${playspan.url}/v1/sessions/${session.id}/downloads/${download.id}`, { headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice' } });
  expect(await file.text()).toBe('a,b\n1,2\n');
});

test('lets the person answer a file chooser with a file from their device', async ({ playspan, server }) => {
  server.setContent('/chooser', '<input type=file id=f style="width:400px;height:200px" onchange="document.title=this.files[0].name">', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/chooser' });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  viewer.send({ type: 'input', generation: take.body.generation, input: { kind: 'mouse', action: 'click', x: 100, y: 50 } });
  const chooser = await viewer.waitForMessage(message => message.type === 'file-chooser');
  expect(chooser.multiple).toBe(false);
  const response = await fetch(`${playspan.url}/v1/sessions/${session.id}/uploads?name=phone-scan.pdf`, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice' },
    body: '%PDF-1.4 synthetic',
  });
  const upload = await response.json();
  viewer.send({ type: 'files', generation: take.body.generation, tabId: chooser.tabId, uploadIds: [upload.uploadId] });
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}`)).body.tabs[0].title).toBe('phone-scan.pdf');
  const downloads = await playspan.call('GET', `/v1/sessions/${session.id}/downloads`);
  expect(downloads.body).toEqual({ downloads: [] });
});
