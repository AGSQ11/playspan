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

// A private X display for one headed session (option --private-displays): the session's browser window is the whole
// display, so the window can be read and given input without touching any other session or a person's screen.

import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export type PrivateDisplay = { display: string, xauthority: string, width: number, height: number, stop(): Promise<void> };

const startTimeoutMs = 10_000;

export function findXvfb(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'Xvfb');
    if (dir && fs.existsSync(candidate))
      return candidate;
  }
  return undefined;
}

// One Xauthority entry: family Wild, any display number, MIT-MAGIC-COOKIE-1.
function xauthorityEntry(cookie: Buffer): Buffer {
  const u16 = (value: number) => {
    const buffer = Buffer.alloc(2);
    buffer.writeUInt16BE(value);
    return buffer;
  };
  const name = Buffer.from('MIT-MAGIC-COOKIE-1');
  return Buffer.concat([u16(0xffff), u16(0), u16(0), u16(name.length), name, u16(cookie.length), cookie]);
}

/**
 * Starts Xvfb with the display number it picks itself (-displayfd), a fresh cookie and no TCP listener. The
 * abstract-namespace socket stays: Xvfb claims its number by binding it, so two displays started at once differ.
 */
export async function startPrivateDisplay(options: { width: number, height: number, stateDir: string }): Promise<PrivateDisplay> {
  const xvfb = findXvfb();
  if (!xvfb)
    throw new Error('Private displays need Xvfb on the worker (package xvfb or xorg-x11-server-Xvfb)');
  await fs.promises.mkdir(options.stateDir, { recursive: true, mode: 0o700 });
  const xauthority = path.join(options.stateDir, 'display.xauth');
  await fs.promises.writeFile(xauthority, xauthorityEntry(crypto.randomBytes(16)), { mode: 0o600 });
  const child = spawn(xvfb, ['-displayfd', '3', '-auth', xauthority, '-screen', '0', `${options.width}x${options.height}x24`, '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => stderr = (stderr + chunk.toString('utf8')).slice(-2000));
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  const number = await new Promise<string>((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('The private display did not start within 10 seconds'));
    }, startTimeoutMs);
    child.stdio[3]?.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      const match = /^(\d+)\n/.exec(text);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error(`The private display stopped: ${stderr.trim().split('\n').pop() ?? 'no output'}`));
    });
  });
  return {
    display: `:${number}`,
    xauthority,
    width: options.width,
    height: options.height,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
        await exited;
        clearTimeout(timer);
      }
      await fs.promises.rm(xauthority, { force: true });
    },
  };
}
