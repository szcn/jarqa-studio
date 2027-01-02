import { QueryClient } from '@tanstack/react-query';
import type { ExecutionEvent, JiraIssueRead } from '@studio/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { createJiraApi, describeJiraFailure } from '../../api/jira';
import { jiraKeys } from '../../api/jiraQueries';
import { apiError, fakeFetch, hangingFetch, json } from '../../test/fetch';
import { jiraRead } from '../../test/jira';
import { mayMentionJira, siteHost } from './detect';
import { jiraFailureKind, jiraFailureView } from './failure';
import { createJiraChatStore, EMPTY_CONVERSATION, jiraAnchors, jiraThread } from './store';

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('mayMentionJira', () => {
  it('asks the server only for a text that can name an issue', () => {
    expect(mayMentionJira("MOB-1245'i staging'de test et")).toBe(true);
    expect(mayMentionJira('https://ornek.atlassian.net/browse/DEMO-3 bak')).toBe(true);
    expect(mayMentionJira('(DEMO-1)')).toBe(true);
    expect(mayMentionJira('giriş formunu test et')).toBe(false);
    // Lower case, a zero number, a key glued to a word: not keys.
    expect(mayMentionJira('demo-1')).toBe(false);
    expect(mayMentionJira('DEMO-0')).toBe(false);
    expect(mayMentionJira('xDEMO-1')).toBe(false);
    expect(mayMentionJira('UTF-8 kodlaması')).toBe(true); // key-shaped: the server decides
    expect(mayMentionJira('')).toBe(false);
  });

  it('shortens a site address to its host', () => {
    expect(siteHost('http://127.0.0.1:8896')).toBe('127.0.0.1:8896');
    expect(siteHost('bozuk')).toBe('bozuk');
  });
});

function failureOf(status: number, code: string, details?: { path: string; message: string }[]) {
  return describeJiraFailure(
    new ApiClientError('api', code, {
      status,
      serverCode: code,
      ...(details === undefined ? {} : { details }),
    }),
  );
}

describe('failure kinds', () => {
  it('tells every Jira failure apart and says what can be done about it', () => {
    const rows = [
      [404, 'jira_issue_not_found', 'not_found', false, false, 'failure'],
      [502, 'jira_forbidden', 'forbidden', false, true, 'failure'],
      [502, 'jira_auth_invalid', 'auth_invalid', false, true, 'failure'],
      [429, 'jira_rate_limited', 'rate_limited', true, false, 'warning'],
      [502, 'jira_unavailable', 'unavailable', true, false, 'warning'],
      [502, 'jira_bad_response', 'bad_response', false, false, 'failure'],
      [400, 'jira_site_not_allowed', 'site_not_allowed', false, true, 'failure'],
      [409, 'jira_site_ambiguous', 'site_ambiguous', false, false, 'failure'],
      [409, 'jira_not_configured', 'not_configured', false, true, 'failure'],
      [502, 'jira_scope_missing', 'scope_missing', false, true, 'failure'],
      [502, 'jira_cloud_id_unresolved', 'cloud_id_unresolved', false, true, 'failure'],
      // B71-04: not read in this conversation is not a connection problem.
      [409, 'jira_issue_not_read', 'not_read', false, false, 'failure'],
    ] as const;
    for (const [status, code, kind, canRetry, connections, tone] of rows) {
      const view = jiraFailureView(failureOf(status, code));
      expect(view, code).toMatchObject({ kind, canRetry, connections, tone, code: null });
      expect(view.title).toBe(`jira.chat.error.title.${kind}`);
    }
    // Every kind has its own words.
    expect(new Set(rows.map((row) => jiraFailureView(failureOf(row[0], row[1])).title)).size).toBe(
      rows.length,
    );
  });

  it('names the reason and the wait the server sent', () => {
    const limited = failureOf(429, 'jira_rate_limited', [{ path: 'retryAfterSec', message: '7' }]);
    expect(limited.retryAfterSec).toBe(7);
    const down = jiraFailureView(
      failureOf(502, 'jira_unavailable', [{ path: 'reason', message: 'timeout' }]),
    );
    expect(down.reason).toBe('jira.chat.error.reason.timeout');
    // A reason this build has no words for is not printed as text from outside.
    expect(
      jiraFailureView(failureOf(502, 'jira_unavailable', [{ path: 'reason', message: 'x<b>' }]))
        .reason,
    ).toBeNull();
  });

  it('shows a code it does not know as a general failure with that code', () => {
    const view = jiraFailureView(failureOf(502, 'jira_quota_gone'));
    expect(view).toMatchObject({ kind: 'unknown', code: 'jira_quota_gone', canRetry: true });
    expect(jiraFailureKind(describeJiraFailure(new ApiClientError('network', 'x')))).toBe('server');
    expect(jiraFailureKind(describeJiraFailure(new Error('x')))).toBe('unknown');
  });

  it('#152: a server that answered with an error is not "unreachable"', () => {
    const crashed = describeJiraFailure(
      new ApiClientError('api', 'iç hata', { status: 500, code: 'unknown' }),
    );
    expect(crashed).toMatchObject({ serverError: true, unreachable: false, status: 500 });
    expect(jiraFailureView(crashed)).toMatchObject({ kind: 'server_error', canRetry: true });
    expect(jiraFailureKind(describeJiraFailure(new ApiClientError('timeout', 'x')))).toBe('server');
  });
});

function harness(fetch: typeof globalThis.fetch) {
  let n = 0;
  let time = 1000;
  const client = new QueryClient();
  const store = createJiraChatStore({
    api: createJiraApi({ fetch }),
    client,
    newId: () => `id-${(n += 1)}`,
    now: () => (time += 10),
  });
  const of = (conversationId = 'c1') =>
    store.getState().conversations[conversationId] ?? EMPTY_CONVERSATION;
  return { store, client, of };
}

const readOf = (over: Partial<JiraIssueRead> = {}) =>
  jiraRead('jr-1', { conversationId: 'c1', ...over });

describe('jira chat store', () => {
  it('reads an issue into the conversation with the key and the chosen connection', async () => {
    const fetch = fakeFetch(() => json(readOf(), 201));
    const { store, client, of } = harness(fetch);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    store.getState().read({ conversationId: 'c1', issueKey: 'DEMO-1', connectionId: 'jc-2' });
    expect(of().attempts[0]).toMatchObject({ status: 'reading', issueKey: 'DEMO-1' });
    await settled();

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('/api/jira/issues/read');
    expect(JSON.parse(String(init!.body))).toEqual({
      ref: 'DEMO-1',
      conversationId: 'c1',
      connectionId: 'jc-2',
    });
    expect(of().attempts[0]).toMatchObject({ status: 'done', readId: 'jr-1', failure: null });
    // The answer is the card's content; the conversation's context is read again.
    expect(client.getQueryData(jiraKeys.read('jr-1'))).toMatchObject({ id: 'jr-1' });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: jiraKeys.conversation('c1') });
    expect(of().notices).toEqual([]);
  });

  it('leaves the site to the server when none was chosen, and says when the focus moved', async () => {
    const fetch = fakeFetch(() =>
      json(readOf({ issueKey: 'DEMO-3', focusChangedFrom: 'DEMO-1' }), 201),
    );
    const { store, of } = harness(fetch);
    store.getState().read({ conversationId: 'c1', issueKey: 'DEMO-3', connectionId: null });
    await settled();
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body))).toEqual({
      ref: 'DEMO-3',
      conversationId: 'c1',
    });
    expect(of().notices).toMatchObject([{ from: 'DEMO-1', to: 'DEMO-3' }]);
    // The event says the same thing; it is told once.
    store.getState().noteEvent({
      type: 'jira.context.changed',
      payload: { conversationId: 'c1', focusChange: { from: 'DEMO-1', to: 'DEMO-3' } },
    } as ExecutionEvent);
    expect(of().notices).toHaveLength(1);
  });

  it('keeps a failure with its kind and retries it on request', async () => {
    let fail = true;
    const fetch = fakeFetch(() =>
      fail
        ? apiError(429, 'jira_rate_limited', [{ path: 'retryAfterSec', message: '2' }])
        : json(readOf(), 201),
    );
    const { store, of } = harness(fetch);
    const id = store
      .getState()
      .read({ conversationId: 'c1', issueKey: 'LIMIT-1', connectionId: null });
    await settled();
    expect(of().attempts[0]).toMatchObject({ status: 'failed', readId: null });
    expect(of().attempts[0]!.failure).toMatchObject({
      code: 'jira_rate_limited',
      retryAfterSec: 2,
    });
    expect(of().attempts[0]!.failedAt).not.toBeNull();

    fail = false;
    store.getState().retry(id);
    expect(of().attempts[0]).toMatchObject({ status: 'reading', failure: null });
    await settled();
    expect(of().attempts[0]).toMatchObject({ status: 'done', readId: 'jr-1' });
    expect(fetch).toHaveBeenCalledTimes(2);
    // A finished read is not asked for again.
    store.getState().retry(id);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cancel aborts the request and is not shown as a failure; dismiss removes the attempt', async () => {
    const fetch = hangingFetch();
    const { store, of } = harness(fetch);
    const id = store
      .getState()
      .read({ conversationId: 'c1', issueKey: 'SLOW-1', connectionId: null });
    await settled();
    const signal = fetch.mock.calls[0]![1]!.signal!;
    expect(signal.aborted).toBe(false);
    store.getState().cancel(id);
    await settled();
    expect(signal.aborted).toBe(true);
    expect(of().attempts[0]).toMatchObject({ status: 'cancelled', failure: null });
    store.getState().dismiss(id);
    expect(of().attempts).toEqual([]);
  });

  it('notes reads and focus changes of a conversation from events, each once', () => {
    const { store, of } = harness(fakeFetch(() => json({})));
    const read = {
      type: 'jira.issue.read',
      payload: {
        readId: 'jr-9',
        connectionId: 'jc-1',
        issueKey: 'DEMO-2',
        conversationId: 'c1',
        changedSincePrevious: false,
      },
    } as ExecutionEvent;
    store.getState().noteEvent(read);
    store.getState().noteEvent(read);
    expect(of().seen).toMatchObject([{ readId: 'jr-9', issueKey: 'DEMO-2' }]);
    // A read outside any conversation (a recheck) is not this view's business.
    store.getState().noteEvent({
      ...read,
      payload: { ...read.payload, conversationId: null },
    } as ExecutionEvent);
    expect(Object.keys(store.getState().conversations)).toEqual(['c1']);
    store.getState().noteEvent({
      type: 'jira.context.changed',
      payload: { conversationId: 'c1' },
    } as ExecutionEvent);
    expect(of().notices).toEqual([]);
  });
});

describe('a removed focus', () => {
  it('keeps the card of a read that only the stored focus had put on screen', () => {
    const { store, of } = harness(fakeFetch(() => json({})));
    const read = { id: 'jr-7', conversationId: 'c1', issueKey: 'DEMO-2', connectionId: 'jc-1' };
    // After a reload: nothing in memory, the focus read comes from the server.
    expect(jiraThread(of(), null)).toEqual([]);
    store.getState().keepRead(read);
    store.getState().keepRead(read);
    expect(of().seen).toHaveLength(1);
    // The focus is gone on the server; the card is still there.
    expect(jiraThread(of(), null).map((entry) => entry.key)).toEqual(['read:jr-7']);
    store.getState().keepRead({ ...read, id: 'jr-8', conversationId: null });
    expect(of().seen).toHaveLength(1);
  });
});

describe('jiraThread', () => {
  const attempt = (over: object) => ({
    id: 'a1',
    conversationId: 'c1',
    issueKey: 'DEMO-1',
    connectionId: null,
    status: 'done' as const,
    failure: null,
    failedAt: null,
    readId: 'jr-1',
    at: 100,
    ...over,
  });

  it('draws one card per read whoever made it, oldest first', () => {
    const entries = jiraThread(
      {
        attempts: [attempt({}), attempt({ id: 'a2', status: 'failed', readId: null, at: 300 })],
        // The event of the user's own read, and an agent's read.
        seen: [
          { readId: 'jr-1', issueKey: 'DEMO-1', connectionId: 'jc-1', at: 110 },
          { readId: 'jr-2', issueKey: 'DEMO-3', connectionId: 'jc-1', at: 200 },
        ],
        notices: [{ id: 'n1', from: 'DEMO-1', to: 'DEMO-3', at: 200 }],
      },
      { readId: 'jr-2', setAt: 'x', issueKey: 'DEMO-3', focusChangedFrom: 'DEMO-1' },
    );
    expect(entries.map((entry) => entry.key)).toEqual([
      'read:jr-1',
      'read:jr-2',
      'notice:n1',
      'attempt:a2',
    ]);
  });

  it('after a reload shows the stored focus read and what it replaced', () => {
    const entries = jiraThread(EMPTY_CONVERSATION, {
      readId: 'jr-2',
      setAt: '2026-12-19T10:00:00.000Z',
      issueKey: 'DEMO-3',
      focusChangedFrom: 'DEMO-1',
    });
    expect(entries.map((entry) => entry.key)).toEqual(['read:jr-2', 'notice:focus:jr-2']);
    expect(entries[1]).toMatchObject({ notice: { from: 'DEMO-1', to: 'DEMO-3' } });
    expect(jiraThread(EMPTY_CONVERSATION, null)).toEqual([]);
  });

  it('#147: after a reload every read of the conversation comes back from the server, once', () => {
    const entries = jiraThread(
      {
        ...EMPTY_CONVERSATION,
        seen: [{ readId: 'jr-3', issueKey: 'D-3', connectionId: 'j', at: 9 }],
      },
      {
        readId: 'jr-3',
        setAt: '2026-12-19T10:00:03.000Z',
        issueKey: 'D-3',
        focusChangedFrom: null,
      },
      {
        reads: [
          { readId: 'jr-1', readAt: '2026-12-19T10:00:01.000Z' },
          { readId: 'jr-2', readAt: '2026-12-19T10:00:02.000Z' },
          { readId: 'jr-3', readAt: '2026-12-19T10:00:03.000Z' },
        ],
      },
    );
    expect(entries.map((entry) => entry.key)).toEqual(['read:jr-3', 'read:jr-1', 'read:jr-2']);
    expect(entries[1]!.at).toBe(Date.parse('2026-12-19T10:00:01.000Z'));
  });

  it('E-02: the open questions an agent saved stand in the thread at the time it saved them', () => {
    const entries = jiraThread(EMPTY_CONVERSATION, null, {
      questions: { conversationId: 'c1', at: '2026-12-19T10:00:05.000Z' },
    });
    expect(entries).toEqual([
      expect.objectContaining({ type: 'questions', at: Date.parse('2026-12-19T10:00:05.000Z') }),
    ]);
    expect(jiraThread(EMPTY_CONVERSATION, null, { questions: null })).toEqual([]);
  });
});

describe('jiraAnchors', () => {
  const T = Date.parse('2026-12-19T10:00:00.000Z');
  const iso = (seconds: number) => new Date(T + seconds * 1000).toISOString();
  const message = (role: 'user' | 'assistant', from: number, to: number | null) => ({
    role,
    createdAt: iso(from),
    completedAt: to === null ? null : iso(to),
  });
  const messages: Record<string, ReturnType<typeof message>> = {
    u1: message('user', 0, 0),
    a1: message('assistant', 10, 15),
    u2: message('user', 30, 30),
    a2: message('assistant', 31, null),
  };
  const read = (id: string, seconds: number, attemptId: string | null = null) => ({
    type: 'read' as const,
    key: `read:${id}`,
    at: T + seconds * 1000,
    readId: id,
    attemptId,
  });
  const placed = (...entries: Parameters<typeof jiraAnchors>[0]) =>
    [...jiraAnchors(entries, ['u1', 'a1', 'u2', 'a2'], (id) => messages[id]).entries()].map(
      ([id, list]) => [id, list.map((e) => e.key)],
    );
  const notice = (id: string, seconds: number) => ({
    type: 'notice' as const,
    key: `notice:${id}`,
    at: T + seconds * 1000,
    notice: { id, from: 'DEMO-1', to: 'DEMO-2', at: T + seconds * 1000 },
  });

  it('puts each entry after the last message that existed at its time, not after all of them', () => {
    expect(placed(notice('early', -5), notice('n1', 20), notice('n2', 30))).toEqual([
      ['', ['notice:early']],
      ['a1', ['notice:n1']],
      // A message of the same moment comes first.
      ['u2', ['notice:n2']],
    ]);
  });

  it('puts what an agent read while it answered before that answer, so the answer ends the thread', () => {
    // a1 was written from 10 to 15; a2 is still being written.
    expect(placed(read('r1', 12), notice('n1', 15), read('r2', 40))).toEqual([
      ['u1', ['read:r1', 'notice:n1']],
      ['u2', ['read:r2']],
    ]);
    // What the person read, and what the agent asks, come after it.
    expect(
      placed(read('mine', 12, 'attempt-1'), {
        type: 'questions',
        key: 'questions:c1',
        at: T + 41_000,
        conversationId: 'c1',
      }),
    ).toEqual([
      ['a1', ['read:mine']],
      ['a2', ['questions:c1']],
    ]);
  });

  it('with no messages loaded every entry stands at the start', () => {
    expect([...jiraAnchors([notice('n1', 0)], [], () => undefined).keys()]).toEqual(['']);
  });
});
