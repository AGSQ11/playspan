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

import * as z from 'zod';
import { defineTabTool } from './tool';
import { elementSchema } from './snapshot';
import { secretCode } from './codegen';

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export type TotpOptions = {
  digits?: number;
  period?: number;
  algorithm?: TotpAlgorithm;
};

type TotpParams = Required<TotpOptions> & { key: Buffer, seed: string };

const kAlgorithms: TotpAlgorithm[] = ['SHA1', 'SHA256', 'SHA512'];
const kMinDigits = 6;
const kMaxDigits = 10;
const kBase32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// A code that is about to expire can be rejected when it reaches the server.
const kMinTimeLeftInPeriod = 2000;

// The errors of this file must never contain the secret or a part of it.

function decodeBase32(text: string): Buffer {
  const normalized = text.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of normalized) {
    const index = kBase32Alphabet.indexOf(char);
    if (index === -1)
      throw new Error('The secret is not a valid base32 string.');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (!bytes.length)
    throw new Error('The secret is not a valid base32 string.');
  return Buffer.from(bytes);
}

function validateTotpParams(params: TotpParams): TotpParams {
  if (!Number.isInteger(params.digits) || params.digits < kMinDigits || params.digits > kMaxDigits)
    throw new Error(`The number of digits must be an integer from ${kMinDigits} to ${kMaxDigits}.`);
  if (!Number.isInteger(params.period) || params.period < 1)
    throw new Error('The period must be a positive integer number of seconds.');
  if (!kAlgorithms.includes(params.algorithm))
    throw new Error(`The algorithm must be one of ${kAlgorithms.join(', ')}.`);
  return params;
}

// The secret is a base32 seed or an otpauth:// URI. The parameters of the URI win over the options.
function parseTotpSecret(secret: string, options: TotpOptions): TotpParams {
  const params = { digits: options.digits ?? 6, period: options.period ?? 30, algorithm: options.algorithm ?? 'SHA1' };
  const text = secret.trim();
  if (!/^otpauth:/i.test(text))
    return validateTotpParams({ ...params, key: decodeBase32(text), seed: text });

  if (!URL.canParse(text))
    throw new Error('The secret is not a valid otpauth:// URI.');
  const url = new URL(text);
  if (url.hostname.toLowerCase() !== 'totp')
    throw new Error('The otpauth:// URI of the secret is not of the "totp" type.');
  const seed = url.searchParams.get('secret');
  if (!seed)
    throw new Error('The otpauth:// URI of the secret has no "secret" parameter.');
  const digits = url.searchParams.get('digits');
  const period = url.searchParams.get('period');
  const algorithm = url.searchParams.get('algorithm');
  return validateTotpParams({
    key: decodeBase32(seed),
    seed,
    digits: digits === null ? params.digits : Number(digits),
    period: period === null ? params.period : Number(period),
    algorithm: algorithm === null ? params.algorithm : algorithm.toUpperCase() as TotpAlgorithm,
  });
}

function computeTotp(params: TotpParams, timestamp: number): string {
  // RFC 6238: the HOTP value of RFC 4226, with the number of the time step as the counter.
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 1000 / params.period)));
  const hmac = crypto.createHmac(params.algorithm.toLowerCase(), params.key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
  return (binary % 10 ** params.digits).toString().padStart(params.digits, '0');
}

export function generateTotp(secret: string, options: TotpOptions & { timestamp?: number } = {}): string {
  return computeTotp(parseTotpSecret(secret, options), options.timestamp ?? Date.now());
}

// How long to wait so that the code has enough time left in its period, in milliseconds.
export function totpFillDelay(timestamp: number, period: number): number {
  const timeLeft = period * 1000 - timestamp % (period * 1000);
  return timeLeft < kMinTimeLeftInPeriod ? timeLeft : 0;
}

const totpFill = defineTabTool({
  capability: 'auth',

  schema: {
    name: 'browser_totp_fill',
    title: 'Fill one-time password',
    description: 'Compute the current time-based one-time password (TOTP, RFC 6238) from an entry of the secrets file and fill it into an editable element. The response does not show the password.',
    inputSchema: elementSchema.extend({
      secret: z.string().describe('Name of the entry in the secrets file that holds the base32 seed or the otpauth:// URI. Never pass the seed itself.'),
      digits: z.number().optional().describe(`Number of digits of the password, from ${kMinDigits} to ${kMaxDigits}. Defaults to 6. An otpauth:// URI overrides it.`),
      period: z.number().optional().describe('Time step in seconds. Defaults to 30. An otpauth:// URI overrides it.'),
      algorithm: z.enum(['SHA1', 'SHA256', 'SHA512']).optional().describe('Hash algorithm. Defaults to SHA1. An otpauth:// URI overrides it.'),
      submit: z.boolean().optional().describe('Whether to submit the password (press Enter after)'),
      slowly: z.boolean().optional().describe('Whether to type one digit at a time. Use it for a password field that is split into one input for each digit. By default the password is filled in at once.'),
    }),
    type: 'input',
  },

  handle: async (tab, params, response) => {
    const { locator, resolved, selector } = await tab.targetLocator(params);
    const secret = tab.context.config.secrets?.[params.secret];
    // The model can pass the seed in place of the name, so the error does not repeat the argument.
    if (!secret)
      throw new Error('The secrets file has no entry with this name. Pass the name of an entry of the file that is given with --secrets, not the seed.');
    const totp = parseTotpSecret(secret, params);
    // The seed of an otpauth:// URI is hidden from the start. A secret with only a base32 value is known
    // to be a seed from this call on, so its other forms (lower case, blocks of 4) are hidden from now on.
    tab.context.addTotpSeed(params.secret, totp.seed);

    const delay = totpFillDelay(Date.now(), totp.period);
    if (delay)
      await tab.waitForTimeout(delay + 50);
    const code = computeTotp(totp, Date.now());
    // The server can accept the code of the previous period, so hide the code for one more period.
    const periodMs = totp.period * 1000;
    tab.context.addDerivedSecret(params.secret, code, Math.ceil(Date.now() / periodMs) * periodMs + periodMs);

    const action = async () => {
      try {
        // The generated code refers to the secret by name, and never contains the code or the seed.
        if (params.slowly) {
          response.addCode(`await page.${resolved}.pressSequentially(totp(${secretCode(tab.context.codegenLanguage(), params.secret)}));`);
          await locator.pressSequentially(code, tab.actionTimeoutOptions);
        } else {
          // See substituteSecrets() for the placeholder.
          response.addAction({ name: 'fill', selector, text: `TOTP_OF_SECRET_${params.secret}` });
          await locator.fill(code, tab.actionTimeoutOptions);
        }
        if (params.submit) {
          response.addAction({ name: 'press', selector, key: 'Enter', modifiers: 0 });
          await locator.press('Enter', tab.actionTimeoutOptions);
        }
      } catch (error) {
        // The call log of a failed action contains the value that it was called with.
        throw new Error(tab.context.redactSecrets(error instanceof Error ? error.message : String(error)));
      }
    };

    if (params.submit || params.slowly) {
      response.setIncludeSnapshot();
      await tab.waitForCompletion(action);
    } else {
      await action();
    }
    response.addTextResult(`Filled the one-time password of the secret "${params.secret}".`);
  },
});

export default [
  totpFill,
];
