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

import type { SessionEvent } from './protocol';

type Waiter = { after: number, resolve: () => void, timer: NodeJS.Timeout };

// A bounded log of session events with sequence numbers. Clients poll with `after`; an old `after` that the
// log no longer holds is answered with `truncated: true`, never with a silent gap. Event data holds metadata
// only (no page text, no input, no URLs while the session is private).
export class SessionEventLog {
  private _events: SessionEvent[] = [];
  private _nextSeq = 1;
  private _capacity: number;
  private _waiters = new Set<Waiter>();
  private _sessionId: string;

  constructor(sessionId: string, capacity = 200) {
    this._sessionId = sessionId;
    this._capacity = capacity;
  }

  push(type: SessionEvent['type'], data: SessionEvent['data']): SessionEvent {
    const event: SessionEvent = { seq: this._nextSeq++, at: Date.now(), sessionId: this._sessionId, type, data };
    this._events.push(event);
    if (this._events.length > this._capacity)
      this._events.shift();
    for (const waiter of [...this._waiters]) {
      if (event.seq > waiter.after) {
        clearTimeout(waiter.timer);
        this._waiters.delete(waiter);
        waiter.resolve();
      }
    }
    return event;
  }

  read(after: number): { events: SessionEvent[], nextSeq: number, truncated: boolean } {
    const oldest = this._events[0]?.seq ?? this._nextSeq;
    const truncated = after + 1 < oldest && after < this._nextSeq - 1;
    return { events: this._events.filter(event => event.seq > after), nextSeq: this._nextSeq, truncated };
  }

  async wait(after: number, timeoutMs: number): Promise<void> {
    if (this._nextSeq - 1 > after || timeoutMs <= 0)
      return;
    await new Promise<void>(resolve => {
      const waiter: Waiter = { after, resolve, timer: setTimeout(() => {
        this._waiters.delete(waiter);
        resolve();
      }, timeoutMs) };
      this._waiters.add(waiter);
    });
  }

  close() {
    for (const waiter of this._waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this._waiters.clear();
  }

  waiterCount(): number {
    return this._waiters.size;
  }
}
