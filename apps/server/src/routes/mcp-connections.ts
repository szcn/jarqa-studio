import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  Id,
  McpSecretName,
  SaveMcpConnectionRequest,
  SetMcpSecretRequest,
} from '@studio/contracts';
import type {
  McpConnection,
  McpConnectionListResponse,
  McpConnectionTestResponse,
} from '@studio/contracts';
import { parseOrThrow } from '../errors.ts';
import type { McpService } from '../mcp/service.ts';

const BASE = `${API_PREFIX}/mcp-connections`;
const Params = z.object({ id: Id });
const SecretParams = z.object({ id: Id, name: McpSecretName });

/**
 * K-332: external MCP connections. Origin checks and the loopback bind are the server's own
 * (`registerSecurity`). Secret values are write-only: no response carries one.
 */
export function registerMcpConnectionRoutes(app: FastifyInstance, mcp: McpService): void {
  const idOf = (params: unknown): string => parseOrThrow(Params, params, 'params').id;

  app.get(BASE, async (): Promise<McpConnectionListResponse> => ({
    items: await mcp.list(),
    policy: mcp.policy(),
  }));

  app.post(BASE, async (request, reply) => {
    const body = parseOrThrow(SaveMcpConnectionRequest, request.body, 'body');
    const created: McpConnection = await mcp.create(body);
    return reply.code(201).send(created);
  });

  app.get(`${BASE}/:id`, async (request): Promise<McpConnection> => mcp.get(idOf(request.params)));

  app.put(`${BASE}/:id`, async (request): Promise<McpConnection> => {
    const body = parseOrThrow(SaveMcpConnectionRequest, request.body, 'body');
    return mcp.update(idOf(request.params), body);
  });

  app.delete(`${BASE}/:id`, async (request, reply) => {
    await mcp.delete(idOf(request.params));
    return reply.code(204).send();
  });

  app.put(`${BASE}/:id/secrets/:name`, async (request, reply) => {
    const { id, name } = parseOrThrow(SecretParams, request.params, 'params');
    const { value } = parseOrThrow(SetMcpSecretRequest, request.body, 'body');
    await mcp.setSecret(id, name, value);
    return reply.code(204).send();
  });

  app.delete(`${BASE}/:id/secrets/:name`, async (request, reply) => {
    const { id, name } = parseOrThrow(SecretParams, request.params, 'params');
    await mcp.deleteSecret(id, name);
    return reply.code(204).send();
  });

  app.post(`${BASE}/:id/test`, async (request): Promise<McpConnectionTestResponse> =>
    mcp.test(idOf(request.params)),
  );
}
