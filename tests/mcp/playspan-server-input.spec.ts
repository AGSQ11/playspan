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

// Every pointer, key, touch, drag and drop event the page receives, in order.
const recorder = `<script>
  window.seen = [];
  const note = (e) => window.seen.push({ type: e.type, x: e.clientX, y: e.clientY, button: e.button, buttons: e.buttons,
    shift: e.shiftKey, ctrl: e.ctrlKey, key: e.key, trusted: e.isTrusted, pointerType: e.pointerType,
    touches: e.touches ? e.touches.length : undefined, target: e.target && e.target.id });
  for (const type of ['mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'wheel', 'keydown', 'keyup', 'touchstart', 'touchmove', 'touchend', 'pointerdown'])
    document.addEventListener(type, note, true);
</script>`;

async function seen(playspan: any, session: any) {
  const result = await playspan.command(session, { method: 'evaluate', expression: 'window.seen' });
  return result.body.value as any[];
}

async function input(playspan: any, session: any, events: any[]) {
  return await playspan.command(session, { method: 'input', events });
}

test('glides the pointer, holds buttons and keys and releases them at the end', async ({ playspan, server }) => {
  server.setContent('/input', `<body style="margin:0;height:2000px">${recorder}<div id=a style="width:600px;height:400px"></div></body>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/input' });
  const started = Date.now();
  const result = await input(playspan, session, [
    { type: 'mouseMove', x: 10, y: 10 },
    { type: 'mouseMove', x: 210, y: 110, steps: 8, durationMs: 400 },
    { type: 'keyDown', key: 'Shift' },
    { type: 'mouseDown', button: 'left' },
    { type: 'mouseMove', x: 260, y: 160, steps: 3 },
    { type: 'mouseUp', button: 'left' },
    // Shift held during the wheel would scroll sideways, as for a person.
    { type: 'keyUp', key: 'Shift' },
    { type: 'click', x: 300, y: 200, clickCount: 2 },
    { type: 'wheel', deltaY: 300 },
    { type: 'keyDown', key: 'Control' },
  ]);
  expect(result.body.ok).toBe(true);
  expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  const events = await seen(playspan, session);
  const moves = events.filter(event => event.type === 'mousemove');
  expect(moves.length).toBeGreaterThanOrEqual(8);
  expect(moves.every(event => event.trusted)).toBe(true);
  const down = events.find(event => event.type === 'mousedown');
  expect(down).toMatchObject({ x: 210, y: 110, shift: true, button: 0 });
  const dragged = events.filter(event => event.type === 'mousemove' && event.buttons === 1);
  expect(dragged.length).toBeGreaterThanOrEqual(3);
  expect(events.some(event => event.type === 'dblclick' && event.x === 300)).toBe(true);
  expect(events.some(event => event.type === 'wheel')).toBe(true);
  // Control was still held when the list ended and was released.
  const ups = events.filter(event => event.type === 'keyup').map(event => event.key);
  expect(ups).toEqual(['Shift', 'Control']);
  await expect.poll(async () => (await playspan.command(session, { method: 'getState' })).body.state.scrollY).toBeGreaterThan(0);
});

test('drags between HTML5 drop zones with the mouse', async ({ playspan, server }) => {
  server.setContent('/dnd', `<div id=card draggable=true style="position:absolute;left:20px;top:20px;width:80px;height:40px;background:#ccc">Card</div>
    <div id=zone style="position:absolute;left:300px;top:20px;width:200px;height:200px;border:1px solid"></div>
    <script>
      card.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'card'));
      zone.addEventListener('dragover', e => e.preventDefault());
      zone.addEventListener('drop', e => { e.preventDefault(); document.title = 'dropped:' + e.dataTransfer.getData('text/plain'); });
    </script>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/dnd' });
  const result = await input(playspan, session, [
    { type: 'mouseMove', x: 60, y: 40 },
    { type: 'mouseDown' },
    { type: 'mouseMove', x: 200, y: 80, steps: 5, durationMs: 200 },
    { type: 'mouseMove', x: 400, y: 120, steps: 5, durationMs: 200 },
    { type: 'mouseUp' },
  ]);
  expect(result.body.ok).toBe(true);
  await expect.poll(async () => (await playspan.command(session, { method: 'getState' })).body.state.title).toBe('dropped:card');
});

test('types with a delay, inserts text and presses combinations', async ({ playspan, server }) => {
  server.setContent('/keys', `${recorder}<input id=field autofocus>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/keys' });
  const started = Date.now();
  const result = await input(playspan, session, [
    { type: 'click', x: 50, y: 10 },
    { type: 'type', text: 'abc', delayMs: 60 },
    { type: 'insertText', text: '-ünï' },
    { type: 'press', key: 'Shift+ArrowLeft' },
    { type: 'press', key: 'Backspace' },
  ]);
  expect(result.body.ok).toBe(true);
  expect(Date.now() - started).toBeGreaterThanOrEqual(180);
  const value = await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#field").value' });
  expect(value.body.value).toBe('abc-ün');
  const events = await seen(playspan, session);
  expect(events.filter(event => event.type === 'keydown' && /^[abc]$/.test(event.key)).map(event => event.key)).toEqual(['a', 'b', 'c']);
});

test('copies, cuts and pastes with the agent clipboard', async ({ playspan, server }) => {
  server.setContent('/clip', `<input id=from value="synthetic words"><input id=to><input id=pw type=password value="hunter2-SYNTH">
    <div id=rich contenteditable onpaste="event.preventDefault(); this.textContent = 'handled:' + event.clipboardData.getData('text/plain')"></div>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/clip' });
  await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#from").focus(), document.querySelector("#from").select()' });
  expect((await input(playspan, session, [{ type: 'press', key: 'ControlOrMeta+C' }])).body.ok).toBe(true);
  expect((await playspan.command(session, { method: 'clipboardRead' })).body.value).toBe('synthetic words');

  await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#to").focus()' });
  await input(playspan, session, [{ type: 'keyDown', key: 'Control' }, { type: 'keyDown', key: 'v' }, { type: 'keyUp', key: 'v' }, { type: 'keyUp', key: 'Control' }]);
  expect((await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#to").value' })).body.value).toBe('synthetic words');

  await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#to").select()' });
  await input(playspan, session, [{ type: 'press', key: 'Control+x' }]);
  expect((await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#to").value' })).body.value).toBe('');
  expect((await playspan.command(session, { method: 'clipboardRead' })).body.value).toBe('synthetic words');

  await playspan.command(session, { method: 'clipboardWrite', text: 'from the agent' });
  await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#rich").focus()' });
  await input(playspan, session, [{ type: 'press', key: 'Meta+V' }]);
  expect((await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#rich").textContent' })).body.value).toBe('handled:from the agent');

  // A password field never copies.
  await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#pw").focus(), document.querySelector("#pw").select()' });
  await input(playspan, session, [{ type: 'press', key: 'Control+C' }]);
  expect((await playspan.command(session, { method: 'clipboardRead' })).body.value).toBe('');
});

test('drops an uploaded file onto a drop zone', async ({ playspan, server }) => {
  server.setContent('/drop', `<div id=zone style="width:300px;height:300px;border:1px solid"></div>
    <script>
      zone.addEventListener('dragover', e => e.preventDefault());
      zone.addEventListener('drop', async e => { e.preventDefault(); const f = e.dataTransfer.files[0]; document.title = f.name + ':' + f.size + ':' + (await f.text()); });
    </script>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/drop' });
  const upload = await fetch(`${playspan.url}/v1/sessions/${session.id}/uploads?name=notes.txt`, { method: 'POST', headers: { 'authorization': `Bearer ${playspan.token}`, 'playspan-subject': 'user:alice', 'content-type': 'application/octet-stream' }, body: 'synthetic notes' });
  const { uploadId } = await upload.json();
  const result = await input(playspan, session, [{ type: 'dropFiles', x: 150, y: 150, uploadIds: [uploadId] }]);
  expect(result.body.ok).toBe(true);
  await expect.poll(async () => (await playspan.command(session, { method: 'getState' })).body.state.title).toBe('notes.txt:15:synthetic notes');
});

test('sends touch gestures as touch input on Chromium and refuses them elsewhere', async ({ playspan, server, mcpBrowser }) => {
  server.setContent('/touch', `<body style="margin:0;height:600px">${recorder}</body>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/touch' });
  const gestures = [
    { type: 'tap', x: 40, y: 40 },
    { type: 'longPress', x: 60, y: 60, durationMs: 100 },
    { type: 'swipe', from: { x: 100, y: 300 }, to: { x: 100, y: 100 }, steps: 4, durationMs: 100 },
    { type: 'pinch', x: 200, y: 200, scale: 2, steps: 3, durationMs: 60 },
  ];
  const result = await input(playspan, session, gestures);
  if (mcpBrowser && mcpBrowser !== 'chromium') {
    expect(result.body.error.code).toBe('capability_unsupported');
    expect(await seen(playspan, session)).toEqual([]);
    return;
  }
  expect(result.body.ok).toBe(true);
  const events = await seen(playspan, session);
  // One touchstart for each finger: tap, long press, swipe and the two fingers of the pinch.
  expect(events.filter(event => event.type === 'touchstart')).toHaveLength(5);
  expect(events.filter(event => event.type === 'touchmove').length).toBeGreaterThanOrEqual(7);
  expect(events.some(event => event.type === 'touchmove' && event.touches === 2)).toBe(true);
  expect(events.some(event => event.type === 'pointerdown' && event.pointerType === 'touch')).toBe(true);
});

test('refuses an invalid list before any event and names the event that failed', async ({ playspan, server }) => {
  server.setContent('/refuse', `${recorder}<p>x</p>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/refuse' });
  const tooLong = await input(playspan, session, [{ type: 'mouseMove', x: 5, y: 5 }, { type: 'wait', durationMs: 30_000 }, { type: 'wait', durationMs: 30_000 }]);
  expect(tooLong.body.error.code).toBe('invalid_request');
  const unknown = await input(playspan, session, [{ type: 'teleport', x: 1, y: 1 }]);
  expect(unknown.status).toBe(400);
  expect(await seen(playspan, session)).toEqual([]);
  const failing = await input(playspan, session, [{ type: 'keyDown', key: 'Shift' }, { type: 'dropFiles', x: 1, y: 1, uploadIds: ['up_missing'] }]);
  expect(failing.body.error.message).toContain('Input event 1 (dropFiles)');
  const keys = (await seen(playspan, session)).filter(event => event.type.startsWith('key')).map(event => `${event.type}:${event.key}`);
  expect(keys).toEqual(['keydown:Shift', 'keyup:Shift']);
});

test('refuses input while a person has control and in an observe-only session', async ({ playspan, server }) => {
  server.setContent('/control', '<p>x</p>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/control' });
  const viewer = await playspan.viewer(session.id);
  await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  const refused = await input(playspan, session, [{ type: 'click', x: 1, y: 1 }]);
  expect(refused.body.error.code).toMatch(/human_control|stale_control/);
  const observing = await playspan.createSession({ policy: { interaction: 'observe' } });
  const observe = await input(playspan, observing, [{ type: 'click', x: 1, y: 1 }]);
  expect(observe.body.error.code).toBe('observe_only');
  // The agent's clipboard is not the page: it stays usable in an observe-only session.
  expect((await playspan.command(observing, { method: 'clipboardWrite', text: 'kept' })).body.ok).toBe(true);
});

// The AI cursor follows the list's pointer: a viewer frame shows it where the glide ended, and keys do not wait for it.
test('draws the AI cursor along an input list', async ({ playspan, server, mcpBrowser }) => {
  test.skip(!!mcpBrowser && mcpBrowser !== 'chromium', 'the action overlay is checked on Chromium');
  server.setContent('/white', '<style>html,body{margin:0;background:#fff;height:100%}</style><input id=f style="position:absolute;left:0;top:0">', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/white' });
  const viewer = await playspan.viewer(session.id);
  viewer.send({ type: 'stream', maxWidth: 1280, maxHeight: 720 });
  await input(playspan, session, [{ type: 'mouseMove', x: 100, y: 100 }, { type: 'mouseMove', x: 500, y: 350, durationMs: 500 }]);
  const purpleNear = (image: { width: number, height: number, data: Buffer }, x: number, y: number, scale: number) => {
    for (let dy = 2; dy < 24; dy++) {
      for (let dx = 1; dx < 12; dx++) {
        const i = (Math.round((y + dy) * scale) * image.width + Math.round((x + dx) * scale)) * 4;
        const [r, g, b] = [image.data[i], image.data[i + 1], image.data[i + 2]];
        if (b > 150 && r > 80 && r < 180 && g < 110)
          return true;
      }
    }
    return false;
  };
  await expect.poll(() => {
    if (!viewer.frames.length)
      return false;
    const { header, jpeg: bytes } = decodeFrame(viewer.frames[viewer.frames.length - 1]);
    const image = jpeg.decode(bytes, { useTArray: true }) as any;
    return purpleNear(image, 500, 350, image.width / header.viewportWidth);
  }, { timeout: 10_000 }).toBe(true);
  await playspan.command(session, { method: 'evaluate', expression: 'document.querySelector("#f").focus()' });
  const started = Date.now();
  await input(playspan, session, Array.from({ length: 40 }, (_, i) => ({ type: i % 2 ? 'keyUp' : 'keyDown', key: 'a' })));
  expect(Date.now() - started).toBeLessThan(4_000);
});
