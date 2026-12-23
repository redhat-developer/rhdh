import type { createBackend } from '@backstage/backend-defaults';
import {
  dynamicPluginsServiceRef,
  type BackendDynamicPlugin,
} from '@backstage/backend-dynamic-feature-service';
import {
  coreServices,
  createBackendFeatureLoader,
  type BackendFeature,
} from '@backstage/backend-plugin-api';

const elasticsearchModuleName =
  '@backstage/plugin-search-backend-module-elasticsearch-dynamic';

/** Select the static search module without changing the PostgreSQL default. */
export function usePostgresSearchEngine(value?: string): boolean {
  if (value === undefined || value === 'postgres') {
    return true;
  }
  if (value === 'elasticsearch') {
    return false;
  }
  throw new Error(
    `Invalid RHDH_SEARCH_ENGINE value '${value}'; expected 'postgres' or 'elasticsearch'`,
  );
}

/** Prevent an explicit Elasticsearch selection from silently falling back to Lunr. */
export function assertElasticsearchSearchModuleAvailable(
  plugins: readonly Pick<BackendDynamicPlugin, 'name' | 'installer'>[],
): void {
  if (
    !plugins.some(
      plugin =>
        plugin.name === elasticsearchModuleName &&
        plugin.installer?.kind === 'new',
    )
  ) {
    throw new Error(
      `RHDH_SEARCH_ENGINE=elasticsearch requires ${elasticsearchModuleName}; ` +
        'the Elasticsearch search module is not enabled and loaded. Refusing to start with in-memory search.',
    );
  }
}

export function assertElasticsearchSearchConfigured(
  elasticsearchConfig: unknown,
): void {
  if (!elasticsearchConfig) {
    throw new Error(
      'RHDH_SEARCH_ENGINE=elasticsearch requires search.elasticsearch; ' +
        'search would otherwise fall back to in-memory search.',
    );
  }
}

export const requireElasticsearchSearchModule = createBackendFeatureLoader({
  deps: {
    config: coreServices.rootConfig,
    dynamicPlugins: dynamicPluginsServiceRef,
  },
  loader({ config, dynamicPlugins }) {
    assertElasticsearchSearchConfigured(
      config.getOptional('search.elasticsearch'),
    );
    assertElasticsearchSearchModuleAvailable(dynamicPlugins.backendPlugins());
    return [];
  },
});

/** Register exactly one search engine in the RHDH backend. */
export function registerSearchEngine(
  backend: Pick<ReturnType<typeof createBackend>, 'add'>,
  selection: string | undefined,
  loadPostgres: () => Promise<{ default: BackendFeature }>,
): 'postgres' | 'elasticsearch' {
  if (usePostgresSearchEngine(selection)) {
    backend.add(loadPostgres());
    return 'postgres';
  }
  backend.add(requireElasticsearchSearchModule);
  return 'elasticsearch';
}
