import { describe, expect, it } from 'vitest';
import { appBuildAccess, appBuildsOverview } from '../test/appBuilds';
import { apiError, call, json, withFetch } from '../test/fetch';
import { APP_BUILDS_TEST_TIMEOUT_MS, createAppBuildsApi } from './appBuilds';

const apiWith = withFetch(createAppBuildsApi);

describe('app builds api', () => {
  it('reads the overview', async () => {
    const body = appBuildsOverview();
    const { api, fetch } = apiWith(() => json(body));
    await expect(api.overview()).resolves.toEqual(body);
    expect(call(fetch)).toMatchObject({ url: '/api/app-builds', method: 'GET' });
  });

  it('saves and removes the token; the value is only in the request body', async () => {
    const saved = apiWith(() => json({ tokenStored: true }));
    await expect(saved.api.saveToken('synthetic-value')).resolves.toEqual({ tokenStored: true });
    expect(call(saved.fetch)).toEqual({
      url: '/api/app-builds/token',
      method: 'PUT',
      body: { token: 'synthetic-value' },
    });

    const removed = apiWith(() => json({ tokenStored: false }));
    await expect(removed.api.removeToken()).resolves.toEqual({ tokenStored: false });
    expect(call(removed.fetch)).toEqual({
      url: '/api/app-builds/token',
      method: 'DELETE',
      body: undefined,
    });
  });

  it('asks for the access test without a body, with a deadline for a slow Bitrise', async () => {
    const { api, fetch } = apiWith(() => json(appBuildAccess()));
    await expect(api.test()).resolves.toEqual(appBuildAccess());
    expect(call(fetch)).toEqual({
      url: '/api/app-builds/test',
      method: 'POST',
      body: undefined,
    });
    expect(APP_BUILDS_TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('a server without the endpoint is a failed read, not "feature off"', async () => {
    const { api } = apiWith(() => apiError(404, 'not_found'));
    await expect(api.overview()).rejects.toMatchObject({ status: 404 });
  });
});
