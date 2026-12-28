import {
  assertElasticsearchSearchConfigured,
  assertElasticsearchSearchModuleAvailable,
  usePostgresSearchEngine,
} from './searchEngineSelection';

describe('search engine selection', () => {
  it('keeps PostgreSQL as the default', () => {
    expect(usePostgresSearchEngine(undefined)).toBe(true);
    expect(usePostgresSearchEngine('postgres')).toBe(true);
  });

  it('skips the static PostgreSQL module when Elasticsearch is selected', () => {
    expect(usePostgresSearchEngine('elasticsearch')).toBe(false);
  });

  it.each(['', 'pg', 'Elasticsearch', 'lunr'])(
    'rejects unknown selection %j instead of silently falling back',
    value => {
      expect(() => usePostgresSearchEngine(value)).toThrow(
        /Invalid RHDH_SEARCH_ENGINE value/,
      );
    },
  );

  it.each([undefined, null])(
    'rejects Elasticsearch selection without search.elasticsearch config (%s)',
    value => {
      expect(() => assertElasticsearchSearchConfigured(value)).toThrow(
        /search.elasticsearch/,
      );
    },
  );

  it('accepts configured Elasticsearch selection', () => {
    expect(() =>
      assertElasticsearchSearchConfigured({
        node: 'http://elasticsearch:9200',
      }),
    ).not.toThrow();
  });

  it('rejects a missing or disabled Elasticsearch module', () => {
    expect(() => assertElasticsearchSearchModuleAvailable([])).toThrow(
      /Elasticsearch search module is not enabled and loaded/,
    );
  });

  it('rejects a module without a working backend installer', () => {
    expect(() =>
      assertElasticsearchSearchModuleAvailable([
        {
          name: '@backstage/plugin-search-backend-module-elasticsearch-dynamic',
        },
      ]),
    ).toThrow(/Elasticsearch search module is not enabled and loaded/);
  });

  it('accepts the enabled and loaded Elasticsearch backend module', () => {
    expect(() =>
      assertElasticsearchSearchModuleAvailable([
        {
          name: '@backstage/plugin-search-backend-module-elasticsearch-dynamic',
          installer: { kind: 'new', install: () => [] },
        },
      ]),
    ).not.toThrow();
  });
});
