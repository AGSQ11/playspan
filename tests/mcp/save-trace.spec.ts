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
import { execFileSync, spawn, spawnSync } from 'child_process';

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { test, expect, mcpServerPath } from './fixtures';
import { inheritAndCleanEnv } from '../config/utils';
import { tools } from '../../packages/playwright-core/lib/coreBundle';

const { resolveCLIConfigForCLI, resolveCLIConfigForMCP } = tools;

async function traceFiles(outputDir: string): Promise<string[]> {
  const files = await fs.promises.readdir(path.join(outputDir, 'traces')).catch(() => []);
  return files.filter(file => file.endsWith('.trace')).sort().map(file => path.join(outputDir, 'traces', file));
}

// Opens the trace with the trace CLI and gives its list of actions.
function traceActions(traceFile: string): string {
  const cwd = test.info().outputPath('trace-cli');
  fs.mkdirSync(cwd, { recursive: true });
  const cliPath = path.resolve(__dirname, '../../packages/playwright-core/cli.js');
  execFileSync(process.execPath, [cliPath, 'trace', 'open', traceFile], { cwd });
  return execFileSync(process.execPath, [cliPath, 'trace', 'actions'], { cwd, encoding: 'utf-8' });
}

function savedTraces(stderr: string): string[] {
  return stderr.split('\n').filter(line => line.startsWith('Trace saved: ')).map(line => line.substring('Trace saved: '.length));
}

async function navigate(client: Client, url: string) {
  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url },
  })).toHaveResponse({
    snapshot: expect.stringContaining('Hello, world!'),
  });
}

test('--save-trace saves the trace on browser_close', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({ args: ['--save-trace', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);

  expect(await client.callTool({ name: 'browser_close' })).toHaveResponse({
    result: expect.stringMatching(/- \[Trace\]\(.*traces[\\/]trace-\d+\.trace\)\n- \[Network log\]\(.*traces[\\/]trace-\d+\.network\)/),
  });

  const [traceFile] = await traceFiles(outputDir);
  expect(path.basename(traceFile)).toMatch(/^trace-\d+\.trace$/);
  expect(savedTraces(stderr())).toEqual([traceFile]);
});

test('--save-trace saves a trace that the trace CLI opens', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client } = await startClient({ args: ['--save-trace', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);
  await client.callTool({ name: 'browser_close' });

  const [traceFile] = await traceFiles(outputDir);
  const actions = traceActions(traceFile);
  expect(actions).toContain('Navigate');
  expect(actions).toContain('/hello-world');
});

test('--save-trace saves the trace of an isolated browser', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client } = await startClient({ args: ['--save-trace', '--isolated', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);
  await client.callTool({ name: 'browser_close' });

  const [traceFile] = await traceFiles(outputDir);
  expect(traceActions(traceFile)).toContain('/hello-world');
});

test('--save-trace saves a trace for each isolated context', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client } = await startClient({ args: ['--save-trace', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);
  server.setContent('/alice', '<title>Alice</title><body>Hello, Alice!</body>', 'text/html');
  await client.callTool({
    name: 'browser_tabs',
    arguments: { action: 'new', url: server.PREFIX + '/alice', isolatedContext: 'alice' },
  });

  expect(await client.callTool({ name: 'browser_close' })).toHaveResponse({
    result: expect.stringMatching(/- \[Trace\]\(.*trace-\d+\.trace\)\n[^]*- \[Trace \(isolatedContext: alice\)\]\(.*trace-\d+-alice\.trace\)/),
  });

  const files = await traceFiles(outputDir);
  expect(files).toHaveLength(2);
  const defaultTrace = files.find(file => /^trace-\d+\.trace$/.test(path.basename(file)))!;
  const aliceTrace = files.find(file => /^trace-\d+-alice\.trace$/.test(path.basename(file)))!;
  expect(traceActions(defaultTrace)).toContain('/hello-world');
  expect(traceActions(defaultTrace)).not.toContain('/alice');
  expect(traceActions(aliceTrace)).toContain('/alice');
});

test('--save-trace saves the trace on SIGINT', async ({ startClient, server }, testInfo) => {
  test.skip(process.platform === 'win32', 'No SIGINT on Windows');
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({ args: ['--save-trace', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);

  const pid = (client.transport as any).pid as number;
  process.kill(pid, 'SIGINT');

  await expect.poll(() => savedTraces(stderr())).toHaveLength(1);
  const [traceFile] = savedTraces(stderr());
  expect(await traceFiles(outputDir)).toEqual([traceFile]);
  expect(traceActions(traceFile)).toContain('/hello-world');
});

test('--save-trace saves the trace when the client disconnects', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({ args: ['--save-trace', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);

  await client.close();

  await expect.poll(() => savedTraces(stderr())).toHaveLength(1);
  const [traceFile] = savedTraces(stderr());
  expect(await traceFiles(outputDir)).toEqual([traceFile]);
  expect(traceActions(traceFile)).toContain('/hello-world');
});

test('--save-trace saves the trace when an HTTP client ends its session', async ({ server, mcpBrowser, mcpHeadless }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const serverProcess = spawn('node', [
    ...mcpServerPath,
    '--port=0',
    '--isolated',
    '--save-trace',
    `--output-dir=${outputDir}`,
    `--browser=${mcpBrowser}`,
    ...(mcpHeadless ? ['--headless'] : []),
  ], {
    stdio: 'pipe',
    env: inheritAndCleanEnv({}),
    cwd: testInfo.outputPath(),
  });
  try {
    let stderr = '';
    const url = await new Promise<string>(resolve => serverProcess.stderr.on('data', data => {
      stderr += data.toString();
      const match = stderr.match(/Listening on (http:\/\/.*)/);
      if (match)
        resolve(match[1]);
    }));

    const transport = new StreamableHTTPClientTransport(new URL('/mcp', url));
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(transport);
    await navigate(client, server.HELLO_WORLD);
    await transport.terminateSession();
    await client.close();

    // The server continues to run.
    await expect.poll(() => savedTraces(stderr)).toHaveLength(1);
    const [traceFile] = savedTraces(stderr);
    expect(await traceFiles(outputDir)).toEqual([traceFile]);
    expect(traceActions(traceFile)).toContain('/hello-world');
    expect(serverProcess.exitCode).toBe(null);
  } finally {
    serverProcess.kill('SIGTERM');
  }
});

test('--save-trace saves the trace of a browser attached over CDP', async ({ cdpServer, startClient, server }, testInfo) => {
  await cdpServer.start();
  const outputDir = testInfo.outputPath('output');
  const { client } = await startClient({ args: ['--save-trace', `--cdp-endpoint=${cdpServer.endpoint}`, `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);
  await client.callTool({ name: 'browser_close' });

  const [traceFile] = await traceFiles(outputDir);
  expect(traceActions(traceFile)).toContain('/hello-world');
});

test('--output-max-size does not delete the files of the trace of --save-trace', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client } = await startClient({ args: ['--save-trace', '--output-max-size=20000', `--output-dir=${outputDir}`] });
  // Each navigation adds files to the output directory and to the trace, more than the budget permits.
  for (let i = 0; i < 6; i++) {
    server.setContent(`/page${i}`, `<title>Page ${i}</title><body>Hello, world! ${'Text of the page. '.repeat(200)}</body>`, 'text/html');
    await navigate(client, `${server.PREFIX}/page${i}`);
  }
  const resourcesDir = path.join(outputDir, 'traces', 'resources');
  const resources = await fs.promises.readdir(resourcesDir);
  expect(resources.length).toBeGreaterThan(0);
  await client.callTool({ name: 'browser_close' });

  // The budget deleted the snapshot files of the first navigations.
  const snapshots = (await fs.promises.readdir(outputDir)).filter(file => file.endsWith('.yml'));
  expect(snapshots.length).toBeLessThan(6);
  expect(await fs.promises.readdir(resourcesDir)).toEqual(expect.arrayContaining(resources));
  const [traceFile] = await traceFiles(outputDir);
  expect(fs.existsSync(traceFile.replace(/\.trace$/, '.network'))).toBe(true);
  const actions = traceActions(traceFile);
  for (let i = 0; i < 6; i++)
    expect(actions).toContain(`/page${i}`);
});

test('--save-trace records the work of --init-page', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const initPagePath = testInfo.outputPath('initPage.ts');
  await fs.promises.writeFile(initPagePath, `
    export default async ({ page }) => {
      await page.goto(${JSON.stringify(server.PREFIX + '/from-init-page')});
    };
  `);
  server.setContent('/from-init-page', '<title>Init</title><body>Hello, world!</body>', 'text/html');
  const { client } = await startClient({ args: ['--save-trace', `--init-page=${initPagePath}`, `--output-dir=${outputDir}`] });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    inlineSnapshot: expect.stringContaining('Hello, world!'),
  });
  await client.callTool({ name: 'browser_close' });

  const [traceFile] = await traceFiles(outputDir);
  expect(traceActions(traceFile)).toContain('/from-init-page');
});

test('--save-trace prints the path of the trace when the user closes the browser', async ({ cdpServer, startClient, server }, testInfo) => {
  const browserContext = await cdpServer.start();
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({ args: ['--save-trace', `--cdp-endpoint=${cdpServer.endpoint}`, `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);

  await browserContext.close();

  await expect.poll(() => savedTraces(stderr())).toHaveLength(1);
  const [traceFile] = savedTraces(stderr());
  expect(await traceFiles(outputDir)).toEqual([traceFile]);
  expect(traceActions(traceFile)).toContain('/hello-world');
});

test('--save-trace prints the path of the trace when the idle timeout closes the browser', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({ args: ['--save-trace', '--idle-timeout=500', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);

  await expect.poll(() => savedTraces(stderr())).toHaveLength(1);
  const [traceFile] = savedTraces(stderr());
  expect(await traceFiles(outputDir)).toEqual([traceFile]);
  expect(traceActions(traceFile)).toContain('/hello-world');
});

test('no trace is saved without --save-trace', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({ args: [`--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);

  expect(await client.callTool({ name: 'browser_close' })).toHaveResponse({
    result: expect.not.stringContaining('Trace'),
  });
  expect(await traceFiles(outputDir)).toEqual([]);
  expect(savedTraces(stderr())).toEqual([]);
});

test('browser_start_tracing returns an error with --save-trace', async ({ startClient }) => {
  const { client } = await startClient({ args: ['--save-trace', '--caps=devtools'] });
  expect(await client.callTool({ name: 'browser_start_tracing' })).toHaveResponse({
    isError: true,
    error: expect.stringContaining('The --save-trace option records the trace of the whole session'),
  });
});

test('browser_stop_tracing returns an error with --save-trace', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client } = await startClient({ args: ['--save-trace', '--caps=devtools', `--output-dir=${outputDir}`] });
  await navigate(client, server.HELLO_WORLD);
  expect(await client.callTool({ name: 'browser_stop_tracing' })).toHaveResponse({
    isError: true,
    error: expect.stringContaining('The trace cannot be started or stopped'),
  });

  // The recording continues.
  server.setContent('/after', '<body>Hello, world! After.</body>', 'text/html');
  await navigate(client, server.PREFIX + '/after');
  await client.callTool({ name: 'browser_close' });
  const [traceFile] = await traceFiles(outputDir);
  expect(traceActions(traceFile)).toContain('/after');
});

test('PLAYWRIGHT_MCP_SAVE_TRACE turns on the saveTrace option', async () => {
  expect((await resolveCLIConfigForMCP({}, {})).saveTrace).toBeUndefined();
  expect((await resolveCLIConfigForMCP({}, { PLAYWRIGHT_MCP_SAVE_TRACE: 'true' })).saveTrace).toBe(true);
});

test('saveTrace option of the INI config file', async ({}, testInfo) => {
  const configFile = testInfo.outputPath('config.ini');
  await fs.promises.writeFile(configFile, 'saveTrace = true\n');
  expect((await resolveCLIConfigForMCP({ config: configFile }, {})).saveTrace).toBe(true);
});

test('--save-trace is not supported with --shared-browser-context', async () => {
  await expect(resolveCLIConfigForMCP({ saveTrace: true, sharedBrowserContext: true }, {})).rejects.toThrow('--save-trace is not supported with --shared-browser-context.');
});

test('--save-trace is not supported with a remote browser endpoint', async () => {
  await expect(resolveCLIConfigForMCP({ saveTrace: true, endpoint: 'ws://localhost:1234' }, {})).rejects.toThrow('--save-trace is not supported with a remote browser endpoint.');
});

test('--save-trace is not supported with the auth capability', async () => {
  // The trace would have the private keys of the passkeys.
  const message = '--save-trace is not supported with the "auth" capability: the trace would hold the private keys of the passkeys in plain form. Remove --save-trace, or remove "auth" from --caps.';
  await expect(resolveCLIConfigForMCP({ saveTrace: true, caps: ['auth'] }, {})).rejects.toThrow(message);
  await expect(resolveCLIConfigForMCP({ caps: ['vision', 'auth'] }, { PLAYWRIGHT_MCP_SAVE_TRACE: 'true' })).rejects.toThrow(message);
  expect((await resolveCLIConfigForMCP({ saveTrace: true, caps: ['vision'] }, {})).saveTrace).toBe(true);
  expect((await resolveCLIConfigForMCP({ caps: ['auth'] }, {})).capabilities).toContain('auth');
});

test('saveTrace with the auth capability is accepted by the command line client', async ({}, testInfo) => {
  // The command line client does not use the capabilities and has no passkey commands.
  const configFile = testInfo.outputPath('cli.config.json');
  await fs.promises.writeFile(configFile, JSON.stringify({ saveTrace: true, capabilities: ['auth'] }));
  const config = await resolveCLIConfigForCLI(testInfo.outputPath('profiles'), 'default', { config: configFile }, {});
  expect(config.saveTrace).toBe(true);
  await expect(resolveCLIConfigForMCP({ config: configFile }, {})).rejects.toThrow('--save-trace is not supported with the "auth" capability');
});

test('--save-trace with --caps=auth stops the server at startup', async () => {
  const stderr = spawnSync(process.execPath, [...mcpServerPath, '--save-trace', '--caps=auth', '--headless'], { encoding: 'utf-8', input: '', timeout: 30000 }).stderr;
  expect(stderr).toContain('--save-trace is not supported with the "auth" capability');
});

test('--save-trace saves the trace with --max-response-size', async ({ startClient, server }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client, stderr } = await startClient({ args: ['--save-trace', '--max-response-size=300', '--output-max-size=20000', `--output-dir=${outputDir}`] });
  // Each response is longer than the limit, so each one writes a file with the full response.
  for (let i = 0; i < 6; i++) {
    server.setContent(`/page${i}`, `<title>Page ${i} ${'with a long title '.repeat(30)}</title><body>Hello, world! ${'Text of the page. '.repeat(200)}</body>`, 'text/html');
    const response = await client.callTool({ name: 'browser_navigate', arguments: { url: `${server.PREFIX}/page${i}` } });
    expect((response.content as { type: string, text: string }[])[0].text).toMatch(/\n### Response truncated\n[^]*- \[Full response\]\(output[\\/]full-response-[^)]+\.md\)/);
  }

  // The response of the close has the links to the trace, they stay when the response is cut.
  const closed = await client.callTool({ name: 'browser_close' });
  const closedText = (closed.content as { type: string, text: string }[])[0].text;
  const fullText = closedText.includes('### Response truncated')
    ? await fs.promises.readFile(testInfo.outputPath(closedText.match(/- \[Full response\]\(([^)]+)\)/)![1]), 'utf-8')
    : closedText;
  expect(fullText).toMatch(/- \[Trace\]\(.*traces[\\/]trace-\d+\.trace\)/);

  // The files of the full responses are not in the trace, and the budget did not delete the trace.
  const [traceFile] = await traceFiles(outputDir);
  expect(savedTraces(stderr())).toEqual([traceFile]);
  expect((await fs.promises.readdir(path.join(outputDir, 'traces'))).filter(file => file.startsWith('full-response'))).toEqual([]);
  const actions = traceActions(traceFile);
  for (let i = 0; i < 6; i++)
    expect(actions).toContain(`/page${i}`);
});
