import {
  SlackManifestResponse,
  SlackOverview,
  SlackTestResponse,
  type SaveSlackAllowedRequest,
  type SaveSlackTokensRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { write } from './request';

/**
 * `POST /test` asks Slack twice, and the server waits when Slack tells it to. The page waits long
 * enough for the answer to be the server's.
 */
export const SLACK_TEST_TIMEOUT_MS = 90_000;

export type SlackApi = ReturnType<typeof createSlackApi>;

/**
 * `/api/slack` (K-438): the Slack connection of this installation. The two token VALUES are
 * write-only: `saveTokens` is the only call that carries them and no answer contains them.
 * Callers must not route that call through a query or mutation cache.
 */
export function createSlackApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const base = '/api/slack';
  const read = (options: ReadOptions) => (options.signal ? { signal: options.signal } : {});

  return {
    overview: (options: ReadOptions = {}) => request(SlackOverview, base, read(options)),
    manifest: (options: ReadOptions = {}) =>
      request(SlackManifestResponse, `${base}/manifest`, read(options)),
    saveTokens: (tokens: SaveSlackTokensRequest) =>
      request(SlackOverview, `${base}/tokens`, write('PUT', tokens)),
    removeTokens: () => request(SlackOverview, `${base}/tokens`, write('DELETE')),
    saveAllowed: (emails: string[]) =>
      request(
        SlackOverview,
        `${base}/allowed`,
        write('PUT', { emails } satisfies SaveSlackAllowedRequest),
      ),
    /** A refusal by Slack is DATA (`problem`), not an error. */
    test: () =>
      request(SlackTestResponse, `${base}/test`, write('POST', undefined, SLACK_TEST_TIMEOUT_MS)),
  };
}

export const slackApi = createSlackApi();
