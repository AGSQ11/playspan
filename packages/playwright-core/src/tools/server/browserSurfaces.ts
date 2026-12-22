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

// The browser's own surfaces a person answers: an HTTP sign-in and a certificate warning arrive as dialogs of the tab,
// and the tab prints to PDF. The browser window's own prompts are not seen by a viewer, so a navigation the browser
// refused for one of these reasons becomes a dialog the agent or a client can answer.

import { PlaySpanError } from './errors';

import type * as playwright from '../../..';
import type { Engine } from './protocol';

export type SiteChallenge = { type: 'auth' | 'certificate', url: string, message: string };
type Credentials = { origin: string, username: string, password: string };

const maxPdfBytes = 25 * 1024 * 1024;

function challengeOf(errorText: string, url: string): SiteChallenge | undefined {
  const origin = new URL(url).origin;
  if (/ERR_INVALID_AUTH_CREDENTIALS/.test(errorText))
    return { type: 'auth', url, message: `${origin} asks for a user name and password (HTTP authentication)` };
  if (/ERR_CERT_|SEC_ERROR_|SSL_ERROR_/.test(errorText))
    return { type: 'certificate', url, message: `The certificate of ${origin} is not valid (${errorText.replace(/^net::/, '')})` };
  return undefined;
}

/**
 * Calls back when the tab's own navigation is refused for a sign-in or a certificate, however it was started, and
 * when a later navigation of the tab succeeds. A headed Chromium fails the navigation; headless browsers deliver the
 * 401 page, caught by its response; Firefox answers a 401 with the session's credentials by a second request.
 */
export function watchChallenges(page: playwright.Page, onChallenge: (challenge: SiteChallenge | undefined) => void) {
  const isMainNavigation = (request: playwright.Request) => request.isNavigationRequest() && request.frame() === page.mainFrame();
  page.on('response', response => {
    if (!isMainNavigation(response.request()))
      return;
    if (response.status() === 401 && response.headers()['www-authenticate'])
      onChallenge(challengeOf('ERR_INVALID_AUTH_CREDENTIALS', response.url()));
    else if (response.status() < 400)
      onChallenge(undefined);
  });
  page.on('requestfailed', request => {
    if (!isMainNavigation(request))
      return;
    const challenge = challengeOf(request.failure()?.errorText ?? '', request.url());
    if (challenge)
      onChallenge(challenge);
  });
}

/** The HTTP credentials of one session, one entry per origin; the browser answers that origin's challenges with it. */
export class SessionCredentials {
  private _entries: Credentials[] = [];

  async set(context: playwright.BrowserContext, url: string, username: string, password: string) {
    const origin = new URL(url).origin;
    this._entries = [...this._entries.filter(entry => entry.origin !== origin), { origin, username, password }];
    await context.setHTTPCredentials(this._entries);
  }
}

export type CertificateException = { host: string, reset(): Promise<void> };

/**
 * Opens a site with a certificate error after an explicit approval: certificate errors are ignored for this tab while
 * it stays on that host. The exception ends before the session opens another host, when the page starts a navigation
 * to another host, and after one commits (Chromium only).
 */
export async function allowCertificate(page: playwright.Page, engine: Engine, url: string): Promise<CertificateException> {
  if (engine !== 'chromium')
    throw new PlaySpanError('capability_unsupported', 'Opening a site despite a certificate error needs a Chromium session');
  const host = new URL(url).host;
  const client = await page.context().newCDPSession(page);
  await client.send('Security.setIgnoreCertificateErrors', { ignore: true });
  let ended = false;
  const elsewhere = (address: string) => new URL(address, 'about:blank').host !== host;
  const onRequest = (request: playwright.Request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() && elsewhere(request.url()))
      void exception.reset();
  };
  const onNavigated = (frame: playwright.Frame) => {
    if (frame === page.mainFrame() && elsewhere(frame.url()))
      void exception.reset();
  };
  const exception: CertificateException = {
    host,
    async reset() {
      if (ended)
        return;
      ended = true;
      page.off('request', onRequest);
      page.off('framenavigated', onNavigated);
      await client.send('Security.setIgnoreCertificateErrors', { ignore: false }).catch(() => {});
      await client.detach().catch(() => {});
    },
  };
  page.on('request', onRequest);
  page.on('framenavigated', onNavigated);
  return exception;
}

export type PdfOptions = { landscape?: boolean, printBackground?: boolean, format?: string, scale?: number, pageRanges?: string };

/** The tab printed to PDF (Chromium, also headed). */
export async function printPdf(page: playwright.Page, engine: Engine, options: PdfOptions): Promise<{ base64: string, sizeBytes: number }> {
  if (engine !== 'chromium')
    throw new PlaySpanError('capability_unsupported', 'Printing to PDF needs a Chromium session');
  const bytes = await page.pdf({
    landscape: options.landscape,
    printBackground: options.printBackground,
    format: options.format,
    scale: options.scale,
    pageRanges: options.pageRanges,
  });
  if (bytes.length > maxPdfBytes)
    throw new PlaySpanError('resource_limit', `The PDF has ${bytes.length} bytes; the limit is ${maxPdfBytes}. Print fewer pages (pageRanges).`);
  return { base64: bytes.toString('base64'), sizeBytes: bytes.length };
}
