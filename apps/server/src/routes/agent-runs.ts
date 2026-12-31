import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, Id } from '@studio/contracts';
import type { AgentRun, AgentRunListResponse } from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';
import { byAdministrator } from '../identity/ownership.ts';

const BASE = `${API_PREFIX}/agent-runs`;
const RunParams = z.object({ id: Id });
const ListQuery = z.object({ conversationId: Id.optional() });

export function registerAgentRunRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { runs, runtime } = ctx.agents;

  /** With `conversationId`: that conversation's runs, oldest first. Without: the latest runs. */
  app.get(BASE, async (request): Promise<AgentRunListResponse> => {
    const query = parseOrThrow(ListQuery, request.query, 'query');
    return {
      items:
        query.conversationId !== undefined
          ? runs.listByConversation(query.conversationId)
          : runs.listRecent(undefined, ctx.ownership.viewer(request)),
    };
  });

  app.get(`${BASE}/:id`, async (request): Promise<AgentRun> => {
    const { id } = parseOrThrow(RunParams, request.params, 'params');
    const run = runs.get(id);
    if (!run) throw new NotFoundError('Çalıştırma bulunamadı');
    return run;
  });

  /** Idempotent: a run that already ended is returned as it is. */
  app.post(`${BASE}/:id/cancel`, async (request): Promise<AgentRun> => {
    const { id } = parseOrThrow(RunParams, request.params, 'params');
    // K-429: an administrator may cancel somebody else's run; the reason then says so.
    return runtime.cancel(id, byAdministrator(request, 'agentRun', id) ? 'administrator' : 'owner');
  });
}
