/** K-450: sohbet listesinin eklemeli sorgu ve yanıt alanları. */
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_SEARCH_MAX,
  ConversationListItem,
  ConversationListResponse,
  ConversationListStatus,
  ConversationListSummary,
  ListConversationsQuery,
  ReportVerdict,
} from '../src/index.ts';

const conversation = {
  id: 'c1',
  title: 'İlan verme',
  titleSource: 'auto',
  providerKind: 'claude-local',
  model: null,
  agentId: null,
  activeMessageId: null,
  messageCount: 2,
  createdAt: '2026-12-30T10:00:00.000Z',
  updatedAt: '2026-12-30T10:05:00.000Z',
  archivedAt: null,
};
const summary = {
  jiraKey: 'DEMO-1',
  platforms: ['web', 'android'],
  result: {
    id: 'r1',
    state: 'completed',
    verdict: 'passed',
    verdictLabel: 'Geçti',
    at: '2026-12-30T10:04:00.000Z',
    runs: 2,
  },
  openQuestion: false,
};

describe('K-450 sohbet listesi sözleşmesi', () => {
  it('parametresiz sorgu ve eski yanıt eskisi gibi geçerlidir', () => {
    expect(ListConversationsQuery.parse({})).toEqual({ archived: 'false', limit: 50 });
    const old = { items: [conversation], nextCursor: null };
    expect(ConversationListResponse.parse(old)).toEqual(old);
  });

  it('q kırpılır; boş q arama yok demektir; uzun q reddedilir', () => {
    expect(ListConversationsQuery.parse({ q: '  İLAN  ' }).q).toBe('İLAN');
    expect(ListConversationsQuery.parse({ q: '   ' })).toEqual({ archived: 'false', limit: 50 });
    expect(ListConversationsQuery.parse({ q: '' }).q).toBeUndefined();
    expect(
      ListConversationsQuery.safeParse({ q: 'a'.repeat(CONVERSATION_SEARCH_MAX) }).success,
    ).toBe(true);
    expect(
      ListConversationsQuery.safeParse({ q: 'a'.repeat(CONVERSATION_SEARCH_MAX + 1) }).success,
    ).toBe(false);
  });

  it('scope, status, includeTotal ve include kapalı kümelerdir', () => {
    const query = ListConversationsQuery.parse({
      scope: 'mine',
      status: 'waiting',
      includeTotal: '1',
      include: 'summary',
      archived: 'true',
      limit: '3',
    });
    expect(query).toEqual({
      scope: 'mine',
      status: 'waiting',
      includeTotal: '1',
      include: 'summary',
      archived: 'true',
      limit: 3,
    });
    expect(ListConversationsQuery.safeParse({ scope: 'all' }).success).toBe(true);
    expect(ListConversationsQuery.safeParse({ scope: 'herkes' }).success).toBe(false);
    expect(ListConversationsQuery.safeParse({ status: 'archive' }).success).toBe(false);
    expect(ListConversationsQuery.safeParse({ status: 'in_progress' }).success).toBe(false);
    expect(ListConversationsQuery.safeParse({ includeTotal: 'true' }).success).toBe(false);
    expect(ListConversationsQuery.safeParse({ include: 'owner' }).success).toBe(false);
  });

  it('durum kümesi: waiting, running, no_run ve bitmiş koşunun bütün kararları', () => {
    const ended = ReportVerdict.options.filter((verdict) => verdict !== 'in_progress');
    expect([...ConversationListStatus.options].sort()).toEqual(
      ['waiting', 'running', 'no_run', ...ended].sort(),
    );
  });

  it('satır özeti isteğe bağlıdır; koşusuz konuşmada result null, platform bilinmiyorsa boş', () => {
    expect(ConversationListItem.parse(conversation)).toEqual(conversation);
    expect(ConversationListItem.parse({ ...conversation, summary }).summary).toEqual(summary);
    const empty = { jiraKey: null, platforms: [], result: null, openQuestion: true };
    expect(ConversationListSummary.parse(empty)).toEqual(empty);
    expect(ConversationListSummary.safeParse({ ...empty, platforms: ['masaüstü'] }).success).toBe(
      false,
    );
    expect(
      ConversationListSummary.safeParse({
        ...summary,
        result: { ...summary.result, verdict: 'iyi' },
      }).success,
    ).toBe(false);
    // K-458: sonuç en az bir sayılan koşudan çıkar; eski `lastRun` alanı artık özet değildir.
    for (const runs of [0, 1.5, undefined])
      expect(
        ConversationListSummary.safeParse({ ...summary, result: { ...summary.result, runs } })
          .success,
      ).toBe(false);
    const { result, ...old } = summary;
    expect(ConversationListSummary.safeParse({ ...old, lastRun: result }).success).toBe(false);
  });

  it('total ve counts isteğe bağlıdır; counts her durumu taşır', () => {
    const counts = Object.fromEntries(ConversationListStatus.options.map((s) => [s, 0]));
    const full = { items: [], nextCursor: null, total: 0, counts };
    expect(ConversationListResponse.parse(full)).toEqual(full);
    const { waiting: _waiting, ...partial } = counts;
    expect(
      ConversationListResponse.safeParse({ items: [], nextCursor: null, counts: partial }).success,
    ).toBe(false);
    expect(
      ConversationListResponse.safeParse({ items: [], nextCursor: null, total: -1 }).success,
    ).toBe(false);
  });
});
