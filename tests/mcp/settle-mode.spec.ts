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

import { test, expect } from './fixtures';
import { tools } from '../../packages/playwright-core/lib/coreBundle';

import type http from 'http';

const { resolveCLIConfigForMCP } = tools;

// Shows progress in the given element every 50ms for 1 second, then adds the final content.
const renderLate = (target: string) => `
  (() => {
    let step = 0;
    const timer = setInterval(() => {
      const status = ${target};
      if (++step < 20) {
        status.textContent = 'Loading ' + step;
        return;
      }
      clearInterval(timer);
      status.innerHTML = '<h1>Loaded</h1>';
    }, 50);
  })();
`;

// Sends the start of a PNG image and never finishes the response, so that the document does not fire the load event.
const neverFinishImage = (req: http.IncomingMessage, res: http.ServerResponse) => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': image.length });
  res.write(image.subarray(0, 40));
};

test('dom settle mode should wait for content that is rendered late', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `
    <button>Load</button>
    <div id=status></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        ${renderLate(`document.getElementById('status')`)}
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Load', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Loaded" [level=1]`),
  });
});

test('dom settle mode should return at the cap when the page never stops to mutate', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `
    <button>Start</button>
    <div id=ticker></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        let tick = 0;
        setInterval(() => document.getElementById('ticker').textContent = 'Tick ' + (++tick), 20);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const startTime = Date.now();
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Start', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`Tick`),
  });
  const duration = Date.now() - startTime;
  // The longest wait of the fixed mode without a navigation: the settle timeout, 5000ms for requests, the settle timeout again.
  expect(duration).toBeGreaterThanOrEqual(6000);
  expect(duration).toBeLessThan(9000);
});

test('dom settle mode should wait for the settle timeout and not longer on a quiet page', async ({ startClient, server }) => {
  const settleTimeout = 1000;
  const { client } = await startClient({ args: ['--settle-mode=dom', `--timeout-settle=${settleTimeout}`] });
  server.setContent('/', `<button>Quiet</button>`, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const startTime = Date.now();
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Quiet', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- button "Quiet"`),
  });
  const duration = Date.now() - startTime;
  expect(duration).toBeGreaterThanOrEqual(settleTimeout);
  expect(duration).toBeLessThan(settleTimeout + 2000);
});

test('dom settle mode should wait for an update that starts 250ms after the action', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  // The page has no mutation and no request before the update.
  server.setContent('/', `
    <button>Update</button>
    <div id=status></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        setTimeout(() => document.getElementById('status').innerHTML = '<h1>Updated</h1>', 250);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Update', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Updated" [level=1]`),
  });
});

test('dom settle mode should wait for a debounced update after typing', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `
    <input type=search aria-label="Search">
    <div id=results></div>
    <script>
      let timer;
      document.querySelector('input').addEventListener('input', event => {
        clearTimeout(timer);
        timer = setTimeout(() => document.getElementById('results').innerHTML = '<h1>Results for ' + event.target.value + '</h1>', 300);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_type',
    arguments: { element: 'Search', target: 'e2', text: 'cat', slowly: true },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Results for cat" [level=1]`),
  });
});

test('dom settle mode should wait for a late update after an early mutation', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  // The page is quiet for more than the quiet window between the first mutation and the update.
  server.setContent('/', `
    <button>Save</button>
    <div id=status></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        document.getElementById('status').textContent = 'Saving';
        setTimeout(() => document.getElementById('status').innerHTML = '<h1>Saved</h1>', 300);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Save', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Saved" [level=1]`),
  });
});

test('dom settle mode should not use the timers and the clock of the page', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `
    <button>Quiet</button>
    <script>
      window.setTimeout = () => 0;
      window.setInterval = () => 0;
      const frozenTime = performance.now();
      performance.now = () => frozenTime;
      Date.now = () => 0;
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const startTime = Date.now();
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Quiet', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- button "Quiet"`),
  });
  // The settle timeout is 500ms. The cap is 6000ms.
  expect(Date.now() - startTime).toBeLessThan(3000);
});

test('dom settle mode should not wait for the load of an iframe that the action added', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  // The iframe never fires the load event.
  server.setRoute('/image.png', neverFinishImage);
  server.setContent('/frame', `<h1>Frame content</h1><img src="/image.png">`, 'text/html');
  server.setContent('/', `
    <button>Add</button>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        const iframe = document.createElement('iframe');
        iframe.src = '/frame';
        document.body.appendChild(iframe);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const startTime = Date.now();
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Add', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Frame content" [level=1]`),
  });
  expect(Date.now() - startTime).toBeLessThan(3000);
});

test('dom settle mode should not wait longer than the fixed mode when a new page does not load', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  // The new page never fires the load event, and it never stops to mutate.
  server.setRoute('/image.png', neverFinishImage);
  server.setContent('/next', `
    <title>Next</title>
    <div id=ticker></div>
    <img src="/image.png">
    <script>
      let tick = 0;
      setInterval(() => document.getElementById('ticker').textContent = 'Tick ' + (++tick), 20);
    </script>
  `, 'text/html');
  server.setContent('/', `<a href="/next">Next</a>`, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  const startTime = Date.now();
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Next', target: 'e2' },
  })).toHaveResponse({
    page: expect.stringContaining(`- Page URL: ${server.PREFIX}/next`),
  });
  const duration = Date.now() - startTime;
  // The longest wait of the fixed mode: the settle timeout, then 10000ms for the load event.
  expect(duration).toBeGreaterThanOrEqual(10000);
  expect(duration).toBeLessThan(13000);
});

test('dom settle mode should wait for a request that starts late', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setRoute('/data', async (req, res) => {
    await new Promise(f => setTimeout(f, 700));
    res.end('Data from the server');
  });
  server.setContent('/', `
    <button>Fetch</button>
    <div id=result></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        setTimeout(async () => {
          const response = await fetch('/data');
          document.getElementById('result').textContent = await response.text();
        }, 100);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Fetch', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`Data from the server`),
  });
});

test('dom settle mode should follow a navigation that starts during the wait', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `
    <button>Go</button>
    <div id=status></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        let step = 0;
        setInterval(() => {
          document.getElementById('status').textContent = 'Leaving ' + (++step);
          if (step === 5)
            window.location.href = '/next';
        }, 50);
      });
    </script>
  `, 'text/html');
  server.setContent('/next', `
    <title>Next</title>
    <div id=status></div>
    <script>
      ${renderLate(`document.getElementById('status')`)}
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Go', target: 'e2' },
  })).toHaveResponse({
    page: expect.stringContaining(`- Page URL: ${server.PREFIX}/next`),
    snapshot: expect.stringContaining(`- heading "Loaded" [level=1]`),
  });
});

test('dom settle mode should report a dialog that opens during the wait', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `
    <title>Title</title>
    <button>Ask</button>
    <div id=status></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        let step = 0;
        const timer = setInterval(() => {
          document.getElementById('status').textContent = 'Working ' + (++step);
          if (step < 5)
            return;
          clearInterval(timer);
          alert('Done');
          ${renderLate(`document.getElementById('status')`)}
        }, 50);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Ask', target: 'e2' },
  })).toHaveResponse({
    modalState: `- ["alert" dialog with message "Done"]: can be handled by browser_handle_dialog`,
  });

  const startTime = Date.now();
  expect(await client.callTool({
    name: 'browser_handle_dialog',
    arguments: { accept: true },
  })).toHaveResponse({
    modalState: undefined,
    page: expect.stringContaining(`- Page Title: Title`),
  });
  // The page continues to render for 1 second after the dialog closes.
  expect(Date.now() - startTime).toBeGreaterThanOrEqual(1000);

  expect(await client.callTool({
    name: 'browser_snapshot',
    arguments: {},
  })).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`- heading "Loaded" [level=1]`),
  });
});

test('dom settle mode should return when the page closes during the wait', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `<title>Opener</title><a href="/popup" target="_blank">Open</a>`, 'text/html');
  server.setContent('/popup', `
    <title>Popup</title>
    <button>Close</button>
    <div id=status></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        let step = 0;
        setInterval(() => {
          document.getElementById('status').textContent = 'Closing ' + (++step);
          if (step === 5)
            window.close();
        }, 50);
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({ name: 'browser_click', arguments: { element: 'Open', target: 'e2' } });
  await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: 1 } });
  expect(await client.callTool({
    name: 'browser_snapshot',
    arguments: {},
  })).toHaveResponse({
    inlineSnapshot: expect.stringContaining(`- button "Close" [ref=e2]`),
  });

  const startTime = Date.now();
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Close', target: 'e2' },
  })).toHaveResponse({
    page: expect.stringContaining(`- Page Title: Opener`),
  });
  expect(Date.now() - startTime).toBeLessThan(5000);
});

test('dom settle mode should watch a same-origin iframe', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/frame', `<div id=status>Empty</div>`, 'text/html');
  server.setContent('/', `
    <button>Load</button>
    <iframe src="/frame"></iframe>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        const frameDocument = document.querySelector('iframe').contentDocument;
        ${renderLate(`frameDocument.getElementById('status')`)}
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Load', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Loaded" [level=1]`),
  });
});

test('dom settle mode should watch a cross-origin iframe', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/frame', `
    <button>Load</button>
    <div id=status></div>
    <script>
      document.querySelector('button').addEventListener('click', () => {
        ${renderLate(`document.getElementById('status')`)}
      });
    </script>
  `, 'text/html');
  server.setContent('/', `<iframe src="${server.CROSS_PROCESS_PREFIX}/frame"></iframe>`, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- button "Load" [ref=f1e2]`),
  });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Load', target: 'f1e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Loaded" [level=1]`),
  });
});

test('dom settle mode should watch an open shadow root', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--settle-mode=dom'] });
  server.setContent('/', `
    <button>Load</button>
    <div id=host></div>
    <script>
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<div id=status></div>';
      document.querySelector('button').addEventListener('click', () => {
        ${renderLate(`root.getElementById('status')`)}
      });
    </script>
  `, 'text/html');

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Load', target: 'e2' },
  })).toHaveResponse({
    snapshot: expect.stringContaining(`- heading "Loaded" [level=1]`),
  });
});

test('settle mode should be fixed by default', async () => {
  const config = await resolveCLIConfigForMCP({}, {});
  expect(config.settleMode).toBeUndefined();
});

test('settle mode should come from the cli option, the env variable and the ini file', async ({}, testInfo) => {
  expect((await resolveCLIConfigForMCP({ settleMode: 'dom' }, {})).settleMode).toBe('dom');
  expect((await resolveCLIConfigForMCP({}, { PLAYWRIGHT_MCP_SETTLE_MODE: 'dom' })).settleMode).toBe('dom');

  const configFile = testInfo.outputPath('config.ini');
  await fs.promises.writeFile(configFile, 'settleMode = dom\n');
  expect((await resolveCLIConfigForMCP({ config: configFile }, {})).settleMode).toBe('dom');
});
