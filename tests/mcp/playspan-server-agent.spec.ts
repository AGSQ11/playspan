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

import jpeg from 'jpeg-js';

import { test, expect, decodeFrame } from './playspan-server-fixtures';

const secret = 'SYNTHETIC-AGENT-SECRET-6620';

async function stateOf(playspan: any, sessionId: string) {
  return (await playspan.call('GET', `/v1/sessions/${sessionId}`)).body;
}

test('runs page scripts as strings, functions and on elements', async ({ playspan, server }) => {
  server.setContent('/script', '<title>Script</title><p id=p data-n="7">Hello</p>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/script' });
  const expression = await playspan.command(session, { method: 'playwright', action: { name: 'evaluate', expression: 'document.title + "!"', expressionKind: 'string' } });
  expect(expression.body.value).toBe('Script!');
  const fn = await playspan.command(session, { method: 'playwright', action: { name: 'evaluate', expression: 'async (n) => n * 2', expressionKind: 'function', arg: 21 } });
  expect(fn.body.value).toBe(42);
  const element = await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: '#p', operation: 'evaluate', expression: '(el, add) => Number(el.dataset.n) + add', arg: 3 } });
  expect(element.body.value).toBe(10);
  const failing = await playspan.command(session, { method: 'playwright', action: { name: 'evaluate', expression: '() => { throw new Error("boom") }', expressionKind: 'function' } });
  expect(failing.body.ok).toBe(false);
  expect(failing.body.error.message).toContain('boom');
});

test('keeps private and sensitive values out of page script results', async ({ playspan, server }) => {
  server.setContent('/form', '<input id=user aria-label=User autofocus><input id=pw type=password aria-label=Password value="hunter2-SYNTH">', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/form' });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'enter-private', viewerId: viewer.id });
  const refused = await playspan.command(session, { method: 'evaluate', expression: '1' }, { controlGeneration: take.body.generation });
  expect(refused.body.error.code).toBe('private_mode');
  viewer.send({ type: 'input', generation: take.body.generation, input: { kind: 'text', text: secret } });
  viewer.send({ type: 'ping' });
  await viewer.waitForMessage(message => message.type === 'pong');
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  const agent = { ...session, control: returned.body };
  const read = await playspan.command(agent, { method: 'playwright', action: { name: 'evaluate', expression: '() => ({ user: document.querySelector("#user").value, pw: document.querySelector("#pw").value })', expressionKind: 'function' } });
  expect(read.status).toBe(200);
  expect(JSON.stringify(read.body)).not.toContain(secret);
  expect(JSON.stringify(read.body)).not.toContain('hunter2-SYNTH');
});

test('reports a download the agent waited for and serves its bytes', async ({ playspan, server }) => {
  server.setRoute('/file.txt', (_request, response) => {
    response.setHeader('content-type', 'application/octet-stream');
    response.setHeader('content-disposition', 'attachment; filename="report.txt"');
    response.end('synthetic report');
  });
  server.setContent('/dl', '<a id=link href="/file.txt" download>Get</a>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/dl' });
  const waiting = playspan.command(session, { method: 'playwright', action: { name: 'waitForEvent', event: 'download', timeoutMs: 10_000 } });
  await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: '#link', operation: 'click' } });
  const event = await waiting;
  expect(event.body.value.id).toMatch(/^dl_/);
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}/downloads`)).body.downloads.find((item: any) => item.id === event.body.value.id)?.state).toBe('completed');
  const bytes = await fetch(`${playspan.url}/v1/sessions/${session.id}/downloads/${event.body.value.id}`, { headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice' } });
  expect(await bytes.text()).toBe('synthetic report');
});

test('saves the media of an element as a download without navigating', async ({ playspan, server }) => {
  server.setRoute('/pic.png', (_request, response) => {
    response.setHeader('content-type', 'image/png');
    response.end(Buffer.from('synthetic-png'));
  });
  server.setContent('/media', '<title>Media</title><img id=pic src="/pic.png">', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/media' });
  const waiting = playspan.command(session, { method: 'playwright', action: { name: 'waitForEvent', event: 'download', timeoutMs: 10_000 } });
  const saved = await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: '#pic', operation: 'downloadMedia' } });
  expect(saved.body.ok).toBe(true);
  const id = (await waiting).body.value.id;
  const list = (await playspan.call('GET', `/v1/sessions/${session.id}/downloads`)).body.downloads;
  expect(list.find((item: any) => item.id === id)).toEqual(expect.objectContaining({ state: 'completed', suggestedFilename: 'pic.png', sizeBytes: 13 }));
  expect((await playspan.command(session, { method: 'getState' })).body.state.title).toBe('Media');
});

test('lets the agent answer a file chooser with an uploaded file', async ({ playspan, server }) => {
  server.setContent('/upload', '<input type=file id=file style="width:300px;height:100px" onchange="document.title=\'File:\'+this.files[0].name">', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/upload' });
  const viewer = await playspan.viewer(session.id);
  const waiting = playspan.command(session, { method: 'playwright', action: { name: 'waitForEvent', event: 'filechooser', timeoutMs: 10_000 } });
  await playspan.command(session, { method: 'click', x: 100, y: 40 });
  const chooser = (await waiting).body.value;
  expect(chooser).toEqual({ id: expect.stringMatching(/^fc_/), isMultiple: false });
  const upload = await fetch(`${playspan.url}/v1/sessions/${session.id}/uploads?name=notes.txt`, { method: 'POST', headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice', 'content-type': 'application/octet-stream' }, body: 'synthetic notes' });
  const { uploadId } = await upload.json();
  const set = await playspan.command(session, { method: 'playwright', action: { name: 'fileChooserSetFiles', fileChooserId: chooser.id, uploadIds: [uploadId] } });
  expect(set.body.ok).toBe(true);
  await expect.poll(async () => (await playspan.command(session, { method: 'getState' })).body.state.title).toBe('File:notes.txt');
  await viewer.waitForMessage(message => message.type === 'file-chooser-done');
  const again = await playspan.command(session, { method: 'playwright', action: { name: 'fileChooserSetFiles', fileChooserId: chooser.id, uploadIds: [uploadId] } });
  expect(again.body.error.code).toBe('invalid_request');
});

test('scrolls from an element or the viewport centre', async ({ playspan, server }) => {
  server.setContent('/long', '<div style="height:4000px">long</div>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/long' });
  await playspan.command(session, { method: 'domCuaScroll', scrollX: 0, scrollY: 600 });
  await expect.poll(async () => (await playspan.command(session, { method: 'getState' })).body.state.scrollY).toBe(600);
});

test('tells who opened each tab and lets the agent claim the person\'s tab', async ({ playspan, server }) => {
  server.setContent('/opener', '<a id=pop href="/opener" target="_blank">pop</a>', 'text/html');
  const session = await playspan.createSession();
  const agentTab = (await playspan.command(session, { method: 'newTab' })).body.tab;
  expect(agentTab.openedBy).toBe('agent');
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/opener', tabId: agentTab.tabId });
  await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: '#pop', operation: 'click' } });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  viewer.send({ type: 'tab', action: 'new' });
  await expect.poll(async () => (await stateOf(playspan, session.id)).tabs.length).toBe(3);
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  const agent = { ...session, control: returned.body };
  const tabs = (await playspan.command(agent, { method: 'list' })).body.tabs;
  expect(tabs.map((tab: any) => tab.openedBy).sort()).toEqual(['agent', 'page', 'person']);
  const personTab = tabs.find((tab: any) => tab.openedBy === 'person');
  const claimed = await playspan.command(agent, { method: 'claimTab', tabId: personTab.tabId });
  expect(claimed.body.tab).toEqual(expect.objectContaining({ tabId: personTab.tabId, openedBy: 'agent', active: true }));
});

test('records a tab with scripted actions into a WebM file', async ({ playspan, server }) => {
  server.setContent('/rec', '<button id=b style="width:200px;height:80px" onclick="this.textContent=\'Done\'">Go</button>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/rec' });
  const started = await playspan.command(session, { method: 'recordingStart', options: { fps: 10, settleMs: 200, actions: [{ type: 'move', x: 300, y: 300, durationMs: 200 }, { type: 'click', selector: '#b' }, { type: 'wait', durationMs: 300 }] } });
  expect(started.body.recording).toEqual(expect.objectContaining({ status: 'running' }));
  const id = started.body.recording.id;
  await expect.poll(async () => (await playspan.command(session, { method: 'recordingStatus', recordingId: id })).body.recording.status, { timeout: 20_000 }).toBe('completed');
  const job = (await playspan.command(session, { method: 'recordingStatus', recordingId: id })).body.recording;
  expect(job.artifact).toEqual(expect.objectContaining({ mimeType: 'video/webm', fps: 10, width: 1280, height: 720 }));
  const file = await fetch(`${playspan.url}/v1/sessions/${session.id}/recordings/${id}`, { headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice' } });
  const bytes = Buffer.from(await file.arrayBuffer());
  expect(bytes.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
  expect(bytes.length).toBe(job.artifact.sizeBytes);
  const text = await playspan.command(session, { method: 'playwright', action: { name: 'locator', selector: '#b', operation: 'innerText' } });
  expect(text.body.value).toBe('Done');
});

test('discards a recording when a person takes control', async ({ playspan, server }) => {
  server.setContent('/rec', '<p>rec</p>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/rec' });
  const started = await playspan.command(session, { method: 'recordingStart', options: { settleMs: 5_000 } });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  const agent = { ...session, control: returned.body };
  await expect.poll(async () => (await playspan.command(agent, { method: 'recordingStatus', recordingId: started.body.recording.id })).body.recording.status).toBe('failed');
  const job = (await playspan.command(agent, { method: 'recordingStatus', recordingId: started.body.recording.id })).body.recording;
  expect(job.error).toContain('took control');
  const file = await fetch(`${playspan.url}/v1/sessions/${session.id}/recordings/${job.id}`, { headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice' } });
  expect(file.status).toBe(404);
});

// The AI cursor is drawn in the page, so a viewer frame shows it at the agent's last pointer position; the agent's own
// screenshots and snapshots leave it out.
test('shows the AI cursor to viewers but not to the agent', async ({ playspan, server, mcpBrowser }) => {
  test.skip(!!mcpBrowser && mcpBrowser !== 'chromium', 'the action overlay is checked on Chromium');
  server.setContent('/white', '<style>html,body{margin:0;background:#fff;height:100%}</style><div id=t style="height:100%"></div>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/white' });
  const viewer = await playspan.viewer(session.id);
  viewer.send({ type: 'stream', maxWidth: 1280, maxHeight: 720 });
  await playspan.command(session, { method: 'click', x: 400, y: 300 });
  const purpleNear = (image: { width: number, height: number, data: Buffer }, x: number, y: number, scale: number) => {
    for (let dy = 2; dy < 24; dy++) {
      for (let dx = 1; dx < 12; dx++) {
        const px = Math.round((x + dx) * scale);
        const py = Math.round((y + dy) * scale);
        const i = (py * image.width + px) * 4;
        const [r, g, b] = [image.data[i], image.data[i + 1], image.data[i + 2]];
        if (b > 150 && r > 80 && r < 180 && g < 110)
          return true;
      }
    }
    return false;
  };
  const latest = () => {
    const { header, jpeg: bytes } = decodeFrame(viewer.frames[viewer.frames.length - 1]);
    const image = jpeg.decode(bytes, { useTArray: true }) as any;
    return { image, scale: image.width / header.viewportWidth };
  };
  await expect.poll(() => {
    if (!viewer.frames.length)
      return false;
    const { image, scale } = latest();
    return purpleNear(image, 400, 300, scale);
  }, { timeout: 10_000 }).toBe(true);
  const shot = await playspan.command(session, { method: 'screenshot' });
  const { PNG } = require('../../packages/playwright-core/lib/utilsBundle');
  const png = PNG.sync.read(Buffer.from(shot.body.image.base64, 'base64'));
  expect(purpleNear(png, 400, 300, 1)).toBe(false);
  const snapshot = await playspan.command(session, { method: 'snapshot' });
  expect(JSON.stringify(snapshot.body)).not.toContain('x-pw');
  const scripted = await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("x-pw-glass")?.shadowRoot ?? null' });
  expect(scripted.body.value).toBe(null);

  // Off: the cursor is gone from new frames.
  await playspan.command(session, { method: 'setAiCursor', visible: false });
  await playspan.command(session, { method: 'click', x: 600, y: 300 });
  await new Promise(resolve => setTimeout(resolve, 800));
  const after = latest();
  expect(purpleNear(after.image, 600, 300, after.scale)).toBe(false);
});

test('hides the AI cursor while a person has control', async ({ playspan, server, mcpBrowser }) => {
  test.skip(!!mcpBrowser && mcpBrowser !== 'chromium', 'the action overlay is checked on Chromium');
  server.setContent('/white', '<style>html,body{margin:0;background:#fff;height:100%}</style>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/white' });
  const viewer = await playspan.viewer(session.id);
  viewer.send({ type: 'stream', maxWidth: 1280, maxHeight: 720 });
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  viewer.send({ type: 'input', generation: take.body.generation, input: { kind: 'mouse', action: 'click', x: 500, y: 300 } });
  viewer.send({ type: 'ping' });
  await viewer.waitForMessage(message => message.type === 'pong');
  await new Promise(resolve => setTimeout(resolve, 500));
  const frame = viewer.frames[viewer.frames.length - 1] ?? await viewer.waitForFrame();
  const { header, jpeg: bytes } = decodeFrame(frame);
  const image = jpeg.decode(bytes, { useTArray: true }) as any;
  const scale = image.width / header.viewportWidth;
  let purple = false;
  for (let dy = 2; dy < 24 && !purple; dy++) {
    for (let dx = 1; dx < 12; dx++) {
      const i = (Math.round((300 + dy) * scale) * image.width + Math.round((500 + dx) * scale)) * 4;
      if (image.data[i + 2] > 150 && image.data[i] > 80 && image.data[i] < 180 && image.data[i + 1] < 110)
        purple = true;
    }
  }
  expect(purple).toBe(false);
});
