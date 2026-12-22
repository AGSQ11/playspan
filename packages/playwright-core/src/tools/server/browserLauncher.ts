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

import { playwright } from '../../inprocess';
import { registry } from '../../server/registry/index';
import { PlaySpanError } from './errors';
import { findXvfb } from './privateDisplay';

import type * as api from '../../..';
import type { PlaySpanServerConfig } from './config';
import type { Engine, ServerInfo } from './protocol';

export type LaunchOptions = {
  engine: Engine;
  userDataDir: string;
  downloadsPath: string;
  viewport: { width: number, height: number };
  // The session's private display; the window then fills it from its top left corner.
  display?: { DISPLAY: string, XAUTHORITY: string };
};

// One browser process per session: a crash or a memory problem stays inside one session, and ending the
// session ends the process. Signals are handled by the server, which closes every session itself.
export async function launchSessionContext(config: PlaySpanServerConfig, options: LaunchOptions): Promise<api.BrowserContext> {
  const engine = engineDetection(options.engine, config.headless);
  if (!engine.installed)
    throw new PlaySpanError('browser_missing', engine.reason ?? `The ${options.engine} browser is not installed on the worker`);
  const display = displayUnavailableReason(config);
  if (display)
    throw new PlaySpanError('display_unavailable', display);
  await fs.promises.mkdir(options.userDataDir, { recursive: true, mode: 0o700 });
  const browserType = playwright[options.engine];
  try {
    const context = await browserType.launchPersistentContext(options.userDataDir, {
      headless: config.headless,
      viewport: options.viewport,
      acceptDownloads: true,
      downloadsPath: options.downloadsPath,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      ...(options.engine === 'chromium' ? { chromiumSandbox: config.chromiumSandbox } : {}),
      // A headed window is sized to hold the fixed viewport and the browser's own toolbar, so the person at the
      // window, the viewers and the agent's coordinates all see the same page area.
      ...(!config.headless && options.engine === 'chromium' ? { args: [`--window-size=${options.viewport.width},${options.viewport.height + chromiumToolbarHeight}`, ...(options.display ? ['--window-position=0,0'] : [])] } : {}),
      ...(options.display ? { env: { ...process.env, ...options.display } } : {}),
    });
    engineLaunchFailures.delete(options.engine);
    return context;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Executable doesn't exist/.test(message))
      throw new PlaySpanError('browser_missing', `The ${options.engine} browser is not installed on the worker`, { cause: error });
    if (/error while loading shared libraries|Host system is missing dependencies|missing dependencies/i.test(message)) {
      engineLaunchFailures.set(options.engine, 'system libraries are missing');
      throw new PlaySpanError('backend_unavailable', `The ${options.engine} browser cannot start: system libraries are missing. Run "npx playwright install-deps ${options.engine}" as root on the worker.`, { cause: error });
    }
    if (/sandbox/i.test(message) && options.engine === 'chromium' && config.chromiumSandbox)
      throw new PlaySpanError('backend_unavailable', 'Chromium could not start its sandbox on this host. Enable unprivileged user namespaces, or set PLAYSPAN_SERVER_CHROMIUM_SANDBOX=0 knowingly (pages then run without the OS sandbox).', { cause: error });
    engineLaunchFailures.set(options.engine, 'the last launch failed');
    throw new PlaySpanError('backend_unavailable', `The ${options.engine} browser failed to start`, { cause: error });
  }
}

export const chromiumToolbarHeight = 90;

// A headed browser needs a display. On Linux that is an X or Wayland server named in the environment; macOS
// and Windows always have one for a logged-in user.
export function displayUnavailableReason(config: Pick<PlaySpanServerConfig, 'headless'> & Partial<Pick<PlaySpanServerConfig, 'privateDisplays'>>, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (config.headless || platform !== 'linux')
    return undefined;
  if (config.privateDisplays)
    return findXvfb(env) ? undefined : 'The worker gives each session its own display but Xvfb is not installed (package xvfb or xorg-x11-server-Xvfb).';
  if (env.DISPLAY || env.WAYLAND_DISPLAY)
    return undefined;
  return 'The worker runs headed browsers but has no display. Set DISPLAY (for example to a virtual display started with Xvfb) or WAYLAND_DISPLAY.';
}

// The last launch failure per engine, so the server info reports an installed engine that cannot start. A later
// successful launch clears it.
const engineLaunchFailures = new Map<Engine, string>();

export function engineLaunchFailure(engine: Engine): string | undefined {
  return engineLaunchFailures.get(engine);
}

// Which engines can run here, found from the installed executables rather than assumed. Touch input and
// screencast are part of every engine's page implementation; a failure at run time is reported per command.
// Headless Chromium runs the separate headless shell build; a headed window needs the full Chromium build.
export function engineDetection(engine: Engine, headless: boolean): ServerInfo['engines'][number] {
  const executableName: Record<Engine, string> = {
    chromium: headless ? 'chromium-headless-shell' : 'chromium',
    firefox: 'firefox',
    webkit: 'webkit',
  };
  const executablePath = registry.findExecutable(executableName[engine])?.executablePath();
  const installed = !!executablePath && fs.existsSync(executablePath);
  const installCommand = engine === 'chromium' && headless ? 'npx playwright install --only-shell chromium' : engine === 'chromium' ? 'npx playwright install --no-shell chromium' : `npx playwright install ${engine}`;
  return {
    name: engine,
    installed,
    ...(installed ? {} : { reason: `The ${headless ? '' : 'headed '}${engine} browser is not installed. Run "${installCommand}" as the service user.` }),
    features: { screencast: true, touch: true, persistentProfiles: true },
  };
}
