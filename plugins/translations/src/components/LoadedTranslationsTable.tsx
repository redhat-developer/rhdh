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
import { useMemo } from 'react';

import { Table } from '@backstage/core-components';
import { coreApis, useApi } from '@backstage/frontend-plugin-api';

import type { i18n as I18n, Resource } from 'i18next';

import { useTranslation } from '../hooks/useTranslation';

function getI18nInstance(translationApi: unknown): I18n | undefined {
  const api = translationApi as { getI18nInstance?: () => I18n };
  return typeof api.getI18nInstance === 'function'
    ? api.getI18nInstance()
    : undefined;
}

interface Row {
  ref: string;
  key: string;
  [lang: string]: string | undefined;
}

// From https://github.com/backstage/backstage/blob/89f191b72c154e3f0bde70548a7bccbb23af8de0/plugins/user-settings/src/components/General/UserSettingsLanguageToggle.tsx#L68
const getLanguageDisplayName = (language: string) => {
  try {
    const names = new Intl.DisplayNames([language], {
      type: 'language',
    });
    const languageDisplayName = names.of(language);
    if (languageDisplayName) {
      return `${languageDisplayName} (${language})`;
    }
    return language;
  } catch {
    // Intl.DisplayNames throws RangeError for unsupported/invalid tags.
    return language;
  }
};

const getTranslation = (
  resources: Resource,
  lang: string,
  ref: string,
  key: string,
) => {
  const resourceLang = resources[lang];
  const resourceKey = resourceLang?.[ref];
  const translation =
    typeof resourceKey === 'object' ? resourceKey?.[key] : undefined;
  return translation;
};

const buildRow = (
  resources: Resource,
  languages: string[],
  ref: string,
  key: string,
): Row =>
  languages.reduce(
    (row, lang) => {
      row[lang] = getTranslation(resources, lang, ref, key);
      return row;
    },
    { ref, key } as Row,
  );

const hasEnglishKey = (resources: Resource, ref: string, key: string) => {
  const resourceKey = resources.en?.[ref];
  return typeof resourceKey === 'object' && Boolean(resourceKey?.[key]);
};

const collectRowsFromEnglish = (
  resources: Resource,
  languages: string[],
): Row[] => {
  const rows: Row[] = [];
  if (!resources.en) {
    return rows;
  }
  for (const ref of Object.keys(resources.en)) {
    for (const key of Object.keys(resources.en[ref])) {
      rows.push(buildRow(resources, languages, ref, key));
    }
  }
  return rows;
};

const collectRowsFromOtherLanguages = (
  resources: Resource,
  languages: string[],
  rows: Row[],
): void => {
  for (const otherLang of Object.keys(resources)) {
    if (otherLang === 'en') {
      continue;
    }
    for (const ref of Object.keys(resources[otherLang])) {
      for (const key of Object.keys(resources[otherLang][ref])) {
        if (hasEnglishKey(resources, ref, key)) {
          continue;
        }
        const existingRow = rows.find(r => r.ref === ref && r.key === key);
        if (existingRow) {
          for (const lang of languages) {
            existingRow[lang] = getTranslation(resources, lang, ref, key);
          }
          continue;
        }
        rows.push(buildRow(resources, languages, ref, key));
      }
    }
  }
};

export const LoadedTranslationsTable = () => {
  const { t } = useTranslation();
  const appLanguageApi = useApi(coreApis.appLanguage);
  const translationApi = useApi(coreApis.translation);
  const i18n = getI18nInstance(translationApi);

  const resources = i18n?.store.data;

  // Prefer configured app languages, always listing English first for stable columns.
  const showLanguages = useMemo(
    () =>
      i18n
        ? [
            'en',
            ...appLanguageApi
              .getAvailableLanguages()
              .languages.filter(lang => lang !== 'en'),
          ]
        : [],
    [appLanguageApi, i18n],
  );

  const columns = useMemo(
    () =>
      i18n
        ? [
            { title: t('table.headers.refId'), field: 'ref' },
            { title: t('table.headers.key'), field: 'key' },
            ...showLanguages.map(lang => ({
              title: getLanguageDisplayName(lang),
              field: lang,
            })),
          ]
        : [],
    [showLanguages, t, i18n],
  );

  const data = useMemo(() => {
    if (!resources) {
      return [];
    }
    const rows = collectRowsFromEnglish(resources, showLanguages);
    collectRowsFromOtherLanguages(resources, showLanguages, rows);
    return rows;
  }, [resources, showLanguages]);

  if (!i18n) {
    return (
      <Table
        title={(t as any)('table.title', { count: 0 })}
        columns={[]}
        data={[]}
        emptyContent={
          <span>
            Translation resource data is not available with the built-in
            TranslationApi.
          </span>
        }
      />
    );
  }

  return (
    <Table
      title={(t as any)('table.title', { count: data.length })}
      columns={columns}
      data={data}
      options={{
        pageSize: 10,
        pageSizeOptions: [10, 25, 100],
      }}
    />
  );
};
