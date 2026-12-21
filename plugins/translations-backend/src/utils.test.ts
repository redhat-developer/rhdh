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
import { deepMergeTranslations, isValidJSONTranslation } from './utils';

describe('isValidJSONTranslation', () => {
  it('should return true for a valid JSON translation object', () => {
    const validJson = {
      'plugin.npm.translation-ref': {
        en: {
          'infoCard.title': 'NPM Packet JSON {{packageName}}',
        },
        de: {
          'infoCard.title': 'NPM Pakettt JSON {{packageName}}',
        },
        zh: {
          'infoCard.title': 'NPM 包 JSON {{packageName}}',
        },
      },
    };

    expect(isValidJSONTranslation(validJson)).toBe(true);
  });

  it('should return false for invalid JSON translation object', () => {
    expect(isValidJSONTranslation(null as any)).toBe(false);
    expect(isValidJSONTranslation('string' as any)).toBe(false);
    expect(isValidJSONTranslation(42 as any)).toBe(false);
    const invalidJson = {
      'plugin.npm.translation-ref': 'not-an-object',
    };
    expect(isValidJSONTranslation(invalidJson)).toBe(false);
    const invalidJson2 = {
      'plugin.npm.translation-ref': {
        en: 'not-an-object',
      },
    };
    expect(isValidJSONTranslation(invalidJson2)).toBe(false);
  });
});

describe('deepMergeTranslations', () => {
  it('should merge translations', () => {
    const target = {
      'plugin.npm.translation-ref': {
        en: { 'infoCard.title': 'NPM Packet JSON {{packageName}}' },
        de: { 'infoCard.title': 'NPM Pakettt JSON {{packageName}}' },
      },
    };
    const source = {
      'plugin.npm.translation-ref': {
        fr: { 'infoCard.title': 'NPM Paquet JSON {{packageName}}' },
        en: { 'infoCard.description': 'Description for {{packageName}}' },
      },
    };

    const result = deepMergeTranslations({ ...target }, source);

    expect(result).toEqual({
      'plugin.npm.translation-ref': {
        en: {
          'infoCard.title': 'NPM Packet JSON {{packageName}}',
          'infoCard.description': 'Description for {{packageName}}',
        },
        de: {
          'infoCard.title': 'NPM Pakettt JSON {{packageName}}',
        },
        fr: {
          'infoCard.title': 'NPM Paquet JSON {{packageName}}',
        },
      },
    });
  });

  it('should handle empty source', () => {
    const target = { hello: 'world' };
    const source = {};

    const result = deepMergeTranslations({ ...target }, source);

    expect(result).toEqual({ hello: 'world' });
  });

  it('should handle empty target', () => {
    const target = {};
    const source = { hello: 'world' };

    const result = deepMergeTranslations({ ...target }, source);

    expect(result).toEqual({ hello: 'world' });
  });

  it('should ignore prototype-pollution keys from untrusted catalogs', () => {
    const target: Record<string, any> = { safe: { en: { a: '1' } } };
    const source = JSON.parse(
      '{"safe":{"en":{"b":"2"}},"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"prototype":{"y":1}}',
    );

    const result = deepMergeTranslations(target, source);

    expect(result).toEqual({
      safe: { en: { a: '1', b: '2' } },
    });
    expect(({} as any).polluted).toBeUndefined();
    expect(({} as any).x).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(
      false,
    );
  });
});
