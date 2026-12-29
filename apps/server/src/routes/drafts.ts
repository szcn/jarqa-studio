import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, DraftId, PutDraftRequest } from '@studio/contracts';
import type { Draft } from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { parseOrThrow } from '../errors.ts';

const DraftParams = z.object({ id: DraftId });

export function registerDraftRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const repo = ctx.repos.drafts;
  /**
   * K-373: where a draft is kept. A conversation's draft under its own id (the conversation is
   * its owner's); a page's own draft ("new conversation") per person on a shared installation.
   */
  const keyOf = (request: FastifyRequest, id: string): string => {
    const viewer = ctx.ownership.viewer(request);
    return viewer === null || id.startsWith('conv-') ? id : `u-${viewer.id}-${id}`.slice(0, 64);
  };

  /** An absent draft is not an error: it reads as empty text with `updatedAt: null`. */
  app.get(`${API_PREFIX}/drafts/:id`, async (request): Promise<Draft> => {
    const { id } = parseOrThrow(DraftParams, request.params, 'params');
    // K-374: what somebody is typing is theirs alone; an administrator looking at their
    // conversation reads an empty draft.
    const viewer = ctx.ownership.viewer(request);
    if (viewer !== null && id.startsWith('conv-') && !ctx.ownership.owns(viewer.id, 'draft', id))
      return { id, text: '', updatedAt: null };
    return (await repo.get(keyOf(request, id))) ?? { id, text: '', updatedAt: null };
  });

  /** Writing empty text deletes the draft, so no empty rows are kept. */
  app.put(`${API_PREFIX}/drafts/:id`, async (request): Promise<Draft> => {
    const { id } = parseOrThrow(DraftParams, request.params, 'params');
    const { text } = parseOrThrow(PutDraftRequest, request.body, 'body');
    if (text === '') {
      if (await repo.delete(keyOf(request, id))) {
        ctx.bus.publish({ type: 'draft.updated', payload: { draftId: id, deleted: true } });
      }
      return { id, text: '', updatedAt: null };
    }
    const draft = await repo.put(keyOf(request, id), text);
    ctx.bus.publish({ type: 'draft.updated', payload: { draftId: id, deleted: false } });
    return draft;
  });

  /** Idempotent: deleting a missing draft is still 204. */
  app.delete(`${API_PREFIX}/drafts/:id`, async (request, reply) => {
    const { id } = parseOrThrow(DraftParams, request.params, 'params');
    if (await repo.delete(keyOf(request, id))) {
      ctx.bus.publish({ type: 'draft.updated', payload: { draftId: id, deleted: true } });
    }
    return reply.code(204).send();
  });
}
