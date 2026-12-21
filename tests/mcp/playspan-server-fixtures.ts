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
import crypto from 'crypto';

import { WebSocket } from 'ws';
import { test as baseTest, expect } from './fixtures';
import { tools } from '../../packages/playwright-core/lib/coreBundle';

// The tests use the built bundle only; importing the source tree here would pull it into the tests type check.
type PlaySpanServerHandle = { url: string, serverId: string, close(): Promise<void> };
type PlaySpanServerOptions = Record<string, any>;

export { expect };

type ApiResult = { status: number, body: any };

export type PlaySpanClient = {
  url: string;
  token: string;
  dataDir: string;
  handle: PlaySpanServerHandle;
  call(method: string, urlPath: string, body?: unknown, headers?: Record<string, string>): Promise<ApiResult>;
  createSession(body?: Record<string, unknown>, headers?: Record<string, string>): Promise<any>;
  command(session: { id: string, control: { generation: number }, browserGeneration: number }, command: unknown, overrides?: { controlGeneration?: number, browserGeneration?: number }): Promise<ApiResult>;
  viewer(sessionId: string, options?: { viewerId?: string, subject?: string }): Promise<TestViewer>;
};

export type TestViewer = {
  id: string;
  ws: WebSocket;
  frames: Buffer[];
  messages: any[];
  send(message: unknown): void;
  waitForFrame(): Promise<Buffer>;
  waitForMessage(predicate: (message: any) => boolean): Promise<any>;
  close(): Promise<void>;
};

type Fixtures = {
  playspanOptions: PlaySpanServerOptions;
  startPlaySpan: (options?: PlaySpanServerOptions) => Promise<PlaySpanClient>;
  playspan: PlaySpanClient;
};

function engineFor(mcpBrowser: string | undefined): 'chromium' | 'firefox' | 'webkit' {
  if (mcpBrowser === 'firefox')
    return 'firefox';
  if (mcpBrowser === 'webkit')
    return 'webkit';
  return 'chromium';
}

export const test = baseTest.extend<Fixtures>({
  playspanOptions: [{}, { option: true }],

  startPlaySpan: async ({ mcpBrowser, playspanOptions }, use, testInfo) => {
    const handles: PlaySpanServerHandle[] = [];
    const engine = engineFor(mcpBrowser);
    await use(async (options = {}) => {
      const dataDir = options.dataDir ?? testInfo.outputPath(`playspan-data-${handles.length}`);
      await fs.promises.mkdir(dataDir, { recursive: true });
      const tokenFile = path.join(dataDir, 'tokens.json');
      const token = crypto.randomBytes(24).toString('base64url');
      await fs.promises.writeFile(tokenFile, JSON.stringify({ version: 1, clients: [{ id: 'test', tokenSha256: crypto.createHash('sha256').update(token).digest('hex'), roles: ['client'] }] }));
      const handle = await tools.startPlaySpanServer({
        port: 0,
        dataDir,
        tokenFile,
        engines: [engine],
        defaultEngine: engine,
        network: { allowPrivateNetworks: true },
        // PLAYSPAN_TEST_HEADED=1 runs the whole suite with browser windows (under xvfb-run on a machine without a screen).
        ...(process.env.PLAYSPAN_TEST_HEADED === '1' ? { headless: false } : {}),
        ...playspanOptions,
        ...options,
      }, {});
      handles.push(handle);
      const defaultHeaders = { 'authorization': `Bearer ${token}`, 'playspan-subject': 'user:alice', 'playspan-protocol': '1' };
      const call = async (method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResult> => {
        const response = await fetch(handle.url + urlPath, {
          method,
          headers: { ...defaultHeaders, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        let parsed: any = text;
        try {
          parsed = JSON.parse(text);
        } catch {
        }
        return { status: response.status, body: parsed };
      };
      const client: PlaySpanClient = {
        url: handle.url,
        token,
        dataDir,
        handle,
        call,
        createSession: async (body = {}, headers = {}) => {
          const result = await call('POST', '/v1/sessions', { profile: { mode: 'disposable' }, ...body }, headers);
          expect(result.status, JSON.stringify(result.body)).toBe(201);
          return result.body;
        },
        command: async (session, command, overrides = {}) => call('POST', `/v1/sessions/${session.id}/commands`, {
          requestId: crypto.randomUUID(),
          command,
          controlGeneration: overrides.controlGeneration ?? session.control.generation,
          browserGeneration: overrides.browserGeneration ?? session.browserGeneration,
        }),
        viewer: async (sessionId, options = {}) => {
          const query = options.viewerId ? `?viewerId=${options.viewerId}` : '';
          const ws = new WebSocket(handle.url.replace(/^http/, 'ws') + `/v1/sessions/${sessionId}/viewer${query}`, { headers: { ...defaultHeaders, ...(options.subject ? { 'playspan-subject': options.subject } : {}) } });
          const frames: Buffer[] = [];
          const messages: any[] = [];
          const frameWaiters: ((frame: Buffer) => void)[] = [];
          const messageWaiters: { predicate: (message: any) => boolean, resolve: (message: any) => void }[] = [];
          ws.on('message', (data, isBinary) => {
            if (isBinary) {
              frames.push(data as Buffer);
              frameWaiters.splice(0).forEach(resolve => resolve(data as Buffer));
              return;
            }
            const message = JSON.parse(String(data));
            messages.push(message);
            for (const waiter of [...messageWaiters]) {
              if (waiter.predicate(message)) {
                messageWaiters.splice(messageWaiters.indexOf(waiter), 1);
                waiter.resolve(message);
              }
            }
          });
          const waitForMessage = (predicate: (message: any) => boolean) => {
            const existing = messages.find(predicate);
            if (existing)
              return Promise.resolve(existing);
            return new Promise<any>(resolve => messageWaiters.push({ predicate, resolve }));
          };
          await new Promise<void>((resolve, reject) => {
            ws.once('open', () => resolve());
            ws.once('error', reject);
          });
          const hello = await waitForMessage(message => message.type === 'hello');
          return {
            id: hello.viewerId,
            ws,
            frames,
            messages,
            send: message => ws.send(JSON.stringify(message)),
            waitForFrame: () => new Promise<Buffer>(resolve => frameWaiters.push(resolve)),
            waitForMessage,
            close: async () => {
              if (ws.readyState === ws.CLOSED)
                return;
              const closed = new Promise(resolve => ws.once('close', resolve));
              ws.close();
              await closed;
            },
          };
        },
      };
      return client;
    });
    for (const handle of handles)
      await handle.close();
  },

  playspan: async ({ startPlaySpan }, use) => {
    await use(await startPlaySpan());
  },
});

// The JPEG part of a binary viewer frame (4-byte header length, JSON header, image).
export function decodeFrame(frame: Buffer): { header: any, jpeg: Buffer } {
  const length = frame.readUInt32BE(0);
  return { header: JSON.parse(frame.subarray(4, 4 + length).toString('utf8')), jpeg: frame.subarray(4 + length) };
}
