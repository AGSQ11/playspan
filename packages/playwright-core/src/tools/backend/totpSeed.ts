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

// Returns the seed of an otpauth:// URI as the URI has it, or undefined when the value is not such a URI.
export function otpauthSeed(secretValue: string): string | undefined {
  const text = secretValue.trim();
  if (!/^otpauth:/i.test(text) || !URL.canParse(text))
    return undefined;
  return new URL(text).searchParams.get('secret') || undefined;
}

// The forms in which a page with the setup of two-factor authentication shows a base32 seed:
// as it is written, in upper case, in lower case, and in blocks of 4 characters with spaces.
// The longer forms come first, so that a replacement of text finds them before their parts.
export function totpSeedForms(seed: string): string[] {
  const compact = seed.replace(/[\s-]/g, '').replace(/=+$/, '');
  const grouped = compact.match(/.{1,4}/g)?.join(' ') ?? '';
  const forms = new Set<string>();
  for (const form of [seed.trim(), compact, grouped]) {
    if (!form)
      continue;
    forms.add(form);
    forms.add(form.toUpperCase());
    forms.add(form.toLowerCase());
  }
  return [...forms].sort((a, b) => b.length - a.length);
}
