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

import fs from 'fs';
import path from 'path';

import debug from 'debug';
import { actionInContext, codeframeForLanguage, renderCode, substituteSecrets } from './codegen';
import { renderModalStates } from './tab';
import { detectCaptcha, renderCaptchaNote } from './captcha';
import { renderWebMCPToolsYaml, webmcpToolsJSON } from './webmcp';
import { incrementalSnapshotLegend, unchangedSnapshotMessage } from './snapshotDiff';
import { UntrustedMarker, untrustedCodeNote, untrustedFileNote } from './untrusted';

import { isSuitableOutputDirectory, outputDir as resolveOutputDir } from './context';

import type * as playwright from '../../..';
import type * as actions from '@isomorphic/codegen/actions';
import type { CodeItem } from './codegen';
import type { Tab, TabHeader } from './tab';
import type { CallToolResult, ImageContent, TextContent } from '@modelcontextprotocol/sdk/types.js';
import type { Context, FilenameTemplate } from './context';
import type { IncrementalSnapshot } from './snapshotDiff';

export const requestDebug = debug('pw:mcp:request');

type ResolvedFile = {
  fileName: string;
  relativeName: string;
  printableLink: string;
};

type SectionContent = string[] | { json: unknown };

type Section = {
  title: string;
  key?: string; // Property name in the json output, defaults to the lower-cased title.
  content: SectionContent;
  isError?: boolean;
  // The content comes from the web page.
  untrusted?: boolean;
  // Lines from Playwright that go before and after the content. They are set only when
  // the content of the web page is marked, so that these lines stay outside the marks.
  before?: string[];
  after?: string[];
  codeframe?: 'yaml' | 'js' | 'json' | 'python' | 'java' | 'csharp';
};

export class Response {
  private _results: string[] = [];
  private _errors: string[] = [];
  private _code: CodeItem[] = [];
  private _context: Context;
  private _includeSnapshot: 'none' | 'full' | 'incremental' | 'explicit' = 'none';
  private _includeSnapshotFileName: string | undefined;
  private _includeSnapshotRoot: playwright.Locator | undefined;
  private _includeSnapshotDepth: number | undefined;
  private _includeSnapshotBoxes: boolean | undefined;
  private _isClose: boolean = false;
  private _reportsPageState = false;
  private _canAskHuman: boolean;

  readonly toolName: string;
  readonly toolArgs: Record<string, any>;
  readonly commandName: string | undefined;
  private _clientWorkspace: string;
  private _imageResults: { data: Buffer, imageType: 'png' | 'jpeg' | 'webp' }[] = [];
  private _raw: boolean;
  private _json: boolean;
  private _writtenFiles = new Set<string>();
  // Set when the content of the web page is marked as untrusted in this response.
  private _untrustedMarker: UntrustedMarker | undefined;

  constructor(context: Context, toolName: string, toolArgs: Record<string, any>, options?: { relativeTo?: string, raw?: boolean, json?: boolean, commandName?: string, canAskHuman?: boolean }) {
    this._context = context;
    this.toolName = toolName;
    this.toolArgs = toolArgs;
    this.commandName = options?.commandName;
    this._clientWorkspace = options?.relativeTo ?? context.options.cwd;
    this._json = options?.json ?? false;
    this._raw = this._json || (options?.raw ?? false);
    this._canAskHuman = options?.canAskHuman ?? false;
    // The raw and json outputs are for programs, they have no marks.
    if (context.config.markUntrusted && !this._raw)
      this._untrustedMarker = new UntrustedMarker();
  }

  /**
   * Marks text that comes from the web page as untrusted data, for example
   * `response.addTextResult(response.markUntrusted(text))`.
   * Returns the text as is unless the marks are on.
   */
  markUntrusted(text: string): string {
    return this._untrustedMarker ? this._untrustedMarker.wrap(text) : text;
  }

  /**
   * Adds a one-line note after a result that has text of the web page and can not go inside
   * the marks: code with the names of elements, or a link to a file with the content of the page.
   * Adds nothing unless the marks are on.
   */
  addUntrustedNote(kind: 'code' | 'file') {
    if (this._untrustedMarker)
      this.addTextResult(kind === 'code' ? untrustedCodeNote : untrustedFileNote);
  }

  private _printablePath(fileName: string): string {
    if (this._context.config.filePaths === 'absolute')
      return path.resolve(fileName);
    const rel = path.relative(this._clientWorkspace, fileName);
    // Prefix bare filenames with `./` so they're not mistaken for living in
    // the auto-named `.playwright-cli/` artifact directory.
    if (path.dirname(rel) === '.' && !rel.startsWith('.'))
      return './' + rel;
    return rel;
  }

  async resolveClientOutputFile(template: FilenameTemplate, title: string): Promise<ResolvedFile> {
    let fileName: string;
    if (template.suggestedFilename && (path.isAbsolute(template.suggestedFilename) || isSuitableOutputDirectory(this._context.options, this._clientWorkspace)))
      fileName = await this.resolveClientFilename(template.suggestedFilename);
    else
      fileName = await this._context.outputFile(template, { origin: 'llm' });
    await fs.promises.mkdir(path.dirname(fileName), { recursive: true });
    const relativeName = this._printablePath(fileName);
    const printableLink = `- [${title}](${relativeName})`;
    return { fileName, relativeName, printableLink };
  }

  async resolveClientFilename(filename: string): Promise<string> {
    return await this._context.workspaceFile(filename, this._clientWorkspace);
  }

  addTextResult(text: string) {
    this._results.push(text);
  }

  // Pass `untrusted` when the data comes from the web page.
  async addResult(title: string, data: Buffer | string, file: FilenameTemplate, options: { untrusted?: boolean } = {}) {
    if (file.suggestedFilename || typeof data !== 'string') {
      const resolvedFile = await this.resolveClientOutputFile(file, title);
      await this.addFileResult(resolvedFile, data);
      if (options.untrusted)
        this.addUntrustedNote('file');
    } else {
      this.addTextResult(options.untrusted ? this.markUntrusted(data) : data);
    }
  }

  private async _writeFile(resolvedFile: ResolvedFile, data: Buffer | string | null) {
    if (typeof data === 'string')
      await fs.promises.writeFile(resolvedFile.fileName, this._context.redactSecrets(data), 'utf-8');
    else if (data)
      await fs.promises.writeFile(resolvedFile.fileName, data);
    this._writtenFiles.add(path.resolve(resolvedFile.fileName));
  }

  async addFileResult(resolvedFile: ResolvedFile, data: Buffer | string | null) {
    await this._writeFile(resolvedFile, data);
    this.addTextResult(resolvedFile.printableLink);
  }

  addFileLink(title: string, fileName: string) {
    const relativeName = this._printablePath(fileName);
    this.addTextResult(`- [${title}](${relativeName})`);
  }

  async registerImageResult(data: Buffer, imageType: 'png' | 'jpeg' | 'webp') {
    this._imageResults.push({ data, imageType });
  }

  setClose() {
    this._isClose = true;
  }

  addError(error: string) {
    this._errors.push(error);
  }

  addCode(code: string) {
    this._code.push(code);
  }

  addAction(action: actions.Action) {
    this._code.push(actionInContext(action));
  }

  setIncludeSnapshot() {
    this._reportsPageState = true;
    this._includeSnapshot = this._context.config.snapshot?.mode ?? 'full';
    this._includeSnapshotBoxes = this._context.config.snapshot?.boxes;
  }

  setIncludeFullSnapshot(includeSnapshotFileName?: string, root?: playwright.Locator, depth?: number, boxes?: boolean) {
    this._reportsPageState = true;
    this._includeSnapshot = 'explicit';
    this._includeSnapshotFileName = includeSnapshotFileName;
    this._includeSnapshotDepth = depth;
    this._includeSnapshotBoxes = boxes ?? this._context.config.snapshot?.boxes;
    this._includeSnapshotRoot = root;
  }

  async serialize(): Promise<CallToolResult> {
    const allSections = await this._build();
    const rawSections = ['Error', 'Result', 'WebMCP tools', 'Snapshot'] as const;
    const sections = this._raw ? allSections.filter(section => rawSections.includes(section.title as typeof rawSections[number])) : allSections;

    const isError = sections.some(section => section.isError);
    let serializedText: string;
    const text: string[] = [];
    // The code blocks of this response, as the indexes of their first and last lines in `text`.
    const codeBlocks: { open: number, close: number }[] = [];
    if (this._json) {
      const payload: Record<string, unknown> = {};
      if (isError)
        payload.isError = true;
      for (const section of sections) {
        const key = section.key ?? section.title.toLowerCase();
        if (!Array.isArray(section.content)) {
          if (section.content.json !== undefined)
            payload[key] = section.content.json;
          continue;
        }
        if (!section.content.length)
          continue;
        if (key === 'snapshot') {
          const match = section.content[0]?.match(/^- \[Snapshot\]\(([^)]+)\)$/);
          payload.snapshot = match ? { file: match[1] } : section.content.join('\n');
        } else {
          payload[key] = section.content.join('\n');
        }
      }
      serializedText = JSON.stringify(payload, null, 2);
    } else {
      for (const section of sections) {
        const lines = Array.isArray(section.content) ? section.content : (section.content.json === undefined ? [] : [JSON.stringify(section.content.json, null, 2)]);
        if (!lines.length)
          continue;
        if (!this._raw) {
          const untrustedMarker = section.untrusted ? this._untrustedMarker : undefined;
          text.push(`### ${section.title}`);
          text.push(...section.before ?? []);
          if (untrustedMarker)
            text.push(untrustedMarker.begin());
          const open = text.length;
          if (section.codeframe)
            text.push(`\`\`\`${section.codeframe}`);
          text.push(...lines);
          if (section.codeframe) {
            codeBlocks.push({ open, close: text.length });
            text.push('```');
          }
          if (untrustedMarker)
            text.push(untrustedMarker.end());
          text.push(...section.after ?? []);
        } else {
          text.push(...lines);
        }
      }
      serializedText = text.join('\n');
    }

    const imageResponses = this._context.config.imageResponses ?? 'allow';
    const images: ImageContent[] = imageResponses === 'omit' ? [] : this._imageResults.map(imageResult => ({ type: 'image', data: imageResult.data.toString('base64'), mimeType: `image/${imageResult.imageType}` }));
    const imagesOnly = imageResponses === 'only' && images.length > 0 && !isError;
    // The place of a line in the text that has no secrets.
    const lineStart = (index: number) => index ? this._context.redactSecrets(text.slice(0, index).join('\n')).length + 1 : 0;
    const isInCodeBlock = (position: number) => codeBlocks.some(block => lineStart(block.open) + 3 <= position && position < lineStart(block.close) + 3);
    const content: (TextContent | ImageContent)[] = imagesOnly ? images : [
      { type: 'text', text: sanitizeUnicode(await this._enforceMaxResponseSize(this._context.redactSecrets(serializedText), isError, isInCodeBlock)) },
      ...images,
    ];
    await this._enforceOutputBudget();

    return {
      content,
      ...(this._isClose ? { isClose: true } : {}),
      ...(isError ? { isError: true } : {}),
    };
  }

  /**
   * Serializes an error that the tool threw. The response has only the error, the other parts are dropped.
   * The message can have text of the web page, for example the element that an action waited for.
   */
  async serializeError(message: string): Promise<CallToolResult> {
    const text = this._json ? JSON.stringify({ isError: true, error: message }, null, 2) : `### Error\n${this.markUntrusted(message)}`;
    return {
      content: [{ type: 'text', text: await this._enforceMaxResponseSize(this._context.redactSecrets(text), true, () => false) }],
      isError: true,
    };
  }

  // Pass no snapshot when the client receives something else in its place.
  private _incrementalSnapshot(tab: Tab | undefined, ariaSnapshot: string | undefined): IncrementalSnapshot | undefined {
    if (!tab || this._context.config.snapshot?.mode !== 'incremental')
      return;
    // The next incremental snapshot is compared to the last snapshot of the whole page that the client received.
    // After any other view of the page, the client knows more than that snapshot has, so it is not used.
    const wholePage = ariaSnapshot !== undefined && !this._includeSnapshotRoot && !this._includeSnapshotDepth && !!this._includeSnapshotBoxes === !!this._context.config.snapshot?.boxes;
    if (!wholePage) {
      tab.snapshotTracker.forget();
      return;
    }
    if (this._includeSnapshot === 'incremental')
      return tab.snapshotTracker.update(ariaSnapshot);
    tab.snapshotTracker.remember(ariaSnapshot);
  }

  // The text has no secrets at this point, so that a cut can not leave a part of a secret.
  // `isInCodeBlock` tells if a place in the text is inside a code block of this response.
  private async _enforceMaxResponseSize(text: string, isError: boolean, isInCodeBlock: (position: number) => boolean): Promise<string> {
    const maxSize = this._context.config.maxResponseSize;
    if (!maxSize || text.length <= maxSize)
      return text;

    // The tool did its work at this point, so a file that can not be written must not replace the result.
    let resolvedFile: ResolvedFile | undefined;
    let saveError: string | undefined;
    try {
      resolvedFile = await this.resolveClientOutputFile({ prefix: 'full-response', ext: this._json ? 'json' : 'md' }, 'Full response');
      await fs.promises.writeFile(resolvedFile.fileName, text, 'utf-8');
      this._writtenFiles.add(path.resolve(resolvedFile.fileName));
    } catch (error) {
      resolvedFile = undefined;
      saveError = `The full response could not be saved to a file: ${error instanceof Error ? error.message : String(error)}`;
    }

    // Cut at the end of a line when that keeps most of the allowed text.
    const lineEnd = text.lastIndexOf('\n', maxSize);
    let head = text.substring(0, lineEnd < maxSize / 2 ? maxSize : lineEnd);
    const size = `The response has ${text.length} characters, only the first ${head.length} are shown.`;
    const hint = this._context.config.skillMode
      ? 'To get a smaller response: search the page with the find command, take a snapshot of a part of the page with the snapshot command and its target argument or --depth option, or save the result to a file with the --filename option.'
      : 'To get a smaller response: search the page with browser_find, take a snapshot of a part of the page with the "target" or "depth" parameters of browser_snapshot, or save the result to a file with the "filename" parameter.';
    if (this._json)
      return JSON.stringify({ ...(isError ? { isError: true } : {}), truncated: { message: size, ...(resolvedFile ? { file: resolvedFile.relativeName } : { error: saveError }), hint }, text: head }, null, 2);

    // Do not leave a code block of this response open. The text of the page can have lines
    // that look like the start or the end of a code block, they are not counted.
    if (isInCodeBlock(head.length))
      head += '\n```';
    if (this._untrustedMarker)
      head = this._untrustedMarker.close(head);
    return [head, '### Response truncated', `- ${size}`, resolvedFile ? resolvedFile.printableLink : `- ${saveError}`, `- ${hint}`].join('\n');
  }

  private async _enforceOutputBudget(): Promise<void> {
    const maxSize = this._context.config.outputMaxSize;
    if (!maxSize)
      return;
    const dir = resolveOutputDir(this._context.options);
    let entries: { path: string, size: number, mtimeMs: number }[];
    try {
      entries = await listFilesRecursive(dir);
    } catch {
      return;
    }
    let total = 0;
    for (const e of entries)
      total += e.size;
    if (total <= maxSize)
      return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= maxSize)
        break;
      if (this._writtenFiles.has(entry.path) || this._context.traceSaver?.keepsFile(dir, entry.path))
        continue;
      try {
        await fs.promises.unlink(entry.path);
        total -= entry.size;
      } catch (error) {
        requestDebug('output-budget unlink failed %s: %s', entry.path, error);
      }
    }
  }

  private async _build(): Promise<Section[]> {
    const sections: Section[] = [];
    const addSection = (title: string, content: SectionContent, codeframe?: Section['codeframe'], key?: string, untrusted?: boolean, around?: Pick<Section, 'before' | 'after'>) => {
      const section = { title, key, content, isError: title === 'Error', codeframe, untrusted, ...around };
      sections.push(section);
      return content;
    };
    const marked = !!this._untrustedMarker;

    if (this._errors.length)
      addSection('Error', this._errors);

    if (this._results.length)
      addSection('Result', this._results);

    const recoveredRefs = this._context.takeRecoveredRefNotes();
    if (recoveredRefs.length)
      // A note has the role and the name that the page gave to the element.
      addSection('Recovered refs', recoveredRefs, undefined, 'recoveredRefs', true, marked ? { after: ['- A stale ref was replaced. Check in the snapshot that each new ref is the element you meant before you continue.'] } : undefined);

    // Code
    const codegen = this._context.config.codegen ?? 'typescript';
    if (codegen !== 'none' && this._code.length) {
      const code = substituteSecrets(renderCode(this._code, codegen), codegen, Object.keys(this._context.config.secrets ?? {}));
      addSection('Ran Playwright code', code, codeframeForLanguage(codegen), undefined, false, marked ? { after: [untrustedCodeNote] } : undefined);
    }

    // Render tab titles upon changes or when more than one tab.
    const snapshotToFile = this._includeSnapshot !== 'explicit' || !!this._includeSnapshotFileName;
    const ariaFormat = this._includeSnapshot === 'none' ? 'none' : (this._json && !snapshotToFile ? 'json' : 'text');
    const updateWebMCP = this._includeSnapshot !== 'none'; // Collect the page's WebMCP tools whenever a snapshot is taken anyway.
    const logRelativeTo = this._context.config.filePaths === 'absolute' ? undefined : this._clientWorkspace;
    const snapshotTab = this._context.currentTab();
    const tabSnapshot = this._context.currentTab() ? await this._context.currentTabOrDie().captureSnapshot(this._includeSnapshotRoot, this._includeSnapshotDepth, this._includeSnapshotBoxes, logRelativeTo, ariaFormat, updateWebMCP) : undefined;
    const tabHeaders = await Promise.all(this._context.tabs().map(tab => tab.headerSnapshot()));
    if (this._includeSnapshot !== 'none' || tabHeaders.some(header => header.changed)) {
      if (tabHeaders.length !== 1)
        addSection('Open tabs', renderTabsMarkdown(tabHeaders), undefined, undefined, tabHeaders.length > 0);
      const currentTab = tabHeaders.find(h => h.current) ?? tabHeaders[0];
      if (currentTab && marked) {
        const { fromPage, fromPlaywright } = renderTabParts(currentTab, true);
        addSection('Page', fromPage, undefined, undefined, true, { after: fromPlaywright });
      } else if (currentTab) {
        addSection('Page', renderTabMarkdown(currentTab));
      } else if (this._includeSnapshot !== 'none' && !this._errors.length) {
        const error = ['No open tabs. The page was closed before a snapshot could be captured.'];
        if (this._context.config.extension)
          error.push(`Chrome may have detached the debugger because the page contains a frame that extensions are not allowed to debug, for example a frame added by another extension. If so, set that extension's site access to "On click" and navigate again.`);
        addSection('Error', error);
      }
    }

    // Handle modal states.
    const dialogs = tabSnapshot?.modalStates.filter(state => state.type === 'dialog') ?? [];
    if (marked && dialogs.length) {
      // The message of a dialog comes from the web page. What handles the dialog is a fact from Playwright.
      const otherStates = tabSnapshot!.modalStates.filter(state => state.type !== 'dialog');
      const handlers = new Set(dialogs.map(state => this._context.config.skillMode ? state.clearedBy.skill : state.clearedBy.tool));
      addSection('Modal state', dialogs.map(state => `- [${state.description}]`), undefined, undefined, true, {
        after: [
          ...[...handlers].map(handler => `- A dialog can be handled by ${handler}`),
          ...(otherStates.length ? renderModalStates(this._context.config, otherStates) : []),
        ],
      });
    } else if (tabSnapshot?.modalStates.length) {
      addSection('Modal state', renderModalStates(this._context.config, tabSnapshot.modalStates));
    }

    // Tell about a CAPTCHA after the tools that report the page state. An open dialog blocks the check.
    if (tabSnapshot && !tabSnapshot.modalStates.length && this._reportsPageState) {
      const captcha = await detectCaptcha(this._context.currentTabOrDie());
      if (captcha)
        addSection('CAPTCHA', renderCaptchaNote(this._context.config, captcha, { canAskHuman: this._canAskHuman }));
    }

    // Handle tab snapshot and WebMCP tools.
    if (tabSnapshot && this._includeSnapshot !== 'none') {
      const webmcpListing = this._context.currentTab()?.webmcpTools();
      if (!snapshotToFile && tabSnapshot.ariaSnapshotJSON !== undefined) {
        if (webmcpListing?.tools.length)
          addSection('WebMCP tools', { json: webmcpToolsJSON(webmcpListing) }, 'json', 'webmcpTools');
        this._incrementalSnapshot(snapshotTab, undefined);
        addSection('Snapshot', { json: tabSnapshot.ariaSnapshotJSON }, 'json');
      } else {
        let ariaSnapshot = tabSnapshot.ariaSnapshot;
        if (webmcpListing?.tools.length)
          ariaSnapshot = renderWebMCPToolsYaml(webmcpListing).join('\n') + '\n\n' + ariaSnapshot;
        // The page has no snapshot while a dialog is open.
        const incremental = this._incrementalSnapshot(snapshotTab, tabSnapshot.modalStates.length ? undefined : ariaSnapshot);
        if (incremental?.kind === 'diff' && marked) {
          addSection('Snapshot', [incremental.text], 'yaml', undefined, true, { before: [incrementalSnapshotLegend.replace(/^# /, '')] });
        } else if (incremental?.kind === 'diff') {
          addSection('Snapshot', [incrementalSnapshotLegend, incremental.text], 'yaml');
        } else if (incremental?.kind === 'unchanged') {
          addSection('Snapshot', [unchangedSnapshotMessage]);
        } else if (snapshotToFile) {
          const suggestedFilename = this._includeSnapshotFileName === '<auto>' ? undefined : this._includeSnapshotFileName;
          const resolvedFile = await this.resolveClientOutputFile({ prefix: 'page', ext: 'yml', suggestedFilename }, 'Snapshot');
          await this._writeFile(resolvedFile, ariaSnapshot);
          addSection('Snapshot', [resolvedFile.printableLink, ...(this._untrustedMarker ? [untrustedFileNote] : [])]);
        } else {
          addSection('Snapshot', [ariaSnapshot], 'yaml', undefined, true);
        }
      }
    }

    // Handle tab log
    const text: string[] = [];
    if (tabSnapshot?.consoleLink)
      text.push(`- New console entries: ${tabSnapshot.consoleLink}`);
    if (tabSnapshot?.events.filter(event => event.type !== 'request').length) {
      for (const event of tabSnapshot.events) {
        if (event.type === 'download-start')
          text.push(`- Downloading file ${event.download.download.suggestedFilename()} ...`);
        else if (event.type === 'download-finish')
          text.push(`- Downloaded file ${event.download.download.suggestedFilename()} to "${this._printablePath(event.download.outputFile)}"`);
      }
    }
    if (text.length)
      addSection('Events', text, undefined, undefined, true);

    const pausedDetails = this._context.debugger().pausedDetails();
    if (pausedDetails) {
      addSection('Paused', [
        `- ${pausedDetails.title} at ${this._printablePath(pausedDetails.location.file)}${pausedDetails.location.line ? ':' + pausedDetails.location.line : ''}`,
        '- Use any tools to explore and interact, resume by calling resume/step-over/pause-at',
      ]);
    }
    return sections;
  }
}

export function renderTabMarkdown(tab: TabHeader): string[] {
  const { fromPage, fromPlaywright } = renderTabParts(tab, false);
  return [...fromPage, ...fromPlaywright];
}

// The lines about a tab in two groups: the lines with text that the web page chooses, and the facts from Playwright.
// The server chooses the HTTP status text. With `splitStatusText` it goes to a line of its own in the first group.
function renderTabParts(tab: TabHeader, splitStatusText: boolean): { fromPage: string[], fromPlaywright: string[] } {
  const fromPage = [`- Page URL: ${tab.url}`];
  if (tab.title)
    fromPage.push(`- Page Title: ${tab.title}`);
  const fromPlaywright: string[] = [];
  if (tab.isolatedContext)
    fromPlaywright.push(`- Isolated context: ${tab.isolatedContext}`);
  if (tab.crashed)
    fromPlaywright.push(`- Page status: crashed`);
  const status = tab.mainDocumentStatus;
  if (status && (status.status < 200 || status.status >= 300)) {
    if (splitStatusText && status.statusText)
      fromPage.push(`- HTTP status text: ${status.statusText}`);
    fromPlaywright.push(`- HTTP status: ${status.status}${!splitStatusText && status.statusText ? ' ' + status.statusText : ''}`);
  }
  if (tab.webmcpToolCount)
    fromPlaywright.push(`- ${tab.webmcpToolCount} webmcp tool${tab.webmcpToolCount === 1 ? '' : 's'} available on the page`);
  if (tab.console.errors || tab.console.warnings)
    fromPlaywright.push(`- Console: ${tab.console.errors} errors, ${tab.console.warnings} warnings`);
  return { fromPage, fromPlaywright };
}

export function renderTabsMarkdown(tabs: TabHeader[]): string[] {
  if (!tabs.length)
    return ['No open tabs. Navigate to a URL to create one.'];

  const lines: string[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    const current = tab.current ? ' (current)' : '';
    const crashed = tab.crashed ? ' [crashed]' : '';
    const isolatedContext = tab.isolatedContext ? ` [isolatedContext: ${tab.isolatedContext}]` : '';
    lines.push(`- ${i}:${current} [${tab.title}](${tab.url})${crashed}${isolatedContext}`);
  }
  return lines;
}

/**
 * Sanitizes a string to ensure it only contains well-formed Unicode.
 * Replaces lone surrogates with U+FFFD using String.prototype.toWellFormed().
 */
function sanitizeUnicode(text: string): string {
  return text.toWellFormed?.() ?? text;
}

async function listFilesRecursive(dir: string): Promise<{ path: string, size: number, mtimeMs: number }[]> {
  const entries = await fs.promises.readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter(e => e.isFile());
  return Promise.all(files.map(async e => {
    const full = path.join(e.parentPath, e.name);
    const { size, mtimeMs } = await fs.promises.stat(full);
    return { path: full, size, mtimeMs };
  }));
}

function parseSections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  const sectionHeaders = text.split(/^### /m).slice(1); // Remove empty first element

  for (const section of sectionHeaders) {
    const firstNewlineIndex = section.indexOf('\n');
    if (firstNewlineIndex === -1)
      continue;

    const sectionName = section.substring(0, firstNewlineIndex);
    const sectionContent = section.substring(firstNewlineIndex + 1).trim();
    sections.set(sectionName, sectionContent);
  }

  return sections;
}

export function parseResponse(response: CallToolResult, cwd?: string) {
  if (response.content?.[0].type !== 'text')
    return undefined;
  const text = response.content[0].text;

  const sections = parseSections(text);
  const error = sections.get('Error');
  const result = sections.get('Result');
  const code = sections.get('Ran Playwright code');
  const tabs = sections.get('Open tabs');
  const page = sections.get('Page');
  const snapshotSection = sections.get('Snapshot');
  const events = sections.get('Events');
  const modalState = sections.get('Modal state');
  const paused = sections.get('Paused');
  const captcha = sections.get('CAPTCHA');
  const codeNoFrame = code?.replace(/^```(?:js|python|java|csharp)\n/, '').replace(/\n```$/, '');
  const isError = response.isError;
  const attachments = response.content.length > 1 ? response.content.slice(1) : undefined;

  let snapshot: string | undefined;
  let inlineSnapshot: string | undefined;
  if (snapshotSection) {
    const match = snapshotSection.match(/\[Snapshot\]\(([^)]+)\)/);
    if (match) {
      if (cwd) {
        try {
          snapshot = fs.readFileSync(path.resolve(cwd, match[1]), 'utf-8');
        } catch {
        }
      }
    } else {
      inlineSnapshot = snapshotSection.replace(/^```yaml\n?/, '').replace(/\n?```$/, '');
    }
  }

  return {
    result,
    error,
    code: codeNoFrame,
    tabs,
    page,
    snapshot,
    inlineSnapshot,
    events,
    modalState,
    paused,
    captcha,
    isError,
    attachments,
    text,
  };
}
