import { EVENT_LOG_PATH, EVENT_PAGE_MAX, ExecutionEvent, type EventScope } from '@studio/contracts';
import { z } from 'zod';
import { createApiClient, type ApiClientOptions } from './client';
import { queryString } from './request';

/**
 * A page as it is read: the frame is checked, every item on its own. An event this client
 * cannot read (a newer server's type) is left out instead of failing the page.
 */
const LoosePage = z.object({
  items: z.array(z.unknown()),
  lastSequence: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  resyncRequired: z.boolean(),
});

export interface EventPage {
  items: ExecutionEvent[];
  /** The next `after`; on the last page, the end of the log when it was read. */
  lastSequence: number;
  hasMore: boolean;
  /** `after` cannot be served from the log: read the state from REST and go on from `lastSequence`. */
  resyncRequired: boolean;
}

export type EventLogApi = ReturnType<typeof createEventLogApi>;

/**
 * `GET /api/event-log`: the persisted events of one conversation, test run or agent run, in
 * the envelope the stream uses. A read: it starts no model, tool or test step, and repeating
 * it is safe.
 */
export function createEventLogApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  return {
    async page(
      scope: EventScope,
      id: string,
      params: { after?: number; limit?: number } = {},
    ): Promise<EventPage> {
      const page = await request(
        LoosePage,
        `${EVENT_LOG_PATH}${queryString({
          scope,
          id,
          after: params.after ?? 0,
          limit: params.limit ?? EVENT_PAGE_MAX,
        })}`,
      );
      const items: ExecutionEvent[] = [];
      for (const raw of page.items) {
        const parsed = ExecutionEvent.safeParse(raw);
        if (parsed.success) items.push(parsed.data);
      }
      return { ...page, items };
    },
  };
}

export const eventLogApi = createEventLogApi();
