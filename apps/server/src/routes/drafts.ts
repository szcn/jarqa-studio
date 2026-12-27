import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, DraftId, PutDraftRequest } from '@studio/contracts';
import type { Draft } from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { parseOrThrow } from '../errors.ts';

const DraftParams = z.object({ id: DraftId });

export function registerDraftRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const repo = ctx.repos.drafts;

  /** An absent draft is not an error: it reads as empty text with `updatedAt: null`. */
  app.get(`${API_PREFIX}/drafts/:id`, async (request): Promise<Draft> => {
    const { id } = parseOrThrow(DraftParams, request.params, 'params');
    return (await repo.get(id)) ?? { id, text: '', updatedAt: null };
  });

  /** Writing empty text deletes the draft, so no empty rows are kept. */
  app.put(`${API_PREFIX}/drafts/:id`, async (request): Promise<Draft> => {
    const { id } = parseOrThrow(DraftParams, request.params, 'params');
    const { text } = parseOrThrow(PutDraftRequest, request.body, 'body');
    if (text === '') {
      if (await repo.delete(id)) {
        ctx.bus.publish({ type: 'draft.updated', payload: { draftId: id, deleted: true } });
      }
      return { id, text: '', updatedAt: null };
    }
    const draft = await repo.put(id, text);
    ctx.bus.publish({ type: 'draft.updated', payload: { draftId: id, deleted: false } });
    return draft;
  });

  /** Idempotent: deleting a missing draft is still 204. */
  app.delete(`${API_PREFIX}/drafts/:id`, async (request, reply) => {
    const { id } = parseOrThrow(DraftParams, request.params, 'params');
    if (await repo.delete(id)) {
      ctx.bus.publish({ type: 'draft.updated', payload: { draftId: id, deleted: true } });
    }
    return reply.code(204).send();
  });
}
