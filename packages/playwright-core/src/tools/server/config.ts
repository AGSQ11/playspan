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

import os from 'os';
import path from 'path';

import type { Engine } from './protocol';

export type PlaySpanServerConfig = {
  host: string;
  port: number;
  // TLS is required for any address that is not loopback (see `validateConfig`).
  tls?: { certFile: string, keyFile: string };
  allowInsecureRemote: boolean;
  tokenFile: string;
  dataDir: string;
  serverName: string;
  location?: string;
  engines: Engine[];
  defaultEngine: Engine;
  headless: boolean;
  // `agent` brings a tab to the front when the agent activates it. `never` leaves the browser window where the
  // person put it, so a headed browser on a desktop does not jump in front of their work.
  focusPolicy: 'agent' | 'never';
  // The OS sandbox of Chromium stays on unless the administrator turns it off explicitly.
  chromiumSandbox: boolean;
  // Each headed session gets its own virtual display (Linux, Xvfb): window-level control becomes possible, and no
  // window shares a screen with another session or a person.
  privateDisplays: boolean;
  limits: {
    maxSessions: number;
    maxSessionsPerSubject: number;
    idleTimeoutMs: number;
    maxLifetimeMs: number;
    waitingForHumanTimeoutMs: number;
    commandDeadlineMs: number;
    maxUploadBytes: number;
    maxProfileBytes: number;
    maxConcurrentCommandsPerSession: number;
  };
  stream: { maxFps: number, quality: number, maxWidth: number, maxHeight: number };
  network: {
    // Destinations in private, loopback and link-local ranges are refused unless listed here
    // (`host`, `host:port` or `*.suffix`). `allowPrivateNetworks` turns the check off.
    allowPrivateNetworks: boolean;
    allowedPrivateHosts: string[];
  };
  // `metadata` keeps only non-sensitive event codes; `off` keeps nothing in memory for export.
  diagnostics: 'metadata' | 'off';
};

export type PlaySpanServerOptions = Partial<Omit<PlaySpanServerConfig, 'limits' | 'stream' | 'network'>> & {
  limits?: Partial<PlaySpanServerConfig['limits']>;
  stream?: Partial<PlaySpanServerConfig['stream']>;
  network?: Partial<PlaySpanServerConfig['network']>;
};

const minute = 60_000;

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PLAYSPAN_SERVER_DATA_DIR)
    return path.resolve(env.PLAYSPAN_SERVER_DATA_DIR);
  if (process.platform === 'win32')
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'PlaySpan', 'server');
  if (process.platform === 'darwin')
    return path.join(os.homedir(), 'Library', 'Application Support', 'PlaySpan', 'server');
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'playspan', 'server');
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const value = env[name];
  if (value === undefined || value.trim() === '')
    return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0)
    throw new Error(`${name} must be a non-negative integer`);
  return parsed;
}

function listFromEnv(env: NodeJS.ProcessEnv, name: string): string[] | undefined {
  const value = env[name];
  if (value === undefined)
    return undefined;
  return value.split(',').map(item => item.trim()).filter(Boolean);
}

// Precedence: explicit options (command line), then environment variables, then defaults.
export function resolveServerConfig(options: PlaySpanServerOptions = {}, env: NodeJS.ProcessEnv = process.env): PlaySpanServerConfig {
  const dataDir = options.dataDir ?? defaultDataDir(env);
  const engines = (options.engines ?? listFromEnv(env, 'PLAYSPAN_SERVER_ENGINES') ?? ['chromium']) as Engine[];
  const certFile = options.tls?.certFile ?? env.PLAYSPAN_SERVER_TLS_CERT;
  const keyFile = options.tls?.keyFile ?? env.PLAYSPAN_SERVER_TLS_KEY;
  const config: PlaySpanServerConfig = {
    host: options.host ?? env.PLAYSPAN_SERVER_HOST ?? '127.0.0.1',
    port: options.port ?? intFromEnv(env, 'PLAYSPAN_SERVER_PORT') ?? 9233,
    tls: certFile && keyFile ? { certFile, keyFile } : undefined,
    allowInsecureRemote: options.allowInsecureRemote ?? env.PLAYSPAN_SERVER_ALLOW_INSECURE_REMOTE === '1',
    tokenFile: options.tokenFile ?? env.PLAYSPAN_SERVER_TOKEN_FILE ?? path.join(dataDir, 'tokens.json'),
    dataDir,
    serverName: options.serverName ?? env.PLAYSPAN_SERVER_NAME ?? os.hostname(),
    location: options.location ?? env.PLAYSPAN_SERVER_LOCATION,
    engines,
    defaultEngine: options.defaultEngine ?? (env.PLAYSPAN_SERVER_DEFAULT_ENGINE as Engine | undefined) ?? engines[0] ?? 'chromium',
    headless: options.headless ?? env.PLAYSPAN_SERVER_HEADED !== '1',
    focusPolicy: options.focusPolicy ?? (env.PLAYSPAN_SERVER_FOCUS_POLICY as PlaySpanServerConfig['focusPolicy'] | undefined) ?? 'agent',
    chromiumSandbox: options.chromiumSandbox ?? env.PLAYSPAN_SERVER_CHROMIUM_SANDBOX !== '0',
    privateDisplays: options.privateDisplays ?? env.PLAYSPAN_SERVER_PRIVATE_DISPLAYS === '1',
    limits: {
      maxSessions: options.limits?.maxSessions ?? intFromEnv(env, 'PLAYSPAN_SERVER_MAX_SESSIONS') ?? 4,
      maxSessionsPerSubject: options.limits?.maxSessionsPerSubject ?? intFromEnv(env, 'PLAYSPAN_SERVER_MAX_SESSIONS_PER_SUBJECT') ?? 3,
      idleTimeoutMs: options.limits?.idleTimeoutMs ?? intFromEnv(env, 'PLAYSPAN_SERVER_IDLE_TIMEOUT_MS') ?? 30 * minute,
      maxLifetimeMs: options.limits?.maxLifetimeMs ?? intFromEnv(env, 'PLAYSPAN_SERVER_MAX_LIFETIME_MS') ?? 8 * 60 * minute,
      waitingForHumanTimeoutMs: options.limits?.waitingForHumanTimeoutMs ?? intFromEnv(env, 'PLAYSPAN_SERVER_WAITING_FOR_HUMAN_TIMEOUT_MS') ?? 30 * minute,
      commandDeadlineMs: options.limits?.commandDeadlineMs ?? intFromEnv(env, 'PLAYSPAN_SERVER_COMMAND_DEADLINE_MS') ?? 60_000,
      maxUploadBytes: options.limits?.maxUploadBytes ?? intFromEnv(env, 'PLAYSPAN_SERVER_MAX_UPLOAD_BYTES') ?? 25 * 1024 * 1024,
      maxProfileBytes: options.limits?.maxProfileBytes ?? intFromEnv(env, 'PLAYSPAN_SERVER_MAX_PROFILE_BYTES') ?? 2 * 1024 * 1024 * 1024,
      maxConcurrentCommandsPerSession: options.limits?.maxConcurrentCommandsPerSession ?? 4,
    },
    stream: {
      maxFps: options.stream?.maxFps ?? intFromEnv(env, 'PLAYSPAN_SERVER_STREAM_MAX_FPS') ?? 15,
      quality: options.stream?.quality ?? intFromEnv(env, 'PLAYSPAN_SERVER_STREAM_QUALITY') ?? 70,
      maxWidth: options.stream?.maxWidth ?? 1920,
      maxHeight: options.stream?.maxHeight ?? 1080,
    },
    network: {
      allowPrivateNetworks: options.network?.allowPrivateNetworks ?? env.PLAYSPAN_SERVER_ALLOW_PRIVATE_NETWORKS === '1',
      allowedPrivateHosts: options.network?.allowedPrivateHosts ?? listFromEnv(env, 'PLAYSPAN_SERVER_ALLOWED_PRIVATE_HOSTS') ?? [],
    },
    diagnostics: options.diagnostics ?? (env.PLAYSPAN_SERVER_DIAGNOSTICS === 'off' ? 'off' : 'metadata'),
  };
  validateConfig(config);
  return config;
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.startsWith('127.');
}

function validateConfig(config: PlaySpanServerConfig) {
  for (const engine of config.engines) {
    if (!['chromium', 'firefox', 'webkit'].includes(engine))
      throw new Error(`Unknown engine "${engine}" (use chromium, firefox or webkit)`);
  }
  if (config.focusPolicy !== 'agent' && config.focusPolicy !== 'never')
    throw new Error(`Unknown focus policy "${config.focusPolicy}" (use agent or never)`);
  if (!config.engines.includes(config.defaultEngine))
    throw new Error(`The default engine "${config.defaultEngine}" is not in the engine list`);
  if (!isLoopbackHost(config.host) && !config.tls && !config.allowInsecureRemote)
    throw new Error(`Refusing to listen on "${config.host}" without TLS. Set a certificate and key, bind to 127.0.0.1, or put the server behind a TLS proxy and set PLAYSPAN_SERVER_ALLOW_INSECURE_REMOTE=1.`);
  if (config.limits.maxSessions < 1)
    throw new Error('maxSessions must be at least 1');
  if (config.stream.maxFps < 1 || config.stream.maxFps > 60)
    throw new Error('The stream frame rate must be between 1 and 60');
  if (config.stream.quality < 10 || config.stream.quality > 95)
    throw new Error('The stream quality must be between 10 and 95');
}
