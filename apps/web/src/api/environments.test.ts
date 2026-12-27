import { describe, expect, it } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import { environment } from '../test/runs';
import { createEnvironmentsApi } from './environments';

const apiWith = withFetch(createEnvironmentsApi);
const BODY = {
  name: 'Pazar',
  baseUrl: 'http://127.0.0.1:8895',
  kind: 'local',
  allowWrites: true,
  proxy: null,
} as const;

describe('environments api', () => {
  it('lists the environments', async () => {
    const items = [
      environment('e1'),
      environment('e2', { kind: 'production', allowWrites: false }),
    ];
    const { api, fetch } = apiWith(() => json({ items }));
    await expect(api.list()).resolves.toEqual({ items });
    expect(call(fetch)).toMatchObject({ url: '/api/environments', method: 'GET' });
  });

  it('creates, updates and deletes', async () => {
    const created = apiWith(() => json(environment('e1'), 201));
    await expect(created.api.create(BODY)).resolves.toEqual(environment('e1'));
    expect(call(created.fetch)).toEqual({ url: '/api/environments', method: 'POST', body: BODY });

    // K-316: the proxy is always sent, so an edit never drops it by leaving it out.
    const body = {
      ...BODY,
      extraOrigins: ['http://127.0.0.1:8896'],
      allowWrites: false,
      proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 } as const,
    };
    const updated = apiWith(() => json(environment('e 1', { allowWrites: false })));
    await expect(updated.api.update('e 1', body)).resolves.toMatchObject({ allowWrites: false });
    expect(call(updated.fetch)).toEqual({ url: '/api/environments/e%201', method: 'PUT', body });

    const removed = apiWith(() => new Response(null, { status: 204 }));
    await expect(removed.api.remove('e1')).resolves.toBeUndefined();
    expect(call(removed.fetch)).toEqual({
      url: '/api/environments/e1',
      method: 'DELETE',
      body: undefined,
    });
  });

  it('surfaces a refused address with the code the server sent and its reason', async () => {
    const { api } = apiWith(() => apiError(400, 'validation_failed'));
    await expect(api.create(BODY)).rejects.toMatchObject({
      kind: 'api',
      status: 400,
      code: 'validation_failed',
      message: 'validation_failed',
    });
  });

  it('rejects an environment that does not match the contract', async () => {
    const { api } = apiWith(() => json({ ...environment(), kind: 'canli' }));
    await expect(api.update('e1', BODY)).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});
