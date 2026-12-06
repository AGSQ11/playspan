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

import { Option as ProgramOption } from 'commander';
import * as mcpServer from '../utils/mcp/server';
import { commaSeparatedList, defaultCodegenLanguage, dotenvFileLoader, enumParser, headerParser, numberParser, resolutionParser, resolveCLIConfigForMCP, semicolonSeparatedList } from './config';
import { setupExitWatchdog } from './watchdog';
import { connectToBrowserEndpoint, createBrowserWithInfo, createIdleTimer } from './browserFactory';
import { BrowserBackend } from '../backend/browserBackend';
import { filteredTools, mcpToolNames } from '../backend/tools';
import { requireApprovalWarning, validateRequireApproval } from '../backend/approval';
import { testDebug } from './log';
import { packageJSON } from '../../package';

import type { Command } from 'commander';
import type { ClientInfo } from '../utils/mcp/server';
import type { BrowserWithInfo } from './browserFactory';
import type * as playwright from '../../..';

const version = packageJSON.version;

export function decorateMCPCommand(command: Command) {
  command
      .option('--allowed-hosts <hosts...>', 'comma-separated list of hosts this server is allowed to serve from. Defaults to localhost, loopback IPs and the host passed via --host; other hosts must be listed explicitly. Pass \'*\' to disable the host check.', commaSeparatedList)
      .option('--allowed-origins <origins>', 'semicolon-separated list of TRUSTED origins to allow the browser to request. Default is to allow all.\nImportant: *does not* serve as a security boundary and *does not* affect redirects. ', semicolonSeparatedList)
      .option('--allow-unrestricted-file-access', 'allow access to files outside of the workspace roots. Also allows unrestricted access to file:// URLs. By default access to file system is restricted to workspace root directories (or cwd if no roots are configured) only, and navigation to file:// URLs is blocked.')
      .option('--blocked-origins <origins>', 'semicolon-separated list of origins to block the browser from requesting. Blocklist is evaluated before allowlist. If used without the allowlist, requests not matching the blocklist are still allowed.\nImportant: *does not* serve as a security boundary and *does not* affect redirects.', semicolonSeparatedList)
      .option('--block-service-workers', 'block service workers')
      .option('--browser <browser>', 'browser or chrome channel to use, possible values: chrome, firefox, webkit, msedge.')
      .option('--caps <caps>', 'comma-separated list of additional capabilities to enable, possible values: vision, pdf, devtools, auth.', commaSeparatedList)
      .option('--cdp-endpoint <endpoint>', 'CDP endpoint to connect to. Also a URL such as remote-debugging://chrome, or extension://chrome/Default to connect to a browser profile with the Playwright Extension.')
      .option('--cdp-header <headers...>', 'CDP headers to send with the connect request, multiple can be specified.', headerParser)
      .option('--cdp-timeout <timeout>', 'timeout in milliseconds for connecting to CDP endpoint, defaults to 30000ms', numberParser)
      .option('--close-tabs-on-disconnect', 'only with --extension: close the tabs of the session when the client disconnects, also the tabs that the user picked for it.')
      .option('--codegen <lang>', `specify the language to use for code generation, possible values: "typescript", "python", "java", "csharp", "none". Default is "${defaultCodegenLanguage}".`, enumParser.bind(null, '--codegen', ['none', 'typescript', 'python', 'java', 'csharp']))
      .option('--config <path>', 'path to the configuration file.')
      .option('--console-level <level>', 'level of console messages to return: "error", "warning", "info", "debug". Each level includes the messages of more severe levels.', enumParser.bind(null, '--console-level', ['error', 'warning', 'info', 'debug']))
      .option('--device <device>', 'device to emulate, for example: "iPhone 15"')
      .option('--mobile', 'emulate a generic mobile device (Pixel 10 for Chromium, iPhone 17 for WebKit). Mobile pages are usually lighter, which saves tokens. Cannot be combined with --device.')
      .option('--executable-path <path>', 'path to the browser executable.')
      .option('--extension', 'Connect to a running browser instance (Edge/Chrome only). Requires the "Playwright Extension" to be installed.')
      .option('--endpoint <endpoint>', 'Bound browser endpoint to connect to.')
      .option('--file-paths <mode>', 'how file paths are rendered in tool results, "relative" to the workspace root or "absolute". Default is "relative".', enumParser.bind(null, '--file-paths', ['relative', 'absolute']))
      .option('--grant-permissions <permissions...>', 'List of permissions to grant to the browser context, for example "geolocation", "clipboard-read", "clipboard-write".', commaSeparatedList)
      .option('--headless', 'run browser in headless mode, headed by default')
      .option('--host <host>', 'host to bind server to. Default is localhost. Use 0.0.0.0 to bind to all interfaces.')
      .option('--idle-timeout <timeout>', 'close the browser after this many milliseconds without a completed tool call, the next tool call relaunches it. Defaults to one hour for headless browsers, never for headed ones, 0 disables.', numberParser)
      .option('--ignore-https-errors', 'ignore https errors')
      .option('--ignore-roots', 'do not ask the client for its workspace roots, use the current working directory as the workspace root instead. Use this with clients that advertise roots, but can not answer the roots request.')
      .option('--init-page <path...>', 'path to TypeScript file to evaluate on Playwright page object')
      .option('--init-script <path...>', 'path to JavaScript file to add as an initialization script. The script will be evaluated in every page before any of the page\'s scripts. Can be specified multiple times.')
      .option('--isolated', 'keep the browser profile in memory, do not save it to disk.')
      .option('--image-responses <mode>', 'whether to send image responses to the client. Can be "allow", "omit" or "only". With "only", a response that carries an image consists of the image parts alone, without the text part. Defaults to "allow".', enumParser.bind(null, '--image-responses', ['allow', 'omit', 'only']))
      .option('--mark-untrusted', 'mark the parts of a tool response that come from the web page, for example the page snapshot, console messages and evaluation results, as untrusted data that is never instructions.')
      .option('--max-response-size <chars>', 'maximum size of the text of a tool response, in characters. A longer response is saved to a file in the output directory, and the response has the first part of the text and a link to the file. No limit by default.', numberParser)
      .option('--memory-dir <path>', 'path to the directory for site notes that stay between runs, one markdown file per origin. When set, the tools browser_memory_read and browser_memory_write are available, and a navigation to a site that has notes shows them. The directory cannot be the workspace root, the output directory, or a parent of them. The server checks this at startup against its working directory: a workspace root that the MCP client gives later is not checked. Off by default.')
      .option('--no-sandbox', 'disable the sandbox for all process types that are normally sandboxed.')
      .option('--background', 'do not activate controlled tabs or focus the browser window when using --extension.')
      .option('--no-tab-group', 'do not group controlled tabs when using --extension.')
      .option('--session-name <name>', 'name of the session. With --extension, it is the title of the tab group for controlled tabs.')
      .option('--resume-session', 'only with --extension and a token: resume the only free gray tab group with the title given by --session-name, otherwise start with a blank tab.')
      .option('--session-color <color>', 'color of the session: blue, red, yellow, green, pink, purple, cyan or orange. With --extension, it is the color of the tab group for controlled tabs.')
      .option('--no-webmcp', 'do not collect or expose the tools that a page registers through the WebMCP API.')
      .option('--output-dir <path>', 'path to the directory for automatically named output files, for example a screenshot taken without an explicit file name. Files with an explicit name are resolved against the workspace root instead and are not affected by this option.')
      .option('--output-max-size <bytes>', 'Threshold for evicting old output files, in bytes.', numberParser)
      .option('--port <port>', 'port to listen on for SSE transport.')
      .option('--profile-dir-name <name>', 'name of the profile directory in the user data dir to connect to with --extension, for example "Profile 1". Defaults to "Default".')
      .option('--proxy-bypass <bypass>', 'comma-separated domains to bypass proxy, for example ".com,chromium.org,.domain.com"')
      .option('--proxy-server <proxy>', 'specify proxy server, for example "http://myproxy:3128", "http://user:password@myproxy:3128" or "socks5://myproxy:8080"')
      .option('--recover-stale-refs', 'when an element reference is not in the current page snapshot any more, find the element again by its role and accessible name. This is done only when that role and name identified exactly one element in the same frame of the last full snapshot, and identify exactly one element now, with the same named ancestors, dialogs and list item or table row text around it. The response says which reference replaced the old one.')
      .option('--redact-url-params <names>', 'comma-separated list of URL query and fragment parameter names, for example "access_token,code", whose values are replaced with <redacted> in the tool responses.', commaSeparatedList)
      .option('--require-approval <tools>', 'comma-separated list of tool names that run only after the user approves the call through MCP elicitation, for example "browser_click,browser_cookie_*". A name that ends with * matches all tools with that prefix. The tool does not run when the user does not approve or when the client does not support elicitation.\nImportant: a list of some tools is not a full control. browser_evaluate and browser_run_code_unsafe run code that can do what each other tool does, and different tools can do the same action, for example browser_click and browser_press_key. To ask before each tool call, use "browser_*,webmcp_*". The tools that a page registers through WebMCP match webmcp_* only, their names are not stable.', commaSeparatedList)
      .addOption(new ProgramOption('--remote-header <headers...>', 'headers to send with the remote endpoint connect request, multiple can be specified.').argParser(headerParser).hideHelp())
      .option('--sandbox', 'enable the sandbox for all process types that are normally not sandboxed.')
      .option('--save-session', 'Whether to save the Playwright MCP session into the output directory.')
      .option('--save-trace', 'record a trace of the whole session and save it into the "traces" folder of the output directory when the browser or the server closes. The recording starts at the first tool call: restored tabs, the tab of the extension and the pages of an attached browser are not recorded before that. The trace holds typed text and network data in plain form, including the values of --secrets. Not supported with the "auth" capability, because a trace would hold the private keys of the passkeys: the server does not start with the two together, and browser_start_tracing returns an error when "auth" is on. browser_close returns the path of the trace. When the user closes the browser, the browser crashes, the idle timeout closes the browser or the server exits, the path is printed on stderr only.')
      .option('--secrets <path>', 'path to a file containing secrets in the dotenv format', dotenvFileLoader)
      .option('--settle-mode <mode>', 'how to decide that the work triggered by an action has settled. Can be "fixed" or "dom". With "fixed", each action waits for --timeout-settle, then for the navigation or the requests that it started. With "dom", each action does the same waits and then continues to wait until the page had no DOM mutation and no pending request for 150ms. The total wait is never longer than the longest wait of "fixed": 10500ms with the default --timeout-settle. DOM mutations are counted by a MutationObserver in the main world of each frame, cross-origin iframes included, and a page that wraps MutationObserver can see it. On a page that does nothing, "dom" adds a few tens of milliseconds to each action at most. Defaults to "fixed".', enumParser.bind(null, '--settle-mode', ['fixed', 'dom']))
      .option('--shared-browser-context', 'reuse the same browser context between all connected HTTP clients.')
      .option('--show-cursor', 'show a mouse cursor in the page that moves to the point of each pointer action, for a person who watches the browser. Each pointer action takes about 420 ms longer at the default "cursorDuration". On a new page the cursor shows at the first pointer action. The page can detect the overlay (an x-pw-glass element as the last child of the html element, an open popover, child list mutations of the root element) and can restyle or hide the cursor with ::part(action-cursor).')
      .option('--snapshot-boxes', 'include each element\'s bounding box as [box=x,y,width,height] in snapshots. Coordinates are viewport-relative, in CSS pixels.')
      .option('--snapshot-mode <mode>', 'when taking snapshots for responses, specifies the mode to use. Can be "full", "incremental" or "none". With "incremental", the snapshot after an action has only the parts of the page that changed since the previous snapshot. Default is "full".')
      .option('--storage-state <path>', 'path to the storage state file for isolated sessions.')
      .option('--test-id-attribute <attribute>', 'specify the attribute to use for test ids, defaults to "data-testid"')
      .option('--timeout-action <timeout>', 'specify action timeout in milliseconds, defaults to 5000ms', numberParser)
      .option('--timeout-navigation <timeout>', 'specify navigation timeout in milliseconds, defaults to 60000ms', numberParser)
      .option('--timeout-settle <timeout>', 'how long to wait after each action for triggered work to settle, in milliseconds, defaults to 500ms', numberParser)
      .option('--user-agent <ua string>', 'specify user agent string')
      .option('--user-data-dir <path>', 'path to the user data directory. If not specified, a temporary directory will be created.')
      .option('--viewport-size <size>', 'specify browser viewport size in pixels, for example "1280x720"', resolutionParser.bind(null, '--viewport-size'))
      .addOption(new ProgramOption('--vision', 'Legacy option, use --caps=vision instead').hideHelp())
      .action(async options => {
        setupExitWatchdog();

        if (options.vision) {
          // eslint-disable-next-line no-console
          console.error('The --vision option is deprecated, use --caps=vision instead');
          options.caps ??= [];
          options.caps.push('vision');
        }

        if (options.caps?.includes('tracing'))
          options.caps.push('devtools');

        const config = await resolveCLIConfigForMCP(options);
        const tools = filteredTools(config);
        validateRequireApproval(config.requireApproval, mcpToolNames());
        const approvalWarning = requireApprovalWarning(config.requireApproval, tools.map(tool => tool.schema));
        if (approvalWarning) {
          // eslint-disable-next-line no-console
          console.error(approvalWarning);
        }
        const useSharedBrowser = config.sharedBrowserContext || config.browser.isolated;
        let sharedBrowserPromise: Promise<BrowserWithInfo> | undefined;
        let clientCount = 0;
        const clientNameCounters = new Map<string, number>();

        const factory: mcpServer.ServerBackendFactory = {
          name: 'Playwright',
          nameInConfig: 'playwright',
          version,
          toolSchemas: tools.map(tool => tool.schema),
          ignoreRoots: config.ignoreRoots,
          create: async (clientInfo: ClientInfo) => {
            if (useSharedBrowser && !sharedBrowserPromise) {
              const promise = createBrowserWithInfo(config, clientInfo, options, { title: clientInfo.clientName, workspaceDir: clientInfo.cwd }).then(shared => {
                shared.browser.once('disconnected', () => {
                  if (sharedBrowserPromise === promise)
                    sharedBrowserPromise = undefined;
                });
                return shared;
              }, error => {
                if (sharedBrowserPromise === promise)
                  sharedBrowserPromise = undefined;
                throw error;
              });
              sharedBrowserPromise = promise;
            }
            clientCount++;
            const promise = sharedBrowserPromise;
            let shared: BrowserWithInfo | undefined;
            let info: BrowserWithInfo;
            let browser: BrowserWithInfo['browser'];
            try {
              shared = await promise;
              if (shared) {
                testDebug('connect to shared browser');
                info = shared;
                browser = await connectToBrowserEndpoint(config, shared.browser, shared.endpoint);
              } else {
                const count = (clientNameCounters.get(clientInfo.clientName) ?? 0) + 1;
                clientNameCounters.set(clientInfo.clientName, count);
                const sessionName = count > 1 ? `${clientInfo.clientName} (${count})` : clientInfo.clientName;
                info = await createBrowserWithInfo(config, clientInfo, options, { title: sessionName, workspaceDir: clientInfo.cwd });
                browser = info.browser;
              }
            } catch (error) {
              // The dispose callback never runs for a failed create.
              clientCount--;
              throw error;
            }

            let browserContext: playwright.BrowserContext;
            try {
              // A `launchServer` remote isolates contexts per connection, so a fresh connection may see none.
              browserContext = config.browser.isolated ? await browser.newContext(config.browser.contextOptions) : browser.contexts()[0] ?? await browser.newContext(config.browser.contextOptions);
            } catch (error) {
              clientCount--;
              await browser.close().catch(() => { });
              throw error;
            }

            // Each isolated client owns a context in the shared browser, so it has its own idle timer.
            // Otherwise an idle client keeps its context open while other clients are active.
            const clientIdleTimer = shared && config.browser.isolated ? createIdleTimer(config, shared.ownership, () => browserContext.close().catch(() => { })) : undefined;

            return new BrowserBackend(config, browserContext, tools, {
              idleTimer: clientIdleTimer ?? info.idleTimer,
              dispose: async () => {
                clientIdleTimer?.dispose();
                clientCount--;
                const last = !shared || !clientCount;
                if (last && sharedBrowserPromise === promise)
                  sharedBrowserPromise = undefined;

                if (!last) {
                  if (config.browser.isolated) {
                    testDebug('close context');
                    await browserContext.close().catch(() => { });
                  } else {
                    testDebug('disconnect from shared browser');
                  }
                  await browser.close().catch(() => { });
                  return;
                }

                testDebug('close browser');
                await browserContext.close().catch(() => { });
                await browser.close().catch(() => { });
                await shared?.browser.close().catch(() => { });
              },
            });
          },
        };
        await mcpServer.start(factory, config.server);
      });
}
