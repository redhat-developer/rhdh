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

import { useEffect, useRef, type PropsWithChildren } from 'react';

import { coreApis, useApi } from '@backstage/frontend-plugin-api';

import { attachPseudolocalizationIfEnabled } from '../apis/pseudolocalization';

/**
 * Provider component that enables pseudo-localization when activated via
 * URL query parameter (`?pseudolocalization=true`) or app-config
 * (`i18n.pseudolocalization.enabled: true`).
 *
 * Requires the TranslationApi implementation to expose `getI18nInstance()`.
 * When the built-in NFS API is used (which does not have this method),
 * pseudo-localization is silently skipped.
 *
 * @public
 */
export const PseudoLocalizationProvider = ({
  children,
}: PropsWithChildren<{}>) => {
  const configApi = useApi(coreApis.config);
  const translationApi = useApi(coreApis.translation);
  const attached = useRef(false);

  useEffect(() => {
    if (attached.current) {
      return;
    }
    attached.current = true;

    const api = translationApi as unknown as {
      getI18nInstance?: () => unknown;
    };
    if (typeof api.getI18nInstance !== 'function') {
      return;
    }
    attachPseudolocalizationIfEnabled(api as any, configApi);
  }, [translationApi, configApi]);

  return <>{children}</>;
};
