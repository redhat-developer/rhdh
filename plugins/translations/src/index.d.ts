import {
  translationsPluginTranslationRef,
  translationsPluginTranslations,
} from './translations';

/**
 * The Translations frontend plugin for the new Backstage frontend system.
 *
 * @public
 */
declare const _default: import('@backstage/frontend-plugin-api').OverridableFrontendPlugin<
  {},
  {},
  {
    'page:translations': import('@backstage/frontend-plugin-api').OverridableExtensionDefinition<{
      kind: 'page';
      name: undefined;
      config: {
        path: string | undefined;
        title: string | undefined;
      };
      configInput: {
        path?: string | undefined;
        title?: string | undefined;
      };
      output:
        | import('@backstage/frontend-plugin-api').ExtensionDataRef<
            string,
            'core.routing.path',
            {}
          >
        | import('@backstage/frontend-plugin-api').ExtensionDataRef<
            import('@backstage/frontend-plugin-api').RouteRef<
              import('@backstage/frontend-plugin-api').AnyRouteRefParams
            >,
            'core.routing.ref',
            {
              optional: true;
            }
          >
        | import('@backstage/frontend-plugin-api').ExtensionDataRef<
            import('react').JSX.Element,
            'core.reactElement',
            {}
          >
        | import('@backstage/frontend-plugin-api').ExtensionDataRef<
            string,
            'core.title',
            {
              optional: true;
            }
          >
        | import('@backstage/frontend-plugin-api').ExtensionDataRef<
            import('@backstage/frontend-plugin-api').TranslationRefTuple<undefined>,
            'core.titleTranslation',
            {
              optional: true;
            }
          >
        | import('@backstage/frontend-plugin-api').ExtensionDataRef<
            import('@backstage/frontend-plugin-api').IconElement,
            'core.icon',
            {
              optional: true;
            }
          >;
      inputs: {
        pages: import('@backstage/frontend-plugin-api').ExtensionInput<
          | import('@backstage/frontend-plugin-api').ConfigurableExtensionDataRef<
              import('react').JSX.Element,
              'core.reactElement',
              {}
            >
          | import('@backstage/frontend-plugin-api').ConfigurableExtensionDataRef<
              string,
              'core.routing.path',
              {}
            >
          | import('@backstage/frontend-plugin-api').ConfigurableExtensionDataRef<
              import('@backstage/frontend-plugin-api').RouteRef<
                import('@backstage/frontend-plugin-api').AnyRouteRefParams
              >,
              'core.routing.ref',
              {
                optional: true;
              }
            >
          | import('@backstage/frontend-plugin-api').ConfigurableExtensionDataRef<
              string,
              'core.title',
              {
                optional: true;
              }
            >
          | import('@backstage/frontend-plugin-api').ConfigurableExtensionDataRef<
              import('@backstage/frontend-plugin-api').TranslationRefTuple<undefined>,
              'core.titleTranslation',
              {
                optional: true;
              }
            >
          | import('@backstage/frontend-plugin-api').ConfigurableExtensionDataRef<
              import('@backstage/frontend-plugin-api').IconElement,
              'core.icon',
              {
                optional: true;
              }
            >,
          {
            singleton: false;
            optional: false;
            internal: false;
          }
        >;
      };
      params: {
        path: string;
        title?:
          | string
          | import('@backstage/frontend-plugin-api').TranslationRefTuple<undefined>;
        icon?: import('@backstage/frontend-plugin-api').IconElement;
        loader?: () => Promise<import('react').JSX.Element>;
        routeRef?: import('@backstage/frontend-plugin-api').RouteRef;
        noHeader?: boolean;
      };
    }>;
    'translation:translations/translations-i18n': import('@backstage/frontend-plugin-api').OverridableExtensionDefinition<{
      kind: 'translation';
      name: 'translations-i18n';
      config: {};
      configInput: {};
      output: import('@backstage/frontend-plugin-api').ExtensionDataRef<
        | import('@backstage/frontend-plugin-api').TranslationResource<string>
        | import('@backstage/frontend-plugin-api').TranslationMessages<
            string,
            {
              [x: string]: string;
            },
            boolean
          >,
        'core.translation.translation',
        {}
      >;
      inputs: {};
      params: {
        resource:
          | import('@backstage/frontend-plugin-api').TranslationResource
          | import('@backstage/frontend-plugin-api').TranslationMessages;
      };
    }>;
  }
>;
export default _default;
/**
 * Module that replaces the built-in TranslationApi with one that
 * exposes `getI18nInstance()`, needed by the translations debug page
 * and pseudo-localization. Also attaches pseudo-localization when
 * enabled via app-config or URL param.
 *
 * @public
 */
export declare const translationsApiModule: import('@backstage/frontend-plugin-api').FrontendModule;
/**
 * Optional pseudo-localization wrapper module.
 * Prefer `translationsApiModule`, which enables pseudo-localization from
 * app-config or URL params without this separate module.
 *
 * @public
 */
export declare const translationsPseudoLocalizationModule: import('@backstage/frontend-plugin-api').FrontendModule;
export { translationsPluginTranslationRef, translationsPluginTranslations };
