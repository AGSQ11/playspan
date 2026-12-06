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

import { test, expect } from './fixtures';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

test.use({
  mcpCaps: ['network'],
});

const headlessNote = `- The browser is headless, so the user cannot see the page. Tell the user that there are two options: start the server in headed mode (without --headless, and on Linux with a display), or connect to the user's browser with --extension.`;
const askHumanNote = `- To hand it to the user, call browser_ask_human and ask the user to solve it in the browser window, then continue.`;
const chatNote = `- To hand it to the user, ask the user in the chat to solve it in the browser window, then continue.`;
const oneTimeNote = `- This note is given one time for this page.`;

// Serves the widget from the browser route, so that no request reaches the real CAPTCHA service.
async function mockWidgetHost(client: Client, pattern: string) {
  await client.callTool({
    name: 'browser_route',
    arguments: { pattern, body: '<body>I am not a robot</body>', contentType: 'text/html' },
  });
}

const widgetNote = (provider: string) => `- The page has a ${provider} widget. If it blocks the task, do not try to solve it, hand it to the user.`;
const challengeNote = (provider: string) => `- The page shows a ${provider} challenge. Do not try to solve it, hand it to the user.`;

// The default test client has no elicitation support.
const handOffNote = (mcpHeadless: boolean) => `${mcpHeadless ? headlessNote : chatNote}\n${oneTimeNote}`;

const widgetFrames = [
  { provider: 'reCAPTCHA', host: 'https://www.google.com/**', url: 'https://www.google.com/recaptcha/api2/anchor?k=sitekey&size=normal', note: widgetNote },
  { provider: 'reCAPTCHA', host: 'https://www.recaptcha.net/**', url: 'https://www.recaptcha.net/recaptcha/enterprise/anchor?k=sitekey', note: widgetNote },
  { provider: 'reCAPTCHA', host: 'https://www.recaptcha.net/**', url: 'https://www.recaptcha.net/recaptcha/enterprise/bframe?k=sitekey', note: challengeNote },
  { provider: 'hCaptcha', host: 'https://newassets.hcaptcha.com/**', url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox', note: widgetNote },
  { provider: 'hCaptcha', host: 'https://newassets.hcaptcha.com/**', url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge&id=1', note: challengeNote },
  { provider: 'Cloudflare Turnstile', host: 'https://challenges.cloudflare.com/**', url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/0/x/', note: widgetNote },
  { provider: 'Arkose Labs FunCaptcha', host: 'https://client-api.arkoselabs.com/**', url: 'https://client-api.arkoselabs.com/fc/assets/ec-game-core/game-core/1.0/standard/index.html', note: widgetNote },
];

for (const { provider, host, url, note } of widgetFrames) {
  test(`navigation reports the ${provider} frame ${new URL(url).hostname}${new URL(url).pathname.replace(/.*\//, '/')}${new URL(url).hash.replace(/&.*/, '')}`, async ({ client, server, mcpHeadless }) => {
    await mockWidgetHost(client, host);
    server.setContent('/', `<title>Login</title><h1>Sign in</h1><iframe src="${url}" width="300" height="80"></iframe>`, 'text/html');

    expect(await client.callTool({
      name: 'browser_navigate',
      arguments: { url: server.PREFIX },
    })).toHaveResponse({
      captcha: `${note(provider)}\n${handOffNote(mcpHeadless)}`,
      snapshot: expect.stringContaining(`heading "Sign in"`),
    });
  });
}

test('action reports a CAPTCHA that it opens', async ({ client, server }) => {
  await mockWidgetHost(client, 'https://www.google.com/**');
  server.setContent('/', `
    <title>Login</title>
    <button onclick="document.body.insertAdjacentHTML('beforeend', '<iframe src=&quot;https://www.google.com/recaptcha/api2/bframe?k=sitekey&quot; width=400 height=580></iframe>')">Sign in</button>
  `, 'text/html');
  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: undefined,
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Sign in', target: 'e2' },
  })).toHaveResponse({
    captcha: expect.stringContaining('- The page shows a reCAPTCHA challenge. Do not try to solve it, hand it to the user.'),
  });
});

test('attached browser gets the note to call browser_ask_human', async ({ cdpServer, startClient, server }) => {
  await cdpServer.start();
  const { client } = await startClient({ args: [`--cdp-endpoint=${cdpServer.endpoint}`], elicitation: () => ({ action: 'decline' }) });
  await mockWidgetHost(client, 'https://newassets.hcaptcha.com/**');
  server.setContent('/', `<title>Login</title><iframe src="https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox" width="300" height="80"></iframe>`, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: `${widgetNote('hCaptcha')}\n${askHumanNote}\n${oneTimeNote}`,
  });
});

test('challenge that the widget renders into the page is reported', async ({ client, server }) => {
  await client.callTool({
    name: 'browser_route',
    arguments: { pattern: 'https://static.geetest.com/**', body: '', contentType: 'text/javascript' },
  });
  server.setContent('/', `
    <title>Login</title>
    <script src="https://static.geetest.com/v4/gt4.js"></script>
    <div class="geetest_box" style="width: 300px; height: 200px">Slide to complete the puzzle</div>
  `, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: expect.stringContaining('- The page shows a GeeTest challenge. Do not try to solve it, hand it to the user.'),
  });
});

test('widget script without a challenge is not reported', async ({ client, server }) => {
  await client.callTool({
    name: 'browser_route',
    arguments: { pattern: 'https://static.geetest.com/**', body: '', contentType: 'text/javascript' },
  });
  server.setContent('/', `
    <title>Login</title>
    <script src="https://static.geetest.com/v4/gt4.js"></script>
    <div class="geetest_box" style="display: none">Slide to complete the puzzle</div>
  `, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: undefined,
    page: expect.stringContaining('- Page Title: Login'),
  });
});

test('invisible widget is not reported', async ({ client, server }) => {
  await mockWidgetHost(client, 'https://www.google.com/**');
  server.setContent('/', `<title>Login</title><iframe src="https://www.google.com/recaptcha/api2/anchor?k=sitekey&size=invisible" width="256" height="60"></iframe>`, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: undefined,
    page: expect.stringContaining('- Page Title: Login'),
  });
});

test('hidden challenge frame is not reported', async ({ client, server }) => {
  await mockWidgetHost(client, 'https://www.google.com/**');
  server.setContent('/', `
    <title>Login</title>
    <div style="visibility: hidden; position: absolute; top: -10000px">
      <iframe src="https://www.google.com/recaptcha/api2/bframe?k=sitekey" width="400" height="580"></iframe>
    </div>
  `, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: undefined,
    page: expect.stringContaining('- Page Title: Login'),
  });
});

test('frame of another host with a similar URL is not reported', async ({ client, server }) => {
  await mockWidgetHost(client, 'https://notgoogle.com/**');
  server.setContent('/', `<title>Login</title><iframe src="https://notgoogle.com/recaptcha/api2/anchor?k=sitekey" width="300" height="80"></iframe>`, 'text/html');

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: undefined,
    page: expect.stringContaining('- Page Title: Login'),
  });
});

test('page without a CAPTCHA gets no note', async ({ client, server }) => {
  server.setContent('/', `<title>Login</title><h1>Sign in</h1><iframe src="/hello-world" width="300" height="80"></iframe>`, 'text/html');

  const response = await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
  expect(response).toHaveResponse({
    captcha: undefined,
    snapshot: expect.stringContaining(`heading "Sign in"`),
  });
  expect(response.content[0].text).not.toContain('CAPTCHA');
});

test('CAPTCHA note is given one time for a document', async ({ client, server }) => {
  await mockWidgetHost(client, 'https://www.google.com/**');
  server.setContent('/', `<title>Login</title><button>Sign in</button><iframe src="https://www.google.com/recaptcha/api2/anchor?k=sitekey" width="300" height="80"></iframe>`, 'text/html');
  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: expect.stringContaining('- The page has a reCAPTCHA widget.'),
  });

  // The widget stays in the page, for example after the user passed it. The next responses do not repeat the note.
  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Sign in', target: 'e2' },
  })).toHaveResponse({
    captcha: undefined,
    snapshot: expect.stringContaining(`button "Sign in"`),
  });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    captcha: undefined,
    inlineSnapshot: expect.stringContaining(`button "Sign in"`),
  });
});

test('CAPTCHA note is given again after a navigation to a new document', async ({ client, server }) => {
  await mockWidgetHost(client, 'https://www.google.com/**');
  const page = `<title>Login</title><iframe src="https://www.google.com/recaptcha/api2/anchor?k=sitekey" width="300" height="80"></iframe>`;
  server.setContent('/', page, 'text/html');
  server.setContent('/next', page, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });
  expect(await client.callTool({ name: 'browser_snapshot' })).toHaveResponse({
    captcha: undefined,
  });

  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX + '/next' },
  })).toHaveResponse({
    captcha: expect.stringContaining('- The page has a reCAPTCHA widget.'),
  });
});

test('challenge frame is reported after the widget of the same document', async ({ client, server }) => {
  await mockWidgetHost(client, 'https://www.google.com/**');
  server.setContent('/', `
    <title>Login</title>
    <iframe src="https://www.google.com/recaptcha/api2/anchor?k=sitekey" width="300" height="80"></iframe>
    <button onclick="document.body.insertAdjacentHTML('beforeend', '<iframe src=&quot;https://www.google.com/recaptcha/api2/bframe?k=sitekey&quot; width=400 height=580></iframe>')">Sign in</button>
  `, 'text/html');
  expect(await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  })).toHaveResponse({
    captcha: expect.stringContaining('- The page has a reCAPTCHA widget. If it blocks the task, do not try to solve it, hand it to the user.'),
  });

  expect(await client.callTool({
    name: 'browser_click',
    arguments: { element: 'Sign in', target: 'e3' },
  })).toHaveResponse({
    captcha: expect.stringContaining('- The page shows a reCAPTCHA challenge. Do not try to solve it, hand it to the user.'),
  });
});

test('client without elicitation gets the note to ask the user in the chat', async ({ cdpServer, startClient, server }) => {
  await cdpServer.start();
  const { client } = await startClient({ args: [`--cdp-endpoint=${cdpServer.endpoint}`] });
  await mockWidgetHost(client, 'https://newassets.hcaptcha.com/**');
  server.setContent('/', `<title>Login</title><iframe src="https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge" width="400" height="600"></iframe>`, 'text/html');

  const response = await client.callTool({
    name: 'browser_navigate',
    arguments: { url: server.PREFIX },
  });
  expect(response).toHaveResponse({
    captcha: `- The page shows a hCaptcha challenge. Do not try to solve it, hand it to the user.\n${chatNote}\n${oneTimeNote}`,
  });
  expect(response.content[0].text).not.toContain('browser_ask_human');
});
