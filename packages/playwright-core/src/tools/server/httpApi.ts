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

import * as z from 'zod';

import { ownerKey } from './auth';
import { displayUnavailableReason, engineDetection, engineLaunchFailure } from './browserLauncher';
import { PlaySpanError, toPlaySpanError } from './errors';
import {
  clearProfileRequestSchema,
  commandRequestSchema,
  controlRequestSchema,
  createProfileRequestSchema,
  createSessionRequestSchema,
  protocolName,
  protocolVersion,
  supportedProtocolVersions,
  updateProfileRequestSchema,
} from './protocol';

import type http from 'http';
import type { TokenAuthenticator } from './auth';
import type { PlaySpanServerConfig } from './config';
import type { NetworkPolicy } from './networkPolicy';
import type { ProfileStore } from './profiles';
import type { ServerInfo } from './protocol';
import type { Caller, SessionManager } from './sessionManager';

export type ApiContext = {
  config: PlaySpanServerConfig;
  serverId: string;
  version: string;
  startedAt: number;
  auth: TokenAuthenticator;
  sessions: SessionManager;
  profiles: ProfileStore;
  network: NetworkPolicy;
};

const maxJsonBytes = 1024 * 1024;
type Handler = (context: ApiContext, caller: Caller, request: http.IncomingMessage, params: string[], url: URL) => Promise<unknown | Response>;
type Response = { status: number, body?: unknown, stream?: { file: string, name: string, size: number } };
type Route = { method: string, pattern: RegExp, handler: Handler };

const routes: Route[] = [];
function route(method: string, pattern: RegExp, handler: Handler) {
  routes.push({ method, pattern, handler });
}

async function readBody(request: http.IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > limit)
    throw new PlaySpanError('resource_limit', `The request body is larger than ${limit} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit)
      throw new PlaySpanError('resource_limit', `The request body is larger than ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson<T>(request: http.IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const type = request.headers['content-type'] ?? '';
  if (!/^application\/json\b/i.test(type))
    throw new PlaySpanError('invalid_request', 'The request body must be application/json');
  const body = await readBody(request, maxJsonBytes);
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8') || '{}');
  } catch {
    throw new PlaySpanError('invalid_request', 'The request body is not valid JSON');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success)
    throw new PlaySpanError('invalid_request', `The request is not valid: ${z.prettifyError(parsed.error).slice(0, 1000)}`);
  return parsed.data;
}

export function serverInfo(context: ApiContext): ServerInfo {
  const engines = context.config.engines.map(engine => {
    const detected = engineDetection(engine, context.config.headless);
    const failure = detected.installed ? engineLaunchFailure(engine) : undefined;
    return failure ? { ...detected, reason: `Installed, but ${failure}` } : detected;
  });
  const issues = [
    ...engines.filter(engine => !engine.installed).map(engine => ({ code: 'browser_missing', message: engine.reason ?? `${engine.name} is not installed` })),
    ...engines.filter(engine => engine.installed && engine.reason).map(engine => ({ code: 'launch_failed', message: `${engine.name}: ${engine.reason}` })),
    ...[displayUnavailableReason(context.config)].filter((reason): reason is string => !!reason).map(message => ({ code: 'display_unavailable', message })),
  ];
  const active = context.sessions.activeCount();
  return {
    protocol: { name: protocolName, current: protocolVersion, supported: supportedProtocolVersions },
    server: { id: context.serverId, name: context.config.serverName, version: context.version, ...(context.config.location ? { location: context.config.location } : {}), startedAt: context.startedAt },
    engines,
    features: ['sessions', 'commands', 'control', 'private-mode', 'viewer', 'events', 'profiles', 'profile-site-clear', 'uploads', 'downloads', 'diagnostics', 'network-policy', 'evaluate', 'agent-files', 'recording', 'ai-cursor', 'tab-origin', 'input', 'clipboard', 'pdf', 'permissions', 'site-dialogs', 'popup-event', ...(context.config.headless ? [] : ['window']), ...(!context.config.headless && context.config.privateDisplays ? ['window-control'] : [])],
    limits: {
      maxSessions: context.config.limits.maxSessions,
      maxSessionsPerSubject: context.config.limits.maxSessionsPerSubject,
      idleTimeoutMs: context.config.limits.idleTimeoutMs,
      maxLifetimeMs: context.config.limits.maxLifetimeMs,
      waitingForHumanTimeoutMs: context.config.limits.waitingForHumanTimeoutMs,
      maxUploadBytes: context.config.limits.maxUploadBytes,
      commandDeadlineMs: context.config.limits.commandDeadlineMs,
      stream: { ...context.config.stream },
    },
    capacity: { activeSessions: active, available: Math.max(0, context.config.limits.maxSessions - active) },
    health: { status: engines.some(engine => engine.installed) && !displayUnavailableReason(context.config) ? (issues.length ? 'degraded' : 'ok') : 'unavailable', issues },
  };
}

route('GET', /^\/v1\/server$/, async context => serverInfo(context));

route('GET', /^\/v1\/sessions$/, async (context, caller) => ({ sessions: await context.sessions.list(caller) }));

route('POST', /^\/v1\/sessions$/, async (context, caller, request) => {
  const body = await readJson(request, createSessionRequestSchema);
  const key = request.headers['idempotency-key'];
  return { status: 201, body: await context.sessions.create(caller, body, typeof key === 'string' ? key.slice(0, 200) : undefined) };
});

route('GET', /^\/v1\/sessions\/([\w-]+)$/, async (context, caller, _request, [id]) => await context.sessions.describeAny(caller, id));

route('DELETE', /^\/v1\/sessions\/([\w-]+)$/, async (context, caller, _request, [id]) => await context.sessions.terminate(caller, id));

route('POST', /^\/v1\/sessions\/([\w-]+)\/commands$/, async (context, caller, request, [id]) => {
  const session = context.sessions.get(caller, id);
  const body = await readJson(request, commandRequestSchema);
  try {
    return await session.execute(body);
  } catch (error) {
    // A refused or failed command is still a command answer: the client needs the current control state and
    // browser generation to decide what to do next.
    const protocolError = toPlaySpanError(error);
    return {
      status: protocolError.httpStatus(),
      body: {
        ok: false,
        error: protocolError.toProtocol(),
        openTabIds: [],
        control: { ...session.control },
        browserGeneration: (await session.describe()).browserGeneration,
        elapsedMs: 0,
      },
    };
  }
});

route('POST', /^\/v1\/sessions\/([\w-]+)\/commands\/([\w.:-]+)\/cancel$/, async (context, caller, _request, [id, requestId]) => {
  const session = context.sessions.get(caller, id);
  return { cancelled: session.cancel(requestId) };
});

route('POST', /^\/v1\/sessions\/([\w-]+)\/control$/, async (context, caller, request, [id]) => {
  const session = context.sessions.get(caller, id);
  const body = await readJson(request, controlRequestSchema);
  // Every viewer of a session belongs to the session's owner (only the owner can attach one).
  return await session.applyControl(body, new Set(session.viewerIds()));
});

route('POST', /^\/v1\/sessions\/([\w-]+)\/window\/show$/, async (context, caller, _request, [id]) => {
  await context.sessions.get(caller, id).showWindow();
  return { shown: true };
});

route('GET', /^\/v1\/sessions\/([\w-]+)\/events$/, async (context, caller, _request, [id], url) => {
  const session = context.sessions.get(caller, id);
  const after = Math.max(0, Number(url.searchParams.get('after') ?? 0) || 0);
  const waitMs = Math.min(25_000, Math.max(0, Number(url.searchParams.get('waitMs') ?? 0) || 0));
  await session.events.wait(after, waitMs);
  return session.events.read(after);
});

route('POST', /^\/v1\/sessions\/([\w-]+)\/uploads$/, async (context, caller, request, [id], url) => {
  const session = context.sessions.get(caller, id);
  const name = url.searchParams.get('name') ?? 'file';
  const data = await readBody(request, context.config.limits.maxUploadBytes);
  const upload = await session.addUpload(name, data);
  return { status: 201, body: { uploadId: upload.id, name: upload.name, sizeBytes: upload.sizeBytes } };
});

route('GET', /^\/v1\/sessions\/([\w-]+)\/downloads$/, async (context, caller, _request, [id]) => ({ downloads: context.sessions.get(caller, id).listDownloads() }));

route('GET', /^\/v1\/sessions\/([\w-]+)\/downloads\/([\w-]+)$/, async (context, caller, _request, [id, downloadId]) => {
  const session = context.sessions.get(caller, id);
  const download = session.download(downloadId);
  if (!download || download.state !== 'completed' || !download.path)
    throw new PlaySpanError('not_found', 'The download is not available');
  return { status: 200, stream: { file: download.path, name: download.suggestedFilename, size: download.sizeBytes ?? 0 } } satisfies Response;
});

route('GET', /^\/v1\/sessions\/([\w-]+)\/recordings\/([\w-]+)$/, async (context, caller, _request, [id, recordingId]) => {
  const session = context.sessions.get(caller, id);
  const file = session.recordings.file(recordingId);
  if (!file)
    throw new PlaySpanError('not_found', 'The recording is not available');
  return { status: 200, stream: { file: file.path, name: `${recordingId}.webm`, size: file.sizeBytes } } satisfies Response;
});

route('GET', /^\/v1\/profiles$/, async (context, caller) => ({ profiles: await context.profiles.list(caller.ownerKey) }));

route('POST', /^\/v1\/profiles$/, async (context, caller, request) => {
  const body = await readJson(request, createProfileRequestSchema);
  const engine = body.engine ?? context.config.defaultEngine;
  if (!context.config.engines.includes(engine))
    throw new PlaySpanError('engine_unsupported', `This worker does not offer ${engine}`);
  return { status: 201, body: await context.profiles.create(caller.ownerKey, { ...body, engine }) };
});

route('GET', /^\/v1\/profiles\/([\w-]+)$/, async (context, caller, _request, [id]) => await context.profiles.get(caller.ownerKey, id));

route('PATCH', /^\/v1\/profiles\/([\w-]+)$/, async (context, caller, request, [id]) => {
  const body = await readJson(request, updateProfileRequestSchema);
  return await context.profiles.update(caller.ownerKey, id, body);
});

route('DELETE', /^\/v1\/profiles\/([\w-]+)$/, async (context, caller, _request, [id]) => {
  await context.profiles.delete(caller.ownerKey, id);
  return { deleted: true };
});

route('POST', /^\/v1\/profiles\/([\w-]+)\/clear$/, async (context, caller, request, [id]) => {
  const body = await readJson(request, clearProfileRequestSchema);
  if (!body.sites?.length) {
    await context.profiles.clearAll(caller.ownerKey, id);
    return { cleared: { cookies: true, storage: true, cache: true } };
  }
  return { cleared: await context.sessions.clearProfileSites(caller, id, body.sites) };
});

route('GET', /^\/v1\/diagnostics$/, async (context, caller) => {
  const usage = process.memoryUsage();
  const sessions = context.sessions.all().filter(session => caller.admin || session.ownerKey === caller.ownerKey);
  return {
    server: { id: context.serverId, version: context.version, uptimeMs: Date.now() - context.startedAt, rssBytes: usage.rss, heapUsedBytes: usage.heapUsed },
    sessions: sessions.map(session => session.diagnostics()),
    counters: { ...context.sessions.counters, networkBlocked: context.network.blockedCount },
    recent: context.sessions.recentDiagnostics().filter(entry => caller.admin || !entry.sessionId || sessions.some(session => session.id === entry.sessionId)),
  };
});

function sendJson(response: http.ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(text);
}

export function checkProtocolHeader(request: http.IncomingMessage) {
  const header = request.headers['playspan-protocol'];
  if (typeof header !== 'string' || !header.trim())
    return;
  const offered = header.split(',').map(value => Number(value.trim())).filter(Number.isInteger);
  if (!offered.some(version => supportedProtocolVersions.includes(version)))
    throw new PlaySpanError('protocol_mismatch', `This server speaks protocol ${supportedProtocolVersions.join(', ')}; the client offered ${header}`);
}

export function callerFor(context: ApiContext, request: http.IncomingMessage): Caller {
  const principal = context.auth.authenticate(request);
  const subject = context.auth.subject(request, principal);
  return { ownerKey: ownerKey(subject), admin: principal.roles.has('admin') };
}

export async function handleApiRequest(context: ApiContext, request: http.IncomingMessage, response: http.ServerResponse) {
  const url = new URL(request.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/healthz' && request.method === 'GET') {
      // No details without a token: only whether the process answers.
      sendJson(response, 200, { status: 'ok' });
      return;
    }
    const match = routes.find(candidate => candidate.pattern.test(url.pathname) && candidate.method === request.method);
    if (!match) {
      const known = routes.some(candidate => candidate.pattern.test(url.pathname));
      throw new PlaySpanError(known ? 'invalid_request' : 'not_found', known ? `Method ${request.method} is not allowed here` : 'Unknown endpoint');
    }
    const caller = callerFor(context, request);
    try {
      checkProtocolHeader(request);
    } catch (error) {
      context.sessions.counters.protocolMismatches++;
      throw error;
    }
    const params = match.pattern.exec(url.pathname)!.slice(1);
    const result = await match.handler(context, caller, request, params, url);
    if (result && typeof result === 'object' && 'status' in result && typeof (result as Response).status === 'number') {
      const typed = result as Response;
      if (typed.stream) {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': typed.stream.size,
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(typed.stream.name)}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        fs.createReadStream(typed.stream.file).pipe(response);
        return;
      }
      sendJson(response, typed.status, typed.body ?? {});
      return;
    }
    sendJson(response, 200, result);
  } catch (error) {
    const protocolError = toPlaySpanError(error, 'execution_error');
    if (!response.headersSent)
      sendJson(response, protocolError.httpStatus(), { error: protocolError.toProtocol() });
    else
      response.destroy();
  }
}
