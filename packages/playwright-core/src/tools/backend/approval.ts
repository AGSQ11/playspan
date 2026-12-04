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

import { elicit, formatTimeout } from './elicitation';

import type { Context } from './context';
import type { ClientRequests } from '../utils/mcp/server';

// Tools that a page registers through WebMCP are not known at startup.
const kDynamicToolPrefix = 'webmcp_';

function patternMatches(pattern: string, toolName: string): boolean {
  if (pattern.endsWith('*'))
    return toolName.startsWith(pattern.substring(0, pattern.length - 1));
  return pattern === toolName;
}

export function requiresApproval(patterns: string[] | undefined, toolName: string): boolean {
  return !!patterns?.some(pattern => patternMatches(pattern, toolName));
}

// An entry that matches no tool leaves the tool that the user meant without the gate, so it is an error.
export function validateRequireApproval(patterns: string[] | undefined, toolNames: string[]) {
  for (const pattern of patterns ?? []) {
    if (pattern.startsWith(kDynamicToolPrefix))
      continue;
    if (!toolNames.some(toolName => patternMatches(pattern, toolName)))
      throw new Error(`--require-approval: "${pattern}" does not match any tool. Use a tool name such as "browser_click", or a prefix that ends with "*" such as "browser_cookie_*".`);
  }
}

// Asks the user to approve the tool call. Returns undefined when the user approved it,
// and the reason to give to the model in all other cases.
export async function requestApproval(context: Context, toolName: string, toolArgs: Record<string, unknown>, client: ClientRequests | undefined, signal?: AbortSignal): Promise<string | undefined> {
  const url = context.currentTab()?.page.url();
  const message = context.redactSecrets([
    `Approve the tool call "${toolName}"?`,
    ``,
    `Tool: ${toolName}`,
    `Arguments: ${JSON.stringify(toolArgs, null, 2)}`,
    `Page URL: ${url ?? 'no open page'}`,
  ].join('\n'));
  const outcome = await elicit(client, { message, requestedSchema: { type: 'object', properties: {} } }, signal);
  const notRun = `Tool "${toolName}" was not run. It requires approval from the user (--require-approval)`;
  switch (outcome.action) {
    case 'accept':
      return undefined;
    case 'decline':
      return `${notRun}, and the user declined the request.`;
    case 'cancel':
      return `${notRun}, and the user dismissed the request without a decision.`;
    case 'unsupported':
      return `${notRun}, and this MCP client does not support elicitation, so the request cannot be sent. Tell the user about it.`;
    case 'timeout':
      return `${notRun}, and the user gave no decision within ${formatTimeout(outcome.timeout)}.`;
    case 'error':
      return `${notRun}, and the request failed: ${outcome.message}`;
  }
}
