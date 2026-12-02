import { TranslationRef } from '@backstage/core-plugin-api/alpha';

/**
 * @public
 * @param resources - The resources to export
 * @returns The exported translations
 * @example
 * <ExportTranslationKeys resources={resources} />
 */
export declare const ExportTranslationKeys: ({
  resources,
}: {
  resources: TranslationRef[];
}) => import('react').JSX.Element;
