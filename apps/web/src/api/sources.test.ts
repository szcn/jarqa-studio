import { describe, expect, it } from 'vitest';
import { call, json, withFetch } from '../test/fetch';
import { createSourcesApi } from './sources';

const apiWith = withFetch(createSourcesApi);

const OVERVIEW = {
  secureStoreAvailable: true,
  providers: [
    { provider: 'figma', tokenStored: true },
    { provider: 'zeplin', tokenStored: false },
  ],
};

describe('sources api', () => {
  it('reads the overview', async () => {
    const { api, fetch } = apiWith(() => json(OVERVIEW));
    await expect(api.overview()).resolves.toEqual(OVERVIEW);
    expect(call(fetch)).toMatchObject({ url: '/api/sources', method: 'GET' });
  });

  it('saves and removes a token per provider; the value is only in the request body', async () => {
    const saved = apiWith(() => json({ provider: 'figma', tokenStored: true }));
    await expect(saved.api.saveToken('figma', 'synthetic-value')).resolves.toEqual({
      provider: 'figma',
      tokenStored: true,
    });
    expect(call(saved.fetch)).toEqual({
      url: '/api/sources/figma/token',
      method: 'PUT',
      body: { token: 'synthetic-value' },
    });

    const removed = apiWith(() => json({ provider: 'zeplin', tokenStored: false }));
    await expect(removed.api.removeToken('zeplin')).resolves.toEqual({
      provider: 'zeplin',
      tokenStored: false,
    });
    expect(call(removed.fetch)).toEqual({
      url: '/api/sources/zeplin/token',
      method: 'DELETE',
      body: undefined,
    });
  });

  it('asks for the access test without a body; a refused token is data', async () => {
    const { api, fetch } = apiWith(() => json({ provider: 'zeplin', code: 'belirtec_gecersiz' }));
    await expect(api.test('zeplin')).resolves.toEqual({
      provider: 'zeplin',
      code: 'belirtec_gecersiz',
    });
    expect(call(fetch)).toEqual({
      url: '/api/sources/zeplin/test',
      method: 'POST',
      body: undefined,
    });
  });

  it('refuses an answer that is not the contract’s', async () => {
    const { api } = apiWith(() => json({ provider: 'figma', tokenStored: true, token: 'x' }));
    await expect(api.overview()).rejects.toBeTruthy();
  });
});
