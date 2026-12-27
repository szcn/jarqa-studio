import type { FastifyInstance } from 'fastify';
import { EVENT_LOG_PATH, ListEventsQuery } from '@studio/contracts';
import type { EventPageResponse } from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';

/**
 * The persisted event log, paged by scope. The stream (`WS /api/events`) is the live path;
 * this is how a client reads one conversation's or one run's events without replaying
 * everyone else's. Reads only: nothing here starts, resumes or "ensures" anything.
 */
export function registerEventLogRoutes(app: FastifyInstance, ctx: StudioContext): void {
  app.get(EVENT_LOG_PATH, async (request): Promise<EventPageResponse> => {
    const query = parseOrThrow(ListEventsQuery, request.query, 'query');
    // The scope must name something that exists: a typo is a 404, not an empty page.
    if (query.scope === 'conversation') {
      if (!ctx.stores.conversations.getConversation(query.id))
        throw new NotFoundError('Konuşma bulunamadı');
    } else if (query.scope === 'run') {
      ctx.execution.runs.get(query.id);
    } else if (!ctx.agents.runs.get(query.id)) {
      throw new NotFoundError('Çalıştırma bulunamadı');
    }
    return ctx.stores.events.page(query.scope, query.id, query.after, query.limit);
  });
}
