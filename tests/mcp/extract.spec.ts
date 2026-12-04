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

import { test, expect, parseResponse } from './fixtures';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

async function extract(client: Client, args: Record<string, unknown> = {}): Promise<string> {
  const response = parseResponse(await client.callTool({ name: 'browser_extract_content', arguments: args }));
  expect(response.isError).toBeFalsy();
  return response.result;
}

test('browser_extract_content returns an article as markdown', async ({ client, server }) => {
  server.setContent('/', `
    <title>Article</title>
    <nav><a href="/home">Home</a></nav>
    <main>
      <h1>Release notes</h1>
      <p>This is <strong>important</strong> and <em>new</em>, see <a href="/docs/intro?a=1#top">the docs</a>.</p>
      <h2>Install</h2>
      <p>Run <code>npm install</code> first.</p>
      <pre><code class="language-js">const a = 1;
if (a)
  run();</code></pre>
      <blockquote><p>Simple is better.</p></blockquote>
      <p><img alt="Logo" src="/logo.png"></p>
      <hr>
      <p>Line one<br>line two</p>
    </main>
    <footer>Copyright</footer>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client)).toBe(`Content root: main (the only main landmark of the page)

# Release notes

This is **important** and *new*, see [the docs](${server.PREFIX}/docs/intro?a=1#top).

## Install

Run \`npm install\` first.

\`\`\`js
const a = 1;
if (a)
  run();
\`\`\`

> Simple is better.

![Logo](${server.PREFIX}/logo.png)

---

Line one
line two`);
});

test('browser_extract_content uses the body when there is no single main element', async ({ client, server }) => {
  server.setContent('/', `
    <article><h2>First</h2><p>One.</p></article>
    <article><h2>Second</h2><p>Two.</p></article>
    <aside>Related</aside>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client)).toBe(`Content root: body (the page has no main landmark and 2 articles)

## First

One.

## Second

Two.

Related`);
});

test('browser_extract_content renders nested lists', async ({ client, server }) => {
  server.setContent('/', `
    <main>
      <ul>
        <li>Fruit
          <ul>
            <li>Apple</li>
            <li>Pear
              <ol start="3"><li>Green</li><li>Yellow</li></ol>
            </li>
          </ul>
        </li>
        <li><a href="/veg">Vegetables</a></li>
      </ul>
    </main>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client)).toContain(`
- Fruit
  - Apple
  - Pear
    3. Green
    4. Yellow
- [Vegetables](${server.PREFIX}/veg)`);
});

test('browser_extract_content renders a table with a header', async ({ client, server }) => {
  server.setContent('/', `
    <main>
      <table>
        <caption>Prices</caption>
        <thead><tr><th>Name</th><th>Price</th></tr></thead>
        <tbody>
          <tr><td>Tea</td><td>3 | 4</td></tr>
          <tr><td><b>Coffee</b></td><td>5</td></tr>
        </tbody>
      </table>
    </main>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client)).toContain(`
Prices

| Name | Price |
| --- | --- |
| Tea | 3 \\| 4 |
| **Coffee** | 5 |`);
});

test('browser_extract_content returns tables as JSON', async ({ client, server }) => {
  server.setContent('/', `
    <table id="spans">
      <thead>
        <tr><th rowspan="2">City</th><th colspan="2">2024</th></tr>
        <tr><th>Q1</th><th>Q2</th></tr>
      </thead>
      <tbody>
        <tr><td rowspan="2">Oslo</td><td>1</td><td>2</td></tr>
        <tr><td colspan="2">n/a</td></tr>
      </tbody>
    </table>
    <table id="plain">
      <caption>Settings</caption>
      <tr><th>Key</th><th>Value</th></tr>
      <tr><td>a</td><td>b</td></tr>
    </table>
    <table id="no-header"><tr><td>x</td><td>y</td></tr></table>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  const result = await extract(client, { format: 'tables' });
  const lines = result.split('\n');
  expect(lines.slice(0, 2)).toEqual([
    'Content root: body (the page has no main landmark and no article)',
    'Tables: 3',
  ]);
  expect(JSON.parse(lines.slice(2).join('\n'))).toEqual([
    {
      headers: ['City', '2024 / Q1', '2024 / Q2'],
      rows: [
        ['Oslo', '1', '2'],
        ['Oslo', 'n/a', 'n/a'],
      ],
    },
    { caption: 'Settings', headers: ['Key', 'Value'], rows: [['a', 'b']] },
    { headers: [], rows: [['x', 'y']] },
  ]);
});

test('browser_extract_content skips hidden content', async ({ client, server }) => {
  server.setContent('/', `
    <main>
      <p>Visible text</p>
      <p style="display: none">display none</p>
      <p style="visibility: hidden">visibility hidden <span style="visibility: visible">visible child</span></p>
      <p hidden>hidden attribute</p>
      <span aria-hidden="true" style="position: absolute; width: 1px; height: 1px; overflow: hidden">aria hidden clipped</span>
      <p aria-hidden="true">aria hidden rendered</p>
      <details><summary>Summary</summary>collapsed details</details>
      <script>document.title = 'script text';</script>
      <style>.style-text { color: red; }</style>
      <template><p>template text</p></template>
    </main>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client, { format: 'text' })).toBe(`Content root: main (the only main landmark of the page)

Visible text

visible child

aria hidden rendered

Summary`);
});

test('browser_extract_content limits the content to the target', async ({ client, server }, testInfo) => {
  server.setContent('/', `
    <main>
      <h1>Title</h1>
      <section id="one"><h2>One</h2><p>First section.</p></section>
      <section id="two"><h2>Two</h2><p>Second section.</p></section>
    </main>
  `, 'text/html');
  const { snapshot } = parseResponse(await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } }), testInfo.outputPath());
  const ref = /heading "Two" \[level=2\] \[ref=(e\d+)\]/.exec(snapshot)![1];

  expect(await extract(client, { target: '#two' })).toBe(`Content root: section#two (the target element)

## Two

Second section.`);
  expect(await extract(client, { target: ref, element: 'Second heading' })).toBe(`Content root: h2 (the target element)

## Two`);
});

test('browser_extract_content reads open shadow roots', async ({ client, server }) => {
  server.setContent('/', `
    <main>
      <my-card><span slot="title">Slotted title</span><p>Slotted body</p></my-card>
    </main>
    <script>
      customElements.define('my-card', class extends HTMLElement {
        constructor() {
          super();
          this.attachShadow({ mode: 'open' }).innerHTML = '<style>h2 { color: red; }</style><h2><slot name="title">Fallback title</slot></h2><div><slot></slot></div><p>Shadow footer</p>';
        }
      });
    </script>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client)).toBe(`Content root: main (the only main landmark of the page)

## Slotted title

Slotted body

Shadow footer`);
});

test('browser_extract_content includes same-origin and cross-origin iframes', async ({ client, server }) => {
  server.setContent('/same.html', `<h2>Same origin frame</h2><table><tr><th>In</th></tr><tr><td>frame</td></tr></table>`, 'text/html');
  server.setContent('/cross.html', `<main><p>Cross origin <a href="/next">frame</a></p></main><p>Outside of main</p>`, 'text/html');
  server.setContent('/', `
    <main>
      <p>Before</p>
      <iframe src="/same.html"></iframe>
      <iframe src="${server.CROSS_PROCESS_PREFIX}/cross.html"></iframe>
      <iframe src="/same.html" style="display: none"></iframe>
      <p>After</p>
    </main>
  `, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client)).toBe(`Content root: main (the only main landmark of the page)

Before

## Same origin frame

| In |
| --- |
| frame |

Cross origin [frame](${server.CROSS_PROCESS_PREFIX}/next)

Outside of main

After`);
});

test('browser_extract_content saves the content to a file', async ({ startClient, server }, testInfo) => {
  const { client } = await startClient({
    config: { outputDir: testInfo.outputPath('output') },
  });
  server.setContent('/', `<main><h1>Saved</h1><p>To a file.</p></main>`, 'text/html');
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX } });

  expect(await extract(client, { filename: 'content.md' })).toBe(`Content root: main (the only main landmark of the page)
- [Extracted content](./content.md)`);
  expect(await fs.promises.readFile(testInfo.outputPath('content.md'), 'utf-8')).toBe(`# Saved

To a file.`);
});
