#!/usr/bin/env node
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

// Measures the PlaySpan browser service on this host with local pages only. Run after `npm run build`:
//   node utils/playspan-server/measure.js [--json out.json]
// Every number is measured on the machine it runs on; PLAYSPAN-SERVER.md records one run and its host.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const { tools } = require(path.join(root, 'packages', 'playwright-core', 'lib', 'coreBundle.js'));
const WebSocket = require(path.join(root, 'node_modules', 'ws'));

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const pages = {
  '/animated': `<title>Animated</title><style>@keyframes m{from{transform:translateX(0)}to{transform:translateX(600px)}}
    #box{width:120px;height:120px;background:#3a7;animation:m 2s linear infinite alternate}</style><div id=box></div>
    <button id=toggle style="position:fixed;left:20px;top:300px;width:300px;height:120px" onclick="document.body.style.background=document.body.style.background==='black'?'white':'black'">Toggle</button>`,
  '/list': `<title>List</title><ul>${Array.from({ length: 200 }, (_, i) => `<li>Item ${i} with a short description</li>`).join('')}</ul><button>Action</button>
    <script>document.addEventListener('keydown', () => { document.querySelector('li').textContent = 'Changed item'; })</script>`,
  '/static': `<title>Static</title><button id=toggle style="position:fixed;left:20px;top:300px;width:300px;height:120px" onclick="document.body.style.background=document.body.style.background==='black'?'white':'black'">Toggle</button>`,
  '/long': `<title>Long</title>${Array.from({ length: 200 }, (_, i) => `<section><h2>Section ${i}</h2><p>Paragraph ${i} with some text about item ${i}.</p><a href="#s${i}">Link ${i}</a> <button onclick="this.previousElementSibling.textContent='Visited ${i}'">Action ${i}</button></section>`).join('')}`,
};

function rssOfSession(sessionId) {
  if (process.platform !== 'linux')
    return undefined;
  let total = 0;
  for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!cmdline.includes(`sessions/${sessionId}/`) && !cmdline.includes(`sessions\\${sessionId}\\`))
        continue;
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const match = /VmRSS:\s+(\d+) kB/.exec(status);
      if (match)
        total += Number(match[1]) * 1024;
    } catch {
    }
  }
  return total;
}

function browserProcessCount() {
  if (process.platform !== 'linux')
    return undefined;
  return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('playspan-measure-');
    } catch {
      return false;
    }
  }).length;
}

async function main() {
  const out = {};
  const site = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(pages[request.url] ?? '<title>Empty</title>');
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const siteUrl = `http://127.0.0.1:${site.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playspan-measure-'));
  const token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(path.join(dataDir, 'tokens.json'), JSON.stringify({ version: 1, clients: [{ id: 'measure', tokenSha256: crypto.createHash('sha256').update(token).digest('hex'), roles: ['client'] }] }));
  // PLAYSPAN_MEASURE_HEADED=1 measures headed sessions (run under xvfb-run on a host without a screen).
  const headless = process.env.PLAYSPAN_MEASURE_HEADED !== '1';
  const server = await tools.startPlaySpanServer({ port: 0, dataDir, headless, network: { allowPrivateNetworks: true }, limits: { maxSessions: 8, maxSessionsPerSubject: 8 } }, {});
  const headers = { 'authorization': `Bearer ${token}`, 'playspan-subject': 'measure', 'content-type': 'application/json' };
  const call = async (method, urlPath, body) => {
    const response = await fetch(server.url + urlPath, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return await response.json();
  };
  const command = async (session, cmd) => call('POST', `/v1/sessions/${session.id}/commands`, { requestId: crypto.randomUUID(), command: cmd, controlGeneration: session.control.generation, browserGeneration: session.browserGeneration });
  const openViewer = async (sessionId, stream) => {
    const ws = new WebSocket(server.url.replace('http', 'ws') + `/v1/sessions/${sessionId}/viewer`, { headers });
    const viewer = { ws, frames: [], hello: undefined, openedAt: Date.now(), bytes: 0 };
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        viewer.frames.push({ at: Date.now(), size: data.length, hash: crypto.createHash('md5').update(data.subarray(data.readUInt32BE(0) + 4)).digest('hex') });
        viewer.bytes += data.length;
      } else {
        const message = JSON.parse(String(data));
        if (message.type === 'hello')
          viewer.hello = message;
      }
    });
    await new Promise(resolve => ws.once('open', resolve));
    if (stream)
      ws.send(JSON.stringify({ type: 'stream', ...stream }));
    return viewer;
  };

  // 1. Session launch (browser start + context + first page), repeated.
  const launches = [];
  const leakBefore = browserProcessCount();
  for (let i = 0; i < 5; i++) {
    const started = Date.now();
    const session = await call('POST', '/v1/sessions', { profile: { mode: 'disposable' } });
    launches.push(Date.now() - started);
    await call('DELETE', `/v1/sessions/${session.id}`);
  }
  await sleep(500);
  out.sessionLaunchMs = { median: median(launches), all: launches };
  out.leakCheck = { browserProcessesBefore: leakBefore, browserProcessesAfter5CreateTerminate: browserProcessCount(), sessionDirsLeft: fs.readdirSync(path.join(dataDir, 'sessions')).length };

  // 2. Command latency.
  const session = await call('POST', '/v1/sessions', { profile: { mode: 'disposable' } });
  const navStart = Date.now();
  await command(session, { method: 'navigate', url: `${siteUrl}/static` });
  out.navigateLocalMs = Date.now() - navStart;
  for (const [name, cmd] of [['getState', { method: 'getState' }], ['snapshot', { method: 'snapshot' }], ['domSnapshot', { method: 'playwright', action: { name: 'domSnapshot' } }], ['screenshot', { method: 'screenshot' }]]) {
    const samples = [];
    for (let i = 0; i < 10; i++) {
      const started = Date.now();
      await command(session, cmd);
      samples.push(Date.now() - started);
    }
    out[`command_${name}_ms`] = { median: median(samples) };
  }

  // 3. First frame, input-to-visible latency, reconnection.
  const viewer = await openViewer(session.id);
  while (!viewer.frames.length && Date.now() - viewer.openedAt < 10_000)
    await sleep(5);
  out.firstFrameMs = viewer.frames.length ? viewer.frames[0].at - viewer.openedAt : null;
  const control = await call('POST', `/v1/sessions/${session.id}/control`, { action: 'take', expectedGeneration: session.control.generation, viewerId: viewer.hello.viewerId });
  const latencies = [];
  for (let i = 0; i < 10; i++) {
    const before = viewer.frames.length;
    const lastHash = viewer.frames.at(-1)?.hash;
    const sent = Date.now();
    viewer.ws.send(JSON.stringify({ type: 'input', generation: control.generation, input: { kind: 'mouse', action: 'click', x: 150, y: 350 } }));
    while (Date.now() - sent < 3000) {
      const changed = viewer.frames.slice(before).find(frame => frame.hash !== lastHash);
      if (changed) {
        latencies.push(changed.at - sent);
        break;
      }
      await sleep(2);
    }
    await sleep(150);
  }
  out.inputToVisibleMs = { median: median(latencies), samples: latencies.length };
  await call('POST', `/v1/sessions/${session.id}/control`, { action: 'return', expectedGeneration: control.generation });
  viewer.ws.close();
  await sleep(200);
  const reconnectStarted = Date.now();
  const again = await openViewer(session.id);
  while (!again.frames.length && Date.now() - reconnectStarted < 10_000)
    await sleep(5);
  out.reconnectToFirstFrameMs = again.frames.length ? again.frames[0].at - reconnectStarted : null;
  again.ws.close();

  // 4. Frame rate, bandwidth, CPU and memory with a moving page, per stream setting.
  const animated = await call('POST', '/v1/sessions', { profile: { mode: 'disposable' } });
  await command(animated, { method: 'navigate', url: `${siteUrl}/animated` });
  for (const [label, stream] of [['desktop (15 fps, q70)', undefined], ['phone (10 fps, q55)', { maxFps: 10, quality: 55, maxWidth: 1170, maxHeight: 2160 }], ['constrained (5 fps, q40)', { maxFps: 5, quality: 40 }]]) {
    const watch = await openViewer(animated.id, stream);
    await sleep(1500);
    const startFrames = watch.frames.length;
    const startBytes = watch.bytes;
    const cpuStart = process.cpuUsage();
    const started = Date.now();
    await sleep(10_000);
    const seconds = (Date.now() - started) / 1000;
    const cpu = process.cpuUsage(cpuStart);
    out[`stream ${label}`] = {
      deliveredFps: +((watch.frames.length - startFrames) / seconds).toFixed(1),
      kilobytesPerSecond: +((watch.bytes - startBytes) / 1024 / seconds).toFixed(1),
      serverProcessCpuPercent: +(((cpu.user + cpu.system) / 1000) / (seconds * 1000) * 100).toFixed(1),
      browserRssMB: rssOfSession(animated.id) !== undefined ? +(rssOfSession(animated.id) / 1024 / 1024).toFixed(0) : null,
    };
    watch.ws.close();
    await sleep(300);
  }
  out.workerProcessRssMB = +(process.memoryUsage().rss / 1024 / 1024).toFixed(0);

  // 5. Repeated takeover and return, repeated viewer reconnects: listeners and queues must not grow.
  for (let i = 0; i < 20; i++) {
    const watch = await openViewer(animated.id);
    while (!watch.hello)
      await sleep(5);
    const state = await call('GET', `/v1/sessions/${animated.id}`);
    const taken = await call('POST', `/v1/sessions/${animated.id}/control`, { action: 'take', expectedGeneration: state.control.generation, viewerId: watch.hello.viewerId });
    await call('POST', `/v1/sessions/${animated.id}/control`, { action: 'return', expectedGeneration: taken.generation });
    watch.ws.close();
  }
  await sleep(500);
  const afterLoops = await call('GET', `/v1/sessions/${animated.id}`);
  out.after20TakeoverReturnReconnect = { viewers: afterLoops.viewers, controller: afterLoops.control.controller, generation: afterLoops.control.generation, lifecycle: afterLoops.lifecycle };

  // 6. Concurrent sessions.
  const concurrentStarted = Date.now();
  const concurrent = await Promise.all([1, 2, 3].map(() => call('POST', '/v1/sessions', { profile: { mode: 'disposable' } })));
  out.threeConcurrentLaunchesMs = Date.now() - concurrentStarted;
  await Promise.all(concurrent.map(item => command(item, { method: 'navigate', url: `${siteUrl}/long` })));
  out.concurrentBrowserRssMB = concurrent.map(item => +(rssOfSession(item.id) / 1024 / 1024).toFixed(0));

  // 7. Observation sizes on a long page: element snapshot, ARIA snapshot, and PlaySpan's MCP snapshot full vs incremental.
  const long = concurrent[0];
  const snapshot = await command(long, { method: 'snapshot' });
  const aria = await command(long, { method: 'playwright', action: { name: 'domSnapshot' } });
  out.longPageObservationChars = { elementSnapshotJson: JSON.stringify(snapshot.snapshot).length, ariaSnapshot: String(aria.value).length };
  for (const item of concurrent)
    await call('DELETE', `/v1/sessions/${item.id}`);
  await call('DELETE', `/v1/sessions/${animated.id}`);
  await call('DELETE', `/v1/sessions/${session.id}`);

  const { chromium } = require(path.join(root, 'packages', 'playwright-core'));
  const browser = await chromium.launch();
  try {
    for (const mode of ['full', 'incremental']) {
      const context = await browser.newContext();
      const config = { snapshot: { mode }, capabilities: [], outputDir: path.join(dataDir, 'mcp-out') };
      const backend = new tools.BrowserBackend(config, context, tools.filteredTools(config));
      await backend.initialize({ cwd: dataDir, roots: [] });
      // A full snapshot of a long page goes to a linked file; an incremental one lists only the changed nodes inline.
      const snapshotChars = response => {
        const text = response.content.map(part => part.text ?? '').join('');
        const link = /\[Snapshot\]\(([^)]+)\)/.exec(text);
        if (link)
          return fs.readFileSync(path.resolve(dataDir, link[1]), 'utf8').length;
        const inline = /```yaml\n([\s\S]*?)```/.exec(text);
        return inline ? inline[1].length : 0;
      };
      const navigate = await backend.callTool('browser_navigate', { url: `${siteUrl}/list` });
      const press = await backend.callTool('browser_press_key', { key: 'Enter' });
      out[`mcpSnapshotChars_${mode}`] = { afterNavigate: snapshotChars(navigate), afterOneItemChanged: snapshotChars(press) };
      await backend.dispose();
      await context.close();
    }
  } finally {
    await browser.close();
  }

  await server.close();
  site.close();
  out.host = { platform: `${os.platform()} ${os.release()}`, cpus: `${os.cpus().length} x ${os.cpus()[0]?.model}`, memoryGB: +(os.totalmem() / 1024 ** 3).toFixed(0), node: process.version };
  out.processesAfterAll = browserProcessCount();
  fs.rmSync(dataDir, { recursive: true, force: true });
  const json = JSON.stringify(out, null, 2);
  const target = process.argv.indexOf('--json');
  if (target !== -1)
    fs.writeFileSync(process.argv[target + 1], json + '\n');
  console.log(json);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
