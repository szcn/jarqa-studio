import type {
  ConversationListItem,
  ConversationListResponse,
  ConversationListStatus,
  ConversationListSummary,
} from '@studio/contracts';
import { vi } from 'vitest';
import { chatsApi } from '../chats/queries';
import { conversation } from './chat';

/** Test fixtures only (K-450): list rows and answers as `GET /api/conversations` gives them. */

export const summary = (over: Partial<ConversationListSummary> = {}): ConversationListSummary => ({
  jiraKey: null,
  platforms: [],
  result: null,
  openQuestion: false,
  ...over,
});

/** What a last request came to (K-458); `runs`: how many runs it is made of. */
export const result = (
  verdict: NonNullable<ConversationListSummary['result']>['verdict'],
  verdictLabel: string,
  runs = 1,
): NonNullable<ConversationListSummary['result']> => ({
  id: `run-${verdict}`,
  state: verdict === 'in_progress' ? 'running' : 'completed',
  verdict,
  verdictLabel,
  at: '2026-12-19T08:00:00.000Z',
  runs,
});

export function listItem(
  id: string,
  over: Partial<ConversationListItem> = {},
  sum: Partial<ConversationListSummary> = {},
): ConversationListItem {
  return { ...conversation(id, over), summary: summary(sum) };
}

export const zeroCounts = (): Record<ConversationListStatus, number> => ({
  waiting: 0,
  running: 0,
  passed: 0,
  failed: 0,
  blocked: 0,
  inconclusive: 0,
  technical_error: 0,
  cancelled: 0,
  no_tests: 0,
  no_run: 0,
});

export type ListParams = NonNullable<Parameters<typeof chatsApi.list>[0]>;

/** Answers every list read with `answer(params)`; the spy records what was asked. */
export function mockChatsList(
  answer: (params: ListParams) => Partial<ConversationListResponse> | Promise<never>,
) {
  return vi.spyOn(chatsApi, 'list').mockImplementation(async (params = {}) => {
    const { total, counts, ...result } = await answer(params);
    return {
      ...{ items: [], nextCursor: null, ...result },
      // As the server: only what was asked for.
      ...(params.includeTotal === true && total !== undefined ? { total } : {}),
      ...(params.includeCounts === true && counts !== undefined ? { counts } : {}),
    };
  });
}
