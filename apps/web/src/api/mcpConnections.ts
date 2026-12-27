import {
  McpConnection,
  McpConnectionListResponse,
  McpConnectionTestResponse,
  type SaveMcpConnectionInput,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { seg, write } from './request';

/**
 * `POST /:id/test` starts the server the way an agent would; a first `npx -y` / `uv run` start
 * may take up to the server's own 90 s deadline. The page waits a little longer than that, so
 * the answer (even a timeout) is the server's and never this client's.
 */
export const MCP_TEST_TIMEOUT_MS = 120_000;

export type McpConnectionsApi = ReturnType<typeof createMcpConnectionsApi>;

/**
 * K-332 `/api/mcp-connections`: external MCP servers Studio gives to agents. A save is the whole
 * record (`PUT` replaces it). Secret VALUES are write-only: `setSecret` is the only call that
 * carries one, and no answer ever contains a value (`secretsSet` lists names only).
 */
export function createMcpConnectionsApi(options: ApiClientOptions = {}) {
  const { request, requestEmpty } = createApiClient(options);
  const base = '/api/mcp-connections';
  const path = (id: string) => `${base}/${seg(id)}`;
  const secret = (id: string, name: string) => `${path(id)}/secrets/${seg(name)}`;

  return {
    list: (read: ReadOptions = {}) =>
      request(McpConnectionListResponse, base, read.signal ? { signal: read.signal } : {}),
    /** 201; 409 when the name is taken. */
    create: (body: SaveMcpConnectionInput) => request(McpConnection, base, write('POST', body)),
    /** The whole record; secrets of names no longer listed are removed by the server. */
    update: (id: string, body: SaveMcpConnectionInput) =>
      request(McpConnection, path(id), write('PUT', body)),
    /** 204; the connection's secret values go with it. */
    remove: (id: string) => requestEmpty(path(id), write('DELETE')),
    /** 204. The value goes into the OS keychain only; it is never read back. */
    setSecret: (id: string, name: string, value: string) =>
      requestEmpty(secret(id, name), write('PUT', { value })),
    /** 204; 404 when there was no value. */
    deleteSecret: (id: string, name: string) => requestEmpty(secret(id, name), write('DELETE')),
    /** Starts the server, lists its tools, stops it. */
    test: (id: string) =>
      request(
        McpConnectionTestResponse,
        `${path(id)}/test`,
        write('POST', undefined, MCP_TEST_TIMEOUT_MS),
      ),
  };
}

export const mcpConnectionsApi = createMcpConnectionsApi();
