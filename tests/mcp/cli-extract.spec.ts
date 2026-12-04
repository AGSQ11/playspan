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

import { test, expect } from './cli-fixtures';

const articlePage = `
  <main>
    <h1>Groceries</h1>
    <p>Buy <a href="/apples">apples</a>.</p>
    <table><tr><th>Item</th><th>Count</th></tr><tr><td>Apples</td><td>3</td></tr></table>
  </main>
`;

test('extract page content as markdown', async ({ cli, server }) => {
  server.setContent('/', articlePage, 'text/html');
  await cli('open', server.PREFIX);

  const { output } = await cli('extract');
  expect(output).toContain('Content root: main (the only main landmark of the page)');
  expect(output).toContain('# Groceries');
  expect(output).toContain(`Buy [apples](${server.PREFIX}/apples).`);
});

test('extract tables of an element', async ({ cli, server }) => {
  server.setContent('/', articlePage, 'text/html');
  await cli('open', server.PREFIX);

  const { output } = await cli('extract', 'table', '--format=tables');
  expect(output).toContain('Content root: table (the target element)');
  expect(output).toContain('"headers": ["Item", "Count"]');
  expect(output).toContain('["Apples", "3"]');
});
