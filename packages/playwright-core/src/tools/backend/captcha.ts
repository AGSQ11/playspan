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

import { askHumanToolName } from './askHuman';

import type * as playwright from '../../..';
import type { ContextConfig } from './context';
import type { Tab } from './tab';

type CaptchaProvider = {
  name: string;
  // Where the frames and the scripts of the widget come from, as "host/path prefix".
  // The host also matches its subdomains, and "*" matches all hosts.
  urls: string[];
  // Elements of a challenge that the widget renders into the page itself, without a frame.
  selector?: string;
};

// This list is for detection only. There is no code that solves a challenge, and there must be none.
const providers: CaptchaProvider[] = [
  { name: 'reCAPTCHA', urls: ['google.com/recaptcha/', 'recaptcha.net/recaptcha/'] },
  { name: 'hCaptcha', urls: ['hcaptcha.com/'] },
  { name: 'Cloudflare Turnstile', urls: ['challenges.cloudflare.com/', '*/cdn-cgi/challenge-platform/'], selector: '#challenge-form, #challenge-stage, #cf-challenge-running' },
  { name: 'Arkose Labs FunCaptcha', urls: ['arkoselabs.com/', 'funcaptcha.com/'] },
  { name: 'GeeTest', urls: ['geetest.com/', 'geevisit.com/'], selector: '.geetest_holder, .geetest_captcha, .geetest_box, .geetest_panel' },
];

// The widgets put this parameter into the frame URL when they run without a visible challenge.
const invisibleWidgetRegex = /[?&#]size=invisible\b/;

// The check must not slow the response down when the page does not answer.
const kDetectionTimeout = 1000;

function providerForUrl(url: string): CaptchaProvider | undefined {
  for (const provider of providers) {
    for (const entry of provider.urls) {
      const separator = entry.indexOf('/');
      const host = entry.substring(0, separator);
      const pathPrefix = entry.substring(separator);
      // Most URLs fail this test, so they are not parsed.
      if (!url.includes(host === '*' ? pathPrefix : host) || !URL.canParse(url))
        continue;
      const { hostname, pathname } = new URL(url);
      if (host !== '*' && hostname !== host && !hostname.endsWith('.' + host))
        continue;
      if (pathname.startsWith(pathPrefix))
        return provider;
    }
  }
  return undefined;
}

async function isFrameVisible(frame: playwright.Frame): Promise<boolean> {
  const element = await frame.frameElement();
  try {
    return await element.isVisible();
  } finally {
    element.dispose().catch(() => {});
  }
}

async function findVisibleCaptcha(tab: Tab): Promise<string | undefined> {
  const page = tab.page;
  const candidates = new Set<CaptchaProvider>();
  // Frame URLs and request URLs are known on the client side, so a page without a CAPTCHA costs no protocol call.
  for (const frame of page.frames()) {
    if (frame === page.mainFrame())
      continue;
    const provider = providerForUrl(frame.url());
    if (!provider)
      continue;
    candidates.add(provider);
    if (!invisibleWidgetRegex.test(frame.url()) && await isFrameVisible(frame))
      return provider.name;
  }
  for (const { request } of await tab.requests()) {
    const provider = providerForUrl(request.url());
    if (provider)
      candidates.add(provider);
  }
  for (const provider of candidates) {
    if (provider.selector && await page.locator(provider.selector).filter({ visible: true }).count())
      return provider.name;
  }
  return undefined;
}

// Returns the name of the CAPTCHA provider when the page shows a challenge. Never throws.
export async function detectCaptcha(tab: Tab): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      findVisibleCaptcha(tab),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), kDetectionTimeout); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function renderCaptchaNote(config: ContextConfig, provider: string): string[] {
  const lines = [`- The page shows a ${provider} challenge. Do not try to solve it.`];
  // Only a browser that this server launched is known to be headless.
  const headless = !!config.browser?.launchOptions?.headless && !config.browser.cdpEndpoint && !config.browser.remoteEndpoint && !config.extension;
  if (headless) {
    lines.push(config.skillMode
      ? `- The browser is headless, so the user cannot see the page. Tell the user that there are two options: open the session with --headed, or attach to the user's browser with --extension.`
      : `- The browser is headless, so the user cannot see the page. Tell the user that there are two options: start the server in headed mode (without --headless), or connect to the user's browser with --extension.`);
  } else {
    lines.push(config.skillMode
      ? `- Ask the user to solve it in the browser window, then continue.`
      : `- Call ${askHumanToolName} to ask the user to solve it in the browser window, then continue.`);
  }
  return lines;
}
