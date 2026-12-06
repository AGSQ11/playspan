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

import type { ClientRequests, ElicitParams } from '../utils/mcp/server';

type ElicitedContent = Record<string, string | number | boolean | string[]>;

export type ElicitationOutcome =
  { action: 'accept', content: ElicitedContent } |
  { action: 'decline' } |
  { action: 'cancel' } |
  // The client did not declare the elicitation capability, nothing was sent.
  { action: 'unsupported' } |
  { action: 'timeout', timeout: number } |
  { action: 'error', message: string };

// A person answers these requests, so the timeout is much longer than the one of a protocol request.
const defaultElicitationTimeout = 5 * 60 * 1000;

// The code of the request timeout error in the MCP protocol.
const kRequestTimeoutErrorCode = -32001;

function elicitationTimeout(): number {
  const parsed = Number(process.env.PLAYWRIGHT_MCP_ELICITATION_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultElicitationTimeout;
}

// Sends an elicitation request to the MCP client. Never throws, each failure is an outcome of its own.
export async function elicit(client: ClientRequests | undefined, params: ElicitParams, signal?: AbortSignal): Promise<ElicitationOutcome> {
  if (!client?.elicit)
    return { action: 'unsupported' };
  const timeout = elicitationTimeout();
  try {
    const result = await client.elicit(params, { signal, timeout });
    if (result.action === 'accept')
      return { action: 'accept', content: result.content ?? {} };
    if (result.action === 'decline')
      return { action: 'decline' };
    return { action: 'cancel' };
  } catch (error) {
    if ((error as { code?: number } | undefined)?.code === kRequestTimeoutErrorCode)
      return { action: 'timeout', timeout };
    return { action: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

export function formatTimeout(timeout: number): string {
  if (timeout < 1000)
    return `${timeout} milliseconds`;
  const seconds = Math.round(timeout / 1000);
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}
