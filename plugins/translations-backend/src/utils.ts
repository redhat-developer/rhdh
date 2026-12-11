/*
 * Copyright Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMessageMap(messages: unknown): boolean {
  if (!isPlainObject(messages)) {
    return false;
  }
  return Object.entries(messages).every(
    ([key, value]) => typeof key === 'string' && typeof value === 'string',
  );
}

function isLocaleMap(locales: unknown): boolean {
  if (!isPlainObject(locales)) {
    return false;
  }
  return Object.entries(locales).every(
    ([locale, messages]) =>
      typeof locale === 'string' && isMessageMap(messages),
  );
}

export function isValidJSONTranslation(json: Record<string, any>): boolean {
  if (!isPlainObject(json)) {
    return false;
  }

  return Object.entries(json).every(
    ([pluginRef, locales]) =>
      typeof pluginRef === 'string' && isLocaleMap(locales),
  );
}

export function deepMergeTranslations(
  target: Record<string, any>,
  source: Record<string, any>,
): Record<string, any> {
  for (const key of Object.keys(source)) {
    // Customer-mounted catalogs must not pollute Object.prototype.
    // Inline equality checks (not a Set) so CodeQL recognizes the sanitizer.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }

    const sourceValue = source[key];
    if (isPlainObject(sourceValue)) {
      // Only recurse into own properties of the destination so prototype-chain
      // values cannot be reached through recursive merge.
      const targetValue =
        Object.prototype.hasOwnProperty.call(target, key) &&
        isPlainObject(target[key])
          ? target[key]
          : {};
      target[key] = deepMergeTranslations(targetValue, sourceValue);
    } else {
      target[key] = sourceValue;
    }
  }
  return target;
}
