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
import { promptJSON, promptLine } from './promptText';
import { webmcpToolNameBase } from './webmcp';

import type * as playwright from '../../..';
import type { Context } from './context';
import type { Tab } from './tab';
import type { ClientRequests } from '../utils/mcp/server';

// Tools that a page registers through WebMCP are not known at startup.
const kDynamicToolPrefix = 'webmcp_';
// The skill-only tool that calls a WebMCP tool by its name.
const kWebMCPCallToolName = 'browser_webmcp_call';

// These tools run code that the model wrote, so they can do what each other tool does.
const kCodeToolNames = ['browser_evaluate', 'browser_run_code_unsafe'];

// Limits for the text from the model and from the page in the approval request.
const kMaxArgumentStringLength = 500;
const kMaxArgumentsLength = 4000;
const kMaxUrlLength = 500;
const kMaxNameLength = 200;
const kMaxSelectorLength = 200;

// The page must answer in this time when the server reads what a target is.
const kTargetCheckTimeout = 5000;

function patternMatches(pattern: string, toolName: string): boolean {
  if (pattern.endsWith('*'))
    return toolName.startsWith(pattern.substring(0, pattern.length - 1));
  return pattern === toolName;
}

export function requiresApproval(patterns: string[] | undefined, toolName: string, toolArgs?: Record<string, unknown>): boolean {
  if (!patterns?.length)
    return false;
  const names = [toolName];
  // A gate on a WebMCP tool also applies when the tool is called by its name through the skill-only tool.
  if (toolName === kWebMCPCallToolName && typeof toolArgs?.name === 'string')
    names.push(webmcpToolNameBase(toolArgs.name));
  return names.some(name => patterns.some(pattern => patternMatches(pattern, name)));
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

// A list that gates an action but not the tools that run code gives less control than it seems to give.
export function requireApprovalWarning(patterns: string[] | undefined, tools: { name: string, type: string }[]): string | undefined {
  if (!patterns?.length)
    return undefined;
  if (!tools.some(tool => (tool.type === 'action' || tool.type === 'input') && requiresApproval(patterns, tool.name)))
    return undefined;
  const openCodeTools = kCodeToolNames.filter(name => tools.some(tool => tool.name === name) && !requiresApproval(patterns, name));
  if (!openCodeTools.length)
    return undefined;
  return `Warning: --require-approval does not include ${openCodeTools.join(' and ')}. ` +
    `${openCodeTools.length === 1 ? 'This tool runs' : 'These tools run'} code in the page without approval, and that code can do what each tool in the list does. ` +
    `To ask for approval before each tool call, use --require-approval=browser_*,webmcp_*.`;
}

type TargetArgument = { path: string, target: string };

// The arguments that point to an element are named "target", or have a name that ends with "Target".
// They are arguments of the tool, or of the items of a list such as the fields of a form.
function collectTargets(toolArgs: Record<string, unknown>): TargetArgument[] {
  const result: TargetArgument[] = [];
  const collect = (object: object, prefix: string) => {
    for (const [key, item] of Object.entries(object)) {
      if (typeof item === 'string' && (key === 'target' || key.endsWith('Target')))
        result.push({ path: prefix + key, target: item });
    }
  };
  collect(toolArgs, '');
  for (const [key, list] of Object.entries(toolArgs)) {
    if (!Array.isArray(list))
      continue;
    list.forEach((item, index) => {
      if (item && typeof item === 'object')
        collect(item, `${key}[${index}].`);
    });
  }
  return result;
}

function isRef(target: string): boolean {
  return /^(f\d+)?e\d+$/.test(target);
}

type ExpectResult = { received?: { value?: unknown, ariaSnapshot?: string } };
type LocatorWithExpect = { _expect(expression: string, options: { expectedText: { string: string }[], isNot: boolean, timeout: number }): Promise<ExpectResult> };

// Reads a property of the element as the page has it now. An aria snapshot is not used for this,
// because a new snapshot gives new refs to the elements, and the refs of the model must stay valid.
async function readElement(locator: playwright.Locator, expression: 'to.have.role' | 'to.have.accessible.name'): Promise<{ value: string, ariaSnapshot: string }> {
  // No element has this value, so the answer always contains the value that the element has.
  // With this timeout the check runs one time and does not wait.
  const result = await (locator as unknown as LocatorWithExpect)._expect(expression, { expectedText: [{ string: '\u0000' }], isNot: false, timeout: 1 });
  if (typeof result.received?.value !== 'string')
    throw new Error('The element is no longer in the page.');
  return { value: result.received.value, ariaSnapshot: result.received.ariaSnapshot ?? '' };
}

// Tells what the target is in the page, not what the model says that it is.
async function describeTarget(context: Context, tab: Tab, { path, target }: TargetArgument): Promise<string> {
  const [{ locator }] = await tab.targetLocators([{ target }]);
  const [role, name] = await Promise.all([readElement(locator, 'to.have.role'), readElement(locator, 'to.have.accessible.name')]);
  // The secrets are replaced before the text is quoted, a quote must not hide a secret from the replacement.
  let description = role.value || 'generic';
  if (name.value)
    description += ` ${JSON.stringify(context.redactSecrets(name.value))}`;
  else
    description += ` without an accessible name, content: ${context.redactSecrets(role.ariaSnapshot).replace(/\s*\n\s*/g, ' ').trim() || 'none'}`;
  const pointer = isRef(target)
    ? `ref ${target}${target.startsWith('f') ? ', inside an iframe' : ''}`
    : `selector ${promptLine(context.redactSecrets(target), kMaxSelectorLength)}`;
  const label = path === 'target' ? 'Target element' : `Target element (${path})`;
  return `${label}: ${promptLine(description, kMaxNameLength)} (${pointer})`;
}

async function withTimeout<T>(promise: Promise<T>, timeout: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeout); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type ApprovalSubject = {
  tab: Tab | undefined;
  url: string | undefined;
  // The lines that the server makes for the request, the user decides from them.
  lines: string[];
  targetLines: string[];
};

// Collects what the tool call will act on. Throws when a target cannot be found.
async function describeSubject(context: Context, toolName: string, targets: TargetArgument[], options: { withTitle: boolean }): Promise<ApprovalSubject> {
  const tab = context.currentTab();
  const lines = [`Tool: ${toolName}`];
  let url: string | undefined;
  if (tab) {
    url = tab.page.url();
    const hasModalState = !!tab.modalStates().length;
    // An open dialog blocks the page, so the title cannot be read.
    const title = options.withTitle && !hasModalState ? await withTimeout(tab.page.title(), 1000, 'timeout').catch(() => undefined) : undefined;
    lines.push(`Tab: ${context.tabs().indexOf(tab)}${title ? `, title ${promptLine(JSON.stringify(context.redactSecrets(title)), kMaxNameLength)}` : ''}`);
    lines.push(`Page URL: ${promptLine(context.redactSecrets(url), kMaxUrlLength)}`);
    if (targets.length && hasModalState)
      throw new Error(`Tool "${toolName}" requires approval from the user (--require-approval), and its target element cannot be checked while a dialog or a file chooser is open. Handle the dialog or the file chooser first.`);
  } else {
    lines.push(`Page URL: no open page`);
    // The tool cannot find the element without a page. This is the error that the tool gives.
    if (targets.length)
      throw new Error(isRef(targets[0].target) ? `Ref ${targets[0].target} not found in the current page snapshot. Try capturing new snapshot.` : `"${targets[0].target}" does not match any elements.`);
  }
  const targetLines = tab ? await withTimeout(
      Promise.all(targets.map(target => describeTarget(context, tab, target))),
      kTargetCheckTimeout,
      `The target element of the tool "${toolName}" could not be checked, because the page gave no answer.`) : [];
  lines.push(...targetLines);
  return { tab, url, lines, targetLines };
}

function sameSubject(a: ApprovalSubject, b: ApprovalSubject): boolean {
  return a.tab === b.tab && a.url === b.url && a.targetLines.length === b.targetLines.length && a.targetLines.every((line, index) => line === b.targetLines[index]);
}

export type ApprovalRequest = {
  toolName: string;
  toolArgs: Record<string, unknown>;
  // The targets of the tools of this server are elements. The arguments of a WebMCP tool are free.
  hasElementTargets: boolean;
};

// The reason that the model gets when the tool call does not run.
// `fromPage` is set when the message can have text of the web page.
export type ApprovalRefusal = { message: string, fromPage?: boolean };

// Asks the user to approve the tool call. Returns undefined when the user approved it,
// and the reason to give to the model in all other cases.
export async function requestApproval(context: Context, request: ApprovalRequest, client: ClientRequests | undefined, signal?: AbortSignal): Promise<ApprovalRefusal | undefined> {
  const message = await requestApprovalMessage(context, request, client, signal);
  return typeof message === 'string' ? { message } : message;
}

async function requestApprovalMessage(context: Context, request: ApprovalRequest, client: ClientRequests | undefined, signal?: AbortSignal): Promise<string | ApprovalRefusal | undefined> {
  const { toolName, toolArgs } = request;
  const targets = request.hasElementTargets && toolName !== kWebMCPCallToolName ? collectTargets(toolArgs) : [];
  let subject: ApprovalSubject;
  try {
    subject = await describeSubject(context, toolName, targets, { withTitle: true });
  } catch (error) {
    // No request is sent for a target that is not there. The model gets the error of the tool.
    // The error of a selector can list elements of the page.
    return { message: String(error), fromPage: true };
  }

  // The lines of the server come first. The arguments of the model come last, with a label.
  const message = [
    `Approve the tool call "${toolName}"?`,
    ``,
    ...subject.lines,
    ``,
    `Arguments from the model (not verified):`,
    promptJSON(toolArgs, { maxStringLength: kMaxArgumentStringLength, maxLength: kMaxArgumentsLength, prepare: text => context.redactSecrets(text) }),
  ].join('\n');
  const outcome = await elicit(client, { message, requestedSchema: { type: 'object', properties: {} } }, signal);
  const notRun = `Tool "${toolName}" was not run. It requires approval from the user (--require-approval)`;
  switch (outcome.action) {
    case 'accept': {
      // The user approved what the request showed. The page can change while the request is open.
      const current = await describeSubject(context, toolName, targets, { withTitle: false }).catch(() => undefined);
      if (!current || !sameSubject(subject, current))
        return `Tool "${toolName}" was not run. The page changed while approval was pending, call the tool again.`;
      return undefined;
    }
    case 'decline':
      return `${notRun}, and the user declined the request.`;
    case 'cancel':
      return `${notRun}, and the user dismissed the request without a decision.`;
    case 'unsupported':
      if (!client)
        return `${notRun}, and there is no MCP client that can show the request to the user. A tool that requires approval cannot run from the command line.`;
      return `${notRun}, and this MCP client does not support elicitation, so the request cannot be sent. Tell the user about it.`;
    case 'timeout':
      return `${notRun}, and the user gave no decision within ${formatTimeout(outcome.timeout)}.`;
    case 'error':
      return `${notRun}, and the request failed: ${outcome.message}`;
  }
}
