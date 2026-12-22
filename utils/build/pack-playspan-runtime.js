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

// Writes a self-contained PlaySpan Server runtime that another application can ship and start as its own
// process: the built playwright-core package without sources and types, the protocol schema, and a manifest
// with the SHA-256 of every file. No browser is included; the runtime installs one with its own installer
// (`node cli.js install --no-shell chromium`). Run after `npm run build`.
//
//   node utils/build/pack-playspan-runtime.js [--out <dir>] [--archive]
//
// --archive also writes <dir>.tgz next to the directory and prints its SHA-256.

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const packageDir = path.join(root, 'packages', 'playwright-core');
const schemaFile = path.join(packageDir, 'src', 'tools', 'server', 'protocol.v1.schema.json');

const entries = ['package.json', 'cli.js', 'index.js', 'index.mjs', 'browsers.json', 'ThirdPartyNotices.txt', 'bin', 'lib'];
// The licence files come from the repository root: the package holds copies only after workspace tooling ran, so a
// clean build would ship without them and its manifest would differ from a build in a used checkout.
const rootEntries = ['LICENSE', 'NOTICE'];

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory())
      files.push(...listFiles(dir, relative));
    else if (entry.isFile())
      files.push(relative);
  }
  return files.sort();
}

function gitCommit() {
  try {
    const commit = childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const dirty = childProcess.execFileSync('git', ['status', '--porcelain', '--', 'packages/playwright-core'], { cwd: root, encoding: 'utf8' }).trim();
    return { commit, dirty: dirty.length > 0 };
  } catch {
    return { commit: 'unknown', dirty: true };
  }
}

function main() {
  const out = path.resolve(argument('--out') ?? path.join(root, 'out', 'playspan-runtime'));
  if (!fs.existsSync(path.join(packageDir, 'lib', 'entry', 'playspanServer.js')))
    throw new Error('packages/playwright-core/lib is not built; run "npm run build" first');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const entry of entries) {
    const source = path.join(packageDir, entry);
    if (fs.existsSync(source))
      fs.cpSync(source, path.join(out, entry), { recursive: true });
  }
  for (const entry of rootEntries)
    fs.copyFileSync(path.join(root, entry), path.join(out, entry));
  fs.copyFileSync(schemaFile, path.join(out, 'protocol.v1.schema.json'));

  const packageJSON = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  const { commit, dirty } = gitCommit();
  const files = Object.fromEntries(listFiles(out).map(file => [file, sha256(path.join(out, file))]));
  const manifest = {
    name: 'playspan-runtime',
    version: packageJSON.version,
    commit,
    dirty,
    protocol: 1,
    schemaSha256: sha256(schemaFile),
    entry: 'lib/entry/playspanServer.js',
    installer: 'cli.js',
    files,
  };
  fs.writeFileSync(path.join(out, 'playspan-runtime.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Wrote ${path.relative(process.cwd(), out)} (${Object.keys(files).length} files, commit ${commit.slice(0, 12)}${dirty ? ', with local changes' : ''})`);

  if (process.argv.includes('--archive')) {
    const archive = out + '.tgz';
    childProcess.execFileSync('tar', ['-czf', archive, '-C', path.dirname(out), path.basename(out)], { stdio: 'inherit' });
    console.log(`Wrote ${path.relative(process.cwd(), archive)} sha256 ${sha256(archive)}`);
  }
}

main();
