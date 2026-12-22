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

// A minimal X11 protocol client for a session's private display: it reads the screen (GetImage) and sends input
// (the XTEST extension) without any program installed on the worker. Only a display the server started itself is
// used, so nothing here ever touches a person's screen.

import fs from 'fs';
import net from 'net';

const littleEndian = 0x6c;
const cookieName = 'MIT-MAGIC-COOKIE-1';

type Pending = { resolve: (reply: Buffer) => void, reject: (error: Error) => void, wantsReply: boolean };

export type X11Screen = { root: number, width: number, height: number, depth: number, bitsPerPixel: number };

function pad4(length: number): number {
  return (4 - (length % 4)) % 4;
}

// The cookie for a display number from an Xauthority file (family Local or Wild, matching number or any).
function cookieFor(xauthority: string, displayNumber: string): Buffer | undefined {
  const data = fs.readFileSync(xauthority);
  let offset = 0;
  const field = () => {
    const length = data.readUInt16BE(offset + 0);
    const value = data.subarray(offset + 2, offset + 2 + length);
    offset += 2 + length;
    return value;
  };
  while (offset + 2 <= data.length) {
    const family = data.readUInt16BE(offset);
    offset += 2;
    field();
    const number = field().toString('latin1');
    const name = field().toString('latin1');
    const cookie = field();
    if ((family === 256 || family === 0xffff) && (number === '' || number === displayNumber) && name === cookieName)
      return cookie;
  }
  return undefined;
}

async function connectSocket(displayNumber: string): Promise<net.Socket> {
  const path = `/tmp/.X11-unix/X${displayNumber}`;
  const attempt = (target: string) => new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect(target);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
  // Xvfb started with -nolisten local may have only the abstract socket (Linux).
  return await attempt(path).catch(() => attempt('\0' + path));
}

export class X11Client {
  private _socket!: net.Socket;
  private _buffer = Buffer.alloc(0);
  private _sequence = 0;
  private _pending = new Map<number, Pending>();
  private _setup: ((data: Buffer) => void) | undefined;
  screen!: X11Screen;
  minKeycode = 8;
  maxKeycode = 255;
  private _xtest: number | undefined;
  private _keymap: { keysymsPerKeycode: number, keysyms: number[] } | undefined;

  static async connect(display: string, xauthority: string): Promise<X11Client> {
    const match = /^:(\d+)(?:\.\d+)?$/.exec(display);
    if (!match)
      throw new Error(`Unsupported display "${display}"`);
    const client = new X11Client();
    await client._open(match[1], xauthority);
    return client;
  }

  private async _open(displayNumber: string, xauthority: string) {
    const cookie = cookieFor(xauthority, displayNumber);
    if (!cookie)
      throw new Error('The display cookie was not found');
    this._socket = await connectSocket(displayNumber);
    this._socket.on('data', chunk => this._onData(chunk));
    this._socket.on('close', () => this._failAll(new Error('The display connection closed')));
    const name = Buffer.from(cookieName, 'latin1');
    const header = Buffer.alloc(12);
    header.writeUInt8(littleEndian, 0);
    header.writeUInt16LE(11, 2);
    header.writeUInt16LE(0, 4);
    header.writeUInt16LE(name.length, 6);
    header.writeUInt16LE(cookie.length, 8);
    const setup = new Promise<Buffer>(resolve => this._setup = resolve);
    this._socket.write(Buffer.concat([header, name, Buffer.alloc(pad4(name.length)), cookie, Buffer.alloc(pad4(cookie.length))]));
    this._readSetup(await setup);
  }

  private _readSetup(data: Buffer) {
    if (data.readUInt8(0) !== 1)
      throw new Error('The display refused the connection');
    const vendorLength = data.readUInt16LE(24);
    const formatCount = data.readUInt8(29);
    this.minKeycode = data.readUInt8(34);
    this.maxKeycode = data.readUInt8(35);
    let offset = 40 + vendorLength + pad4(vendorLength);
    const formats = new Map<number, number>();
    for (let i = 0; i < formatCount; i++, offset += 8)
      formats.set(data.readUInt8(offset), data.readUInt8(offset + 1));
    const depth = data.readUInt8(offset + 38);
    this.screen = {
      root: data.readUInt32LE(offset),
      width: data.readUInt16LE(offset + 20),
      height: data.readUInt16LE(offset + 22),
      depth,
      bitsPerPixel: formats.get(depth) ?? 32,
    };
  }

  private _onData(chunk: Buffer) {
    this._buffer = Buffer.concat([this._buffer, chunk]);
    if (this._setup) {
      if (this._buffer.length < 8)
        return;
      const total = 8 + this._buffer.readUInt16LE(6) * 4;
      if (this._buffer.length < total)
        return;
      const resolve = this._setup;
      this._setup = undefined;
      resolve(this._buffer.subarray(0, total));
      this._buffer = this._buffer.subarray(total);
    }
    while (this._buffer.length >= 32) {
      const kind = this._buffer.readUInt8(0);
      const length = kind === 1 ? 32 + this._buffer.readUInt32LE(4) * 4 : 32;
      if (this._buffer.length < length)
        return;
      const message = this._buffer.subarray(0, length);
      this._buffer = this._buffer.subarray(length);
      const sequence = message.readUInt16LE(2);
      if (kind === 0) {
        const pending = this._pending.get(sequence);
        this._pending.delete(sequence);
        pending?.reject(new Error(`X11 error ${message.readUInt8(1)} for request ${message.readUInt8(10)}`));
      } else if (kind === 1) {
        const pending = this._pending.get(sequence);
        this._pending.delete(sequence);
        pending?.resolve(message);
      }
      // Events are not selected; anything else is ignored.
    }
  }

  private _failAll(error: Error) {
    for (const pending of this._pending.values())
      pending.reject(error);
    this._pending.clear();
  }

  // Sends one request; requests without a reply are confirmed by the next reply (the server answers in order).
  private _request(data: Buffer, wantsReply: boolean): Promise<Buffer> {
    this._sequence = (this._sequence + 1) & 0xffff;
    const sequence = this._sequence;
    const result = new Promise<Buffer>((resolve, reject) => {
      if (wantsReply)
        this._pending.set(sequence, { resolve, reject, wantsReply });
      else
        resolve(Buffer.alloc(0));
    });
    this._socket.write(data);
    return result;
  }

  private _header(opcode: number, data: number, words: number): Buffer {
    const buffer = Buffer.alloc(words * 4);
    buffer.writeUInt8(opcode, 0);
    buffer.writeUInt8(data, 1);
    buffer.writeUInt16LE(words, 2);
    return buffer;
  }

  /** Waits until the server has handled every request sent before (GetInputFocus round trip). */
  async sync() {
    await this._request(this._header(43, 0, 1), true);
  }

  /** The screen's pixels as RGBA (32 bits per pixel, little-endian BGRX as Xvfb stores depth 24). */
  async getImage(x: number, y: number, width: number, height: number): Promise<Buffer> {
    if (this.screen.bitsPerPixel !== 32)
      throw new Error(`Unsupported display format (${this.screen.bitsPerPixel} bits per pixel)`);
    const request = this._header(73, 2, 5);
    request.writeUInt32LE(this.screen.root, 4);
    request.writeInt16LE(x, 8);
    request.writeInt16LE(y, 10);
    request.writeUInt16LE(width, 12);
    request.writeUInt16LE(height, 14);
    request.writeUInt32LE(0xffffffff, 16);
    const reply = await this._request(request, true);
    const pixels = reply.subarray(32, 32 + width * height * 4);
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      rgba[i] = pixels[i + 2];
      rgba[i + 1] = pixels[i + 1];
      rgba[i + 2] = pixels[i];
      rgba[i + 3] = 255;
    }
    return rgba;
  }

  private async _xtestOpcode(): Promise<number> {
    if (this._xtest !== undefined)
      return this._xtest;
    const name = Buffer.from('XTEST', 'latin1');
    const request = this._header(98, 0, 2 + Math.ceil(name.length / 4));
    request.writeUInt16LE(name.length, 4);
    name.copy(request, 8);
    const reply = await this._request(request, true);
    if (!reply.readUInt8(8))
      throw new Error('The display has no XTEST extension');
    this._xtest = reply.readUInt8(9);
    return this._xtest;
  }

  /** XTEST FakeInput: 2 key press, 3 key release, 4 button press, 5 button release, 6 pointer motion (absolute). */
  async fakeInput(type: 2 | 3 | 4 | 5 | 6, detail: number, x = 0, y = 0) {
    const request = this._header(await this._xtestOpcode(), 2, 9);
    request.writeUInt8(type, 4);
    request.writeUInt8(detail, 5);
    // xXTestFakeInputReq: type 4, detail 5, time 8, root 12, two pad words, rootX 24, rootY 26.
    request.writeUInt32LE(this.screen.root, 12);
    request.writeInt16LE(Math.round(x), 24);
    request.writeInt16LE(Math.round(y), 26);
    await this._request(request, false);
  }

  /** The keycode that produces a keysym, and whether Shift is needed for it. */
  async keycodeFor(keysym: number): Promise<{ keycode: number, shift: boolean } | undefined> {
    if (!this._keymap) {
      const count = this.maxKeycode - this.minKeycode + 1;
      const request = this._header(101, 0, 2);
      request.writeUInt8(this.minKeycode, 4);
      request.writeUInt8(count, 5);
      const reply = await this._request(request, true);
      const keysymsPerKeycode = reply.readUInt8(1);
      const keysyms: number[] = [];
      for (let offset = 32; offset + 4 <= reply.length; offset += 4)
        keysyms.push(reply.readUInt32LE(offset));
      this._keymap = { keysymsPerKeycode, keysyms };
    }
    const { keysymsPerKeycode, keysyms } = this._keymap;
    for (let column = 0; column < Math.min(2, keysymsPerKeycode); column++) {
      for (let index = 0; index * keysymsPerKeycode < keysyms.length; index++) {
        if (keysyms[index * keysymsPerKeycode + column] === keysym)
          return { keycode: this.minKeycode + index, shift: column === 1 };
      }
    }
    return undefined;
  }

  close() {
    this._socket.destroy();
  }
}
