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

import type * as playwright from '../../..';

export type ToolCapability =
  'config' |
  'core' |
  'core-navigation' |
  'core-tabs' |
  'core-input' |
  'core-install' |
  'network' |
  'pdf' |
  'storage' |
  'testing' |
  'vision' |
  'devtools' |
  'auth';

export type Config = {
  /**
   * The browser to use.
   */
  browser?: {
    /**
     * The type of browser to use.
     */
    browserName?: 'chromium' | 'firefox' | 'webkit';

    /**
     * Keep the browser profile in memory, do not save it to disk.
     */
    isolated?: boolean;

    /**
     * Path to a user data directory for browser profile persistence.
     * Temporary directory is created by default.
     * Relative paths are resolved against the config file's directory.
     */
    userDataDir?: string;

    /**
     * Launch options passed to
     * @see https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context
     *
     * This is useful for settings options like `channel`, `headless`, `executablePath`, etc.
     * Relative paths are resolved against the config file's directory.
     */
    launchOptions?: playwright.LaunchOptions;

    /**
     * Context options for the browser context.
     *
     * This is useful for settings options like `viewport`.
     * Relative paths are resolved against the config file's directory.
     */
    contextOptions?: playwright.BrowserContextOptions;

    /**
     * Chrome DevTools Protocol endpoint to connect to an existing browser instance in case of Chromium family browsers.
     */
    cdpEndpoint?: string;

    /**
     * CDP headers to send with the connect request.
     */
    cdpHeaders?: Record<string, string>;

    /**
     * Timeout in milliseconds for connecting to CDP endpoint. Defaults to 30000 (30 seconds). Pass 0 to disable timeout.
     */
    cdpTimeout?: number;

    /**
     * Remote endpoint to connect to an existing Playwright server. May be a
     * WebSocket URL string, or a [ConnectOptions] object that mirrors the
     * `connectOptions` shape used by the test runner. When passed as an object,
     * `exposeNetwork`, `headers`, `slowMo`, and `timeout` are forwarded to the
     * underlying connect call.
     */
    remoteEndpoint?: string | playwright.ConnectOptions & { endpoint: string };

    /**
     * Paths to TypeScript files to add as initialization scripts for Playwright page.
     * Relative paths are resolved against the config file's directory.
     */
    initPage?: string[];

    /**
     * Paths to JavaScript files to add as initialization scripts.
     * The scripts will be evaluated in every page before any of the page's scripts.
     * Relative paths are resolved against the config file's directory.
     */
    initScript?: string[];
  },

  /**
   * Connect to a running browser instance (Edge/Chrome only). If specified, `browser`
   * config is ignored.
   * Requires the "Playwright Extension" to be installed.
   */
  extension?: boolean;

  /**
   * Group controlled tabs when using the extension. Defaults to true.
   */
  tabGroup?: boolean;

  /**
   * Name of the session. With the extension, it is the title of the tab group for controlled tabs,
   * which defaults to "Playwright · <client name>".
   */
  sessionName?: string;

  /**
   * Only with the extension and a token: resume the only free gray tab group whose title
   * matches the explicit session name. Otherwise, start with a blank tab. Defaults to false.
   */
  resumeSession?: boolean;

  /**
   * Color of the session: blue, red, yellow, green, pink, purple, cyan or orange. With the extension,
   * it is the color of the tab group for controlled tabs, which defaults to the first color that no other client uses.
   */
  sessionColor?: string;

  /**
   * Do not activate controlled tabs or focus the browser window when using the extension.
   * Defaults to false.
   */
  background?: boolean;

  /**
   * Only with the extension: close the tabs of the session when the client disconnects.
   * This includes the tabs that the user picked for the session. Defaults to false.
   */
  closeTabsOnDisconnect?: boolean;

  server?: {
    /**
     * The port to listen on for SSE or MCP transport.
     */
    port?: number;

    /**
     * The host to bind the server to. Default is localhost. Use 0.0.0.0 to bind to all interfaces.
     */
    host?: string;

    /**
     * The hosts this server is allowed to serve from. Defaults to localhost, loopback IPs and the host passed via --host; other hosts must be listed explicitly.
     * This is not for CORS, but rather for the DNS rebinding protection.
     */
    allowedHosts?: string[];
  },

  /**
   * List of enabled tool capabilities. Possible values:
   *   - 'core': Core browser automation features.
   *   - 'pdf': PDF generation and manipulation.
   *   - 'vision': Coordinate-based interactions.
   *   - 'devtools': Developer tools features.
   *   - 'auth': Login tools: one-time passwords (TOTP) and passkeys of a virtual WebAuthn authenticator.
   */
  capabilities?: ToolCapability[];

  /**
   * Whether to save the Playwright session into the output directory.
   */
  saveSession?: boolean;

  /**
   * Whether to record a trace of the whole session and save it into the `traces` folder of the
   * output directory when the browser or the server closes. With this option, `browser_start_tracing`
   * and `browser_stop_tracing` return an error.
   *
   * The recording starts at the first tool call. Work of the browser before that is not in the trace:
   * restored tabs, the tab of the extension, the pages of a browser that is attached over CDP.
   *
   * The trace holds typed text and network data in plain form. This includes the values of `secrets`,
   * which the tool responses hide. Keep the trace as safe as the secrets.
   *
   * Not supported with the `auth` capability: a trace would hold the private keys of the passkeys
   * in plain form. The server does not start with `saveTrace` and `auth` together. For the same
   * reason `browser_start_tracing` returns an error when the `auth` capability is on.
   *
   * `browser_close` returns the path of the trace. When the user closes the browser, the browser
   * crashes, the idle timeout closes the browser or the server exits, the path is printed on stderr
   * only, as `Trace saved: <path>`. A browser that starts again records a new trace file.
   *
   * `outputMaxSize` does not delete the files of the session trace.
   */
  saveTrace?: boolean;

  /**
   * Whether to show a mouse cursor in the page for a person who watches the browser. The cursor moves to
   * the point of each pointer action before the action starts. Screenshots of `browser_take_screenshot`
   * do not have the cursor.
   *
   * Each pointer action takes about 420 ms longer at the default `cursorDuration`. Keyboard tools and
   * tools that do not use the pointer do not wait.
   *
   * On a new page, the cursor shows at the first pointer action there, without a move from a start point.
   *
   * The page can detect the overlay: it is an `x-pw-glass` element that is the last child of the `html`
   * element, it is an open popover, and it causes child list mutations of the root element. The page
   * can also restyle or hide the cursor with `x-pw-glass::part(action-cursor)`. The option does not
   * hide the automation.
   */
  showCursor?: boolean;

  /**
   * Time in milliseconds that the cursor of `showCursor` takes to move to the next action point,
   * between 80 and 400. Defaults to 250. Each pointer action starts after 1.67 times this time.
   * A value that is not a number is an error.
   */
  cursorDuration?: number;

  /**
   * Whether to collect and expose the tools that a page registers through the
   * experimental WebMCP API. Enabled by default.
   */
  webmcp?: boolean;

  /**
   * Reuse the same browser context between all connected HTTP clients.
   */
  sharedBrowserContext?: boolean;

  /**
   * Secrets are used to replace matching plain text in the tool responses to prevent the LLM
   * from accidentally getting sensitive data. It is a convenience and not a security feature,
   * make sure to always examine information coming in and from the tool on the client.
   */
  secrets?: Record<string, string>;

  /**
   * Names of URL query and fragment parameters, for example `access_token` or `code`, whose values
   * are replaced with `<redacted>` in the tool responses. Use it for session and grant values that
   * are minted at runtime and cannot be listed in `secrets`. Like `secrets`, it is a convenience
   * and not a security feature.
   */
  redactUrlParams?: string[];

  /**
   * Names of the tools that run only after the user approves the call, for example `browser_click`.
   * A name that ends with `*` matches all tools with that prefix, for example `browser_cookie_*`.
   * The server asks through MCP elicitation. The request shows the tool name, the tab, the page URL and
   * the role and name of each target element as the page has them, and then the arguments of the model.
   * The tool does not run when the user does not approve, when there is no answer, when the page
   * changes while the request is open, or when the client does not support elicitation.
   *
   * A list of some tools is not a full control. `browser_evaluate` and `browser_run_code_unsafe` run
   * code that can do what each other tool does, and different tools can do the same action, for example
   * `browser_click` and `browser_press_key`. To ask before each tool call, use `['browser_*', 'webmcp_*']`.
   * `browser_ask_human` never asks for approval. The tools that a page registers through WebMCP
   * match `webmcp_*` only, because their names are not stable.
   */
  requireApproval?: string[];

  /**
   * The directory for automatically named output files, for example a screenshot taken without an
   * explicit file name. Files with an explicit name are resolved against the workspace root instead
   * and are not affected by this option.
   * Relative paths are resolved against the config file's directory.
   */
  outputDir?: string;

  /**
   * The directory for site notes that stay between runs, one markdown file per origin.
   * When set, the tools browser_memory_read and browser_memory_write are available, and
   * a navigation to a site that has notes shows them. The feature is off when not set.
   *
   * The file parameters of the other tools refuse each path in this directory. Thus the directory
   * cannot be the workspace root, the output directory, or a parent of them: the server does not
   * start with such a value. Known limit: the check at startup uses the working directory of the
   * server as the workspace root. A workspace root that the MCP client gives later is not checked.
   * Relative paths are resolved against the config file's directory.
   */
  memoryDir?: string;

  /**
   * Threshold for evicting old output files, in bytes.
   */
  outputMaxSize?: number;

  /**
   * Maximum size of the text of a tool response, in characters. A longer response is saved to a file
   * in the output directory, and the response has the first part of the text and a link to the file.
   * Images are not affected. There is no limit by default.
   */
  maxResponseSize?: number;

  /**
   * Whether to mark the parts of a tool response that come from the web page, for example the page
   * snapshot, console messages and evaluation results, as untrusted data that is never instructions.
   * Like `secrets`, it is a convenience and not a security feature.
   */
  markUntrusted?: boolean;

  console?: {
    /**
     * The level of console messages to return. Each level includes the messages of more severe levels. Defaults to "info".
     */
    level?: 'error' | 'warning' | 'info' | 'debug';
  },

  network?: {
    /**
     * List of origins to allow the browser to request. Default is to allow all. Origins matching both `allowedOrigins` and `blockedOrigins` will be blocked.
     *
     * Supported formats:
     * - Full origin: `https://example.com:8080` - matches only that origin
     * - Wildcard port: `http://localhost:*` - matches any port on localhost with http protocol
     */
    allowedOrigins?: string[];

    /**
     * List of origins to block the browser to request. Origins matching both `allowedOrigins` and `blockedOrigins` will be blocked.
     *
     * Supported formats:
     * - Full origin: `https://example.com:8080` - matches only that origin
     * - Wildcard port: `http://localhost:*` - matches any port on localhost with http protocol
     */
    blockedOrigins?: string[];
  };

  /**
   * Specify the attribute to use for test ids, defaults to "data-testid".
   */
  testIdAttribute?: string;

  timeouts?: {
    /*
     * Configures default action timeout: https://playwright.dev/docs/api/class-page#page-set-default-timeout. Defaults to 5000ms.
     */
    action?: number;

    /*
     * Configures default navigation timeout: https://playwright.dev/docs/api/class-page#page-set-default-navigation-timeout. Defaults to 60000ms.
     */
    navigation?: number;

    /**
     * Configures default expect timeout: https://playwright.dev/docs/test-timeouts#expect-timeout. Defaults to 5000ms.
     */
    expect?: number;

    /**
     * How long to wait after each action for triggered work (navigations, requests) to settle before responding. Defaults to 500ms.
     */
    settle?: number;

    /**
     * Close the browser after this many milliseconds without a tool call, and relaunch it on the next one.
     * Defaults to one hour for headless browsers Playwright launched, and to no timeout for headed or attached ones. Pass 0 to disable.
     * The CLI shuts the whole session down instead of relaunching.
     */
    idle?: number;
  };

  /**
   * How to decide that the work triggered by an action has settled. Can be "fixed" or "dom". Defaults to "fixed".
   * With "fixed", each action waits for `timeouts.settle`. Then, if the action started a navigation, it waits for the `load` event
   * of the page, for 10000ms at most. If not, it waits for the requests that the action started, for 5000ms at most, and only when
   * there were such requests, it waits for `timeouts.settle` again.
   * With "dom", each action does the waits of "fixed" first, so it never waits less than with "fixed". Then it continues to wait
   * until the page had no DOM mutation and no pending request for 150ms, or for `timeouts.settle` if that is shorter. This covers
   * work that starts late or takes long. The total wait is never longer than the longest wait of "fixed": with the default
   * `timeouts.settle`, 6000ms when there is no navigation and 10500ms when there is one.
   * DOM mutations are counted by a `MutationObserver` in the main world of each frame, cross-origin iframes included. A page that
   * wraps `MutationObserver` can see this observer. Closed shadow roots are not observed. The counters are read from outside the page,
   * so the timers and the clocks of the page are not used.
   * On a page that does nothing, "dom" adds one script evaluation in each frame before the action and one every 50ms during the wait.
   * This is a few tens of milliseconds for each action at most.
   */
  settleMode?: 'fixed' | 'dom';

  /**
   * Recover an element reference that is not in the current page snapshot any more, for example because the page rendered the element again.
   * The element is found again by the role and the accessible name that the reference had in the last full page snapshot of a response.
   * This is done only when that role and name identified exactly one element in the frame in that snapshot, identify exactly one
   * element in the same frame now, the two elements have the same named ancestors, the same dialogs around them and the same text
   * in their list item or table row, and the page URL is the same. The response says which reference replaced the old one, and asks to check that this is the intended element.
   * Elements without an accessible name, and elements with a role that cannot have a name, such as "generic", are never recovered.
   */
  recoverStaleRefs?: boolean;

  /**
   * Whether to send image responses to the client. Can be "allow", "omit", or "only". Defaults to "allow".
   * With "only", a response that carries an image consists of the image parts alone, without the text part.
   */
  imageResponses?: 'allow' | 'omit' | 'only';

  /**
   * How file paths are rendered in tool results. Can be "relative" to the workspace root or "absolute". Defaults to "relative".
   */
  filePaths?: 'relative' | 'absolute';

  snapshot?: {
    /**
     * When taking snapshots for responses, specifies the mode to use. Defaults to "full".
     * With "incremental", the snapshot after an action has only the parts of the page that changed
     * since the previous snapshot of the same tab. The first snapshot of a tab, the first snapshot
     * after a navigation and the snapshot of the browser_snapshot tool are full.
     */
    mode?: 'full' | 'incremental' | 'none';

    /**
     * Whether to include each element's bounding box as [box=x,y,width,height] in snapshots.
     * Coordinates are viewport-relative, in CSS pixels (Element.getBoundingClientRect).
     */
    boxes?: boolean;
  };

  /**
   * allowUnrestrictedFileAccess acts as a guardrail to prevent the LLM from accidentally
   * wandering outside its intended workspace. It is a convenience defense to catch unintended
   * file access, not a secure boundary; a deliberate attempt to reach other directories can be
   * easily worked around, so always rely on client-level permissions for true security.
   */
  allowUnrestrictedFileAccess?: boolean;

  /**
   * Do not ask the client for its workspace roots, use the current working directory
   * as the workspace root instead. Use this with clients that advertise roots, but
   * can not answer the roots request.
   */
  ignoreRoots?: boolean;

  /**
   * Specify the language to use for code generation.
   */
  codegen?: 'typescript' | 'python' | 'java' | 'csharp' | 'none';
};
