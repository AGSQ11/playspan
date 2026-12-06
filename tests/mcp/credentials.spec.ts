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

import { test, expect } from './fixtures';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { TestServer } from '../config/testserver';

type Assertion = {
  id: string;
  userHandle: string;
  challenge: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
};

type ListedCredential = {
  id: string;
  rpId: string;
  userHandle: string;
  signCount: number;
  publicKey: string;
};

// A page that registers a passkey and signs in with a passkey, like a site with WebAuthn does.
// It sends the results to the server, so that the test reads them without a tool response.
function servePasskeyPage(server: TestServer) {
  const registrations: string[] = [];
  const assertions: Assertion[] = [];
  const failures: string[] = [];
  server.setContent('/', `
    <title>Passkeys</title>
    <button id="register">Register</button>
    <button id="signin">Sign in</button>
    <script>
      const encode = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/[+]/g, '-').replace(/[/]/g, '_').replace(/=+$/, '');
      const report = (path, params) => fetch(path, { method: 'POST', body: new URLSearchParams(params) });

      document.getElementById('register').addEventListener('click', async () => {
        try {
          const credential = await navigator.credentials.create({
            publicKey: {
              challenge: crypto.getRandomValues(new Uint8Array(32)),
              rp: { id: location.hostname, name: 'Test RP' },
              user: { id: new TextEncoder().encode('alice'), name: 'alice', displayName: 'Alice' },
              pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
              authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
            },
          });
          await report('/registered', { id: credential.id });
        } catch (e) {
          await report('/failed', { error: 'register: ' + e.name });
        }
      });

      document.getElementById('signin').addEventListener('click', async () => {
        try {
          const challenge = crypto.getRandomValues(new Uint8Array(32));
          const credential = await navigator.credentials.get({
            publicKey: { challenge, rpId: location.hostname, userVerification: 'preferred' },
          });
          await report('/signed-in', {
            id: credential.id,
            userHandle: encode(credential.response.userHandle),
            challenge: encode(challenge),
            authenticatorData: encode(credential.response.authenticatorData),
            clientDataJSON: encode(credential.response.clientDataJSON),
            signature: encode(credential.response.signature),
          });
        } catch (e) {
          await report('/failed', { error: 'sign in: ' + e.name });
        }
      });
    </script>
  `, 'text/html');
  const route = (path: string, handler: (params: Record<string, string>) => void) => {
    server.setRoute(path, async (req, res) => {
      handler(Object.fromEntries(new URLSearchParams((await req.postBody).toString())));
      res.end();
    });
  };
  route('/registered', params => registrations.push(params.id));
  route('/signed-in', params => assertions.push(params as Assertion));
  route('/failed', params => failures.push(params.error));
  return { registrations, assertions, failures };
}

// Does the work of the relying party: checks the signature of the sign-in with the public key of the passkey.
function verifyAssertion(assertion: Assertion, publicKey: string): boolean {
  const clientDataJSON = Buffer.from(assertion.clientDataJSON, 'base64url');
  const clientData = JSON.parse(clientDataJSON.toString());
  if (clientData.type !== 'webauthn.get' || clientData.challenge !== assertion.challenge)
    return false;
  const signedData = Buffer.concat([
    Buffer.from(assertion.authenticatorData, 'base64url'),
    crypto.createHash('sha256').update(clientDataJSON).digest(),
  ]);
  const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' });
  return crypto.verify('sha256', signedData, key, Buffer.from(assertion.signature, 'base64url'));
}

function responseText(response: Awaited<ReturnType<Client['callTool']>>): string {
  return (response.content as { type: string, text: string }[]).map(part => part.text).join('\n');
}

function listedCredentials(response: Awaited<ReturnType<Client['callTool']>>): ListedCredential[] {
  const matches = responseText(response).matchAll(/^- id: (\S+), rpId: (\S+), userHandle: (\S+), signCount: (\d+), publicKey: (\S+)$/gm);
  return [...matches].map(match => ({ id: match[1], rpId: match[2], userHandle: match[3], signCount: +match[4], publicKey: match[5] }));
}

// The path of the file that browser_credentials_export saved, as the response prints it.
function savedFile(response: Awaited<ReturnType<Client['callTool']>>): string {
  return responseText(response).match(/^- \[Credentials\]\((.+)\)$/m)![1];
}

async function clickButton(client: Client, name: string) {
  await client.callTool({ name: 'browser_click', arguments: { element: name, target: `role=button[name="${name}"]` } });
}

test.use({ mcpCaps: ['auth'] });

test('browser_credentials_install lets a page register a passkey', async ({ client, server }) => {
  const { registrations } = servePasskeyPage(server);
  expect(await client.callTool({ name: 'browser_credentials_install' })).toHaveResponse({
    result: 'Installed the virtual WebAuthn authenticator.',
    code: `await page.context().credentials.install();`,
  });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  await clickButton(client, 'Register');
  await expect.poll(() => registrations).toHaveLength(1);

  const listed = listedCredentials(await client.callTool({ name: 'browser_credentials_get' }));
  expect(listed).toEqual([{
    id: registrations[0],
    rpId: 'localhost',
    userHandle: Buffer.from('alice').toString('base64url'),
    signCount: 0,
    publicKey: expect.stringMatching(/^[\w-]+$/),
  }]);
});

test('browser_credentials_install works for a page that is already open', async ({ client, server }) => {
  const { registrations } = servePasskeyPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({ name: 'browser_credentials_install' });

  await clickButton(client, 'Register');
  await expect.poll(() => registrations).toHaveLength(1);
});

test('page signs in with the passkey that it registered', async ({ client, server }) => {
  const { registrations, assertions } = servePasskeyPage(server);
  await client.callTool({ name: 'browser_credentials_install' });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await clickButton(client, 'Register');
  await expect.poll(() => registrations).toHaveLength(1);

  await clickButton(client, 'Sign in');
  await expect.poll(() => assertions).toHaveLength(1);
  expect(assertions[0].id).toBe(registrations[0]);
  expect(Buffer.from(assertions[0].userHandle, 'base64url').toString()).toBe('alice');

  const [listed] = listedCredentials(await client.callTool({ name: 'browser_credentials_get' }));
  expect(verifyAssertion(assertions[0], listed.publicKey)).toBe(true);
  expect(listed.signCount).toBe(1);
});

test('page signs in with a passkey from browser_credentials_create', async ({ client, server }) => {
  const { assertions } = servePasskeyPage(server);
  await client.callTool({ name: 'browser_credentials_install' });
  const response = await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'localhost' } });
  expect(response).toHaveResponse({
    result: expect.stringMatching(/^Created 1 passkey:\n- id: [\w-]+, rpId: localhost, userHandle: [\w-]+, signCount: 0, publicKey: [\w-]+$/),
    code: `await page.context().credentials.create('localhost');`,
  });
  const [created] = listedCredentials(response);

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await clickButton(client, 'Sign in');
  await expect.poll(() => assertions).toHaveLength(1);
  expect(assertions[0].id).toBe(created.id);
  expect(assertions[0].userHandle).toBe(created.userHandle);
  expect(verifyAssertion(assertions[0], created.publicKey)).toBe(true);
});

test('browser_credentials_create tells to install the authenticator', async ({ client }) => {
  expect(await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'example.com' } })).toHaveResponse({
    result: expect.stringContaining('Call browser_credentials_install so that the pages can use the passkeys.'),
  });

  await client.callTool({ name: 'browser_credentials_install' });
  expect(await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'example.com' } })).toHaveResponse({
    result: expect.not.stringContaining('browser_credentials_install'),
  });
});

test('browser_credentials_create needs rpId or filename', async ({ client }) => {
  expect(await client.callTool({ name: 'browser_credentials_create', arguments: {} })).toHaveResponse({
    error: 'Error: Pass "rpId" to create a new passkey, or "filename" to import passkeys from a file.',
    isError: true,
  });
});

test('browser_credentials_get filters by rpId and id', async ({ client }) => {
  const [first] = listedCredentials(await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'one.example.com' } }));
  const [second] = listedCredentials(await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'two.example.com' } }));

  expect(listedCredentials(await client.callTool({ name: 'browser_credentials_get' })).map(c => c.id).sort()).toEqual([first.id, second.id].sort());
  expect(listedCredentials(await client.callTool({ name: 'browser_credentials_get', arguments: { rpId: 'two.example.com' } }))).toEqual([second]);
  expect(listedCredentials(await client.callTool({ name: 'browser_credentials_get', arguments: { id: first.id } }))).toEqual([first]);
  expect(await client.callTool({ name: 'browser_credentials_get', arguments: { rpId: 'three.example.com' } })).toHaveResponse({
    result: 'No passkeys found',
  });
});

test('browser_credentials_export writes the private keys to a file in the output dir only', async ({ startClient }, testInfo) => {
  const outputDir = testInfo.outputPath('output');
  const { client } = await startClient({ args: ['--output-dir', outputDir] });
  const created = await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'example.com' } });
  const listed = await client.callTool({ name: 'browser_credentials_get' });
  const saved = await client.callTool({ name: 'browser_credentials_export' });
  expect(saved).toHaveResponse({
    result: expect.stringMatching(/^Saved 1 passkey with the private keys\. Keep the file secret\.\n- \[Credentials\]\(output[/\\]credentials-[\w-]+\.json\)$/),
  });

  const file = testInfo.outputPath(savedFile(saved));
  expect(path.dirname(file)).toBe(outputDir);
  // Only the user of the server can read the file.
  if (process.platform !== 'win32')
    expect((await fs.promises.stat(file)).mode & 0o777).toBe(0o600);
  const [credential] = JSON.parse(await fs.promises.readFile(file, 'utf-8'));
  expect(credential).toEqual({
    ...listedCredentials(created)[0],
    privateKey: expect.stringMatching(/^[\w-]+$/),
  });
  // The key in the file is the private key of the listed public key.
  const publicKey = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.from(credential.privateKey, 'base64url'), format: 'der', type: 'pkcs8' }));
  expect(publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')).toBe(credential.publicKey);

  for (const response of [created, listed, saved]) {
    expect(responseText(response)).not.toContain(credential.privateKey);
    expect(responseText(response)).not.toContain('privateKey');
  }
});

test('browser_credentials_create imports the passkeys of a file into a new browser', async ({ startClient, server }, testInfo) => {
  const { registrations, assertions } = servePasskeyPage(server);

  const { client: setupClient } = await startClient({ clientName: 'setup', args: ['--isolated'] });
  await setupClient.callTool({ name: 'browser_credentials_install' });
  await setupClient.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await clickButton(setupClient, 'Register');
  await expect.poll(() => registrations).toHaveLength(1);
  const [registered] = listedCredentials(await setupClient.callTool({ name: 'browser_credentials_get' }));
  // The second browser gets the path of the file as the response of the first browser prints it.
  const file = savedFile(await setupClient.callTool({ name: 'browser_credentials_export', arguments: { rpId: 'localhost' } }));
  await setupClient.close();

  const { client } = await startClient({ clientName: 'reuse', args: ['--isolated'] });
  await client.callTool({ name: 'browser_credentials_install' });
  const imported = await client.callTool({ name: 'browser_credentials_create', arguments: { filename: file } });
  expect(imported).toHaveResponse({
    result: expect.stringContaining('Imported 1 passkey:'),
  });
  expect(listedCredentials(imported)).toEqual([registered]);
  expect(responseText(imported)).not.toContain(JSON.parse(await fs.promises.readFile(testInfo.outputPath(file), 'utf-8'))[0].privateKey);

  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await clickButton(client, 'Sign in');
  await expect.poll(() => assertions).toHaveLength(1);
  expect(assertions[0].id).toBe(registrations[0]);
  expect(verifyAssertion(assertions[0], registered.publicKey)).toBe(true);
});

test('browser_credentials_create imports only the passkeys of the given rpId', async ({ client }, testInfo) => {
  const keyPair = () => {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return {
      privateKey: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
      publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    };
  };
  const file = testInfo.outputPath('passkeys.json');
  await fs.promises.writeFile(file, JSON.stringify([
    { id: 'Y3JlZGVudGlhbC1vbmU', rpId: 'one.example.com', userHandle: 'dXNlci1vbmU', signCount: 7, ...keyPair() },
    { id: 'Y3JlZGVudGlhbC10d28', rpId: 'two.example.com', userHandle: 'dXNlci10d28', signCount: 0, ...keyPair() },
  ]));

  await client.callTool({ name: 'browser_credentials_create', arguments: { filename: file, rpId: 'one.example.com' } });
  expect(listedCredentials(await client.callTool({ name: 'browser_credentials_get' }))).toEqual([
    expect.objectContaining({ id: 'Y3JlZGVudGlhbC1vbmU', rpId: 'one.example.com', userHandle: 'dXNlci1vbmU', signCount: 7 }),
  ]);
});

test('browser_credentials_create does not show the content of a file that it cannot read', async ({ client }, testInfo) => {
  const file = testInfo.outputPath('passkeys.json');
  await fs.promises.writeFile(file, `[{ "id": "Y3JlZGVudGlhbA", "privateKey": "c2VjcmV0LWtleQ", }]`);
  const invalidJson = await client.callTool({ name: 'browser_credentials_create', arguments: { filename: file } });
  expect(invalidJson).toHaveResponse({
    error: 'Error: The file is not valid JSON.',
    isError: true,
  });

  await fs.promises.writeFile(file, `[{ "id": "Y3JlZGVudGlhbA", "privateKey": "c2VjcmV0LWtleQ" }]`);
  const missingFields = await client.callTool({ name: 'browser_credentials_create', arguments: { filename: file } });
  expect(missingFields).toHaveResponse({
    error: 'Error: Each passkey in the file needs the "id", "rpId", "userHandle", "privateKey" and "publicKey" strings, as saved by browser_credentials_export.',
    isError: true,
  });
  expect(responseText(missingFields)).not.toContain('c2VjcmV0LWtleQ');
});

test('browser_credentials_delete removes the passkey', async ({ client, server }) => {
  const { assertions, failures } = servePasskeyPage(server);
  await client.callTool({ name: 'browser_credentials_install' });
  const [created] = listedCredentials(await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'localhost' } }));

  expect(await client.callTool({ name: 'browser_credentials_delete', arguments: { id: created.id } })).toHaveResponse({
    result: `Deleted the passkey "${created.id}"`,
    code: `await page.context().credentials.delete('${created.id}');`,
  });
  expect(await client.callTool({ name: 'browser_credentials_get' })).toHaveResponse({
    result: 'No passkeys found',
  });

  // The page cannot sign in with the passkey any more.
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await clickButton(client, 'Sign in');
  await expect.poll(() => failures).toEqual(['sign in: NotAllowedError']);
  expect(assertions).toHaveLength(0);
});

test('browser_credentials_delete reports an id that does not exist', async ({ client }) => {
  expect(await client.callTool({ name: 'browser_credentials_delete', arguments: { id: 'bWlzc2luZw' } })).toHaveResponse({
    result: 'Passkey "bWlzc2luZw" not found',
  });
});

test('browser_credentials_export is not a read-only tool', async ({ client }) => {
  const { tools } = await client.listTools();
  const readOnly = (name: string) => tools.find(tool => tool.name === name)!.annotations!.readOnlyHint;
  // A client can run read-only tools without a question to the user.
  expect(readOnly('browser_credentials_get')).toBe(true);
  expect(readOnly('browser_credentials_export')).toBe(false);
  expect(tools.find(tool => tool.name === 'browser_credentials_get')!.inputSchema.properties).not.toHaveProperty('save');
});

test('browser_credentials_export makes the output dir in the temporary directory private', async ({ startClient }, testInfo) => {
  test.skip(process.platform === 'win32', 'File modes are not used on Windows');
  // The file system root is not a workspace, so the server puts its output into the temporary directory.
  // The browser needs a short path for its files, so the directory is not in the output directory of the test.
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pw-'));
  try {
    await fs.promises.mkdir(path.join(tmpDir, '.playwright-mcp'), { mode: 0o755 });
    const { client } = await startClient({ cwd: '/', env: { TMPDIR: tmpDir }, args: ['--isolated'] });
    await client.callTool({ name: 'browser_credentials_create', arguments: { rpId: 'example.com' } });

    const saved = await client.callTool({ name: 'browser_credentials_export' });
    expect(saved).toHaveResponse({
      result: expect.stringContaining('Saved 1 passkey with the private keys.'),
    });
    const file = path.resolve('/', savedFile(saved));
    expect(path.dirname(file)).toBe(path.join(tmpDir, '.playwright-mcp'));
    expect((await fs.promises.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect((await fs.promises.stat(file)).mode & 0o777).toBe(0o600);
    await client.close();
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
