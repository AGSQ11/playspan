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

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';

import debug from 'debug';
import { WebSocketServer } from 'ws';

import { packageJSON } from '../../package';
import { TokenAuthenticator } from './auth';
import { resolveServerConfig } from './config';
import { PlaySpanError, toPlaySpanError } from './errors';
import { callerFor, checkProtocolHeader, handleApiRequest } from './httpApi';
import { NetworkPolicy } from './networkPolicy';
import { ProfileStore } from './profiles';
import { SessionManager } from './sessionManager';
import { ViewerConnection } from './viewerConnection';

import type { Duplex } from 'stream';
import type { PlaySpanServerConfig, PlaySpanServerOptions } from './config';
import type { ApiContext } from './httpApi';

const serverDebug = debug('pw:playspan-server');
const viewerPathPattern = /^\/v1\/sessions\/([\w-]+)\/viewer$/;
const viewerIdPattern = /^v_[A-Za-z0-9_-]{8,64}$/;

export type PlaySpanServerHandle = {
  url: string;
  config: PlaySpanServerConfig;
  serverId: string;
  close(): Promise<void>;
};

// Logs carry event codes and identifiers only: never page content, typed input, tokens or full addresses.
function log(message: string) {
  serverDebug(message);
}

async function loadOrCreateServerId(dataDir: string): Promise<string> {
  const file = path.join(dataDir, 'server-id');
  try {
    const value = (await fs.promises.readFile(file, 'utf8')).trim();
    if (/^w_[a-f0-9]{16}$/.test(value))
      return value;
  } catch {
  }
  const id = 'w_' + crypto.randomBytes(8).toString('hex');
  await fs.promises.writeFile(file, id + '\n', { mode: 0o600 });
  return id;
}

export async function startPlaySpanServer(options: PlaySpanServerOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<PlaySpanServerHandle> {
  const config = resolveServerConfig(options, env);
  await fs.promises.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const auth = new TokenAuthenticator(config.tokenFile);
  if (!auth.hasClients())
    throw new Error(`No client token is configured in ${config.tokenFile}. Create one with "playspan-server token create --id codespan" before you start the server.`);
  const serverId = await loadOrCreateServerId(config.dataDir);
  const network = new NetworkPolicy(config.network);
  const profiles = new ProfileStore(config.dataDir, crypto.randomBytes(8).toString('hex'), config.limits.maxProfileBytes);
  const sessions = new SessionManager(config, profiles, network);
  await sessions.init();
  const context: ApiContext = { config, serverId, version: packageJSON.version, startedAt: Date.now(), auth, sessions, profiles, network };

  const onRequest = (request: http.IncomingMessage, response: http.ServerResponse) => void handleApiRequest(context, request, response);
  const server = config.tls
    ? https.createServer({ cert: await fs.promises.readFile(config.tls.certFile), key: await fs.promises.readFile(config.tls.keyFile) }, onRequest)
    : http.createServer(onRequest);
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  server.on('upgrade', (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const reject = (error: PlaySpanError) => {
      socket.write(`HTTP/1.1 ${error.httpStatus()} ${http.STATUS_CODES[error.httpStatus()] ?? 'Error'}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify({ error: error.toProtocol() })}`);
      socket.destroy();
    };
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const match = viewerPathPattern.exec(url.pathname);
      if (!match)
        throw new PlaySpanError('not_found', 'Unknown endpoint');
      const caller = callerFor(context, request);
      checkProtocolHeader(request);
      const session = sessions.get(caller, match[1]);
      // A viewer may come back with the id it had, which lets a person who had control reconnect to it.
      const requested = url.searchParams.get('viewerId');
      const viewerId = requested && viewerIdPattern.test(requested) ? requested : 'v_' + crypto.randomBytes(12).toString('base64url');
      if (session.viewerIds().includes(viewerId))
        throw new PlaySpanError('duplicate_request', 'This viewer is already connected');
      wss.handleUpgrade(request, socket, head, ws => {
        const viewer = new ViewerConnection(viewerId, ws, session);
        viewer.start().catch(error => {
          ws.send(JSON.stringify({ type: 'error', error: toPlaySpanError(error).toProtocol() }));
          ws.close(4000, 'session not available');
        });
        log(`viewer attached session=${session.id}`);
      });
    } catch (error) {
      reject(toPlaySpanError(error));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const hostForUrl = config.host.includes(':') ? `[${config.host}]` : config.host;
  const url = `${config.tls ? 'https' : 'http'}://${hostForUrl}:${port}`;
  log(`listening ${url} id=${serverId}`);
  sessions.diagnostic('info', 'worker_started');

  let closing: Promise<void> | undefined;
  return {
    url,
    config,
    serverId,
    close: () => {
      closing ??= (async () => {
        sessions.diagnostic('info', 'worker_stopping');
        await sessions.shutdown();
        for (const client of wss.clients)
          client.terminate();
        wss.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
        server.closeAllConnections?.();
        log('stopped');
      })();
      return closing;
    },
  };
}
