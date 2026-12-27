import {
  ProviderStatus,
  ProviderTestResult,
  ProvidersResponse,
  PutCredentialRequest,
  type ProviderKind,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';

/** A check runs the provider's own tooling (version, auth status); it makes no model call. */
export const PROVIDER_CHECK_TIMEOUT_MS = 90_000;
/** A test is a real model call; it needs far longer than a REST read. */
export const PROVIDER_TEST_TIMEOUT_MS = 180_000;

export interface ProvidersApiOptions extends ApiClientOptions {
  checkTimeoutMs?: number;
  testTimeoutMs?: number;
}

export type ProvidersApi = ReturnType<typeof createProvidersApi>;

export function createProvidersApi(options: ProvidersApiOptions = {}) {
  const { checkTimeoutMs, testTimeoutMs, ...clientOptions } = options;
  const read = createApiClient(clientOptions).request;
  const slow = createApiClient({
    ...clientOptions,
    timeoutMs: checkTimeoutMs ?? PROVIDER_CHECK_TIMEOUT_MS,
  }).request;
  const slowest = createApiClient({
    ...clientOptions,
    timeoutMs: testTimeoutMs ?? PROVIDER_TEST_TIMEOUT_MS,
  }).request;
  const seg = encodeURIComponent;
  const credentialPath = '/api/providers/anthropic-api/credential';

  return {
    list: () => read(ProvidersResponse, '/api/providers'),

    /** Re-detects the provider on the server (up to ~75 s). No model call, no usage. */
    check: (kind: ProviderKind) =>
      slow(ProviderStatus, `/api/providers/${seg(kind)}/check`, { method: 'POST' }),

    /** A real model call: it counts against the subscription quota or is billed to the API key. */
    test: (kind: ProviderKind, model?: string) =>
      slowest(ProviderTestResult, `/api/providers/${seg(kind)}/test`, {
        method: 'POST',
        body: JSON.stringify(model === undefined ? {} : { model }),
      }),

    /**
     * Hands the key to the server, which writes it to the OS keychain. The key is never
     * returned, cached or logged by this module; the request body is its only copy.
     */
    putCredential: (apiKey: string) =>
      slow(ProviderStatus, credentialPath, {
        method: 'PUT',
        body: JSON.stringify({ apiKey } satisfies PutCredentialRequest),
      }),

    deleteCredential: () => slow(ProviderStatus, credentialPath, { method: 'DELETE' }),
  };
}

export const providersApi = createProvidersApi();

/** Client-side shape check, so an obviously wrong key is not sent at all. */
export function isPlausibleApiKey(value: string): boolean {
  return PutCredentialRequest.safeParse({ apiKey: value }).success;
}
