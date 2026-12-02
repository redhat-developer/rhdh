import type { ConfigApi } from '@backstage/core-plugin-api';

import type { I18nextTranslationApi } from './I18nextTranslationApi';

/** @public */
export interface PseudolocalizationOptions {
  wrapped?: boolean;
  languageToPseudo?: string;
}
/**
 * Attaches the i18next-pseudo post-processor to a translation API's i18n
 * instance. Call once after {@link I18nextTranslationApi.create}.
 *
 * @public
 */
export declare function attachPseudolocalization(
  translationApi: I18nextTranslationApi,
  options?: PseudolocalizationOptions,
): void;
/**
 * Convenience wrapper that enables pseudo-localization when activated via
 * URL query parameter (`?pseudolocalization=true`) or app-config
 * (`i18n.pseudolocalization.enabled: true`).
 *
 * @public
 */
export declare function attachPseudolocalizationIfEnabled(
  translationApi: I18nextTranslationApi,
  configApi: ConfigApi,
  locationSearch?: string,
): void;
