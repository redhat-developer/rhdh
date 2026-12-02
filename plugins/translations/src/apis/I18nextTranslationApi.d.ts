import {
  AppLanguageApi,
  TranslationApi,
  TranslationFunction,
  TranslationMessages,
  TranslationRef,
  TranslationResource,
  TranslationSnapshot,
} from '@backstage/core-plugin-api/alpha';
import { Observable } from '@backstage/types';

import { TFunction, type i18n as I18n } from 'i18next';

/** @public */
export interface I18nextTranslationApiOptions {
  languageApi: AppLanguageApi;
  resources?: Array<TranslationMessages | TranslationResource>;
  /** JSON catalog and pod-mounted overrides served by translations-backend. */
  loadJsonTranslations?: () => Promise<
    Record<string, Record<string, Record<string, string>>>
  >;
}
/**
 * A helper for implementing JSX interpolation
 */
export declare class JsxInterpolator {
  #private;
  static fromI18n(i18n: I18n): JsxInterpolator;
  private constructor();
  wrapT<
    TMessages extends {
      [key in string]: string;
    },
  >(originalT: TFunction): TranslationFunction<TMessages>;
}
/** @public */
export declare class I18nextTranslationApi implements TranslationApi {
  #private;
  static create(options: I18nextTranslationApiOptions): I18nextTranslationApi;
  private constructor();
  getI18nInstance(): I18n;
  getTranslation<
    TMessages extends {
      [key in string]: string;
    },
  >(
    translationRef: TranslationRef<string, TMessages>,
  ): TranslationSnapshot<TMessages>;
  translation$<
    TMessages extends {
      [key in string]: string;
    },
  >(
    translationRef: TranslationRef<string, TMessages>,
  ): Observable<TranslationSnapshot<TMessages>>;
}
