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

import { execFileSync, spawn } from 'child_process';

import { test as baseTest, expect } from './playspan-server-fixtures';

// Each test worker gets its own virtual display when Xvfb is installed, so windows of parallel workers never cover
// each other and a click reaches the window it was aimed at. The display number comes back on a pipe (-displayfd),
// so two workers never pick the same number.
const test = baseTest.extend<{}, { privateDisplay: void }>({
  privateDisplay: [async ({}, use) => {
    let xvfb: ReturnType<typeof spawn> | undefined;
    if (process.platform === 'linux' && hasProgram('Xvfb')) {
      xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
      const display = await new Promise<string>((resolve, reject) => {
        let text = '';
        xvfb!.stdio[3]!.on('data', chunk => {
          text += String(chunk);
          if (text.includes('\n'))
            resolve(text.trim());
        });
        xvfb!.once('exit', code => reject(new Error(`Xvfb exited with ${code}`)));
      });
      process.env.DISPLAY = ':' + display;
    }
    await use();
    xvfb?.kill();
  }, { scope: 'worker', auto: true }],
});

function hasProgram(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Headed browsers need a display (run under xvfb-run on a machine without a screen). The window tests drive the
// real window with xdotool, which works on X11 only.
const hasDisplay = () => !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;
const hasXdotool = () => !!process.env.DISPLAY && hasProgram('xdotool');

test.use({ playspanOptions: { headless: false } });
test.skip(({ mcpBrowser }) => !!mcpBrowser && mcpBrowser !== 'chromium', 'The headed tests cover Chromium, the engine the bundled worker runs');

const secret = 'SYNTHETIC-WINDOW-SECRET-4410';

// xdotool exits with 1 when no window matches.
function searchWindows(name: string): string[] {
  try {
    return execFileSync('xdotool', ['search', '--name', name], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function windowFor(title: string): string {
  const ids = searchWindows(title);
  if (!ids.length)
    throw new Error(`No window shows "${title}"`);
  return ids[ids.length - 1];
}

function windowNames(prefix: string): string[] {
  return searchWindows(prefix).map(id => execFileSync('xdotool', ['getwindowname', id], { encoding: 'utf8' }).trim().replace(/ - .*$/, ''));
}

// Clicks inside the page area of the window: below the browser toolbar, inside the viewport.
function clickWindow(title: string, x = 300, y = 300) {
  const id = windowFor(title);
  execFileSync('xdotool', ['mousemove', '--window', id, String(x), String(y + 90)]);
  execFileSync('xdotool', ['click', '1']);
}

async function controlOf(playspan: any, sessionId: string) {
  return (await playspan.call('GET', `/v1/sessions/${sessionId}`)).body.control;
}

test('runs the full Chromium build with a window', async ({ playspan, server }) => {
  test.skip(!hasDisplay(), 'needs a display');
  server.setContent('/ua', '<title>ua</title><script>document.title = navigator.userAgent</script>', 'text/html');
  const info = await playspan.call('GET', '/v1/server');
  expect(info.body.engines[0]).toEqual(expect.objectContaining({ name: 'chromium', installed: true }));
  expect(info.body.health.issues.map((issue: any) => issue.code)).not.toContain('display_unavailable');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/ua' });
  const state = await playspan.command(session, { method: 'getState' });
  expect(state.body.state.title).toContain('Chrome/');
  expect(state.body.state.title).not.toContain('HeadlessChrome');
  if (hasXdotool())
    expect(windowFor('Chrome/')).toBeTruthy();
});

test('refuses a headed session on Linux without a display', async ({ startPlaySpan }) => {
  test.skip(process.platform !== 'linux', 'only Linux can lack a display');
  const saved = { DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY };
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  try {
    const playspan = await startPlaySpan();
    const info = await playspan.call('GET', '/v1/server');
    expect(info.body.health.status).toBe('unavailable');
    expect(info.body.health.issues).toContainEqual(expect.objectContaining({ code: 'display_unavailable' }));
    const created = await playspan.call('POST', '/v1/sessions', { profile: { mode: 'disposable' } });
    expect(created.status).toBe(503);
    expect(created.body.error.code).toBe('display_unavailable');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value !== undefined)
        process.env[name] = value;
    }
  }
});

test('leaves the window alone when the agent switches tabs under focus policy never', async ({ startPlaySpan, server }) => {
  test.skip(!hasXdotool(), 'needs X11 and xdotool');
  // Playwright reports every page as visible and focused, so the window title tells which tab the window shows.
  for (const [focusPolicy, shown] of [['never', 'second'], ['agent', 'first']] as const) {
    const run = `focus-${focusPolicy}-${Date.now()}`;
    server.setContent(`/${run}-first`, `<title>${run}-first</title>`, 'text/html');
    server.setContent(`/${run}-second`, `<title>${run}-second</title>`, 'text/html');
    const playspan = await startPlaySpan({ focusPolicy });
    const session = await playspan.createSession();
    const first = await playspan.command(session, { method: 'newTab' });
    await playspan.command(session, { method: 'navigate', url: `${server.PREFIX}/${run}-first`, tabId: first.body.tab.tabId });
    const second = await playspan.command(session, { method: 'newTab' });
    await playspan.command(session, { method: 'navigate', url: `${server.PREFIX}/${run}-second`, tabId: second.body.tab.tabId });
    await expect.poll(() => windowNames(run)).toEqual([`${run}-second`]);
    await playspan.command(session, { method: 'activateTab', tabId: first.body.tab.tabId });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(windowNames(run), focusPolicy).toEqual([`${run}-${shown}`]);
  }
});

test('gives control to the person who uses the browser window', async ({ playspan, server }) => {
  test.skip(!hasXdotool(), 'needs X11 and xdotool');
  const title = 'window-takeover-' + Date.now();
  server.setContent('/area', `<title>${title}</title><button id=area style="position:fixed;inset:0" onclick="this.textContent='clicked'">area</button>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/area' });
  const viewer = await playspan.viewer(session.id);

  // The agent's own input reaches the page as trusted events too; it must not count as the person.
  const snapshot = await playspan.command(session, { method: 'snapshot' });
  const ref = snapshot.body.snapshot.elements.find((element: any) => element.tag === 'button').ref;
  await playspan.command(session, { method: 'click', ref });
  await new Promise(resolve => setTimeout(resolve, 800));
  expect((await controlOf(playspan, session.id)).controller).toBe('agent');

  await new Promise(resolve => setTimeout(resolve, 500));
  clickWindow(title);
  await expect.poll(async () => (await controlOf(playspan, session.id)).controller).toBe('human');
  const control = await controlOf(playspan, session.id);
  expect(control).toEqual(expect.objectContaining({ humanSource: 'window', generation: session.control.generation + 1, controllerConnected: true }));
  expect(control.humanViewerId).toBeUndefined();
  await viewer.waitForMessage(message => message.type === 'session' && message.session.control.humanSource === 'window');

  const refused = await playspan.command(session, { method: 'getState' }, { controlGeneration: control.generation });
  expect(refused.body.error.code).toBe('human_control');

  // A viewer can take control from the window, and returning gives it back to the agent.
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: control.generation, viewerId: viewer.id });
  expect(take.body).toEqual(expect.objectContaining({ controller: 'human', humanSource: 'viewer', humanViewerId: viewer.id }));
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  expect(returned.body.controller).toBe('agent');
  expect(returned.body.humanSource).toBeUndefined();
  const state = await playspan.command(session, { method: 'getState' }, { controlGeneration: returned.body.generation });
  expect(state.status).toBe(200);
});

test('answers a request for help when the person uses the window', async ({ playspan, server }) => {
  test.skip(!hasXdotool(), 'needs X11 and xdotool');
  const title = 'window-help-' + Date.now();
  server.setContent('/help', `<title>${title}</title><div style="position:fixed;inset:0">help</div>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/help' });
  const asked = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'request-human', reason: 'Solve the check' });
  expect(asked.body.waitingForHuman).toBeTruthy();
  await new Promise(resolve => setTimeout(resolve, 500));
  clickWindow(title);
  await expect.poll(async () => (await controlOf(playspan, session.id)).controller).toBe('human');
  const control = await controlOf(playspan, session.id);
  expect(control.waitingForHuman).toBeUndefined();
  expect(control.paused).toBe(false);
});

test('ignores input a viewer sends while it has control', async ({ playspan, server }) => {
  test.skip(!hasDisplay(), 'needs a display');
  server.setContent('/viewer', '<div style="position:fixed;inset:0">viewer</div>', 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/viewer' });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  viewer.send({ type: 'input', generation: take.body.generation, input: { kind: 'mouse', action: 'click', x: 200, y: 200 } });
  viewer.send({ type: 'input', generation: take.body.generation, input: { kind: 'text', text: 'abc' } });
  viewer.send({ type: 'ping' });
  await viewer.waitForMessage(message => message.type === 'pong');
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(await controlOf(playspan, session.id)).toEqual(expect.objectContaining({ controller: 'human', humanSource: 'viewer', humanViewerId: viewer.id, generation: take.body.generation }));
});

test('keeps text typed at the window during private mode out of agent results', async ({ playspan, server }) => {
  test.skip(!hasXdotool(), 'needs X11 and xdotool');
  const title = 'window-private-' + Date.now();
  server.setContent('/form', `<title>${title}</title><input id=user aria-label=User style="position:fixed;left:0;top:0;width:100%;height:100%;font-size:40px">`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/form' });
  const viewer = await playspan.viewer(session.id);
  const take = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.id });
  await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'enter-private', viewerId: viewer.id });
  await new Promise(resolve => setTimeout(resolve, 500));
  clickWindow(title);
  execFileSync('xdotool', ['type', '--delay', '20', secret]);
  await new Promise(resolve => setTimeout(resolve, 500));
  await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'exit-private', viewerId: viewer.id });
  const returned = await playspan.call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: take.body.generation });
  const agent = { ...session, control: returned.body };
  const results = [
    await playspan.command(agent, { method: 'snapshot' }),
    await playspan.command(agent, { method: 'playwright', action: { name: 'locator', selector: '#user', operation: 'getAttribute', attribute: 'value' } }),
    await playspan.command(agent, { method: 'playwright', action: { name: 'domSnapshot' } }),
  ];
  for (const result of results) {
    expect(result.status).toBe(200);
    expect(JSON.stringify(result.body)).not.toContain(secret);
  }
  expect(results[0].body.snapshot.elements.find((element: any) => element.name === 'User').value).toBe('[hidden]');
});

test('ends a headed session when the person closes its window', async ({ playspan, server }) => {
  test.skip(!hasXdotool(), 'needs X11 and xdotool');
  const title = 'window-close-' + Date.now();
  server.setContent('/close', `<title>${title}</title><div style="position:fixed;inset:0">close</div>`, 'text/html');
  const session = await playspan.createSession();
  await playspan.command(session, { method: 'navigate', url: server.PREFIX + '/close' });
  const viewer = await playspan.viewer(session.id);
  clickWindow(title);
  execFileSync('xdotool', ['key', 'ctrl+shift+w']);
  await expect.poll(async () => (await playspan.call('GET', `/v1/sessions/${session.id}`)).body.lifecycle, { timeout: 15000 }).toBe('terminated');
  const state = await playspan.call('GET', `/v1/sessions/${session.id}`);
  expect(state.body.endReason).toBe('browser_closed');
  // No new window was opened for the session.
  expect(searchWindows(title)).toEqual([]);
  await viewer.waitForMessage(message => message.type === 'session' && message.session.endReason === 'browser_closed');
});

test('brings the session window to the front on request', async ({ startPlaySpan, server }) => {
  test.skip(!hasXdotool(), 'needs X11 and xdotool');
  const run = `show-${Date.now()}`;
  server.setContent(`/${run}-first`, `<title>${run}-first</title>`, 'text/html');
  server.setContent(`/${run}-second`, `<title>${run}-second</title>`, 'text/html');
  const playspan = await startPlaySpan({ focusPolicy: 'never' });
  const session = await playspan.createSession();
  const first = await playspan.command(session, { method: 'newTab' });
  await playspan.command(session, { method: 'navigate', url: `${server.PREFIX}/${run}-first`, tabId: first.body.tab.tabId });
  const second = await playspan.command(session, { method: 'newTab' });
  await playspan.command(session, { method: 'navigate', url: `${server.PREFIX}/${run}-second`, tabId: second.body.tab.tabId });
  await playspan.command(session, { method: 'activateTab', tabId: first.body.tab.tabId });
  await expect.poll(() => windowNames(run)).toEqual([`${run}-second`]);
  const shown = await playspan.call('POST', `/v1/sessions/${session.id}/window/show`);
  expect(shown.body).toEqual({ shown: true });
  await expect.poll(() => windowNames(run)).toEqual([`${run}-first`]);
  const info = await playspan.call('GET', '/v1/server');
  expect(info.body.features).toContain('window');
});

test('has no window to show when headless', async ({ startPlaySpan }) => {
  const playspan = await startPlaySpan({ headless: true });
  const session = await playspan.createSession();
  const shown = await playspan.call('POST', `/v1/sessions/${session.id}/window/show`);
  expect(shown.status).toBe(400);
  expect(shown.body.error.code).toBe('capability_unsupported');
  expect((await playspan.call('GET', '/v1/server')).body.features).not.toContain('window');
});
