import {
  DesignAccessResponse,
  DesignTokenStatus,
  SourcesOverview,
  type DesignProvider,
  type SaveDesignTokenRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { write } from './request';

/** `POST /test` asks the service once; the server may wait and try once more when asked to. */
export const DESIGN_TEST_TIMEOUT_MS = 45_000;

export type SourcesApi = ReturnType<typeof createSourcesApi>;

/**
 * `/api/sources` (K-444): the Figma and Zeplin tokens a test's design sources are read with. A
 * token VALUE is write-only: `saveToken` is the only call that carries it and no answer contains
 * it. Callers must not route that call through a query or mutation cache.
 */
export function createSourcesApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const base = '/api/sources';

  return {
    overview: (read: ReadOptions = {}) =>
      request(SourcesOverview, base, read.signal ? { signal: read.signal } : {}),
    saveToken: (provider: DesignProvider, token: string) =>
      request(
        DesignTokenStatus,
        `${base}/${provider}/token`,
        write('PUT', { token } satisfies SaveDesignTokenRequest),
      ),
    removeToken: (provider: DesignProvider) =>
      request(DesignTokenStatus, `${base}/${provider}/token`, write('DELETE')),
    /** A refused token is DATA (`code`), not an error. */
    test: (provider: DesignProvider) =>
      request(
        DesignAccessResponse,
        `${base}/${provider}/test`,
        write('POST', undefined, DESIGN_TEST_TIMEOUT_MS),
      ),
  };
}

export const sourcesApi = createSourcesApi();
