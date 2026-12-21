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

import { PlaySpanError } from './errors';

import type http from 'http';

// The token file holds SHA-256 digests only, never a token. A token is shown once, when it is created.
const tokenFileSchema = z.object({
  version: z.literal(1),
  clients: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
    tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
    roles: z.array(z.enum(['client', 'admin'])).min(1),
    createdAt: z.number().optional(),
  })),
});
type TokenFile = z.infer<typeof tokenFileSchema>;

export type Principal = {
  clientId: string;
  roles: Set<'client' | 'admin'>;
};

export type Subject = {
  principal: Principal;
  // The owner key inside the client, sent by a trusted client in the `PlaySpan-Subject` header (CodeSpan
  // sends its account key). Sessions and profiles belong to (clientId, subject).
  subject: string;
};

export const subjectHeader = 'playspan-subject';
const subjectPattern = /^[\x21-\x7e]{1,200}$/;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function ownerKey(subject: Subject): string {
  return sha256Hex(`${subject.principal.clientId}\0${subject.subject}`).slice(0, 32);
}

export class TokenAuthenticator {
  private _file: string;
  private _clients: TokenFile['clients'] = [];
  private _mtimeMs = -1;

  constructor(file: string) {
    this._file = file;
  }

  // The file is read again when it changes, so a rotated token takes effect without a restart.
  private _reload() {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this._file);
    } catch {
      this._clients = [];
      this._mtimeMs = -1;
      return;
    }
    if (stat.mtimeMs === this._mtimeMs)
      return;
    const parsed = tokenFileSchema.parse(JSON.parse(fs.readFileSync(this._file, 'utf8')));
    this._clients = parsed.clients;
    this._mtimeMs = stat.mtimeMs;
  }

  hasClients(): boolean {
    this._reload();
    return this._clients.length > 0;
  }

  authenticate(request: http.IncomingMessage): Principal {
    this._reload();
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer\s+([A-Za-z0-9._~+/=-]{16,512})$/.exec(header) : null;
    if (!match)
      throw new PlaySpanError('unauthenticated', 'A bearer token is required');
    const digest = Buffer.from(sha256Hex(match[1]), 'hex');
    let found: TokenFile['clients'][number] | undefined;
    // Compare against every entry so the time does not reveal which entry matched.
    for (const client of this._clients) {
      if (crypto.timingSafeEqual(digest, Buffer.from(client.tokenSha256, 'hex')))
        found = client;
    }
    if (!found)
      throw new PlaySpanError('unauthenticated', 'The bearer token is not valid');
    return { clientId: found.id, roles: new Set(found.roles) };
  }

  subject(request: http.IncomingMessage, principal: Principal): Subject {
    const raw = request.headers[subjectHeader];
    const value = typeof raw === 'string' ? raw : 'default';
    if (!subjectPattern.test(value))
      throw new PlaySpanError('invalid_request', 'The PlaySpan-Subject header is not valid');
    return { principal, subject: value };
  }
}

// Creates (or replaces) a client entry and returns the new token. The file is written with mode 0600.
export async function createClientToken(file: string, clientId: string, roles: ('client' | 'admin')[]): Promise<string> {
  let current: TokenFile = { version: 1, clients: [] };
  try {
    current = tokenFileSchema.parse(JSON.parse(await fs.promises.readFile(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const clients = current.clients.filter(client => client.id !== clientId);
  clients.push({ id: clientId, tokenSha256: sha256Hex(token), roles, createdAt: Date.now() });
  const next: TokenFile = { version: 1, clients };
  tokenFileSchema.parse(next);
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  await fs.promises.rename(temp, file);
  return token;
}

export async function revokeClientToken(file: string, clientId: string): Promise<boolean> {
  const current = tokenFileSchema.parse(JSON.parse(await fs.promises.readFile(file, 'utf8')));
  const clients = current.clients.filter(client => client.id !== clientId);
  if (clients.length === current.clients.length)
    return false;
  const temp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(temp, JSON.stringify({ version: 1, clients }, null, 2) + '\n', { mode: 0o600 });
  await fs.promises.rename(temp, file);
  return true;
}
