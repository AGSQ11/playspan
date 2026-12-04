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

import * as z from 'zod';
import { defineTool } from './tool';
import { elicit, formatTimeout } from './elicitation';

export const askHumanToolName = 'browser_ask_human';

// This tool does not use the page, so it also works while a dialog or a file chooser is open.
const askHuman = defineTool({
  capability: 'core',

  schema: {
    name: askHumanToolName,
    title: 'Ask the user',
    description: 'Ask the user a question and wait for the answer. Use it to get a decision before a risky step, or to hand over a step that only a person can do in the browser window, such as a CAPTCHA. Do not use it to ask for passwords or other secrets.',
    inputSchema: z.object({
      question: z.string().describe('Question or request to show to the user'),
      choices: z.array(z.string()).optional().describe('Answers that the user picks from. Without it, the user types the answer.'),
    }),
    type: 'readOnly',
  },

  handle: async (context, params, response, signal, client) => {
    const outcome = await elicit(client, {
      message: params.question,
      requestedSchema: {
        type: 'object',
        properties: {
          answer: params.choices?.length ? { type: 'string', title: 'Answer', enum: params.choices } : { type: 'string', title: 'Answer' },
        },
        required: ['answer'],
      },
    }, signal);
    switch (outcome.action) {
      case 'accept':
        response.addTextResult(`The user answered: ${outcome.content.answer ?? ''}`);
        // The user can change the page while the question is open.
        if (context.currentTab())
          response.setIncludeSnapshot();
        break;
      case 'decline':
        response.addTextResult('The user declined to answer.');
        break;
      case 'cancel':
        response.addTextResult('The user dismissed the question without an answer.');
        break;
      case 'unsupported':
        response.addError('This MCP client does not support elicitation, so this tool cannot reach the user. Ask the user in the chat instead.');
        break;
      case 'timeout':
        response.addError(`The user gave no answer within ${formatTimeout(outcome.timeout)}. Ask the user in the chat instead.`);
        break;
      case 'error':
        response.addError(`The question did not reach the user: ${outcome.message}`);
        break;
    }
  },
});

export default [
  askHuman,
];
