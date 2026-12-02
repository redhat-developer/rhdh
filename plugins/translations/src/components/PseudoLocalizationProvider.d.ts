import { type PropsWithChildren } from 'react';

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
export declare const PseudoLocalizationProvider: ({
  children,
}: PropsWithChildren<{}>) => import('react').JSX.Element;
