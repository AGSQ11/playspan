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

import { test, expect, parseResponse } from './fixtures';
import { tools } from '../../packages/playwright-core/lib/coreBundle';

import type { TestServer } from '../config/testserver';

const { generateTotp, totpFillDelay } = tools;

function base32(buffer: Buffer): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const byte of buffer)
    bits += byte.toString(2).padStart(8, '0');
  let result = '';
  for (let i = 0; i < bits.length; i += 5)
    result += alphabet[parseInt(bits.substring(i, i + 5).padEnd(5, '0'), 2)];
  return result;
}

// The reference computation of the tests, it does not use the code under test.
function referenceTotp(key: Buffer, timestamp: number, options: { digits?: number, period?: number, algorithm?: string } = {}): string {
  const digits = options.digits ?? 6;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 1000 / (options.period ?? 30))));
  const digest = crypto.createHmac(options.algorithm ?? 'sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

// RFC 6238, Appendix B.
const rfcSeeds = {
  SHA1: Buffer.from('12345678901234567890'),
  SHA256: Buffer.from('12345678901234567890123456789012'),
  SHA512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
} as const;

const rfcVectors: [seconds: number, sha1: string, sha256: string, sha512: string][] = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

for (const algorithm of ['SHA1', 'SHA256', 'SHA512'] as const) {
  test(`generateTotp matches the RFC 6238 test vectors for ${algorithm}`, () => {
    const index = { SHA1: 1, SHA256: 2, SHA512: 3 }[algorithm];
    for (const vector of rfcVectors) {
      const code = generateTotp(base32(rfcSeeds[algorithm]), { algorithm, digits: 8, timestamp: vector[0] * 1000 });
      expect(code, `at ${vector[0]} seconds`).toBe(vector[index]);
    }
  });
}

test('generateTotp uses 6 digits, 30 seconds and SHA1 by default', () => {
  const seed = base32(rfcSeeds.SHA1);
  // The 6 last digits of the 8-digit RFC value for the same time step.
  expect(generateTotp(seed, { timestamp: 59 * 1000 })).toBe('287082');
  expect(generateTotp(seed, { timestamp: 30 * 1000 })).toBe('287082');
  expect(generateTotp(seed, { timestamp: 29 * 1000 })).not.toBe('287082');
});

test('generateTotp accepts lower case, spaces and padding in the seed', () => {
  const seed = base32(rfcSeeds.SHA1);
  const spaced = seed.toLowerCase().replace(/(.{4})/g, '$1 ').trim() + '====';
  expect(generateTotp(spaced, { timestamp: 59 * 1000 })).toBe('287082');
});

test('generateTotp takes the parameters of an otpauth URI before the options', () => {
  const uri = `otpauth://totp/Example:alice@example.com?secret=${base32(rfcSeeds.SHA256)}&issuer=Example&algorithm=SHA256&digits=8&period=30`;
  expect(generateTotp(uri, { algorithm: 'SHA1', digits: 6, period: 60, timestamp: 1111111109 * 1000 })).toBe('68084774');
});

test('generateTotp reports a seed that is not base32 without the seed', () => {
  const error = (() => {
    try {
      generateTotp('not-base32-1890!');
    } catch (e) {
      return e as Error;
    }
  })();
  expect(error?.message).toBe('The secret is not a valid base32 string.');
});

test('generateTotp rejects an otpauth URI of the hotp type', () => {
  expect(() => generateTotp(`otpauth://hotp/Example?secret=${base32(rfcSeeds.SHA1)}&counter=1`)).toThrow('The otpauth:// URI of the secret is not of the "totp" type.');
});

test('totpFillDelay waits for the next period in the last 2 seconds only', () => {
  expect(totpFillDelay(0, 30)).toBe(0);
  expect(totpFillDelay(27_999, 30)).toBe(0);
  expect(totpFillDelay(28_001, 30)).toBe(1_999);
  expect(totpFillDelay(59_500, 30)).toBe(500);
  expect(totpFillDelay(59_500, 60)).toBe(500);
  expect(totpFillDelay(29_500, 60)).toBe(0);
});

const seedKey = Buffer.from('playwright-mcp-totp!');

async function writeSecrets(content: string): Promise<string> {
  const secretsFile = test.info().outputPath('secrets.env');
  await fs.promises.writeFile(secretsFile, content);
  return secretsFile;
}

// The page sends the code to the server, so that the test reads it without a tool response.
function serveLoginPage(server: TestServer): string[] {
  const submitted: string[] = [];
  server.setContent('/', `
    <title>Login</title>
    <form method="post" action="/verify"><input name="code" aria-label="Code"></form>
  `, 'text/html');
  server.setRoute('/verify', async (req, res) => {
    const code = new URLSearchParams((await req.postBody).toString()).get('code')!;
    submitted.push(code);
    // The next page shows the code, as a page with an error message can do.
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<title>Verified ${code}</title><body>Your code was ${code}</body>`);
  });
  return submitted;
}

// The codes of all time steps that the tool call can fall into.
function referenceCodes(key: Buffer, from: number, to: number, options: { digits?: number, period?: number, algorithm?: string } = {}): string[] {
  const period = (options.period ?? 30) * 1000;
  // The tool waits for the next time step when the current one is about to end.
  return [from, to, to + period].map(timestamp => referenceTotp(key, timestamp, options));
}

test('browser_totp_fill fills the current code', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`)] });
  const submitted = serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const from = Date.now();
  expect(await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'TOTP_SEED', submit: true },
  })).toHaveResponse({
    result: 'Filled the one-time password of the secret "TOTP_SEED".',
    page: expect.stringContaining('- Page Title: Verified'),
  });
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatch(/^\d{6}$/);
  expect(referenceCodes(seedKey, from, Date.now())).toContain(submitted[0]);
});

test('browser_totp_fill takes the parameters from an otpauth URI', async ({ startClient, server }) => {
  const uri = `otpauth://totp/Example:alice?secret=${base32(seedKey)}&issuer=Example&algorithm=SHA256&digits=8&period=60`;
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_URI="${uri}"`)] });
  const submitted = serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const from = Date.now();
  await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'TOTP_URI', digits: 6, submit: true },
  });
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatch(/^\d{8}$/);
  expect(referenceCodes(seedKey, from, Date.now(), { digits: 8, period: 60, algorithm: 'sha256' })).toContain(submitted[0]);
});

test('browser_totp_fill hides the seed of an otpauth URI', async ({ startClient, server }) => {
  const uri = `otpauth://totp/Example:alice?secret=${base32(seedKey)}&issuer=Example`;
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_URI="${uri}"`)] });
  server.setContent('/', `<title>Login</title><input aria-label="Code"><p>Your key is ${base32(seedKey)}</p>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e2', secret: 'TOTP_URI' },
  });

  const response = await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: '() => document.querySelector("p").textContent' },
  });
  expect(response).toHaveResponse({
    result: '"Your key is <secret>TOTP_URI</secret>"',
  });
  expect(JSON.stringify(response)).not.toContain(base32(seedKey));
});

test('browser_totp_fill uses the digits, period and algorithm arguments', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`)] });
  const submitted = serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const from = Date.now();
  await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'TOTP_SEED', digits: 8, period: 60, algorithm: 'SHA512', submit: true },
  });
  expect(submitted).toHaveLength(1);
  expect(referenceCodes(seedKey, from, Date.now(), { digits: 8, period: 60, algorithm: 'sha512' })).toContain(submitted[0]);
});

test('browser_totp_fill types into a field with one input for each digit', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`)] });
  const submitted: string[] = [];
  server.setContent('/', `
    <title>Login</title>
    <div id="digits">${'<input maxlength="1" aria-label="Digit">'.repeat(6)}</div>
    <script>
      const inputs = [...document.querySelectorAll('input')];
      for (const [index, input] of inputs.entries()) {
        input.addEventListener('input', () => {
          if (index + 1 < inputs.length)
            inputs[index + 1].focus();
          else
            fetch('/verify', { method: 'POST', body: new URLSearchParams({ code: inputs.map(i => i.value).join('') }) });
        });
      }
    </script>
  `, 'text/html');
  server.setRoute('/verify', async (req, res) => {
    submitted.push(new URLSearchParams((await req.postBody).toString()).get('code')!);
    res.end();
  });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const from = Date.now();
  expect(await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'First digit', target: '#digits input >> nth=0', secret: 'TOTP_SEED', slowly: true },
  })).toHaveResponse({
    code: `await page.locator('#digits input').first().pressSequentially(totp(process.env['TOTP_SEED']));`,
  });
  await expect.poll(() => submitted).toHaveLength(1);
  expect(referenceCodes(seedKey, from, Date.now())).toContain(submitted[0]);
});

test('browser_totp_fill response does not contain the code or the seed', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`)] });
  const submitted = serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const response = await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'TOTP_SEED', submit: true },
  });
  expect(submitted).toHaveLength(1);
  // The title of the next page contains the submitted code.
  expect(response).toHaveResponse({
    page: expect.stringContaining(`- Page Title: Verified <secret>TOTP_SEED</secret>`),
  });
  expect(JSON.stringify(response)).not.toContain(submitted[0]);
  expect(JSON.stringify(response)).not.toContain(base32(seedKey));

  // Tools that read the page do not return the code either.
  const evaluated = await client.callTool({
    name: 'browser_evaluate',
    arguments: { function: '() => document.body.textContent' },
  });
  expect(evaluated).toHaveResponse({
    result: expect.stringContaining('Your code was <secret>TOTP_SEED</secret>'),
  });
  expect(JSON.stringify(evaluated)).not.toContain(submitted[0]);
});

test('browser_totp_fill generated code refers to the secret by name', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`)] });
  serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'TOTP_SEED', submit: true },
  })).toHaveResponse({
    code: `await page.getByRole('textbox', { name: 'Code' }).fill(totp(process.env['TOTP_SEED']));
await page.getByRole('textbox', { name: 'Code' }).press('Enter');`,
  });
});

test('browser_totp_fill session log does not contain the code or the seed', async ({ startClient, server }, testInfo) => {
  const { client, stderr } = await startClient({
    args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`), '--save-session', '--output-dir', testInfo.outputPath('output')],
  });
  const submitted = serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'TOTP_SEED', submit: true },
  });
  expect(submitted).toHaveLength(1);

  const sessionFolder = stderr().split('\n').filter(line => line.startsWith('Session: '))[0].substring('Session: '.length);
  const readSessionLog = () => fs.promises.readFile(path.join(sessionFolder, 'session.md'), 'utf8').catch(() => '');
  await expect.poll(readSessionLog).toContain('### Tool call: browser_totp_fill');
  const sessionLog = await readSessionLog();
  expect(sessionLog).toContain('"secret": "TOTP_SEED"');
  expect(sessionLog).toContain('Verified <secret>TOTP_SEED</secret>');
  expect(sessionLog).not.toContain(submitted[0]);
  expect(sessionLog).not.toContain(base32(seedKey));
});

test('browser_totp_fill error of a failed fill does not contain the code', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`), '--timeout-action=1000'] });
  server.setContent('/', `<title>Login</title><input aria-label="Code" disabled>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const from = Date.now();
  const response = await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e2', secret: 'TOTP_SEED' },
  });
  expect(response).toHaveResponse({
    error: expect.stringContaining('Timeout 1000ms exceeded'),
    isError: true,
  });
  for (const code of referenceCodes(seedKey, from, Date.now()))
    expect(JSON.stringify(response)).not.toContain(code);
});

test('browser_totp_fill reports a name that is not in the secrets file', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${base32(seedKey)}`)] });
  serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  // A model can pass the seed in place of the name, so the error must not repeat the argument.
  const response = await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'JBSWY3DPEHPK3PXP' },
  });
  expect(response).toHaveResponse({
    error: 'Error: The secrets file has no entry with this name. Pass the name of an entry of the file that is given with --secrets, not the seed.',
    isError: true,
  });
  expect(JSON.stringify(response)).not.toContain('JBSWY3DPEHPK3PXP');
});

test('browser_totp_fill reports a secret that is not base32 without its value', async ({ startClient, server }) => {
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=not-a-seed-0189`)] });
  serveLoginPage(server);
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const response = await client.callTool({
    name: 'browser_totp_fill',
    arguments: { element: 'Code', target: 'e3', secret: 'TOTP_SEED' },
  });
  expect(response).toHaveResponse({
    error: 'Error: The secret is not a valid base32 string.',
    isError: true,
  });
  expect(JSON.stringify(response)).not.toContain('not-a-seed-0189');
});

// A page for the setup of two-factor authentication. It shows the seed for manual entry in the forms that sites use.
function seedForms(seed: string): string[] {
  const grouped = seed.match(/.{1,4}/g)!.join(' ');
  return [seed, seed.toLowerCase(), grouped, grouped.toLowerCase()];
}

test('seed of an otpauth URI is hidden in all forms before the first fill', async ({ startClient, server }) => {
  const seed = base32(seedKey);
  const uri = `otpauth://totp/Example:alice?secret=${seed}&issuer=Example`;
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_URI="${uri}"`)] });
  server.setContent('/', `
    <title>Set up two-factor authentication</title>
    <h1>Enter this key in your app</h1>
    ${seedForms(seed).map(form => `<p>${form}</p>`).join('\n')}
  `, 'text/html');

  // No browser_totp_fill call was made.
  const navigated = await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(navigated).toHaveResponse({
    snapshot: expect.stringContaining('<secret>TOTP_URI</secret>'),
  });
  const snapshot = await client.callTool({ name: 'browser_snapshot' });
  const evaluated = await client.callTool({ name: 'browser_evaluate', arguments: { function: '() => document.body.innerText' } });
  const texts = [
    parseResponse(navigated, test.info().outputPath()).snapshot,
    JSON.stringify(navigated),
    JSON.stringify(snapshot),
    JSON.stringify(evaluated),
  ];
  for (const form of seedForms(seed)) {
    for (const text of texts)
      expect(text).not.toContain(form);
  }
  expect(parseResponse(snapshot).inlineSnapshot.match(/<secret>TOTP_URI<\/secret>/g)).toHaveLength(4);
});

test('seed with only a base32 value is hidden in all forms after a fill', async ({ startClient, server }) => {
  const seed = base32(seedKey);
  const { client } = await startClient({ args: ['--caps=auth', '--secrets', await writeSecrets(`TOTP_SEED=${seed}`)] });
  server.setContent('/', `
    <title>Set up two-factor authentication</title>
    <input aria-label="Code">
    ${seedForms(seed).map(form => `<p>${form}</p>`).join('\n')}
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  await client.callTool({ name: 'browser_totp_fill', arguments: { element: 'Code', target: 'e2', secret: 'TOTP_SEED' } });

  const snapshot = await client.callTool({ name: 'browser_snapshot' });
  for (const form of seedForms(seed))
    expect(JSON.stringify(snapshot)).not.toContain(form);
  // The four forms of the seed, and the code in the field.
  expect(parseResponse(snapshot).inlineSnapshot.match(/<secret>TOTP_SEED<\/secret>/g)).toHaveLength(5);
});
