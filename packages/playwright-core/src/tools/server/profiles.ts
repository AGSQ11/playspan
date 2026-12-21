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
import os from 'os';
import path from 'path';

import * as z from 'zod';

import { PlaySpanError } from './errors';

import type { Engine, Profile } from './protocol';

// Storage layout under the data directory (all folders 0700, files 0600):
//   profiles/<owner>/<profileId>/profile.json   metadata
//   profiles/<owner>/<profileId>/user-data/     the browser profile
//   profiles/<owner>/<profileId>/lock.json      present while a session uses the profile
//   sessions/<sessionId>/                        disposable profile, downloads and uploads of one session

const profileMetaSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  engine: z.enum(['chromium', 'firefox', 'webkit']),
  workspaceIdentity: z.string().optional(),
  createdAt: z.number(),
  lastUsedAt: z.number().optional(),
  expiresAt: z.number().optional(),
});
type ProfileMeta = z.infer<typeof profileMetaSchema>;

const lockSchema = z.object({
  pid: z.number().int(),
  hostname: z.string(),
  instanceId: z.string(),
  sessionId: z.string(),
  acquiredAt: z.number(),
});
type LockInfo = z.infer<typeof lockSchema>;

const profileIdPattern = /^p_[a-f0-9]{24}$/;
const ownerPattern = /^[a-f0-9]{32}$/;
const sizeCacheMs = 60_000;

export type ProfileLease = {
  profile: ProfileMeta;
  userDataDir: string;
  release(): Promise<void>;
};

export class ProfileStore {
  private _root: string;
  private _sessionsRoot: string;
  private _instanceId: string;
  private _maxProfileBytes: number;
  private _sizeCache = new Map<string, { at: number, bytes: number }>();
  private _held = new Map<string, string>();

  constructor(dataDir: string, instanceId: string, maxProfileBytes: number) {
    this._root = path.join(dataDir, 'profiles');
    this._sessionsRoot = path.join(dataDir, 'sessions');
    this._instanceId = instanceId;
    this._maxProfileBytes = maxProfileBytes;
  }

  async init() {
    await fs.promises.mkdir(this._root, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(this._sessionsRoot, { recursive: true, mode: 0o700 });
  }

  sessionDir(sessionId: string): string {
    return path.join(this._sessionsRoot, sessionId);
  }

  async createSessionDir(sessionId: string): Promise<string> {
    const dir = this.sessionDir(sessionId);
    await fs.promises.mkdir(path.join(dir, 'downloads'), { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(path.join(dir, 'uploads'), { recursive: true, mode: 0o700 });
    return dir;
  }

  async removeSessionDir(sessionId: string) {
    await fs.promises.rm(this.sessionDir(sessionId), { recursive: true, force: true, maxRetries: 3 });
  }

  // Removes what sessions of an earlier run left behind (a crash or a kill skips the normal cleanup),
  // stale profile locks of this host and expired profiles. Returns what it removed, for diagnostics.
  async recover(liveSessionIds: Set<string>): Promise<{ sessionDirs: number, staleLocks: number, expiredProfiles: number }> {
    const result = { sessionDirs: 0, staleLocks: 0, expiredProfiles: 0 };
    for (const entry of await readDirSafe(this._sessionsRoot)) {
      if (liveSessionIds.has(entry))
        continue;
      await fs.promises.rm(path.join(this._sessionsRoot, entry), { recursive: true, force: true, maxRetries: 3 });
      result.sessionDirs++;
    }
    for (const owner of await readDirSafe(this._root)) {
      if (!ownerPattern.test(owner))
        continue;
      for (const id of await readDirSafe(path.join(this._root, owner))) {
        const dir = path.join(this._root, owner, id);
        const lock = await this._readLock(dir);
        if (lock && this._isStale(lock)) {
          await fs.promises.rm(path.join(dir, 'lock.json'), { force: true });
          result.staleLocks++;
        }
        const meta = await this._readMeta(dir);
        if (meta?.expiresAt && meta.expiresAt < Date.now() && !(await this._readLock(dir))) {
          await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
          result.expiredProfiles++;
        }
      }
    }
    return result;
  }

  async list(owner: string): Promise<Profile[]> {
    this._checkOwner(owner);
    const profiles: Profile[] = [];
    for (const id of await readDirSafe(path.join(this._root, owner))) {
      if (!profileIdPattern.test(id))
        continue;
      const profile = await this._describe(owner, id);
      if (profile)
        profiles.push(profile);
    }
    profiles.sort((a, b) => a.createdAt - b.createdAt);
    return profiles;
  }

  async get(owner: string, id: string): Promise<Profile> {
    this._checkOwner(owner);
    const profile = profileIdPattern.test(id) ? await this._describe(owner, id) : undefined;
    if (!profile)
      throw new PlaySpanError('profile_not_found', `Profile "${id}" was not found`);
    return profile;
  }

  async create(owner: string, input: { name: string, description?: string, engine: Engine, workspaceIdentity?: string, expiresAt?: number }): Promise<Profile> {
    this._checkOwner(owner);
    const id = 'p_' + crypto.randomBytes(12).toString('hex');
    const dir = path.join(this._root, owner, id);
    await fs.promises.mkdir(path.join(dir, 'user-data'), { recursive: true, mode: 0o700 });
    const meta: ProfileMeta = { id, name: input.name, engine: input.engine, createdAt: Date.now() };
    if (input.description)
      meta.description = input.description;
    if (input.workspaceIdentity)
      meta.workspaceIdentity = input.workspaceIdentity;
    if (input.expiresAt)
      meta.expiresAt = input.expiresAt;
    await this._writeMeta(dir, meta);
    return (await this._describe(owner, id))!;
  }

  async update(owner: string, id: string, patch: { name?: string, description?: string }): Promise<Profile> {
    const dir = await this._dir(owner, id);
    const meta = (await this._readMeta(dir))!;
    if (patch.name !== undefined)
      meta.name = patch.name;
    if (patch.description !== undefined)
      meta.description = patch.description || undefined;
    await this._writeMeta(dir, meta);
    return (await this._describe(owner, id))!;
  }

  async delete(owner: string, id: string) {
    const dir = await this._dir(owner, id);
    if (await this._activeLock(dir))
      throw new PlaySpanError('profile_locked', 'The profile is in use by a browser session; end the session first');
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    this._sizeCache.delete(dir);
  }

  // Removes all browser data of a profile that no session uses. Per-site clearing needs a running browser
  // and is done by the session manager.
  async clearAll(owner: string, id: string) {
    const dir = await this._dir(owner, id);
    if (await this._activeLock(dir))
      throw new PlaySpanError('profile_locked', 'The profile is in use by a browser session; end the session first');
    await fs.promises.rm(path.join(dir, 'user-data'), { recursive: true, force: true, maxRetries: 3 });
    await fs.promises.mkdir(path.join(dir, 'user-data'), { recursive: true, mode: 0o700 });
    this._sizeCache.delete(dir);
  }

  async acquire(owner: string, id: string, sessionId: string, engine: Engine): Promise<ProfileLease> {
    const dir = await this._dir(owner, id);
    const meta = (await this._readMeta(dir))!;
    if (meta.engine !== engine)
      throw new PlaySpanError('invalid_request', `Profile "${meta.name}" was created for ${meta.engine}, not ${engine}`);
    if (await this._size(dir, true) > this._maxProfileBytes)
      throw new PlaySpanError('resource_limit', `Profile "${meta.name}" is larger than the storage limit; clear it or delete it`);
    const lockFile = path.join(dir, 'lock.json');
    const lock: LockInfo = { pid: process.pid, hostname: os.hostname(), instanceId: this._instanceId, sessionId, acquiredAt: Date.now() };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await fs.promises.writeFile(lockFile, JSON.stringify(lock), { flag: 'wx', mode: 0o600 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
          throw error;
        const existing = await this._readLock(dir);
        if (attempt === 0 && existing && this._isStale(existing)) {
          await fs.promises.rm(lockFile, { force: true });
          continue;
        }
        throw new PlaySpanError('profile_locked', `Profile "${meta.name}" is already in use by another browser session`);
      }
    }
    this._held.set(dir, sessionId);
    meta.lastUsedAt = Date.now();
    await this._writeMeta(dir, meta);
    let released = false;
    return {
      profile: meta,
      userDataDir: path.join(dir, 'user-data'),
      release: async () => {
        if (released)
          return;
        released = true;
        this._held.delete(dir);
        this._sizeCache.delete(dir);
        const current = await this._readLock(dir);
        if (current && current.instanceId === this._instanceId && current.sessionId === sessionId)
          await fs.promises.rm(lockFile, { force: true });
      },
    };
  }

  private _isStale(lock: LockInfo): boolean {
    if (lock.hostname !== os.hostname())
      return false;
    if (lock.instanceId === this._instanceId)
      return !this._held.size || ![...this._held.values()].includes(lock.sessionId);
    return !isProcessAlive(lock.pid) || lock.pid === process.pid;
  }

  private async _activeLock(dir: string): Promise<LockInfo | undefined> {
    const lock = await this._readLock(dir);
    if (!lock)
      return undefined;
    return this._isStale(lock) ? undefined : lock;
  }

  private async _describe(owner: string, id: string): Promise<Profile | undefined> {
    const dir = path.join(this._root, owner, id);
    const meta = await this._readMeta(dir);
    if (!meta)
      return undefined;
    const lock = await this._activeLock(dir);
    return {
      ...meta,
      sizeBytes: await this._size(dir, false),
      inUse: !!lock,
      ...(lock ? { sessionId: lock.sessionId } : {}),
    };
  }

  private async _dir(owner: string, id: string): Promise<string> {
    this._checkOwner(owner);
    if (!profileIdPattern.test(id))
      throw new PlaySpanError('profile_not_found', `Profile "${id}" was not found`);
    const dir = path.join(this._root, owner, id);
    if (!(await this._readMeta(dir)))
      throw new PlaySpanError('profile_not_found', `Profile "${id}" was not found`);
    return dir;
  }

  private _checkOwner(owner: string) {
    if (!ownerPattern.test(owner))
      throw new PlaySpanError('forbidden', 'Unknown profile owner');
  }

  private async _readMeta(dir: string): Promise<ProfileMeta | undefined> {
    try {
      return profileMetaSchema.parse(JSON.parse(await fs.promises.readFile(path.join(dir, 'profile.json'), 'utf8')));
    } catch {
      return undefined;
    }
  }

  private async _writeMeta(dir: string, meta: ProfileMeta) {
    const file = path.join(dir, 'profile.json');
    const temp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(temp, JSON.stringify(meta, null, 2), { mode: 0o600 });
    await fs.promises.rename(temp, file);
  }

  private async _readLock(dir: string): Promise<LockInfo | undefined> {
    try {
      return lockSchema.parse(JSON.parse(await fs.promises.readFile(path.join(dir, 'lock.json'), 'utf8')));
    } catch {
      return undefined;
    }
  }

  private async _size(dir: string, fresh: boolean): Promise<number> {
    const cached = this._sizeCache.get(dir);
    if (!fresh && cached && Date.now() - cached.at < sizeCacheMs)
      return cached.bytes;
    const bytes = await directorySize(dir);
    this._sizeCache.set(dir, { at: Date.now(), bytes });
    return bytes;
  }
}

export async function directorySize(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const stat = await fs.promises.lstat(full).catch(() => undefined);
        total += stat?.size ?? 0;
      }
    }
  }
  return total;
}

async function readDirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
