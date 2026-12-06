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
import os from 'os';

import * as z from 'zod';
import { escapeWithQuotes } from '@isomorphic/stringUtils';
import { defineTool } from './tool';
import { isSuitableOutputDirectory, outputDir } from './context';

import type * as playwright from '../../..';
import type { Context } from './context';

// These tools wrap the Credentials API of the browser context, a virtual WebAuthn authenticator.

type VirtualCredential = Awaited<ReturnType<playwright.Credentials['create']>>;

const installedContexts = new WeakSet<playwright.BrowserContext>();

// The private key is not a part of a response. Only browser_credentials_export writes it, and only into a file in the output directory.
function renderCredential(credential: VirtualCredential): string {
  return `- id: ${credential.id}, rpId: ${credential.rpId}, userHandle: ${credential.userHandle}, signCount: ${credential.signCount}, publicKey: ${credential.publicKey}`;
}

// Without a usable workspace, the output directory is in the temporary directory, which other users can read.
// The directory for a file with private keys must belong to this user and must be closed to other users.
async function makeTemporaryOutputDirPrivate(context: Context) {
  if (context.config.outputDir || isSuitableOutputDirectory(context.options, context.options.cwd))
    return;
  const dir = outputDir(context.options);
  if (!dir.startsWith(os.tmpdir()))
    return;
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.promises.lstat(dir);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid))
    throw new Error(`The output directory ${dir} does not belong to the user of this server, so the passkeys are not saved there. Start the server with --output-dir.`);
  if (stat.mode & 0o077)
    await fs.promises.chmod(dir, 0o700);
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
      throw new Error('Each passkey in the file needs the "id", "rpId", "userHandle", "privateKey" and "publicKey" strings, as saved by browser_credentials_export.');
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
    description: 'Add a passkey to the virtual WebAuthn authenticator. Pass rpId to create a new passkey with a new key pair. Pass filename to import the passkeys of a file that browser_credentials_export saved.',
    inputSchema: z.object({
      rpId: z.string().optional().describe('Relying party id, typically the domain of the site, for example "example.com". With filename, only the passkeys of this relying party are imported.'),
      filename: z.string().optional().describe('JSON file with the passkeys to import, as saved by browser_credentials_export. Relative file names are resolved against the workspace root.'),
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
    title: 'List passkeys',
    description: 'List the passkeys of the virtual WebAuthn authenticator: the passkeys that browser_credentials_create added and the passkeys that pages registered. The list has no private keys.',
    inputSchema: z.object({
      rpId: z.string().optional().describe('Only return the passkeys of this relying party id'),
      id: z.string().optional().describe('Only return the passkey with this base64url-encoded credential id'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params, response) => {
    const browserContext = await context.currentBrowserContext();
    const credentials = await browserContext.credentials.get({ rpId: params.rpId, id: params.id });
    const filter = JSON.stringify({ rpId: params.rpId, id: params.id });
    response.addCode(`await page.context().credentials.get(${filter === '{}' ? '' : filter});`);
    if (!credentials.length)
      response.addTextResult('No passkeys found');
    for (const credential of credentials)
      response.addTextResult(renderCredential(credential));
  },
});

// This tool writes private keys, so it is not a read-only tool. A client can run read-only tools without a question to the user.
const credentialsExport = defineTool({
  capability: 'auth',

  schema: {
    name: 'browser_credentials_export',
    title: 'Save passkeys with private keys',
    description: 'Save the passkeys of the virtual WebAuthn authenticator with their private keys to a JSON file in the output directory. Use the file with browser_credentials_create to import the passkeys later. The file holds private keys; gate this tool with --require-approval when the agent runs unattended.',
    inputSchema: z.object({
      rpId: z.string().optional().describe('Only save the passkeys of this relying party id'),
      id: z.string().optional().describe('Only save the passkey with this base64url-encoded credential id'),
    }),
    type: 'action',
  },

  handle: async (context, params, response) => {
    const browserContext = await context.currentBrowserContext();
    const credentials = await browserContext.credentials.get({ rpId: params.rpId, id: params.id });
    await makeTemporaryOutputDirPrivate(context);
    // Without a suggested name, the file is always in the output directory.
    const resolvedFile = await response.resolveClientOutputFile({ prefix: 'credentials', ext: 'json' }, 'Credentials');
    // Only the user of the server can read the file. The file is new, an existing file is not written to.
    // The text is written as is: the redaction of secrets must not change the keys.
    await fs.promises.writeFile(resolvedFile.fileName, JSON.stringify(credentials, null, 2), { mode: 0o600, flag: 'wx' });
    response.addTextResult(`Saved ${countPasskeys(credentials.length)} with the private keys. Keep the file secret.`);
    await response.addFileResult(resolvedFile, null);
    const filter = JSON.stringify({ rpId: params.rpId, id: params.id });
    response.addCode(`await page.context().credentials.get(${filter === '{}' ? '' : filter});`);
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
  credentialsExport,
  credentialsDelete,
];
