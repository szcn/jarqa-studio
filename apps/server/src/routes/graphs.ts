import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, GraphTaskId, Id, SetGraphTaskAgentRequest } from '@studio/contracts';
import type { GraphListResponse, ParallelPolicy, TaskGraph } from '@studio/contracts';
import { parseOrThrow } from '../errors.ts';
import type { GraphSystem } from '../orchestrator/index.ts';

const GraphParams = z.object({ id: Id });
const TaskParams = z.object({ id: Id, taskId: GraphTaskId });

/**
 * FAZ 8 §3 §4 (paket A): task graphs. A graph is created only by the `graph.submit` tool; these
 * routes read it, start a planned one, cancel it, and change a task's agent before it starts.
 */
export function registerGraphRoutes(app: FastifyInstance, graphs: GraphSystem): void {
  const { scheduler } = graphs;

  app.get(`${API_PREFIX}/graph-policy`, async (): Promise<ParallelPolicy> => scheduler.policy());

  /** Newest first. */
  app.get(`${API_PREFIX}/conversations/:id/graphs`, async (request): Promise<GraphListResponse> => {
    const { id } = parseOrThrow(GraphParams, request.params, 'params');
    return { items: scheduler.list(id) };
  });

  app.get(`${API_PREFIX}/graphs/:id`, async (request): Promise<TaskGraph> => {
    const { id } = parseOrThrow(GraphParams, request.params, 'params');
    return scheduler.get(id);
  });

  /** `planned` → `running`; anything else 409 `graph_started`. */
  app.post(`${API_PREFIX}/graphs/:id/start`, async (request): Promise<TaskGraph> => {
    const { id } = parseOrThrow(GraphParams, request.params, 'params');
    return scheduler.start(id);
  });

  /** Idempotent: an ended graph is returned as it is. */
  app.post(`${API_PREFIX}/graphs/:id/cancel`, async (request): Promise<TaskGraph> => {
    const { id } = parseOrThrow(GraphParams, request.params, 'params');
    return scheduler.cancel(id, 'user_cancelled');
  });

  app.put(`${API_PREFIX}/graphs/:id/tasks/:taskId/agent`, async (request): Promise<TaskGraph> => {
    const { id, taskId } = parseOrThrow(TaskParams, request.params, 'params');
    const body = parseOrThrow(SetGraphTaskAgentRequest, request.body, 'body');
    return scheduler.setAgent(id, taskId, body);
  });
}
