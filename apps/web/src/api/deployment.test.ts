import type { ClaudeAccountStatus, DeploymentFacts } from '@studio/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createDeploymentApi } from './deployment';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const empty = (status = 204) => new Response(null, { status });

function apiWith(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  return { api: createDeploymentApi({ fetch: fetch as typeof globalThis.fetch }), fetch };
}

const call = (fetch: ReturnType<typeof apiWith>['fetch'], index = 0) => ({
  url: fetch.mock.calls[index]?.[0],
  method: fetch.mock.calls[index]?.[1]?.method ?? 'GET',
  body: fetch.mock.calls[index]?.[1]?.body,
});

const localFacts: DeploymentFacts = {
  mode: 'local',
  identity: { required: false, present: false, user: null },
  provider: { tokenRequired: false, tokenPresent: false, account: null },
  capabilities: { visibleBrowser: true, localMobile: true, localPaths: true },
};

const connected: ClaudeAccountStatus = {
  state: 'connected',
  savedAt: '2026-12-22T10:00:00.000Z',
  expiresAt: null,
  lastUsedAt: null,
  rejectedAt: null,
};

describe('deployment api', () => {
  it('reads /api/me with the contract schema', async () => {
    const { api, fetch } = apiWith(() => json(localFacts));
    await expect(api.me()).resolves.toEqual(localFacts);
    expect(call(fetch)).toMatchObject({ url: '/api/me', method: 'GET' });
  });

  it('rejects deployment facts that do not match the contract', async () => {
    const { api } = apiWith(() => json({ mode: 'elsewhere' }));
    await expect(api.me()).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('saves the token with a PUT body and returns the status', async () => {
    const { api, fetch } = apiWith(() => json(connected));
    await expect(
      api.saveClaudeAccount({ token: 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxx' }),
    ).resolves.toEqual(connected);
    expect(call(fetch)).toMatchObject({ url: '/api/me/claude-account', method: 'PUT' });
    expect(JSON.parse(String(call(fetch).body))).toEqual({
      token: 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxx',
    });
  });

  it('surfaces a 400 refusal with its details', async () => {
    const { api } = apiWith(() =>
      json(
        {
          error: {
            code: 'validation_failed',
            message: 'reddedildi',
            requestId: 'r1',
            details: [{ path: 'body.token', message: 'api_key' }],
          },
        },
        400,
      ),
    );
    await expect(api.saveClaudeAccount({ token: 'sk-ant-api03-x' })).rejects.toMatchObject({
      kind: 'api',
      details: [{ path: 'body.token', message: 'api_key' }],
    });
  });

  it('removes the token with a DELETE', async () => {
    const { api, fetch } = apiWith(() => empty());
    await expect(api.removeClaudeAccount()).resolves.toBeUndefined();
    expect(call(fetch)).toMatchObject({ url: '/api/me/claude-account', method: 'DELETE' });
  });
});
