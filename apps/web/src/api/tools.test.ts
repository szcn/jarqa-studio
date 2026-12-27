import { describe, expect, it } from 'vitest';
import { toolInfo } from '../test/definitions';
import { call, json, withFetch } from '../test/fetch';
import { createToolsApi } from './tools';

const apiWith = withFetch(createToolsApi);

describe('tools api', () => {
  it('reads the tool catalogue, including tools a later phase delivers', async () => {
    const items = [
      toolInfo('skill.read'),
      toolInfo('skill.save', { mutating: true }),
      toolInfo('browser.open', { available: false, plannedPhase: 4 }),
    ];
    const { api, fetch } = apiWith(() => json({ items }));
    await expect(api.list()).resolves.toEqual({ items });
    expect(call(fetch)).toMatchObject({ url: '/api/tools', method: 'GET' });
  });

  it('rejects a tool outside the closed catalogue', async () => {
    const { api } = apiWith(() => json({ items: [{ ...toolInfo(), id: 'shell.exec' }] }));
    await expect(api.list()).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});
