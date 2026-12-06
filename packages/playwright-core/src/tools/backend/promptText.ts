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

// A person reads the text of an elicitation and makes a decision from it. A part of that text comes
// from the model or from the page. These functions make sure that such a part cannot look like
// a line of the server, and cannot move the lines of the server out of view.

// Control characters, format characters (this includes the bidirectional controls),
// line separators and paragraph separators.
const invisibleCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const invisibleCharactersExceptLineFeed = /(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function visibleEscape(character: string): string {
  return `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`;
}

// Replaces each character that changes the layout of the text with a visible escape, for example <U+202E>.
export function escapeInvisibleCharacters(text: string, options: { keepLineFeed?: boolean } = {}): string {
  return text.replace(options.keepLineFeed ? invisibleCharactersExceptLineFeed : invisibleCharacters, visibleEscape);
}

// Cuts the text at a fixed length and tells how much is not shown.
export function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength)
    return text;
  let end = maxLength;
  // Do not cut a surrogate pair in two.
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF)
    --end;
  return `${text.substring(0, end)}... (${text.length - end} more characters)`;
}

// One line of text from the model or from the page, safe to show next to the lines of the server.
export function promptLine(text: string, maxLength: number): string {
  return escapeInvisibleCharacters(cutText(text, maxLength));
}

type JSONValue = unknown;

function mapStrings(value: JSONValue, map: (text: string) => string): JSONValue {
  if (typeof value === 'string')
    return map(value);
  if (Array.isArray(value))
    return value.map(item => mapStrings(item, map));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [map(key), mapStrings(item, map)]));
  return value;
}

// A JSON dump of a value from the model. `prepare` runs on each string before the string is cut,
// so that a secret is replaced as a whole and not cut in two.
export function promptJSON(value: JSONValue, options: { maxStringLength: number, maxLength: number, prepare?: (text: string) => string }): string {
  const mapped = mapStrings(value, text => cutText(options.prepare ? options.prepare(text) : text, options.maxStringLength));
  // JSON.stringify escapes U+0000 to U+001F inside strings, so each line feed in its output is a part
  // of the layout. It does not escape U+0085, U+2028, U+2029 and the bidirectional controls.
  const json = JSON.stringify(mapped, null, 2) ?? 'null';
  return escapeInvisibleCharacters(cutText(json, options.maxLength), { keepLineFeed: true });
}
