# How to run the Playspan MCP server

This fork is not on npm.
You run the server from a checkout.
This guide uses `/opt/playspan` as the checkout path.
Use your own path if you prefer.

## 1. Build and install

Prerequisite: Node.js 20 or later (`engines` in `package.json`).

```bash
git clone https://github.com/AGSQ11/playspan /opt/playspan
cd /opt/playspan
npm ci
npm run build
```

`npm run build` also builds the browser extension into `packages/extension/dist`.

Start the server from the checkout:

```bash
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --help
```

The same server is also in the main CLI:

```bash
node /opt/playspan/packages/playwright-core/cli.js mcp --help
```

Without `--port`, the server speaks MCP on stdin and stdout.
An MCP client starts this command itself.
Do not start it by hand for a client.

Install browsers:

```bash
cd /opt/playspan
node packages/playwright/cli.js install chromium firefox
```

To get the system libraries that the browsers need on Debian or Ubuntu, use one of these.
Both ask for sudo (both are in `--help`; I did not run them here):

```bash
cd /opt/playspan
sudo node packages/playwright/cli.js install-deps chromium firefox
node packages/playwright/cli.js install --with-deps chromium firefox
```

On Linux, browsers go to `~/.cache/ms-playwright` (or `$XDG_CACHE_HOME/ms-playwright`).
Set `PLAYWRIGHT_BROWSERS_PATH` to use another path.
For Google Chrome or Microsoft Edge, install the system browser with your package manager.
`node packages/playwright/cli.js install chrome` and `install msedge` also exist.
I ran these two only with `--dry-run`.

The server starts the browser at the first tool call, not at start.
A missing browser shows as an error in the first tool call.

## 2. Use with Chrome, Edge and Firefox

### Browser flags

| Browser | Flag | Install |
|---------|------|---------|
| Google Chrome (system) | `--browser chrome` | system package |
| Microsoft Edge (system) | `--browser msedge` | system package |
| Chrome for Testing (from Playwright) | `--browser chromium` | `install chromium` |
| Firefox (from Playwright) | `--browser firefox` | `install firefox` |
| WebKit (from Playwright) | `--browser webkit` | `install webkit` |

`--browser chrome` is the default. It needs Google Chrome installed on the system.
`--browser chromium` uses the browser that Playwright installed.
The help text lists `chrome`, `firefox`, `webkit` and `msedge`.
The code also accepts `chromium`, `chrome-beta`, `chrome-dev`, `chrome-canary`, the same four for `msedge`, and `moz-firefox`, `moz-firefox-beta`, `moz-firefox-nightly` (system Firefox).
I ran `chrome`, `chromium` and `firefox`.
I ran `msedge` only on a host without Edge: it gives a clear "not found" error.
An unknown value gives no error. The server uses Chrome instead (I ran `--browser foo`: the user agent was Chrome).

```bash
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --browser chrome
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --browser msedge
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --browser firefox
```

Limits for Firefox:
- `--mobile` is refused with Firefox.
- `--cdp-endpoint` is for Chromium browsers only.

### Browser extension

The extension lets the server control your own browser profile, with its logins.
It is a Chromium extension.
It works with Chrome and Edge.
It does not work with Firefox.

Build and load it:

```bash
cd /opt/playspan
npm run build
ls packages/extension/dist/manifest.json
```

1. Open `chrome://extensions` (Edge: `edge://extensions`).
2. Turn on Developer mode.
3. Click Load unpacked.
4. Select `/opt/playspan/packages/extension/dist`.

I did not click through these browser pages here.
The test suite loads the same `dist` folder with `--load-extension`.
I ran `tests/extension/save-trace.spec.ts` that way and it passed.
The manifest has a fixed `key`, so the unpacked build has the same extension ID as the Chrome Web Store build.
The server checks for that ID in the profile.

Connect the server to the extension with `--extension`:

```bash
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --extension
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --extension --browser msedge
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --extension --profile-dir-name "Profile 2"
```

The same with a URL:

```bash
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --cdp-endpoint "extension://msedge/Profile 2"
```

At the first tool call, the browser opens a connect page.
You approve the connection and pick the tabs.
To skip this page, copy the token from the extension icon page and set `PLAYWRIGHT_MCP_EXTENSION_TOKEN`.
See `packages/extension/README.md` for tab groups, tokens and profiles.

I ran `--extension` for Chrome and Edge on this host.
Neither browser has the extension here.
Both gave the expected error: `Playwright Extension not found in ".../Default"`.
I did not run a full connection to Edge.

For Firefox, use `--browser firefox`.
This starts the Firefox that Playwright installed.
To use a Firefox that is on the system, use `--browser moz-firefox`.
On Linux, `moz-firefox` looks only at `/snap/bin/firefox`. `moz-firefox-beta` looks at `/opt/firefox-beta/firefox`. `moz-firefox-nightly` looks at `/opt/firefox-nightly/firefox`.
Another path, for example a Debian `firefox-esr`, needs `--executable-path`.
I ran `--browser moz-firefox`: without Firefox at `/snap/bin/firefox` it fails with `Cannot find Firefox installation`.
With `--executable-path` set to a Firefox binary it started.
I did not check which profile a system Firefox uses.
Do not use `--extension` with `--browser firefox`:
- `--extension --browser firefox` does not fail. It looks for Chrome instead (I ran it).
- `--cdp-endpoint extension://firefox` fails with `Unknown browser channel "firefox"`.

## 3. Use as an MCP server for AI clients

### Stdio (the client starts the server)

Generic block:

```json
{
  "mcpServers": {
    "playspan": {
      "command": "node",
      "args": [
        "/opt/playspan/packages/playwright-core/lib/entry/mcp.js",
        "--browser", "chrome"
      ]
    }
  }
}
```

Put each flag and each value in its own string in `args`.

Claude Code:

```bash
claude mcp add playspan -- node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --browser chrome
```

I ran this and `claude mcp list` showed the server as connected.
Add `--scope project` to write `.mcp.json` in the project, or `--scope user` for all projects.

Claude Desktop: put the generic block in `claude_desktop_config.json`, then restart the app.
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%AppData%\Claude\claude_desktop_config.json`

Cursor: put the generic block in `.cursor/mcp.json` (one project) or `~/.cursor/mcp.json` (all projects).

I checked the Claude Desktop and Cursor forms in the MCP and Cursor documentation.
I did not run those two clients.
I left VS Code out. It uses a `servers` key in `.vscode/mcp.json`, not `mcpServers`, and I could not confirm the current form.

### HTTP (you start the server)

```bash
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --port 8931 --headless --browser chrome
```

The server prints the client block:

```json
{
  "mcpServers": {
    "playwright": {
      "url": "http://localhost:8931/mcp"
    }
  }
}
```

For Claude Code:

```bash
claude mcp add --transport http playspan http://localhost:8931/mcp
```

The old SSE endpoint is `/sse` on the same port.
The HTTP server has no login.
It binds to `localhost` by default.
`--host 0.0.0.0` opens it to your network.
`--allowed-hosts` sets which `Host` headers it accepts.
Use `--shared-browser-context` when several HTTP clients must share one browser.

## 4. New options

"Config key" is the key in the file you pass with `--config`.
"Env var" is the environment variable.
Flags win over env vars. Env vars win over the config file.

| Flag | Config key | Env var | What it does | Caution |
|------|------------|---------|--------------|---------|
| `--snapshot-mode=incremental` | `snapshot.mode` | none | After an action, the snapshot has only the parts that changed. First snapshot of a tab, first after a navigation, and `browser_snapshot` stay full. | A change larger than 10000 characters, or more than half of the full snapshot, gives the full snapshot in a file (read in code, not run). |
| `--max-response-size <chars>` | `maxResponseSize` | `PLAYWRIGHT_MCP_MAX_RESPONSE_SIZE` | A longer text response goes to a file in the output directory. The response has the first part and a link. Images are not cut. | The agent must read the file to see the rest. |
| `--mark-untrusted` | `markUntrusted` | `PLAYWRIGHT_MCP_MARK_UNTRUSTED` | Wraps text from the page (snapshot, console, evaluate results) in a notice: data, not instructions. | Not a security boundary. |
| `--settle-mode=dom` | `settleMode` | `PLAYWRIGHT_MCP_SETTLE_MODE` | After the normal wait, waits until the page has no DOM change and no pending request for 150 ms. Never waits longer than `fixed` mode (10500 ms with default settings). | The page can see the `MutationObserver`. Closed shadow roots are not watched. |
| `--recover-stale-refs` | `recoverStaleRefs` | `PLAYWRIGHT_MCP_RECOVER_STALE_REFS` | If a ref is gone, finds the element again by role and accessible name. Only if the match is unique before and after. The response names the new ref. | An element with no name is never recovered. Check the named replacement. |
| `--memory-dir <path>` | `memoryDir` | `PLAYWRIGHT_MCP_MEMORY_DIR` | Adds `browser_memory_read` and `browser_memory_write`. One markdown file per origin, 16384 bytes at most. Notes show on navigation to the site. | Notes can hold text from a page. A write is only for the origin of the current page. |
| `--require-approval <tools>` | `requireApproval` | `PLAYWRIGHT_MCP_REQUIRE_APPROVAL` | Listed tools run only after a person approves through MCP elicitation. `*` at the end matches a prefix. | Needs a client with elicitation. Without it, the tool does not run. |
| none (tool `browser_ask_human`) | none | `PLAYWRIGHT_MCP_ELICITATION_TIMEOUT_MS` | The agent asks a person a question. Always on. It never needs approval. The wait is 300000 ms by default. | Needs a client with elicitation. Do not ask for passwords with it. |
| none (CAPTCHA note) | none | none | The server detects reCAPTCHA, hCaptcha, Cloudflare Turnstile, Arkose Labs and GeeTest. It tells the agent to hand the task to a person. | The server never solves a CAPTCHA. |
| `--caps=auth` | `capabilities` | `PLAYWRIGHT_MCP_CAPS` | Adds `browser_totp_fill` and `browser_credentials_install`, `_create`, `_get`, `_export`, `_delete`. | TOTP seeds come from `--secrets`. `browser_credentials_export` writes private keys to a file. |
| `--save-trace` | `saveTrace` | `PLAYWRIGHT_MCP_SAVE_TRACE` | Records one trace of the whole session into `traces` in the output directory. | The trace holds typed text and secrets in plain form. |
| `--show-cursor` | `showCursor`, `cursorDuration` | `PLAYWRIGHT_MCP_SHOW_CURSOR` (`cursorDuration`: config file only) | Shows a mouse cursor in the page for a person who watches. `cursorDuration` is 80 to 400 ms, default 250. | Each pointer action takes about 420 ms longer. The page can detect the overlay. |
| none (tool `browser_extract_content`, CLI `extract`) | none | none | Reads the visible page or one element as `markdown`, `text` or `tables`. Always on. | The result is page content. It has no refs. |
| none (`labels` in `browser_take_screenshot`, CLI `screenshot --labels`) | none | none | Draws each ref on its element in the screenshot. | Not with `fullPage` or an element target. |

Related: `--output-dir` sets where traces, full responses and other files go.
`--secrets <file>` is a dotenv file. Its env var is `PLAYWRIGHT_MCP_SECRETS_FILE`.

### Hard limits

- `--save-trace` and `--caps=auth` together: the server does not start. Reason: the trace would hold passkey private keys.
- `browser_start_tracing` exists only with `--caps=devtools`. Without it, the result is `Tool "browser_start_tracing" not found` (I ran this).
- With `--caps=auth,devtools`, `browser_start_tracing` returns an error. I ran this and the `--save-trace` start case.
- `--save-trace` does not start with `--shared-browser-context` or with `--endpoint`.
- With `--save-trace` and `--caps=devtools`, `browser_start_tracing` and `browser_stop_tracing` return an error (read in code, not run).
- `browser_close` returns the trace path. If the browser or server stops another way, the path goes to stderr as `Trace saved: <path>`.
- The server only detects a CAPTCHA and tells the agent to hand it to a person. There is no solver.
- A headless browser cannot show a CAPTCHA to a person. Use headed mode or `--extension`.
- `--show-cursor`: I measured 550 ms per click without it and 970 ms with it.
- `--memory-dir` is checked at start against the working directory of the server. It cannot be that directory, the output directory, or a parent of them. A workspace root that the client gives later is not checked.
- `--require-approval` with a name that matches no tool: the server does not start.
- `--require-approval` with a partial list is not full control. `browser_evaluate` and `browser_run_code_unsafe` can do what the other tools do. The server prints a warning on stderr.

### Profile: autonomous agent (no person present)

Create the directories first. This example runs the server as the user `agent`:

```bash
sudo install -d -o agent -g agent -m 700 /var/lib/playspan /var/lib/playspan/memory /var/lib/playspan/out
```

Then start the server as `agent`:

```bash
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js \
  --headless --browser chrome --isolated \
  --snapshot-mode incremental --max-response-size 20000 \
  --settle-mode dom --recover-stale-refs --mark-untrusted \
  --memory-dir /var/lib/playspan/memory \
  --output-dir /var/lib/playspan/out \
  --save-trace
```

Notes:
- No `--require-approval`: no person is there to answer, so the gated tools would not run.
- Keep `/var/lib/playspan/out` private. The trace holds typed text and network data.
- Need TOTP or passkeys? Add `--caps auth` and `--secrets /etc/playspan/secrets.env`, and remove `--save-trace`.
- `--isolated` keeps the profile in memory. If the agent needs a saved login, remove `--isolated` first, then add `--user-data-dir` or `--storage-state`. With both `--isolated` and `--user-data-dir` the server stops (`Browser userDataDir is not supported in isolated mode.`).

### Profile: safe, with a person present

```bash
node /opt/playspan/packages/playwright-core/lib/entry/mcp.js \
  --browser chrome --isolated --show-cursor --mark-untrusted \
  --snapshot-mode incremental --max-response-size 20000 \
  --require-approval "browser_*,webmcp_*"
```

Notes:
- The browser is headed. The person sees the cursor and approves each tool call.
- The approval request shows the tool, the tab, the page URL and the role and name of each target.
- The client must support MCP elicitation. I tested with a client that does not: the tool answers that it was not run.
- I did not verify which clients support elicitation.

## 5. Troubleshooting

| Problem | Cause and fix |
|---------|---------------|
| No display on the host. | On Linux without `DISPLAY`, the server runs headless. For a headed browser, install xvfb (`sudo apt-get install -y xvfb`; on this host `xvfb-run` belongs to the `xvfb` package) and run `xvfb-run -a node /opt/playspan/packages/playwright-core/lib/entry/mcp.js --browser chrome`. I checked the user agent: `HeadlessChrome` without xvfb, `Chrome` with xvfb. |
| `Chromium distribution 'msedge' is not found` | The browser is not installed. Install it, then call the tool again. This error shows at the first tool call. |
| `Playwright Extension not found in ".../Default"` | The extension is not in that profile. Load `packages/extension/dist` there, or pass `--profile-dir-name`. |
| The client shows `Connection closed` at start. | The server stopped on a bad option. Run the same command in a shell and read stderr. I saw this for `--memory-dir .`, for `--save-trace` with `--caps auth`, and for an unknown `--require-approval` name. |
| `Tool "..." was not run. It requires approval` | The client has no elicitation, or the person declined or did not answer in 5 minutes. |
| `--extension` opens Chrome with `--browser firefox`. | The extension is Chromium only. See section 2. |
