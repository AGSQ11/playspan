# PlaySpan server

`playspan-server` runs real browsers for remote clients, such as CodeSpan. A client asks for a browser session, sends
browser commands for an AI agent, and lets a person watch the page live, take control, sign in privately and give
control back. The browser keeps running when a viewer or the client goes away.

The server is part of `playwright-core` (`packages/playwright-core/src/tools/server/`). It uses the same engine as the
rest of PlaySpan. It is not the Playwright `run-server` and it is not the dashboard: it has its own authenticated API.

## Contents

1. [Architecture](#architecture)
2. [Protocol](#protocol)
3. [Session lifecycle and control](#session-lifecycle-and-control)
4. [Ownership of resources](#ownership-of-resources)
5. [Private sign-in and what it protects](#private-sign-in-and-what-it-protects)
6. [Profiles](#profiles)
7. [Network policy](#network-policy)
8. [Install and run](#install-and-run)
9. [Configuration reference](#configuration-reference)
10. [Agent capabilities](#agent-capabilities)
11. [Headed browsers and embedding](#headed-browsers-and-embedding)
12. [Several workers](#several-workers)
13. [Browser engines](#browser-engines)
14. [Measurements](#measurements)
15. [Troubleshooting](#troubleshooting)
16. [Upgrade, rollback and removal](#upgrade-rollback-and-removal)
17. [Known limits](#known-limits)

## Architecture

```text
client (CodeSpan server)                         playspan-server (one process)
  HTTP: control, commands, profiles,  ──bearer──►  TokenAuthenticator ─► owner key = sha256(client id + subject)
        events, uploads, downloads                 SessionManager: limits, idempotency, restart report
  WS:   /v1/sessions/:id/viewer        ──bearer──►   BrowserSession (one per session)
        frames ◄─ binary, input ─► JSON                ├─ control state (controller, generation, paused, private)
                                                       ├─ one browser process (persistent context, own user-data dir)
                                                       ├─ tabs, dialogs, downloads, uploads
                                                       ├─ StreamHub: one screencast, shared by all viewers
                                                       └─ event log (bounded, sequence numbers)
                                                   ProfileStore: profiles, locks, cleanup
                                                   NetworkPolicy: blocks private addresses
```

A person never talks to the PlaySpan server directly. The client (CodeSpan) authenticates the person, decides who may
see which session, and proxies the viewer WebSocket. The PlaySpan token stays on the client's server.

## Protocol

The protocol is `playspan.browser` version 1. Its single source is `packages/playwright-core/src/tools/server/protocol.ts`
(zod). `node utils/generate_playspan_protocol.js` writes the JSON Schema `protocol.v1.schema.json` next to it; `--check`
only compares. The schema ships in `packages/playwright-core/lib/tools/server/`. Clients vendor that file; CodeSpan keeps a
byte-for-byte copy and a test that its own zod mirror generates the same schema.

Requests are strict objects (unknown fields are refused). Answers and events are open objects (a client ignores fields it
does not know), so a newer server can add fields. A client names the versions it speaks in `PlaySpan-Protocol: 1`; a server
that speaks none of them answers `protocol_mismatch`.

Every request except `GET /healthz` needs `Authorization: Bearer <token>`. `PlaySpan-Subject` names the owner inside the
client (CodeSpan sends one fixed value per server). `Idempotency-Key` makes `POST /v1/sessions` safe to repeat.

| Method and path | What it does |
| --- | --- |
| `GET /healthz` | `{"status":"ok"}` without details, for health checks |
| `GET /v1/server` | id, name, version, location, protocol versions, engines (installed or not), limits, capacity, health |
| `GET /v1/sessions`, `POST /v1/sessions` | list the caller's sessions (live and recently ended); create one |
| `GET /v1/sessions/:id`, `DELETE /v1/sessions/:id` | describe; end and release everything the session owns |
| `POST /v1/sessions/:id/commands` | run one agent command with `controlGeneration`, `browserGeneration` and a deadline |
| `POST /v1/sessions/:id/commands/:requestId/cancel` | cancel a running command |
| `POST /v1/sessions/:id/control` | `take`, `return`, `pause`, `resume`, `enter-private`, `exit-private`, `request-human`, `release-human` |
| `GET /v1/sessions/:id/events?after=N&waitMs=M` | events after sequence `N`; waits up to `M` ms for a new one |
| `POST /v1/sessions/:id/uploads?name=` | store a file (raw body) for `setInputFiles`, `fileChooserSetFiles` and a `dropFiles` input event |
| `GET /v1/sessions/:id/downloads/:downloadId` | the bytes of a finished download |
| `GET /v1/sessions/:id/recordings/:recordingId` | the WebM file of a completed recording |
| `POST /v1/sessions/:id/window/show` | bring a headed session's window with the active tab to the front |
| `GET/POST /v1/profiles`, `GET/PATCH/DELETE /v1/profiles/:id`, `POST /v1/profiles/:id/clear` | profiles |
| `GET /v1/diagnostics` | counters and recent event codes, without page content |
| `WS /v1/sessions/:id/viewer[?viewerId=]` | live frames and human input |

Viewer frames are binary messages: a 4-byte big-endian header length, a JSON header (`seq`, `tabId`, `viewportWidth`,
`viewportHeight`, `format`) and JPEG bytes. Every other message is JSON. The client sends `input`, `stream` (visible,
frame rate, quality, size), `tab`, `navigate` and `ping`. A refused input gets `input-rejected` with the error code.

Errors have a code, a message, `retryable` and, for commands, `sideEffect` (`none` or `uncertain`). A command that was
cancelled or timed out after it started reports `uncertain`: the client must look at the page before it repeats an
action. The codes are in `errorCodeSchema` of `protocol.ts`.

The agent command set follows CodeSpan's browser contract (navigate, back, forward, reload, snapshot, click, fill, type,
press, key combinations, scroll, hover, select, check, drag, element info, dialogs, waits, Playwright locator
operations, viewport, tabs, downloads, file inputs) and adds what a person does with a browser: page scripts (run inside
the page, never in the worker), file choosers, recordings, tab claiming, input lists, the agent's own clipboard,
popups, PDF, permissions, sign-in and certificate dialogs, and window-level control on a private display. See
[Agent capabilities](#agent-capabilities); `GET /v1/server` lists the features a worker offers.

## Session lifecycle and control

Lifecycle, control and connection are separate fields:

- `lifecycle`: `creating` → `ready` → `terminating` → `terminated`; `recovering` while a crashed browser starts again;
  `failed` when the launch fails.
- `control`: `controller` (`agent`, `human`, `none`), `generation`, `paused`, `private`, `controllerConnected`,
  `humanViewerId`, `humanSource` (`viewer` or `window`), `waitingForHuman`.
- `browserGeneration`: increases when the browser process is started again.

The session is the only writer of its control state. Every change of who may act increases `generation`:

```text
agent ──take(expectedGeneration, viewerId)──► human ──return(expectedGeneration)──► agent
agent ──pause──► none (paused) ──resume──► agent
agent ──request-human(reason)──► none (paused, waitingForHuman) ──take──► human
agent | none ──input at the browser window (headed only)──► human (humanSource=window, no viewer)
human: enter-private / exit-private (only the viewer that has control); return clears private mode
controller viewer disconnects ──► controllerConnected=false; nothing else changes
```

Input at the window of a headed browser cannot be refused, so it takes control like a viewer's take: the agent is
fenced, a request for help is answered, and the agent waits for an explicit `return`. A viewer can take control from
the window with a normal take. The server dispatches input itself for the agent and for viewers, and those events are
trusted in the page too; it tells them apart by time, ignoring trusted events while its own dispatch runs and for
400 ms after. Input at the window during that time reaches the page but does not take control; the person's next
input does. A page cannot report input itself (the reporting function is removed before page scripts run); if one
still managed to, it could only pause the agent. Text typed at the window during private mode is handled like text
from the controlling viewer.

- `take` and `return` need `expectedGeneration`. Two takeovers with the same generation: one wins, the other gets
  `stale_control`.
- A take aborts running agent commands. Their answer is `stale_control` with `sideEffect: uncertain` for actions, and
  no page data: what happened after the take belongs to the person.
- Agent commands are refused with `human_control`, `private_mode`, `session_paused` or `stale_control` (an older
  generation). Human input with an older generation or from another viewer is refused.
- A person whose connection drops keeps control. They (or another device of the same owner) can take it again with the
  current generation; reconnecting with the same `viewerId` restores `controllerConnected`. Control never moves to the
  agent without an explicit `return`.
- `request-human` never blocks; it marks the session as waiting. After `waitingForHumanTimeoutMs` the mark is removed,
  the session stays paused, and its idle timer ends it.

Timers: idle (no command, no input, no viewer) ends the session after `idleTimeoutMs`; every session ends after
`maxLifetimeMs`. A crashed headless browser starts again at most twice in ten minutes; the person keeps control across
it. A headed session ends instead (`browser_closed`).

## Ownership of resources

| Resource | Owner | Released when |
| --- | --- | --- |
| Browser process, context, pages | the session | the session ends (closed, then force-closed after 10 s) |
| Viewer connection | the viewer | it closes; the session stays |
| Agent command | the session (abortable) | it ends, is cancelled, times out, or control changes |
| Disposable profile, downloads, uploads, temporary files | the session folder `sessions/<id>/` | the session ends; leftovers are removed at the next start |
| Persistent profile | its owner (client + subject) | deleted by its owner; its lock is released when the session ends |
| Frames | nobody | never stored, except the newest frame in memory for a reconnecting viewer |

Closing a viewer never closes the browser. A client that stops (or an MCP client of another tool) does not end a session
either: only `DELETE`, the timers, a fatal crash or a server stop do.

## Private sign-in and what it protects

While `private` is set:

- agent commands and observations are refused (`private_mode`);
- only the controlling viewer gets frames and the tab list; other viewers get `stream-state: suspended-private`;
- events record no URL or title; logs and diagnostics never hold input, frames or page text;
- every field that receives typed text is marked first; agent snapshots show `[hidden]` for it, screenshots paint it
  over, and text read with locators is cleaned of its value; text typed in private mode is also removed from every agent
  answer for the rest of the session (page script results and the agent's clipboard included);
- the AI cursor is hidden, and a running agent recording is discarded.

Password fields, one-time-code fields and card fields are treated the same way at all times; a password field never
copies into the agent's clipboard.

What it does not protect: a trusted administrator of the worker host can read anything the browser shows or stores,
including private input, the profiles and the session folders. Private mode protects the person against the model, the
logs and other viewers, not against the host. A page can also show a typed value in a way PlaySpan cannot recognize as
the same text (for example in an image); the field mark and the screenshot mask cover the normal cases.

## Profiles

A session uses either a disposable profile (a folder inside the session folder, deleted at the end) or a persistent
profile: `profiles/<owner>/<id>/user-data/` with `profile.json` (name, description, engine, optional workspace label,
created, last used, optional expiry). A persistent profile has one lock (`lock.json` with process, host, server instance
and session). A second session gets `profile_locked`. A lock whose process is gone is removed at the next start or when
another session asks for the profile.

`POST /v1/profiles/:id/clear` without sites deletes all browser data of an unused profile. With `{"sites":["example.com"]}`
it clears the cookies of those sites on every engine and their site storage on Chromium; the answer says which.
Profiles that are larger than `PLAYSPAN_SERVER_MAX_PROFILE_BYTES` cannot be opened until they are cleared.

Protection at rest: folders are created with mode 0700 and files with 0600, owned by the service user. PlaySpan does not
encrypt profiles itself. For encryption at rest, put `/var/lib/playspan` on an encrypted disk or file system (LUKS,
fscrypt); keep its key off the same unencrypted disk.

## Network policy

By default a browser cannot open loopback, private, link-local, carrier-grade NAT, multicast or reserved addresses,
including names that resolve to them (checked at request time for pages, sub-resources and WebSockets). Allow single
hosts with `PLAYSPAN_SERVER_ALLOWED_PRIVATE_HOSTS` (`host`, `host:port`, `*.suffix`) or turn the check off with
`PLAYSPAN_SERVER_ALLOW_PRIVATE_NETWORKS=1` (a single-user development machine).

The in-process check cannot see a DNS answer that changes between the check and the browser's own connection. The
systemd unit therefore also blocks the private ranges for the service with `IPAddressDeny=`; that rule is the strong
control.

## Install and run

### Local development

```bash
npm ci && npm run build
node packages/playwright-core/cli.js install chromium
node packages/playwright-core/lib/entry/playspanServer.js token create --id codespan --token-file /tmp/ps/tokens.json
PLAYSPAN_SERVER_ALLOW_PRIVATE_NETWORKS=1 node packages/playwright-core/lib/entry/playspanServer.js \
  --port 9233 --data-dir /tmp/ps --token-file /tmp/ps/tokens.json
```

The same server is also `node packages/playwright-core/cli.js playspan-server …`.

### Debian or Ubuntu quick start (same host as the CodeSpan server)

```bash
# 1. Node.js 20 or later, a service user, the code (this fork is not on npm).
sudo apt-get install -y nodejs git
sudo useradd --system --create-home --home-dir /var/lib/playspan --shell /usr/sbin/nologin playspan
sudo chmod 0700 /var/lib/playspan
sudo git clone https://github.com/AGSQ11/playspan /opt/playspan
cd /opt/playspan && sudo npm ci && sudo npm run build

# 2. The browser and its system libraries, for the service user only.
sudo PLAYWRIGHT_BROWSERS_PATH=/var/lib/playspan/browsers node packages/playwright-core/cli.js install --with-deps chromium
sudo chown -R playspan:playspan /var/lib/playspan

# 3. A client token for CodeSpan (printed once; only its SHA-256 is stored).
sudo -u playspan node packages/playwright-core/lib/entry/playspanServer.js token create --id codespan \
  --token-file /var/lib/playspan/tokens.json | sudo tee /etc/codespan/playspan-token >/dev/null
sudo chmod 0600 /etc/codespan/playspan-token   # readable by the CodeSpan service user only (chown to it)

# 4. The service.
sudo install -m 0644 utils/playspan-server/playspan-server.service /etc/systemd/system/
sudo install -d -m 0750 /etc/playspan
sudo install -m 0640 utils/playspan-server/playspan-server.env.example /etc/playspan/playspan-server.env
sudo systemctl daemon-reload && sudo systemctl enable --now playspan-server
curl -s http://127.0.0.1:9233/healthz        # {"status":"ok"}
```

Then tell CodeSpan where the worker is (its server env file), and restart the CodeSpan server:

```bash
CODESPAN_PLAYSPAN_URL=http://127.0.0.1:9233
CODESPAN_PLAYSPAN_TOKEN_FILE=/etc/codespan/playspan-token
```

### A worker on another host

The API must be encrypted. Either give the server a certificate (`PLAYSPAN_SERVER_TLS_CERT`, `PLAYSPAN_SERVER_TLS_KEY`,
`PLAYSPAN_SERVER_HOST=0.0.0.0`) or keep it on 127.0.0.1 and put a TLS proxy in front. The CodeSpan side refuses
`http://` for any host that is not loopback. A proxy must pass WebSocket upgrades and must not buffer:

```nginx
server {
  listen 443 ssl;
  server_name browser-de.example.com;
  ssl_certificate     /etc/letsencrypt/live/browser-de.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/browser-de.example.com/privkey.pem;
  location / {
    proxy_pass http://127.0.0.1:9233;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 30m;
  }
}
```

Allow the CodeSpan server's address only (a firewall rule or `allow`/`deny` in the proxy): the token is the second
layer, not the only one.

### Container

`utils/playspan-server/Dockerfile` builds an image from the built `packages/playwright-core` (see the comments in the
file for the commands). The container listens on 0.0.0.0 inside the container with
`PLAYSPAN_SERVER_ALLOW_INSECURE_REMOTE=1`; publish the port on the host's loopback only (`-p 127.0.0.1:9233:9233`) or
behind TLS. It runs as a non-root user and keeps the Chromium sandbox; Docker's default seccomp profile blocks that sandbox,
so run it with `--security-opt seccomp=utils/docker/seccomp_profile.json` (without it, creating a session fails with a
clear sandbox error rather than running Chromium unsandboxed). Verified on the reference host with Docker 29.10: health
check, server info, session creation, a navigation and the end of the session.

## Configuration reference

Command line options win over environment variables; environment variables win over defaults.

| Variable | Option | Default | Meaning |
| --- | --- | --- | --- |
| `PLAYSPAN_SERVER_HOST` | `--host` | `127.0.0.1` | listen address; non-loopback needs TLS or the next row |
| `PLAYSPAN_SERVER_ALLOW_INSECURE_REMOTE` | | off | `1`: allow a non-loopback address without TLS (TLS proxy in front) |
| `PLAYSPAN_SERVER_PORT` | `--port` | `9233` | `0` picks a free port |
| `PLAYSPAN_SERVER_TLS_CERT`, `PLAYSPAN_SERVER_TLS_KEY` | `--tls-cert`, `--tls-key` | | PEM files for HTTPS and WSS |
| `PLAYSPAN_SERVER_DATA_DIR` | `--data-dir` | `$XDG_STATE_HOME/playspan/server` | profiles, session folders, server id |
| `PLAYSPAN_SERVER_TOKEN_FILE` | `--token-file` | `<data dir>/tokens.json` | client token digests; reread when it changes |
| `PLAYSPAN_SERVER_NAME`, `PLAYSPAN_SERVER_LOCATION` | `--name`, `--location` | host name, none | shown to clients |
| `PLAYSPAN_SERVER_ENGINES` | `--engines` | `chromium` | engines to offer |
| `PLAYSPAN_SERVER_DEFAULT_ENGINE` | | first engine | engine of a session that names none |
| `PLAYSPAN_SERVER_HEADED` | `--headed` | off | `1`: windows (needs a display, and the full Chromium build: `install --no-shell chromium`) |
| `PLAYSPAN_SERVER_FOCUS_POLICY` | `--focus-policy` | `agent` | `never`: an agent tab switch does not bring the window or tab to the front |
| `PLAYSPAN_SERVER_PRIVATE_DISPLAYS` | `--private-displays` | off | `1` with a headed Linux worker: each session gets its own Xvfb display, sized to its window (window-level control) |
| | `--ready-json` | off | print `{"event":"ready","url","serverId"}` on standard output once listening (for a parent process) |
| `PLAYSPAN_SERVER_CHROMIUM_SANDBOX` | | on | `0`: turn off the Chromium OS sandbox (only knowingly) |
| `PLAYSPAN_SERVER_MAX_SESSIONS` | `--max-sessions` | `4` | sessions on this worker |
| `PLAYSPAN_SERVER_MAX_SESSIONS_PER_SUBJECT` | | `3` | sessions per owner |
| `PLAYSPAN_SERVER_IDLE_TIMEOUT_MS` | | 30 min | idle lifetime |
| `PLAYSPAN_SERVER_MAX_LIFETIME_MS` | | 8 h | maximum lifetime |
| `PLAYSPAN_SERVER_WAITING_FOR_HUMAN_TIMEOUT_MS` | | 30 min | how long a request for help stays open |
| `PLAYSPAN_SERVER_COMMAND_DEADLINE_MS` | | 60 s | upper limit of one command |
| `PLAYSPAN_SERVER_MAX_UPLOAD_BYTES` | | 25 MiB | one upload |
| `PLAYSPAN_SERVER_MAX_PROFILE_BYTES` | | 2 GiB | a profile larger than this does not open |
| `PLAYSPAN_SERVER_STREAM_MAX_FPS`, `PLAYSPAN_SERVER_STREAM_QUALITY` | | `15`, `70` | live view upper limits |
| `PLAYSPAN_SERVER_ALLOWED_PRIVATE_HOSTS` | | none | private destinations the browsers may open |
| `PLAYSPAN_SERVER_ALLOW_PRIVATE_NETWORKS` | | off | `1`: no private-address check |
| `PLAYSPAN_SERVER_DIAGNOSTICS` | | `metadata` | `off`: keep no event codes for export |
| `PLAYWRIGHT_BROWSERS_PATH` | | `~/.cache/ms-playwright` | where the browsers are installed |
| `DEBUG=pw:playspan-server` | | off | debug log (identifiers and event codes only) |

Tokens: `playspan-server token create --id <client> [--admin]` prints a new token and stores its SHA-256 (mode 0600);
`token revoke --id <client>` removes it. An admin client sees every owner's sessions and diagnostics. Resource limits of
the whole worker (memory, CPU, processes) are systemd's `MemoryMax=`, `CPUQuota=`, `TasksMax=` in the unit.

## Agent capabilities

Beyond navigation, snapshots and input, the agent API covers what a person does with a browser:

- **Page scripts:** `evaluate` (an expression), `playwright` action `evaluate` (an expression or a function with an
  argument) and locator operation `evaluate` (a function of the element). The source runs inside the page, never in the
  worker. Scripts are refused during private sign-in like every agent command, and their results are cleaned of
  sensitive field values and of text typed privately. A client that wants a person to approve scripts decides that
  before it sends them (CodeSpan's "Page scripts" setting).
- **Downloads:** `playwright` action `waitForEvent` with `event: download` returns `{id}` of the tab's next download;
  `GET /v1/sessions/:id/downloads/:downloadId` serves the bytes once it completed. Locator operation `downloadMedia`
  saves an element's image, video, audio or link target as a download, fetched with the browser's cookies, without
  navigating the page and under the network policy.
- **File choosers:** `waitForEvent` with `event: filechooser` returns `{id, isMultiple}` (an unanswered chooser at
  once); `fileChooserSetFiles` answers it with uploads of the session. Viewers get `file-chooser-done`.
- **Tabs:** every tab reports `openedBy` (`agent`, `person` in the window or a viewer, `page` for a popup). `claimTab`
  hands a person's tab to the agent.
- **Recordings:** `recordingStart` records the tab to WebM (the browser's bundled ffmpeg) while the restricted action
  list runs as agent input; `recordingStatus`, `recordingCancel`; the file is at
  `GET /v1/sessions/:id/recordings/:recordingId`. One recording per session. A takeover or private sign-in discards a
  running recording, because its frames would show what the person does.
- **`domCuaScroll`:** scrolls from a snapshot ref's centre or from the viewport centre.
- **Input lists:** `input {events}` runs up to 500 low-level events in order, as a person gives input (see below).
- **Agent clipboard:** `clipboardRead` and `clipboardWrite {text}` use the session's own clipboard (see below).
- **Popups:** `waitForEvent` with `event: popup` returns `{tabId}` of the next tab the page opens.
- **PDF:** `pdf {format?, landscape?, printBackground?, scale?, pageRanges?}` returns the tab printed to PDF as base64
  (Chromium, also headed; at most 25 MiB).
- **Permissions:** `grantPermissions {permissions, origin?}` and `clearPermissions` set the session's browser
  permissions (Playwright's names). A client decides who may grant what (CodeSpan asks the person for camera,
  microphone and location).
- **Sign-in and certificate dialogs:** a navigation the browser refuses for HTTP authentication or a certificate error
  fails with a hint, and `getDialog` returns a dialog of type `auth` or `certificate` (with `url`). `handleDialog`
  accepts an `auth` dialog with `username` and `password` (kept for that origin for the rest of the session) and opens
  the page again; it accepts a `certificate` dialog by ignoring certificate errors for that tab while it stays on that
  host (Chromium; the exception ends before the tab opens another host). Dismissing leaves the page refused.

### Window-level control

A headed Linux worker started with `--private-displays` (or `PLAYSPAN_SERVER_PRIVATE_DISPLAYS=1`) gives each session
its own virtual display (Xvfb), sized to the browser window. The window is then the whole display, so the server can
read and drive it without touching another session or a person's screen; it talks the X11 protocol itself and needs
no other program. Feature `window-control`.

- `windowScreenshot` returns the whole window as PNG: the browser's toolbar, native `<select>` lists, permission and
  sign-in prompts included.
- `windowInput {events}` sends OS-level input to the window: the events of an input list without touch and file
  drops, in window coordinates (the screenshot's).
- `browserShortcut {name}` presses one of the browser's own shortcuts: `zoomIn`, `zoomOut`, `zoomReset`, `find`,
  `back`, `forward`, `reload`.

Without a private display these commands are refused with `capability_unsupported`.

### Input lists

`input` takes events of these types, all sent as real browser input:

| Event         | Fields                                                  | What the page receives                                 |
| ------------- | ------------------------------------------------------- | ------------------------------------------------------ |
| `mouseMove`   | `x`, `y`, `steps?`, `durationMs?`                       | pointer moves spread over the duration                 |
| `mouseDown`   | `button?`, `clickCount?`                                | a button press at the pointer, held until `mouseUp`    |
| `mouseUp`     | `button?`, `clickCount?`                                | the release                                            |
| `click`       | `x`, `y`, `button?`, `clickCount?`, `delayMs?`          | a move and a click (double with `clickCount: 2`)       |
| `wheel`       | `deltaX?`, `deltaY`                                     | a wheel turn at the pointer                            |
| `keyDown`     | `key`                                                   | a key press held until `keyUp` (modifiers change later events) |
| `keyUp`       | `key`                                                   | the release                                            |
| `press`       | `key` (a key or combination such as `Control+A`), `delayMs?` | key down and up                                   |
| `type`        | `text`, `delayMs?`                                      | one key press per character                            |
| `insertText`  | `text`                                                  | text as an input method inserts it                     |
| `tap`, `longPress` | `x`, `y`, `durationMs?`                            | touch (Chromium sessions)                              |
| `swipe`       | `from`, `to`, `steps?`, `durationMs?`                   | a one-finger touch move (Chromium sessions)            |
| `pinch`       | `x`, `y`, `scale`, `steps?`, `durationMs?`              | a two-finger touch move (Chromium sessions)            |
| `wait`        | `durationMs`                                            | nothing                                                |
| `dropFiles`   | `x`, `y`, `uploadIds`                                   | a drop of the session's uploads, as dragged in from outside |

HTML5 drag and drop works with `mouseDown`, moves and `mouseUp`. The list is refused before any event runs when it is
invalid, uses touch on Firefox or would take longer than 60 s or the command deadline; a failing event is named by its
index (`Input event 3 (mouseUp) failed: …`). Keys and buttons still held at the end, or after a failure, are released.
The AI cursor follows the pointer events; key and button events do not wait for it. On Firefox, a file drop is a drop
event the page creates for itself (`isTrusted` false), because Firefox has no input path for it.

### Agent clipboard

The session keeps the agent's own clipboard; the server never reads or writes the system clipboard. In an input list,
Control or Meta with C or X copies or cuts the page's selection (the page's `copy` or `cut` handler may change what is
copied; a password field never copies), and Control or Meta with V pastes (the page's `paste` handler gets the text;
otherwise the text is inserted into the focused field). `clipboardRead` returns the text, cleaned of text typed
privately; `clipboardWrite` sets it. Both are allowed in observe-only sessions because they do not touch the page.

### AI cursor

While the agent has control, its pointer is drawn in the page as a purple arrow with an "AI" badge: in the real
window, in the viewers' frames and in recordings. It travels to each action point (about 150 ms), so people can follow
what the agent does. It is drawn in Playwright's action overlay (a closed shadow root), so page scripts and snapshots
do not see it, and the agent's own screenshots leave it out. It is hidden while a person has control or signs in
privately, so a person's input is never drawn as the agent's. `createSession` option `aiCursor: false` or the command
`setAiCursor {visible}` turns it off. Under the hood this is the new `"ai"` value of `Screencast.showActions`'s
`cursor` option.

## Headed browsers and embedding

With `--headed` every session has a real browser window. On Linux the server needs `DISPLAY` or `WAYLAND_DISPLAY`;
without one, `GET /v1/server` reports `display_unavailable` and creating a session is refused with that code. On a
host without a screen, start a virtual display for the service (for example `Xvfb -displayfd 3 -nolisten tcp`) and pass
its `DISPLAY`, or start the worker with `--private-displays`: then every session starts its own Xvfb (a fresh cookie, no
TCP port, ended with the session), no `DISPLAY` is needed, and window-level control becomes available. A headed session ends with `browser_closed` when its browser stops (the person closed the last window,
or it crashed) instead of opening a new window. `POST /v1/sessions/:id/window/show` brings the window with the active
tab to the front (feature `window` in `GET /v1/server`). Headless sessions use the `chromium-headless-shell` build; headed sessions use the full `chromium` build,
and each mode checks for its own build. The window is sized to hold the session viewport plus the toolbar.

An application that ships PlaySpan Server packs the runtime with `node utils/build/pack-playspan-runtime.js [--out
<dir>] [--archive]` after `npm run build`: the built package without sources, the protocol schema and
`playspan-runtime.json` (version, commit, schema SHA-256 and the SHA-256 of every file). No browser is included; the
application installs one with the runtime's own installer (`node cli.js install --no-shell chromium` with its own
`PLAYWRIGHT_BROWSERS_PATH`) and starts `lib/entry/playspanServer.js --port 0 --ready-json` as a separate process.

## Several workers

Run one `playspan-server` per host or location, each with its own name, location label and token. A client keeps a list
of workers (CodeSpan: `CODESPAN_PLAYSPAN_WORKERS_FILE`). Sessions and persistent profiles live on the worker that
created them; PlaySpan never moves a profile or a live browser to another worker. When a worker is down, its sessions
and profiles are unavailable until it is back; the client shows the worker as not reachable.

## Browser engines

Engines are detected from the installed executables, never assumed (`GET /v1/server` → `engines`). Chromium is the
primary target and the only engine tested for this server on the reference host. Firefox and WebKit implement the
same page screencast and input in the engine; a missing engine is reported as `installed: false` with the install
command, and a session for it is refused with `browser_missing`. On Firefox and WebKit `canGoForward` is not known
(reported as `false`) and per-site clearing covers cookies only.

## Measurements

`node utils/playspan-server/measure.js` measures this server with local pages only. One run on the reference host
(Linux 6.12, 24 × Xeon Gold 6138, 63 GB, Node 24.14, headless Chromium 1258, loopback network):

| Measurement | Result |
| --- | --- |
| Session launch (browser + context + page), median of 5 | 169 ms |
| Navigate to a local page | 58 ms |
| Command latency, median of 10: getState / snapshot / ARIA snapshot / screenshot | 8 / 14 / 10 / 64 ms |
| Time to first frame after a viewer attaches | 56 ms |
| Input to visibly changed frame, median of 9 | 42 ms |
| Reconnect to first frame (the newest frame is sent at once) | 8 ms |
| Live view, moving page, desktop setting (15 fps, quality 70) | 14.3 fps, 107 KB/s, 17% of one core (server process) |
| Live view, phone setting (10 fps, quality 55) | 7.6 fps, 50 KB/s, 8% of one core |
| Live view, constrained setting (5 fps, quality 40) | 4.3 fps, 30 KB/s, 4% of one core |
| Browser memory (RSS of one session's processes) | 100 to 110 MB; worker process 152 MB |
| Three sessions started at once | 176 ms |
| 5 × create and end; 20 × viewer reconnect + take + return | no browser process or session folder left; 0 viewers, controller agent |
| Long page (200 sections): element snapshot JSON / ARIA snapshot | 97,328 / 31,551 characters |
| MCP snapshot of a 200-item list after one item changed: full / incremental | 12,045 / 244 characters |

The same run with headed sessions (`PLAYSPAN_MEASURE_HEADED=1` under `xvfb-run`, full Chromium 1258, software
rendering on the virtual display): session launch 415 ms (median of 5), first frame 58 ms, input to visible frame 43 ms,
desktop setting 14.3 fps at 107 KB/s, three launches at once 462 ms. The browser's processes add up to about 1,090 MB of
RSS per session against 100 to 110 MB headless; RSS counts shared pages once per process, so this sum overstates the
real use, but a headed session needs clearly more memory. No process or session folder was left.

Bandwidth and frame rate depend on how much of the page moves; a still page sends almost no frames. The phone and
constrained rows are the settings a client chooses; network conditions of a real phone were not simulated.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Start fails: "No client token is configured" | create one with `token create` (the server refuses to run open) |
| Start fails: "Refusing to listen … without TLS" | bind to 127.0.0.1, give a certificate, or set `PLAYSPAN_SERVER_ALLOW_INSECURE_REMOTE=1` behind a TLS proxy |
| `browser_missing` | install the engine for the service user with `PLAYWRIGHT_BROWSERS_PATH` set as in the unit (headed Chromium needs the full build) |
| `display_unavailable` | the server runs headed without a display: set `DISPLAY` (for example from Xvfb) or run headless |
| "Chromium could not start its sandbox" | enable unprivileged user namespaces (`kernel.unprivileged_userns_clone=1`; on Ubuntu 24.04 an AppArmor profile for the browser), or set `PLAYSPAN_SERVER_CHROMIUM_SANDBOX=0` knowingly |
| `website_blocked` for an internal site | add it to `PLAYSPAN_SERVER_ALLOWED_PRIVATE_HOSTS` and remove its range from `IPAddressDeny=` |
| `profile_locked` | another session uses the profile; end it. A lock of a crashed server is removed at the next start |
| A viewer stays black | the page did not paint yet (frames come only when the page changes); the newest frame is sent on connect |
| `protocol_mismatch` | update the client or the server so that they share a protocol version |

`GET /v1/diagnostics` shows counters (sessions, launch failures, crashes, cleanup failures, blocked requests) and recent
event codes. Logs: `journalctl -u playspan-server`; `DEBUG=pw:playspan-server` adds the debug lines.

## Upgrade, rollback and removal

Upgrade: `cd /opt/playspan && git fetch && git checkout <tag or commit> && npm ci && npm run build`, install the browser
revision of the new build (`node packages/playwright-core/cli.js install chromium` with the unit's
`PLAYWRIGHT_BROWSERS_PATH`), then `systemctl restart playspan-server`. A restart ends the running sessions (their
browsers are children of the process); clients see them as ended with `worker_restarted`. Persistent profiles stay.

Rollback: check out the previous commit and repeat the build and restart. Profiles and tokens keep their format within
protocol version 1.

Removal: `systemctl disable --now playspan-server`, remove the unit and `/etc/playspan`, and delete `/var/lib/playspan`
(this deletes every profile and its sign-ins) and `/opt/playspan`.

## Known limits

- Agent recordings follow the session's live view: one at a time, of the active tab.
- Page-level streaming shows the page only (also when headed; the person at the window sees the real browser): no browser chrome, no OS dialogs (file pickers, print, HTTP authentication,
  permission prompts), no extension pop-ups. JavaScript dialogs, file inputs (through uploads) and downloads are covered.
- Clipboard: the viewer can paste text the person chose; copying from the remote page to the person's clipboard is not
  offered. The agent's clipboard is separate from both.
- Touch input in an agent's input list needs a Chromium session; touch gestures show no AI cursor.
- PDF and certificate exceptions need a Chromium session. A certificate exception lasts while the tab stays on that
  host; an open connection to it may still be reused afterwards.
- Native `<select>` lists and browser permission prompts are not shown to viewers; the agent selects options with
  `select`/`selectOption`, grants permissions with `grantPermissions`, or, on a private display, sees and answers
  them with `windowScreenshot` and `windowInput`.
- Window-level control needs Linux, a headed worker and `--private-displays`; window input shows no AI cursor.
- A server restart ends all live sessions; only persistent profiles survive.
- Incremental snapshots (above) belong to the MCP tools; the server protocol returns full observations.
- Firefox and WebKit were not run on the reference host.
