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
import path from 'path';

import * as z from 'zod';

import { BrowserSession } from './browserSession';
import { engineDetection, launchSessionContext } from './browserLauncher';
import { PlaySpanError } from './errors';

import type * as playwright from '../../..';
import type { PlaySpanServerConfig } from './config';
import type { NetworkPolicy } from './networkPolicy';
import type { ProfileStore } from './profiles';
import type { CreateSessionRequest, Session } from './protocol';

export type Caller = { ownerKey: string, admin: boolean };

const sessionRecordSchema = z.object({ id: z.string(), ownerKey: z.string(), engine: z.enum(['chromium', 'firefox', 'webkit']), createdAt: z.number(), name: z.string().optional() });
const maxEndedSessions = 50;
const idempotencyTtlMs = 10 * 60_000;

type Ended = { ownerKey: string, session: Session, endedAt: number };
type Diagnostic = { at: number, level: 'info' | 'warn' | 'error', code: string, sessionId?: string };

export class SessionManager {
  private _config: PlaySpanServerConfig;
  private _profiles: ProfileStore;
  private _network: NetworkPolicy;
  private _sessions = new Map<string, BrowserSession>();
  private _creating = 0;
  private _ended: Ended[] = [];
  private _idempotency = new Map<string, { sessionId: string, at: number }>();
  private _diagnostics: Diagnostic[] = [];
  readonly counters: Record<string, number> = { sessionsCreated: 0, sessionsEnded: 0, launchFailures: 0, browserCrashes: 0, cleanupFailures: 0, protocolMismatches: 0 };

  constructor(config: PlaySpanServerConfig, profiles: ProfileStore, network: NetworkPolicy) {
    this._config = config;
    this._profiles = profiles;
    this._network = network;
  }

  // Sessions of an earlier run cannot survive a restart (their browsers were children of that process). They are
  // reported as ended with `worker_restarted`, and their folders are removed.
  async init() {
    await this._profiles.init();
    const sessionsRoot = path.join(this._config.dataDir, 'sessions');
    for (const entry of await fs.promises.readdir(sessionsRoot).catch(() => [] as string[])) {
      try {
        const record = sessionRecordSchema.parse(JSON.parse(await fs.promises.readFile(path.join(sessionsRoot, entry, 'session.json'), 'utf8')));
        this._ended.push({ ownerKey: record.ownerKey, endedAt: Date.now(), session: endedSession(record) });
      } catch {
        // Not a session folder of this server; recover() removes it.
      }
    }
    const recovered = await this._profiles.recover(new Set());
    if (recovered.sessionDirs || recovered.staleLocks || recovered.expiredProfiles)
      this.diagnostic('info', `startup_cleanup:sessions=${recovered.sessionDirs},locks=${recovered.staleLocks},expired=${recovered.expiredProfiles}`);
  }

  diagnostic(level: Diagnostic['level'], code: string, sessionId?: string) {
    if (this._config.diagnostics === 'off')
      return;
    this._diagnostics.push({ at: Date.now(), level, code, ...(sessionId ? { sessionId } : {}) });
    if (this._diagnostics.length > 200)
      this._diagnostics.shift();
  }

  recentDiagnostics(): Diagnostic[] {
    return [...this._diagnostics];
  }

  activeCount(): number {
    return this._sessions.size + this._creating;
  }

  all(): BrowserSession[] {
    return [...this._sessions.values()];
  }

  async create(caller: Caller, request: CreateSessionRequest, idempotencyKey: string | undefined): Promise<Session> {
    if (idempotencyKey) {
      const key = `${caller.ownerKey}:${idempotencyKey}`;
      const previous = this._idempotency.get(key);
      if (previous && Date.now() - previous.at < idempotencyTtlMs) {
        const existing = this._sessions.get(previous.sessionId);
        if (existing)
          return await existing.describe();
      }
    }
    const engine = request.engine ?? this._config.defaultEngine;
    if (!this._config.engines.includes(engine))
      throw new PlaySpanError('engine_unsupported', `This worker does not offer ${engine}; it offers ${this._config.engines.join(', ')}`);
    const detection = engineDetection(engine, this._config.headless);
    if (!detection.installed)
      throw new PlaySpanError('browser_missing', detection.reason ?? `${engine} is not installed`);
    if (this.activeCount() >= this._config.limits.maxSessions)
      throw new PlaySpanError('resource_limit', `The worker runs its maximum of ${this._config.limits.maxSessions} browser sessions`);
    const owned = [...this._sessions.values()].filter(session => session.ownerKey === caller.ownerKey).length;
    if (owned >= this._config.limits.maxSessionsPerSubject)
      throw new PlaySpanError('resource_limit', `You already have ${owned} browser sessions on this worker; end one first`);

    this._creating++;
    const id = 's_' + crypto.randomBytes(12).toString('hex');
    let lease;
    try {
      const sessionDir = await this._profiles.createSessionDir(id);
      await fs.promises.writeFile(path.join(sessionDir, 'session.json'), JSON.stringify({ id, ownerKey: caller.ownerKey, engine, createdAt: Date.now(), ...(request.name ? { name: request.name } : {}) }), { mode: 0o600 });
      if (request.profile.mode === 'persistent')
        lease = await this._profiles.acquire(caller.ownerKey, request.profile.profileId, id, engine);
      const session = new BrowserSession({
        id,
        ownerKey: caller.ownerKey,
        engine,
        ...(request.name ? { name: request.name } : {}),
        labels: request.labels ?? {},
        interaction: request.policy?.interaction ?? 'interactive',
        aiCursor: request.aiCursor ?? true,
        viewport: request.viewport ?? { width: 1280, height: 720 },
        idleTimeoutMs: Math.min(request.idleTimeoutMs ?? this._config.limits.idleTimeoutMs, this._config.limits.idleTimeoutMs),
        maxLifetimeMs: Math.min(request.maxLifetimeMs ?? this._config.limits.maxLifetimeMs, this._config.limits.maxLifetimeMs),
        profile: lease ? { mode: 'persistent', lease } : { mode: 'disposable' },
        sessionDir,
      }, this._config, this._network, ended => this._onEnded(ended));
      this._sessions.set(id, session);
      try {
        await session.start();
      } catch (error) {
        this.counters.launchFailures++;
        this.diagnostic('error', `launch_failed:${engine}`, id);
        throw error;
      }
      this.counters.sessionsCreated++;
      this.diagnostic('info', `session_created:${engine}:${lease ? 'persistent' : 'disposable'}`, id);
      if (idempotencyKey)
        this._idempotency.set(`${caller.ownerKey}:${idempotencyKey}`, { sessionId: id, at: Date.now() });
      this._pruneIdempotency();
      return await session.describe();
    } catch (error) {
      this._sessions.delete(id);
      await lease?.release().catch(() => {});
      await this._profiles.removeSessionDir(id).catch(() => {
        this.counters.cleanupFailures++;
      });
      throw error;
    } finally {
      this._creating--;
    }
  }

  private _pruneIdempotency() {
    const now = Date.now();
    for (const [key, value] of this._idempotency) {
      if (now - value.at > idempotencyTtlMs)
        this._idempotency.delete(key);
    }
  }

  private _onEnded(session: BrowserSession) {
    if (this._sessions.get(session.id) !== session)
      return;
    this._sessions.delete(session.id);
    this.counters.sessionsEnded++;
    void session.describe().then(described => {
      if (described.endReason === 'browser_crashed')
        this.counters.browserCrashes++;
      this.diagnostic(described.endReason === 'browser_crashed' ? 'warn' : 'info', `session_ended:${described.endReason ?? 'unknown'}`, session.id);
      this._ended.push({ ownerKey: session.ownerKey, session: described, endedAt: Date.now() });
      if (this._ended.length > maxEndedSessions)
        this._ended.shift();
    });
  }

  // Another owner's session is reported as not found, so its existence is not disclosed.
  get(caller: Caller, id: string): BrowserSession {
    const session = this._sessions.get(id);
    if (session && (session.ownerKey === caller.ownerKey || caller.admin))
      return session;
    const ended = this._ended.find(entry => entry.session.id === id && (entry.ownerKey === caller.ownerKey || caller.admin));
    if (ended)
      throw new PlaySpanError('session_terminated', `The browser session ended (${ended.session.endReason ?? 'unknown'})`);
    throw new PlaySpanError('not_found', `Browser session "${id}" was not found`);
  }

  async describeAny(caller: Caller, id: string): Promise<Session> {
    const session = this._sessions.get(id);
    if (session && (session.ownerKey === caller.ownerKey || caller.admin))
      return await session.describe();
    const ended = this._ended.find(entry => entry.session.id === id && (entry.ownerKey === caller.ownerKey || caller.admin));
    if (ended)
      return ended.session;
    throw new PlaySpanError('not_found', `Browser session "${id}" was not found`);
  }

  async list(caller: Caller): Promise<Session[]> {
    const live = await Promise.all([...this._sessions.values()].filter(session => caller.admin || session.ownerKey === caller.ownerKey).map(session => session.describe()));
    const ended = this._ended.filter(entry => caller.admin || entry.ownerKey === caller.ownerKey).map(entry => entry.session).reverse();
    return [...live, ...ended];
  }

  async terminate(caller: Caller, id: string): Promise<Session> {
    const session = this.get(caller, id);
    await session.terminate('requested');
    return await session.describe();
  }

  // Clears cookies and site storage of some sites in a profile. A profile that a session uses is cleared through
  // that session's browser; otherwise a short-lived browser opens the profile, clears it and closes.
  async clearProfileSites(caller: Caller, profileId: string, sites: string[]): Promise<{ cookies: boolean, storage: boolean, cache: boolean }> {
    const profile = await this._profiles.get(caller.ownerKey, profileId);
    const live = profile.sessionId ? this._sessions.get(profile.sessionId) : undefined;
    if (profile.inUse && !live)
      throw new PlaySpanError('profile_locked', 'The profile is in use by a session of another worker process');
    if (live) {
      const context = live.context();
      if (!context)
        throw new PlaySpanError('backend_unavailable', 'The session that uses this profile is restarting');
      return await clearSites(context, live.engine, sites);
    }
    const tempId = 'clear_' + crypto.randomBytes(6).toString('hex');
    const lease = await this._profiles.acquire(caller.ownerKey, profileId, tempId, profile.engine);
    const sessionDir = await this._profiles.createSessionDir(tempId);
    try {
      const context = await launchSessionContext(this._config, { engine: profile.engine, userDataDir: lease.userDataDir, downloadsPath: path.join(sessionDir, 'downloads'), viewport: { width: 800, height: 600 } });
      try {
        return await clearSites(context, profile.engine, sites);
      } finally {
        await context.close().catch(() => {});
      }
    } finally {
      await lease.release();
      await this._profiles.removeSessionDir(tempId);
    }
  }

  async shutdown() {
    await Promise.all([...this._sessions.values()].map(session => session.terminate('worker_shutdown')));
  }
}

// Cookies are cleared on every engine; site storage only where the engine offers it (Chromium). The answer
// says which, so a client never reports storage as cleared when it was not.
async function clearSites(context: playwright.BrowserContext, engine: string, sites: string[]): Promise<{ cookies: boolean, storage: boolean, cache: boolean }> {
  for (const site of sites) {
    const host = site.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host))
      throw new PlaySpanError('invalid_request', `"${site}" is not a site name`);
    await context.clearCookies({ domain: new RegExp(`(^|\\.)${host.replace(/\./g, '\\.')}$`) });
    if (engine === 'chromium') {
      const page = context.pages()[0] ?? await context.newPage();
      const client = await context.newCDPSession(page);
      try {
        for (const origin of [`https://${host}`, `http://${host}`])
          await client.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
      } finally {
        await client.detach().catch(() => {});
      }
    }
  }
  return { cookies: true, storage: engine === 'chromium', cache: false };
}

function endedSession(record: z.infer<typeof sessionRecordSchema>): Session {
  return {
    id: record.id,
    ...(record.name ? { name: record.name } : {}),
    engine: record.engine,
    profile: { mode: 'disposable' },
    labels: {},
    policy: { interaction: 'interactive' },
    lifecycle: 'terminated',
    endReason: 'worker_restarted',
    browserGeneration: 0,
    control: { controller: 'none', generation: 0, paused: false, private: false, controllerConnected: false },
    viewers: 0,
    activity: 'idle',
    tabs: [],
    createdAt: record.createdAt,
    lastActivityAt: record.createdAt,
  };
}
