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

import type { ErrorCode, ProtocolError } from './protocol';

const httpStatusByCode: Partial<Record<ErrorCode, number>> = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  profile_not_found: 404,
  tab_not_found: 404,
  invalid_request: 400,
  protocol_mismatch: 400,
  duplicate_request: 409,
  stale_control: 409,
  stale_browser_generation: 409,
  profile_locked: 409,
  human_control: 409,
  private_mode: 409,
  session_paused: 409,
  observe_only: 403,
  website_blocked: 403,
  session_terminated: 410,
  session_expired: 410,
  resource_limit: 429,
  backend_unavailable: 503,
  browser_missing: 503,
  display_unavailable: 503,
  engine_unsupported: 400,
  capability_unsupported: 400,
  timeout: 504,
};

const retryableCodes = new Set<ErrorCode>(['backend_unavailable', 'resource_limit', 'timeout', 'browser_crashed']);

export class PlaySpanError extends Error {
  readonly code: ErrorCode;
  readonly sideEffect: 'none' | 'uncertain' | undefined;

  constructor(code: ErrorCode, message: string, options: { sideEffect?: 'none' | 'uncertain', cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = code;
    this.sideEffect = options.sideEffect;
  }

  httpStatus(): number {
    return httpStatusByCode[this.code] ?? 500;
  }

  toProtocol(): ProtocolError {
    return {
      code: this.code,
      message: this.message,
      retryable: retryableCodes.has(this.code),
      ...(this.sideEffect ? { sideEffect: this.sideEffect } : {}),
    };
  }
}

export function isPlaySpanError(error: unknown): error is PlaySpanError {
  return error instanceof PlaySpanError;
}

// Maps an engine error to a protocol error. The message of an engine error can quote page text, so callers
// must not log it; it goes back only to the client that sent the command.
export function toPlaySpanError(error: unknown, fallback: ErrorCode = 'execution_error'): PlaySpanError {
  if (error instanceof PlaySpanError)
    return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === 'AbortError')
    return new PlaySpanError('cancelled', 'The request was cancelled');
  if (error instanceof Error && error.name === 'TimeoutError')
    return new PlaySpanError('timeout', firstLine(message));
  if (/Target page, context or browser has been closed|Target closed|Browser has been closed/i.test(message))
    return new PlaySpanError('context_closed', 'The browser context was closed');
  if (/Executable doesn't exist/.test(message))
    return new PlaySpanError('browser_missing', 'The browser binary is not installed on the PlaySpan worker');
  return new PlaySpanError(fallback, firstLine(message));
}

function firstLine(message: string): string {
  const line = message.split('\n')[0] ?? message;
  return line.length > 500 ? line.slice(0, 500) + '…' : line;
}
