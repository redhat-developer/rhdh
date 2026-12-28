import type { BackendFeature } from '@backstage/backend-plugin-api';

import {
  registerSearchEngine,
  requireElasticsearchSearchModule,
} from './searchEngineSelection';

describe('backend search-engine registration', () => {
  const postgresFeature = {} as BackendFeature;
  const add = jest.fn();
  const postgresModule = jest.fn(async () => ({ default: postgresFeature }));

  beforeEach(() => {
    add.mockClear();
    postgresModule.mockClear();
  });

  it('registers only PostgreSQL by default', async () => {
    expect(registerSearchEngine({ add }, undefined, postgresModule)).toBe(
      'postgres',
    );

    expect(add).toHaveBeenCalledTimes(1);
    expect(postgresModule).toHaveBeenCalledTimes(1);
    await expect(add.mock.calls[0][0]).resolves.toEqual({
      default: postgresFeature,
    });
  });

  it('registers only the Elasticsearch requirement when explicitly selected', () => {
    expect(registerSearchEngine({ add }, 'elasticsearch', postgresModule)).toBe(
      'elasticsearch',
    );

    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(requireElasticsearchSearchModule);
    expect(postgresModule).not.toHaveBeenCalled();
  });
});
