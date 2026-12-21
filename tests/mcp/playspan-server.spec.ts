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
import path from 'path';
import { execFileSync } from 'child_process';

import { test, expect } from './playspan-server-fixtures';
import { tools } from '../../packages/playwright-core/lib/coreBundle';

test('refuses a request without a token and keeps the health check free of details', async ({ playspan }) => {
  const response = await fetch(playspan.url + '/v1/sessions');
  expect(response.status).toBe(401);
  expect((await response.json()).error.code).toBe('unauthenticated');
  const health = await fetch(playspan.url + '/healthz');
  expect(await health.json()).toEqual({ status: 'ok' });
});

test('refuses a wrong token', async ({ playspan }) => {
  const result = await playspan.call('GET', '/v1/sessions', undefined, { authorization: 'Bearer ' + 'x'.repeat(40) });
  expect(result.status).toBe(401);
});

test('reports a protocol version mismatch', async ({ playspan }) => {
  const result = await playspan.call('GET', '/v1/server', undefined, { 'playspan-protocol': '7' });
  expect(result.status).toBe(400);
  expect(result.body.error.code).toBe('protocol_mismatch');
});

test('describes the server, its protocol, engines and capacity', async ({ playspan }) => {
  const result = await playspan.call('GET', '/v1/server');
  expect(result.status).toBe(200);
  expect(result.body.protocol).toEqual({ name: 'playspan.browser', current: 1, supported: [1] });
  expect(result.body.engines.length).toBe(1);
  expect(result.body.engines[0].installed).toBe(true);
  expect(result.body.capacity.activeSessions).toBe(0);
  expect(result.body.health.status).toBe('ok');
});

test('runs commands in one stable session', async ({ playspan, server }) => {
  server.setContent('/page', '<title>Fixture</title><h1>Hello</h1><button onclick="document.querySelector(\'h1\').textContent=\'Clicked\'">Go</button>', 'text/html');
  const session = await playspan.createSession();
  expect(session.lifecycle).toBe('ready');
  const navigate = await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/page' });
  expect(navigate.status).toBe(200);
  expect(navigate.body.state.title).toBe('Fixture');
  const snapshot = await playspan.command(session, { method: 'snapshot' });
  const button = snapshot.body.snapshot.elements.find(element => element.name === 'Go');
  await playspan.command(session, { method: 'click', ref: button.ref });
  const heading = await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: 'h1', operation: 'innerText' } });
  expect(heading.body.value).toBe('Clicked');
  expect(heading.body.browserGeneration).toBe(session.browserGeneration);
  const again = await playspan.call('GET', `/v1/sessions/${session.id}`);
  expect(again.body.id).toBe(session.id);
  expect(again.body.tabs.length).toBe(1);
});

test('does not offer arbitrary page JavaScript', async ({ playspan }) => {
  const session = await playspan.createSession();
  const result = await playspan.command(session, { method: 'evaluate', expression: '1+1' });
  expect(result.status).toBe(400);
  expect(result.body.error.code).toBe('invalid_request');
});

test('hides a session from another subject', async ({ playspan }) => {
  const session = await playspan.createSession();
  const other = await playspan.call('GET', `/v1/sessions/${session.id}`, undefined, { 'playspan-subject': 'user:bob' });
  expect(other.status).toBe(404);
  const list = await playspan.call('GET', '/v1/sessions', undefined, { 'playspan-subject': 'user:bob' });
  expect(list.body.sessions).toEqual([]);
});

test('returns the same session for a repeated idempotency key', async ({ playspan }) => {
  const first = await playspan.createSession({}, { 'idempotency-key': 'key-1' });
  const second = await playspan.createSession({}, { 'idempotency-key': 'key-1' });
  expect(second.id).toBe(first.id);
});

test('refuses a command of an older browser generation', async ({ playspan }) => {
  const session = await playspan.createSession();
  const result = await playspan.command(session, { method: 'getState' }, { browserGeneration: session.browserGeneration + 1 });
  expect(result.status).toBe(409);
  expect(result.body.error.code).toBe('stale_browser_generation');
});

test('refuses tab ids of another session', async ({ playspan }) => {
  const first = await playspan.createSession();
  const second = await playspan.createSession();
  const result = await playspan.command(second, { method: 'getState', tabId: first.tabs[0].tabId });
  expect(result.body.error.code).toBe('tab_not_found');
});

test('refuses agent actions in an observe-only session but allows reads', async ({ playspan, server }) => {
  const session = await playspan.createSession({ policy: { interaction: 'observe' } });
  const navigate = await playspan.command(session, { method: 'navigate', url: server.EMPTY_PAGE });
  expect(navigate.body.error.code).toBe('observe_only');
  const state = await playspan.command(session, { method: 'getState' });
  expect(state.status).toBe(200);
});

test('enforces the session limit', async ({ startPlaySpan }) => {
  const playspan = await startPlaySpan({ limits: { maxSessions: 1 } });
  await playspan.createSession();
  const result = await playspan.call('POST', '/v1/sessions', { profile: { mode: 'disposable' } });
  expect(result.status).toBe(429);
  expect(result.body.error.code).toBe('resource_limit');
});

test('ends a session and removes its folder', async ({ playspan }) => {
  const session = await playspan.createSession();
  const folder = path.join(playspan.dataDir, 'sessions', session.id);
  expect(fs.existsSync(folder)).toBe(true);
  const ended = await playspan.call('DELETE', `/v1/sessions/${session.id}`);
  expect(ended.body.lifecycle).toBe('terminated');
  expect(ended.body.endReason).toBe('requested');
  expect(fs.existsSync(folder)).toBe(false);
  const command = await playspan.command(session, { method: 'getState' });
  expect(command.body.error.code).toBe('session_terminated');
});

test('ends an idle session', async ({ startPlaySpan }) => {
  const playspan = await startPlaySpan({ limits: { idleTimeoutMs: 500 } });
  const session = await playspan.createSession();
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}`)).body.endReason, { timeout: 10000 }).toBe('idle_timeout');
});

test('reports sessions of an earlier run as ended by the restart', async ({ startPlaySpan }) => {
  const first = await startPlaySpan();
  const session = await first.createSession();
  // A killed worker leaves its session folder behind; the next start reports and removes it. Only the session record
  // matters here (copying a live profile races with the browser's own writes).
  const record = await fs.promises.readFile(path.join(first.dataDir, 'sessions', session.id, 'session.json'));
  await first.handle.close();
  await fs.promises.mkdir(path.join(first.dataDir, 'sessions', session.id), { recursive: true });
  await fs.promises.writeFile(path.join(first.dataDir, 'sessions', session.id, 'session.json'), record);
  const second = await startPlaySpan({ dataDir: first.dataDir });
  const result = await second.call('GET', `/v1/sessions/${session.id}`);
  expect(result.body.endReason).toBe('worker_restarted');
  expect(fs.existsSync(path.join(first.dataDir, 'sessions', session.id))).toBe(false);
});

test('reports events with sequence numbers and waits for new ones', async ({ playspan, server }) => {
  const session = await playspan.createSession();
  const initial = await playspan.call('GET', `/v1/sessions/${session.id}/events?after=0`);
  const nextSeq = initial.body.nextSeq;
  const waiting = playspan.call('GET', `/v1/sessions/${session.id}/events?after=${nextSeq - 1}&waitMs=5000`);
  await playspan.command(session, { method: 'navigate', url: server.EMPTY_PAGE });
  const events = (await waiting).body.events;
  expect(events.some(event => event.type === 'navigation')).toBe(true);
});

test('keeps the checked-in protocol schema in sync with protocol.ts', async () => {
  const file = path.join(__dirname, '../../packages/playwright-core/src/tools/server/protocol.v1.schema.json');
  const generated = JSON.stringify(tools.playspanProtocolJSONSchema(), null, 2) + '\n';
  expect(await fs.promises.readFile(file, 'utf8')).toBe(generated);
});

test('refuses an engine that the worker does not offer', async ({ playspan, mcpBrowser }) => {
  const engine = mcpBrowser === 'webkit' ? 'firefox' : 'webkit';
  const result = await playspan.call('POST', '/v1/sessions', { engine, profile: { mode: 'disposable' } });
  expect(result.status).toBe(400);
  expect(result.body.error.code).toBe('engine_unsupported');
});

test('starts a crashed browser again with a new generation and keeps the person in control', async ({ playspan, server }) => {
  test.skip(process.platform !== 'linux', 'finds the browser process through its command line');
  test.skip(process.env.PLAYSPAN_TEST_HEADED === '1', 'a headed session ends when its browser stops (playspan-server-headed.spec.ts)');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.EMPTY_PAGE });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  execFileSync('pkill', ['-KILL', '-f', `sessions/${session.id}/user-data`]);
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}`)).body.browserGeneration, { timeout: 15000 }).toBe(session.browserGeneration + 1);
  const state = await playspan.call('GET', `/v1/sessions/${session.id}`);
  expect(state.body.lifecycle).toBe('ready');
  expect(state.body.control).toEqual(expect.objectContaining({ controller: 'human', generation: take.body.generation }));
  const old = await playspan.command(session, { method: 'getState' }, { controlGeneration: take.body.generation });
  expect(old.body.error.code).toBe('stale_browser_generation');
  const events = await playspan.call('GET', `/v1/sessions/${session.id}/events?after=0`);
  expect(events.body.events.filter(event => event.type === 'browser').map(event => event.data.state)).toEqual(['crashed', 'restarted']);
});
