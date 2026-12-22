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

import { test, expect, decodeFrame } from './playspan-server-fixtures';

const secret = 'SYNTHETIC-SECRET-7731';
const formPage = '<title>Sign in</title><h1>Sign in</h1><input id=user aria-label=User autofocus><input id=pw type=password aria-label=Password><button onclick="document.querySelector(\'h1\').textContent=\'Signed in\'">Continue</button>';

test('sends frames of the page to a viewer and keeps the session when the viewer closes', async ({ playspan, server }) => {
  server.setContent('/page', '<body style="background:#4a8">Frame</body>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/page' });
  const viewer = await playspan.viewer(session.id);
  const frame = viewer.frames[0] ?? await viewer.waitForFrame();
  const { header, jpeg } = decodeFrame(frame);
  expect(header.format).toBe('jpeg');
  expect(header.viewportWidth).toBe(1280);
  expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8');
  await viewer.close();
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}`)).body.viewers).toBe(0);
  const state = await playspan.call('GET', `/v1/sessions/${session.id}`);
  expect(state.body.lifecycle).toBe('ready');
});

test('gives control to one person and refuses the agent while the person has it', async ({ playspan }) => {
  const session = await playspan.createSession();
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  expect(take.body).toEqual(expect.objectContaining({ controller: 'human', humanViewerId: viewer.id, generation: session.control.generation + 1 }));
  const command = await playspan.command(session, { method: 'getState' }, { controlGeneration: take.body.generation });
  expect(command.body.error.code).toBe('human_control');
});

test('lets exactly one of two takeovers with the same generation win', async ({ playspan }) => {
  const session = await playspan.createSession();
  const first = await playspan.viewer(session.id);
  const second = await playspan.viewer(session.id);
  const results = await Promise.all([first, second].map(viewer => playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id })));
  expect(results.map(result => result.status).sort()).toEqual([200, 409]);
  expect(results.find(result => result.status === 409)!.body.error.code).toBe('stale_control');
});

test('refuses input from a viewer without control', async ({ playspan }) => {
  const session = await playspan.createSession();
  const viewer = await playspan.viewer(session.id);
  viewer.send({ type: 'input', generation: session.control.generation, input: { kind: 'text', text: 'hello' } });
  const rejected = await viewer.waitForMessage(message => message.type === 'input-rejected');
  expect(rejected.error.code).toBe('forbidden');
});

test('returns control to the agent, which observes the page again and sees what the person typed', async ({ playspan, server }) => {
  server.setContent('/form', formPage, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/form' });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  viewer.send({ type: 'input', generation: take.body.generation, input: { kind: 'text', text: 'alice@example.test' } });
  viewer.send({ type: 'ping', at: 1 });
  await viewer.waitForMessage(message => message.type === 'pong');
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  expect(returned.body.controller).toBe('agent');
  const stale = await playspan.command(session, { method: 'snapshot' });
  expect(stale.body.error.code).toBe('stale_control');
  const fresh = await playspan.command(session, { method: 'snapshot' }, { controlGeneration: stale.body.control.generation });
  expect(fresh.body.snapshot.elements.find(element => element.name === 'User').value).toBe('alice@example.test');
});

test('keeps private input out of every agent result and suspends other viewers', async ({ playspan, server }) => {
  server.setContent('/form', formPage, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/form' });
  const controller = await playspan.viewer(session.id);
  const watcher = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: controller.id });
  await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'enter-private', viewerId: controller.id });
  await watcher.waitForMessage(message => message.type === 'stream-state' && message.state === 'suspended-private');
  const framesBefore = watcher.frames.length;
  const blocked = await playspan.command(session, { method: 'screenshot' }, { controlGeneration: take.body.generation });
  expect(blocked.body.error.code).toBe('private_mode');
  controller.send({ type: 'input', generation: take.body.generation, input: { kind: 'text', text: secret } });
  controller.send({ type: 'input', generation: take.body.generation, input: { kind: 'key', action: 'press', key: 'Tab' } });
  controller.send({ type: 'input', generation: take.body.generation, input: { kind: 'text', text: secret + '-pw' } });
  controller.send({ type: 'ping' });
  await controller.waitForMessage(message => message.type === 'pong');
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(watcher.frames.length).toBe(framesBefore);
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  const agent = { ...session, control: returned.body };
  const results = [
    await playspan.command(agent, { method: 'snapshot' }),
    await playspan.command(agent, { method: 'playwright', action: { name: 'domSnapshot' } }),
    await playspan.command(agent, { method: 'playwright', action: { name: 'locator', selector: '#user', operation: 'getAttribute', attribute: 'value' } }),
    await playspan.command(agent, { method: 'screenshot' }),
    await playspan.call('GET', `/v1/sessions/${session.id}/events?after=0`),
    await playspan.call('GET', `/v1/diagnostics`),
  ];
  for (const result of results) {
    expect(result.status).toBe(200);
    expect(JSON.stringify(result.body)).not.toContain(secret);
  }
  expect(results[0].body.snapshot.elements.find(element => element.name === 'User').value).toBe('[hidden]');
  const stored = await fs.promises.readdir(playspan.dataDir, { recursive: true });
  for (const file of stored) {
    const full = `${playspan.dataDir}/${file}`;
    // The browser profile is the browser's own storage; everything PlaySpan writes is checked. Browser lock files
    // come and go while the browser runs, so a file that vanished is skipped.
    if (full.includes('/user-data/') || !fs.lstatSync(full, { throwIfNoEntry: false })?.isFile())
      continue;
    expect(fs.readFileSync(full, 'utf8')).not.toContain(secret);
  }
});

test('keeps control with the person when their viewer disconnects', async ({ playspan }) => {
  const session = await playspan.createSession();
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  await viewer.close();
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}`)).body.control.controllerConnected).toBe(false);
  const state = await playspan.call('GET', `/v1/sessions/${session.id}`);
  expect(state.body.control.controller).toBe('human');
  const command = await playspan.command(session, { method: 'getState' }, { controlGeneration: take.body.generation });
  expect(command.body.error.code).toBe('human_control');
  const back = await playspan.viewer(session.id, { viewerId: viewer.id });
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}`)).body.control.controllerConnected).toBe(true);
  await back.close();
});

test('pauses and resumes the agent', async ({ playspan }) => {
  const session = await playspan.createSession();
  const paused = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'pause' });
  expect(paused.body).toEqual(expect.objectContaining({ controller: 'none', paused: true }));
  const refused = await playspan.command(session, { method: 'getState' }, { controlGeneration: paused.body.generation });
  expect(refused.body.error.code).toBe('session_paused');
  const resumed = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'resume' });
  const allowed = await playspan.command(session, { method: 'getState' }, { controlGeneration: resumed.body.generation });
  expect(allowed.status).toBe(200);
});

test('marks a session as waiting for the person when the agent asks for help', async ({ playspan }) => {
  const session = await playspan.createSession();
  const waiting = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'request-human', reason: 'Sign in to the test site' });
  expect(waiting.body.waitingForHuman.reason).toBe('Sign in to the test site');
  const refused = await playspan.command(session, { method: 'getState' }, { controlGeneration: waiting.body.generation });
  expect(refused.body.error.code).toBe('session_paused');
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: waiting.body.generation, viewerId: viewer.id });
  expect(take.body.waitingForHuman).toBeUndefined();
});

test('cancels an agent command that runs when a person takes control', async ({ playspan, server }) => {
  server.setRoute('/slow', () => {});
  const session = await playspan.createSession();
  const viewer = await playspan.viewer(session.id);
  const running = playspan.command(session, { method: 'navigate', url: server.PREFIX + '/slow' });
  await new Promise(resolve => setTimeout(resolve, 300));
  await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  const result = await running;
  expect(result.body.error.code).toBe('stale_control');
  expect(result.body.error.sideEffect).toBe('uncertain');
});

test('answers a ping only after the input sent before it reached the page', async ({ playspan, server }) => {
  server.setContent('/type', '<input id=field aria-label=Field autofocus>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/type' });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  for (const text of ['one ', 'two ', 'three'])
    viewer.send({ type: 'input', generation: take.body.generation, input: { kind: 'text', text } });
  viewer.send({ type: 'ping' });
  await viewer.waitForMessage(message => message.type === 'pong');
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  const value = await playspan.command({ ...session, control: returned.body }, { method: 'playwright', action: { name: 'locator', selector: '#field', operation: 'getAttribute', attribute: 'value' } });
  const read = await playspan.command({ ...session, control: returned.body }, { method: 'playwright', action: { name: 'evaluate', expression: 'document.querySelector("#field").value', expressionKind: 'string' } });
  expect(value.status).toBe(200);
  expect(read.body.value).toBe('one two three');
});
