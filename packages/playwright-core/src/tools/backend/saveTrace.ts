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

import path from 'path';

import { gracefullyCloseSet } from '@utils/processLauncher';

import type { Context, TraceInfo } from './context';

// Saves the trace that the context records for the whole session, see the `saveTrace` config option.
export class TraceSaver {
  private _context: Context;
  private _name: string;
  private _saved: Promise<TraceInfo[]> | undefined;
  private _onExit = async () => {
    await this.save();
  };

  constructor(context: Context, name: string) {
    this._context = context;
    this._name = name;
    // On SIGINT, SIGTERM and stdin close the server closes the browsers and exits, it does not dispose the contexts.
    gracefullyCloseSet.add(this._onExit);
  }

  async dispose() {
    gracefullyCloseSet.delete(this._onExit);
    await this.save().catch(() => {});
  }

  // The output budget of `outputMaxSize` must not delete the files of the session trace.
  // All traces of the folder have their resources in one `resources` folder.
  keepsFile(outputDir: string, file: string): boolean {
    const relative = path.relative(path.join(outputDir, 'traces'), file);
    if (relative.startsWith('..') || path.isAbsolute(relative))
      return false;
    return relative.startsWith(this._name) || relative.startsWith('resources' + path.sep);
  }

  // Stops the recording and reports the trace files on stderr. Later calls give the traces of the first call.
  save(): Promise<TraceInfo[]> {
    this._saved ??= this._save();
    return this._saved;
  }

  private async _save(): Promise<TraceInfo[]> {
    const traces = [...this._context.traces()];
    // The trace is written to the disk while it is recorded, so it is complete also when the browser is already closed.
    await this._context.stopTracing().catch(() => {});
    if (!traces.length)
      return traces;
    const tracesDir = await this._context.outputFile({ prefix: '', suggestedFilename: 'traces', ext: '' }, { origin: 'code' });
    for (const trace of traces) {
      // eslint-disable-next-line no-console
      console.error(`Trace saved: ${path.join(tracesDir, trace.name + '.trace')}`);
    }
    return traces;
  }
}
