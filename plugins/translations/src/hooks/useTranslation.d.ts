import { TranslationFunction } from '@backstage/core-plugin-api/alpha';

import { translationsPluginTranslationRef } from '../translations';

export declare const useTranslation: () => {
  t: TranslationFunction<typeof translationsPluginTranslationRef.T>;
};
