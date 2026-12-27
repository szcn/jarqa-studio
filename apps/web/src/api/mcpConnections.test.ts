import type { SaveMcpConnectionInput } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import { mcpList, mcpTestResult, stdioConnection } from '../test/mcp';
import { createMcpConnectionsApi, MCP_TEST_TIMEOUT_MS } from './mcpConnections';

const apiWith = withFetch(createMcpConnectionsApi);
const BODY: SaveMcpConnectionInput = {
  transport: 'stdio',
  name: 'fixture',
  title: 'Fixture MCP',
  command: 'node',
  args: ['fixture-server.ts'],
  secretEnv: ['FIXTURE_TOKEN'],
};

describe('mcp connections api', () => {
  it('lists the connections with the policy', async () => {
    const body = mcpList([stdioConnection()], { guards: 'on', attached: false });
    const { api, fetch } = apiWith(() => json(body));
    await expect(api.list()).resolves.toEqual(body);
    expect(call(fetch)).toMatchObject({ url: '/api/mcp-connections', method: 'GET' });
  });

  it('creates, replaces and deletes a record', async () => {
    const created = apiWith(() => json(stdioConnection(), 201));
    await expect(created.api.create(BODY)).resolves.toEqual(stdioConnection());
    expect(call(created.fetch)).toEqual({
      url: '/api/mcp-connections',
      method: 'POST',
      body: BODY,
    });

    const updated = apiWith(() => json(stdioConnection('m 1', { enabled: false })));
    await expect(updated.api.update('m 1', { ...BODY, enabled: false })).resolves.toMatchObject({
      enabled: false,
    });
    expect(call(updated.fetch)).toEqual({
      url: '/api/mcp-connections/m%201',
      method: 'PUT',
      body: { ...BODY, enabled: false },
    });

    const removed = apiWith(() => new Response(null, { status: 204 }));
    await expect(removed.api.remove('mcp-1')).resolves.toBeUndefined();
    expect(call(removed.fetch)).toMatchObject({
      url: '/api/mcp-connections/mcp-1',
      method: 'DELETE',
    });
  });

  it('writes and deletes a secret by name; the value is only in the request body', async () => {
    const set = apiWith(() => new Response(null, { status: 204 }));
    await expect(
      set.api.setSecret('mcp-1', 'FIXTURE_TOKEN', 'synthetic-value'),
    ).resolves.toBeUndefined();
    expect(call(set.fetch)).toEqual({
      url: '/api/mcp-connections/mcp-1/secrets/FIXTURE_TOKEN',
      method: 'PUT',
      body: { value: 'synthetic-value' },
    });

    const missing = apiWith(() => apiError(404, 'not_found'));
    await expect(missing.api.deleteSecret('mcp-1', 'FIXTURE_TOKEN')).rejects.toMatchObject({
      status: 404,
    });
    expect(call(missing.fetch)).toMatchObject({
      url: '/api/mcp-connections/mcp-1/secrets/FIXTURE_TOKEN',
      method: 'DELETE',
    });
  });

  it('tests a connection with a deadline past the server’s own 90 s', async () => {
    const { api, fetch } = apiWith(() => json(mcpTestResult()));
    await expect(api.test('mcp-1')).resolves.toEqual(mcpTestResult());
    expect(call(fetch)).toMatchObject({ url: '/api/mcp-connections/mcp-1/test', method: 'POST' });
    expect(MCP_TEST_TIMEOUT_MS).toBeGreaterThan(90_000);
  });

  it('reports a taken name as the server’s 409', async () => {
    const { api } = apiWith(() => apiError(409, 'conflict'));
    await expect(api.create(BODY)).rejects.toMatchObject({ status: 409, code: 'conflict' });
  });
});
