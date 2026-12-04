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

const { resolveCLIConfigForMCP } = tools;

// Shows progress in the element with the given id every 100ms for 1 second, then adds the final content.
const renderLate = (target: string) => `
  (() => {
    let step = 0;
    const timer = setInterval(() => {
      const status = ${target};
      if (++step < 10) {
        status.textContent = 'Loading ' + step;
        return;
      }
      clearInterval(timer);
      status.innerHTML = '<h1>Loaded</h1>';
    }, 100);
  })();
`;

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
  expect(duration).toBeGreaterThanOrEqual(5000);
  expect(duration).toBeLessThan(10000);
});

test('dom settle mode should not wait for the settle timeout on a quiet page', async ({ startClient, server }) => {
  const settleTimeout = 3000;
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
  // The fixed mode waits for the settle timeout at least.
  expect(Date.now() - startTime).toBeLessThan(settleTimeout);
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
