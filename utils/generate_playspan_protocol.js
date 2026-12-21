#!/usr/bin/env node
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

// Writes the PlaySpan browser service protocol as JSON Schema, generated from
// packages/playwright-core/src/tools/server/protocol.ts. Run after `npm run build`.
// With --check it only compares and exits with 1 when the checked-in file is out of date.

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const target = path.join(root, 'packages', 'playwright-core', 'src', 'tools', 'server', 'protocol.v1.schema.json');
const { tools } = require(path.join(root, 'packages', 'playwright-core', 'lib', 'coreBundle.js'));
const text = JSON.stringify(tools.playspanProtocolJSONSchema(), null, 2) + '\n';

if (process.argv.includes('--check')) {
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  if (current !== text) {
    console.error(`${path.relative(root, target)} is out of date. Run: node utils/generate_playspan_protocol.js`);
    process.exit(1);
  }
  console.log(`${path.relative(root, target)} is up to date`);
} else {
  fs.writeFileSync(target, text);
  console.log(`Wrote ${path.relative(root, target)}`);
}
