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

test('screenshot --labels', async ({ cli, server }) => {
  server.setContent('/', `<button>Buy</button> <a href="/cart">Cart</a>`, 'text/html');
  await cli('open', server.PREFIX);

  const { output, attachments } = await cli('screenshot', '--labels');
  expect(attachments[0].name).toEqual('Screenshot of viewport');
  expect(output).toMatch(/- e\d+ — button "Buy"/);
  expect(output).toMatch(/- e\d+ — link "Cart"/);
});
