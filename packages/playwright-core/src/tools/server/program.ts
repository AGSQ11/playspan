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

/* eslint-disable no-console */

import path from 'path';

import { gracefullyProcessExitDoNotHang } from '@utils/processLauncher';
import { createClientToken, revokeClientToken } from './auth';
import { defaultDataDir } from './config';
import { startPlaySpanServer } from './playspanServer';

import type { Command } from 'commander';
import type { Engine } from './protocol';

function intOption(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0)
    throw new Error(`"${value}" is not a non-negative integer`);
  return parsed;
}

function tokenFile(options: { tokenFile?: string, dataDir?: string }): string {
  return options.tokenFile ?? process.env.PLAYSPAN_SERVER_TOKEN_FILE ?? path.join(options.dataDir ?? defaultDataDir(), 'tokens.json');
}

export function decoratePlaySpanServerCommand(command: Command) {
  command
      .option('--host <host>', 'address to listen on. Default is 127.0.0.1. Any other address needs --tls-cert and --tls-key (or PLAYSPAN_SERVER_ALLOW_INSECURE_REMOTE=1 behind a TLS proxy).')
      .option('--port <port>', 'port to listen on. Default is 9233; 0 picks a free port.', intOption)
      .option('--data-dir <dir>', 'directory for profiles, session files, the server id and, by default, the token file.')
      .option('--token-file <file>', 'file with the SHA-256 digests of the client tokens. Default is <data-dir>/tokens.json.')
      .option('--tls-cert <file>', 'TLS certificate (PEM) for HTTPS and WSS.')
      .option('--tls-key <file>', 'TLS private key (PEM).')
      .option('--name <name>', 'name of this worker shown to clients. Default is the host name.')
      .option('--location <label>', 'location label shown to clients, for example "Germany".')
      .option('--engines <engines>', 'comma-separated engines to offer: chromium, firefox, webkit. Default is chromium.')
      .option('--max-sessions <count>', 'maximum browser sessions on this worker. Default is 4.', intOption)
      .option('--headed', 'run browsers with a window (needs a display). Default is headless.')
      .option('--ready-json', 'print one JSON line {"event":"ready","url","serverId"} to standard output once the server listens, for a parent process that started it.')
      .option('--private-displays', 'with --headed on Linux: give each session its own virtual display (needs Xvfb); enables window-level control.')
      .option('--focus-policy <policy>', 'agent: bring a tab to the front when the agent activates it (default); never: leave the window where the person put it.')
      .action(async options => {
        const handle = await startPlaySpanServer({
          ...(options.host ? { host: options.host } : {}),
          ...(options.port !== undefined ? { port: options.port } : {}),
          ...(options.dataDir ? { dataDir: path.resolve(options.dataDir) } : {}),
          ...(options.tokenFile ? { tokenFile: path.resolve(options.tokenFile) } : {}),
          ...(options.tlsCert && options.tlsKey ? { tls: { certFile: options.tlsCert, keyFile: options.tlsKey } } : {}),
          ...(options.name ? { serverName: options.name } : {}),
          ...(options.location ? { location: options.location } : {}),
          ...(options.engines ? { engines: String(options.engines).split(',').map(value => value.trim()) as Engine[] } : {}),
          ...(options.maxSessions !== undefined ? { limits: { maxSessions: options.maxSessions } } : {}),
          ...(options.headed ? { headless: false } : {}),
          ...(options.focusPolicy ? { focusPolicy: options.focusPolicy } : {}),
          ...(options.privateDisplays ? { privateDisplays: true } : {}),
        });
        console.error(`PlaySpan server ${handle.serverId} listening on ${handle.url}`);
        if (options.readyJson)
          console.log(JSON.stringify({ event: 'ready', url: handle.url, serverId: handle.serverId }));
        let stopping = false;
        const stop = () => {
          if (stopping)
            return;
          stopping = true;
          console.error('PlaySpan server stopping');
          void handle.close().then(() => gracefullyProcessExitDoNotHang(0), () => gracefullyProcessExitDoNotHang(1));
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });

  const token = command.command('token').description('manage client tokens');
  token.command('create')
      .description('create a client token (replaces an existing token of the same id) and print it once')
      .requiredOption('--id <id>', 'client id, for example "codespan"')
      .option('--admin', 'allow this client to see every session and diagnostics of every owner')
      .option('--data-dir <dir>', 'data directory')
      .option('--token-file <file>', 'token file')
      .action(async (_options, subcommand: Command) => {
        // The parent command defines --data-dir and --token-file too, so commander may hand them to it.
        const options = subcommand.optsWithGlobals();
        const value = await createClientToken(tokenFile(options), options.id, options.admin ? ['client', 'admin'] : ['client']);
        console.log(value);
      });
  token.command('revoke')
      .description('remove a client token')
      .requiredOption('--id <id>', 'client id')
      .option('--data-dir <dir>', 'data directory')
      .option('--token-file <file>', 'token file')
      .action(async (_options, subcommand: Command) => {
        const options = subcommand.optsWithGlobals();
        const removed = await revokeClientToken(tokenFile(options), options.id);
        console.error(removed ? `Removed ${options.id}` : `No token with id ${options.id}`);
      });
}
