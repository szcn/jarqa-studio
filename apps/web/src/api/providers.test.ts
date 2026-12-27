import { describe, expect, it, vi } from 'vitest';
import { providerStatus, providersResponse } from '../test/providers';
import { ApiClientError } from './client';
import { createProvidersApi, isPlausibleApiKey } from './providers';

const KEY = 'test-key-0123456789-abcdefghij';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function apiWith(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  return { api: createProvidersApi({ fetch: fetch as typeof globalThis.fetch }), fetch };
}

const call = (fetch: ReturnType<typeof apiWith>['fetch'], index = 0) => ({
  url: fetch.mock.calls[index]?.[0],
  method: fetch.mock.calls[index]?.[1]?.method ?? 'GET',
  body: fetch.mock.calls[index]?.[1]?.body,
});

describe('providers api', () => {
  it('reads the provider list with the contract schema', async () => {
    const { api, fetch } = apiWith(() => json(providersResponse()));
    const data = await api.list();
    expect(call(fetch)).toMatchObject({ url: '/api/providers', method: 'GET' });
    expect(data.providers.map((entry) => entry.kind)).toEqual(['claude-local', 'anthropic-api']);
    expect(data.providers[0]?.models.map((model) => model.id)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('rejects a provider list that does not match the contract', async () => {
    const { api } = apiWith(() => json({ providers: [{ kind: 'other' }], defaultKind: 'x' }));
    await expect(api.list()).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('check posts to the provider without a body and returns the status when one is sent', async () => {
    const status = providerStatus({ state: 'authentication_required' });
    const { api, fetch } = apiWith(() => json(status));
    await expect(api.check('claude-local')).resolves.toEqual(status);
    expect(call(fetch)).toEqual({
      url: '/api/providers/claude-local/check',
      method: 'POST',
      body: undefined,
    });
  });

  it('check rejects a 2xx whose body is not a provider status', async () => {
    for (const response of [() => new Response(null, { status: 204 }), () => json({ ok: true })]) {
      const { api } = apiWith(response);
      await expect(api.check('anthropic-api')).rejects.toMatchObject({ kind: 'invalid_response' });
    }
  });

  it('test posts the optional model and parses the result', async () => {
    const result = {
      ok: true,
      kind: 'claude-local',
      model: 'test-alpha-1',
      firstTokenMs: 420,
      durationMs: 1300,
      detail: null,
      status: providerStatus(),
    };
    const { api, fetch } = apiWith(() => json(result));
    await expect(api.test('claude-local')).resolves.toEqual(result);
    await api.test('claude-local', 'beta');
    expect(call(fetch, 0)).toEqual({
      url: '/api/providers/claude-local/test',
      method: 'POST',
      body: '{}',
    });
    expect(call(fetch, 1).body).toBe('{"model":"beta"}');
  });

  it('test surfaces a model the server does not offer as validation_failed', async () => {
    const { api } = apiWith(() =>
      json(
        {
          error: {
            code: 'validation_failed',
            message: 'unknown model',
            requestId: 'r-2',
            details: [{ path: 'body.model', message: 'not offered by the provider' }],
          },
        },
        400,
      ),
    );
    await expect(api.test('claude-local', 'nope')).rejects.toMatchObject({
      code: 'validation_failed',
      details: [{ path: 'body.model', message: 'not offered by the provider' }],
    });
  });

  it('test surfaces a provider_unavailable answer as a typed error', async () => {
    const { api } = apiWith(() =>
      json(
        { error: { code: 'provider_unavailable', message: 'not installed', requestId: 'r-1' } },
        409,
      ),
    );
    const error = await api.test('claude-local').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ code: 'provider_unavailable', requestId: 'r-1' });
  });

  it('writes the credential with PUT, in the body only, and deletes it with DELETE', async () => {
    const stored = providerStatus({ kind: 'anthropic-api', credentialStored: true });
    const cleared = providerStatus({ kind: 'anthropic-api', state: 'not_configured' });
    const { api, fetch } = apiWith((_url, init) =>
      json(init?.method === 'DELETE' ? cleared : stored),
    );
    await expect(api.putCredential(KEY)).resolves.toEqual(stored);
    await expect(api.deleteCredential()).resolves.toEqual(cleared);
    expect(call(fetch, 0)).toEqual({
      url: '/api/providers/anthropic-api/credential',
      method: 'PUT',
      body: JSON.stringify({ apiKey: KEY }),
    });
    expect(call(fetch, 1)).toEqual({
      url: '/api/providers/anthropic-api/credential',
      method: 'DELETE',
      body: undefined,
    });
    for (const [url, init] of fetch.mock.calls) {
      expect(String(url)).not.toContain(KEY);
      expect(JSON.stringify(init?.headers ?? {})).not.toContain(KEY);
    }
  });

  it('never puts the key into the error of a failed write', async () => {
    const failing = [
      apiWith(() => {
        throw new TypeError('fetch failed');
      }),
      apiWith(() => json({ nope: true }, 500)),
      apiWith(() => json({ apiKey: KEY })),
    ];
    for (const { api } of failing) {
      const error = (await api.putCredential(KEY).catch((cause: unknown) => cause)) as Error;
      expect(error).toBeInstanceOf(ApiClientError);
      expect(`${error.message} ${String(error.stack)}`).not.toContain(KEY);
    }
  });

  it('checks the key shape against the contract before sending', () => {
    expect(isPlausibleApiKey('short')).toBe(false);
    expect(isPlausibleApiKey(KEY)).toBe(true);
    expect(isPlausibleApiKey('x'.repeat(501))).toBe(false);
  });
});
