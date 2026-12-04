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
import { escapeWithQuotes } from '@isomorphic/stringUtils';
import { defineTool } from './tool';

import type * as playwright from '../../..';

// These tools wrap the Credentials API of the browser context, a virtual WebAuthn authenticator.

type VirtualCredential = Awaited<ReturnType<playwright.Credentials['create']>>;

const installedContexts = new WeakSet<playwright.BrowserContext>();

// The private key is not a part of a response. Only browser_credentials_get writes it, and only into a file in the output directory.
function renderCredential(credential: VirtualCredential): string {
  return `- id: ${credential.id}, rpId: ${credential.rpId}, userHandle: ${credential.userHandle}, signCount: ${credential.signCount}, publicKey: ${credential.publicKey}`;
}

function countPasskeys(count: number): string {
  return `${count} passkey${count === 1 ? '' : 's'}`;
}

function parseCredentialsFile(text: string): VirtualCredential[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The message of the parser can quote the file, and the file contains private keys.
    throw new Error('The file is not valid JSON.');
  }
  const credentials: VirtualCredential[] = [];
  for (const item of Array.isArray(json) ? json : [json]) {
    const credential = item as Partial<VirtualCredential> | null;
    const strings = [credential?.id, credential?.rpId, credential?.userHandle, credential?.privateKey, credential?.publicKey];
    if (!credential || !strings.every(value => typeof value === 'string' && value) || (credential.signCount !== undefined && typeof credential.signCount !== 'number'))
      throw new Error('Each passkey in the file needs the "id", "rpId", "userHandle", "privateKey" and "publicKey" strings, as saved by browser_credentials_get.');
    credentials.push(credential as VirtualCredential);
  }
  return credentials;
}

const credentialsInstall = defineTool({
  capability: 'auth',

  schema: {
    name: 'browser_credentials_install',
    title: 'Install virtual authenticator',
    description: 'Install a virtual WebAuthn authenticator into the browser context. It answers navigator.credentials.create() and navigator.credentials.get() in all pages, so that a page can register a passkey and sign in with a passkey without a real authenticator. Call it before the page uses WebAuthn.',
    inputSchema: z.object({}),
    type: 'action',
  },

  handle: async (context, params, response) => {
    const browserContext = await context.currentBrowserContext();
    await browserContext.credentials.install();
    installedContexts.add(browserContext);
    response.addTextResult('Installed the virtual WebAuthn authenticator.');
    response.addCode(`await page.context().credentials.install();`);
  },
});

const credentialsCreate = defineTool({
  capability: 'auth',

  schema: {
    name: 'browser_credentials_create',
    title: 'Create or import passkeys',
    description: 'Add a passkey to the virtual WebAuthn authenticator. Pass rpId to create a new passkey with a new key pair. Pass filename to import the passkeys of a file that browser_credentials_get saved.',
    inputSchema: z.object({
      rpId: z.string().optional().describe('Relying party id, typically the domain of the site, for example "example.com". With filename, only the passkeys of this relying party are imported.'),
      filename: z.string().optional().describe('JSON file with the passkeys to import, as saved by browser_credentials_get. Relative file names are resolved against the workspace root.'),
    }),
    type: 'action',
  },

  handle: async (context, params, response) => {
    if (!params.rpId && !params.filename)
      throw new Error('Pass "rpId" to create a new passkey, or "filename" to import passkeys from a file.');
    const browserContext = await context.currentBrowserContext();
    const created: VirtualCredential[] = [];
    if (params.filename) {
      const resolvedFilename = await response.resolveClientFilename(params.filename);
      const imported = parseCredentialsFile(await fs.promises.readFile(resolvedFilename, 'utf-8')).filter(credential => !params.rpId || credential.rpId === params.rpId);
      for (const { rpId, id, userHandle, privateKey, publicKey, signCount } of imported)
        created.push(await browserContext.credentials.create(rpId, { id, userHandle, privateKey, publicKey, signCount }));
      response.addTextResult(`Imported ${countPasskeys(created.length)}${created.length ? ':' : '.'}`);
      response.addCode(`for (const credential of JSON.parse(await fs.promises.readFile(${escapeWithQuotes(params.filename)}, 'utf-8')))`);
      response.addCode(`  await page.context().credentials.create(credential.rpId, credential);`);
    } else {
      created.push(await browserContext.credentials.create(params.rpId!));
      response.addTextResult('Created 1 passkey:');
      response.addCode(`await page.context().credentials.create(${escapeWithQuotes(params.rpId!)});`);
    }
    for (const credential of created)
      response.addTextResult(renderCredential(credential));
    if (!installedContexts.has(browserContext))
      response.addTextResult('Call browser_credentials_install so that the pages can use the passkeys.');
  },
});

const credentialsGet = defineTool({
  capability: 'auth',

  schema: {
    name: 'browser_credentials_get',
    title: 'List or save passkeys',
    description: 'List the passkeys of the virtual WebAuthn authenticator: the passkeys that browser_credentials_create added and the passkeys that pages registered. The list has no private keys. Pass save to write the passkeys with their private keys to a file in the output directory.',
    inputSchema: z.object({
      rpId: z.string().optional().describe('Only return the passkeys of this relying party id'),
      id: z.string().optional().describe('Only return the passkey with this base64url-encoded credential id'),
      save: z.boolean().optional().describe('Save the passkeys with their private keys to a JSON file in the output directory and do not list them. Use the file with browser_credentials_create to import them later.'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params, response) => {
    const browserContext = await context.currentBrowserContext();
    const credentials = await browserContext.credentials.get({ rpId: params.rpId, id: params.id });
    const filter = JSON.stringify({ rpId: params.rpId, id: params.id });
    response.addCode(`await page.context().credentials.get(${filter === '{}' ? '' : filter});`);
    if (params.save) {
      // Without a suggested name, the file is always in the output directory.
      const resolvedFile = await response.resolveClientOutputFile({ prefix: 'credentials', ext: 'json' }, 'Credentials');
      response.addTextResult(`Saved ${countPasskeys(credentials.length)} with the private keys. Keep the file secret.`);
      // A buffer is written as is. The redaction of secrets must not change the keys.
      await response.addFileResult(resolvedFile, Buffer.from(JSON.stringify(credentials, null, 2), 'utf-8'));
      return;
    }
    if (!credentials.length)
      response.addTextResult('No passkeys found');
    for (const credential of credentials)
      response.addTextResult(renderCredential(credential));
  },
});

const credentialsDelete = defineTool({
  capability: 'auth',

  schema: {
    name: 'browser_credentials_delete',
    title: 'Delete passkey',
    description: 'Remove a passkey from the virtual WebAuthn authenticator by its credential id',
    inputSchema: z.object({
      id: z.string().describe('Base64url-encoded credential id of the passkey, as listed by browser_credentials_get'),
    }),
    type: 'action',
  },

  handle: async (context, params, response) => {
    const browserContext = await context.currentBrowserContext();
    const credentials = await browserContext.credentials.get({ id: params.id });
    if (!credentials.length) {
      response.addTextResult(`Passkey "${params.id}" not found`);
      return;
    }
    await browserContext.credentials.delete(params.id);
    response.addTextResult(`Deleted the passkey "${params.id}"`);
    response.addCode(`await page.context().credentials.delete(${escapeWithQuotes(params.id)});`);
  },
});

export default [
  credentialsInstall,
  credentialsCreate,
  credentialsGet,
  credentialsDelete,
];
