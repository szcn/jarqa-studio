import {
  AppBuildAccessResponse,
  AppBuildsOverview,
  BitriseTokenStatus,
  type SaveBitriseTokenRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { write } from './request';

/**
 * `POST /test` reads one build per application from Bitrise, and the server may wait and try once
 * more when Bitrise asks it to. The page waits long enough for the answer to be the server's.
 */
export const APP_BUILDS_TEST_TIMEOUT_MS = 90_000;

export type AppBuildsApi = ReturnType<typeof createAppBuildsApi>;

/**
 * `/api/app-builds`: the Bitrise token and the applications Studio may take a mobile test build
 * from. The token VALUE is write-only: `saveToken` is the only call that carries it and no answer
 * contains it. Callers must not route that call through a query or mutation cache.
 */
export function createAppBuildsApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const base = '/api/app-builds';

  return {
    overview: (read: ReadOptions = {}) =>
      request(AppBuildsOverview, base, read.signal ? { signal: read.signal } : {}),
    saveToken: (token: string) =>
      request(
        BitriseTokenStatus,
        `${base}/token`,
        write('PUT', { token } satisfies SaveBitriseTokenRequest),
      ),
    removeToken: () => request(BitriseTokenStatus, `${base}/token`, write('DELETE')),
    /** A failed access is DATA (each application's `code`), not an error. */
    test: () =>
      request(
        AppBuildAccessResponse,
        `${base}/test`,
        write('POST', undefined, APP_BUILDS_TEST_TIMEOUT_MS),
      ),
  };
}

export const appBuildsApi = createAppBuildsApi();
