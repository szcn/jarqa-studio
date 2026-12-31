import type { ExecutionEvent, ExecutionEventInput, KnowledgeActivity } from '@studio/contracts';
import {
  KnowledgeBankListResponse,
  KnowledgeExploreResponse,
  KnowledgeGatewayDocument,
  KnowledgeGatewayStatus,
  KnowledgeReflectResponse,
} from '@studio/contracts';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { apiError, call, json, withFetch } from '../test/fetch';
import { RUN_ID, SOURCE_ID } from '../test/knowledge';
import { activity } from '../test/knowledgeContext';
import {
  bankList,
  exploreResponse,
  gatewayDocument,
  gatewayStatus,
  knowledgeSettings,
  QUERY_ID,
  recallResponse,
  reflectResponse,
  skillSetting,
} from '../test/knowledgeGateway';
import { viewEvent } from '../test/viewmodel';
import { ApiClientError } from './client';
import { isKnowledgeDisabled } from './knowledge';
import {
  applyKnowledgeSettings,
  createKnowledgeGatewayApi,
  dropKnowledgeGatewayDocument,
  knowledgeGatewayApi,
  knowledgeGatewayKeys,
  knowledgeSlowness,
  recallDeadlineMs,
  reflectDeadlineMs,
  staleKnowledgeGatewayKeysForEvent,
  startKnowledgeGatewaySync,
  useKnowledgeBanks,
  useKnowledgeExplore,
  useKnowledgeReflect,
  useKnowledgeGatewayDocument,
  useKnowledgeGatewayStatus,
  useKnowledgeQueryStages,
  useKnowledgeSettings,
} from './knowledgeGateway';
import {
  dropKnowledgeDocumentContent,
  knowledgeKeys,
  startKnowledgeSync,
} from './knowledgeQueries';
import { queryClient } from './queries';

const apiWith = withFetch(createKnowledgeGatewayApi);
const REF = { bank: 'jqs-kb-favoriler', documentId: 'markdown/favoriler/a b/kurallar.md' };
const CONVERSATION_ID = '66666666-6666-4666-8666-666666666666';

function fakeMonitor() {
  const listeners = {
    event: new Set<(event: ExecutionEvent) => void>(),
    sync: new Set<() => void>(),
    boot: new Set<() => void>(),
  };
  const subscribe =
    <T,>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => void set.delete(listener);
    };
  return {
    listeners,
    monitor: {
      onEvent: subscribe(listeners.event),
      onSyncNeeded: subscribe(listeners.sync),
      onBootChanged: subscribe(listeners.boot),
    } as unknown as Parameters<typeof startKnowledgeGatewaySync>[0],
    emit: (value: ExecutionEvent) => listeners.event.forEach((listener) => listener(value)),
  };
}
const event = (input: ExecutionEventInput) => viewEvent(1, input);

beforeEach(() =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' }),
);
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  useConnection.setState(initialConnectionState);
});

describe('the gateway fixtures are contract shaped', () => {
  it('parses with the contract schemas', () => {
    expect(KnowledgeGatewayStatus.safeParse(gatewayStatus()).success).toBe(true);
    expect(KnowledgeBankListResponse.safeParse(bankList()).success).toBe(true);
    expect(
      KnowledgeExploreResponse.safeParse(exploreResponse(recallResponse(), reflectResponse()))
        .success,
    ).toBe(true);
    expect(KnowledgeReflectResponse.safeParse(reflectResponse()).success).toBe(true);
    expect(KnowledgeGatewayDocument.safeParse(gatewayDocument()).success).toBe(true);
  });
});

describe('knowledge gateway api', () => {
  it('reads the status, the banks (of a conversation, else the default) and the settings', async () => {
    const status = apiWith(() => json(gatewayStatus()));
    await expect(status.api.status()).resolves.toEqual(gatewayStatus());
    expect(call(status.fetch)).toMatchObject({
      url: '/api/knowledge/gateway/status',
      method: 'GET',
    });

    const banks = apiWith(() => json(bankList()));
    await banks.api.banks();
    expect(call(banks.fetch).url).toBe('/api/knowledge/gateway/banks');
    await banks.api.banks({ conversationId: CONVERSATION_ID });
    expect(call(banks.fetch, 1).url).toBe(
      `/api/knowledge/gateway/banks?conversationId=${CONVERSATION_ID}`,
    );
    // K-242: a mode not saved, previewed (alone or for a conversation).
    await banks.api.banks({ privacyMode: 'full_local' });
    expect(call(banks.fetch, 2).url).toBe('/api/knowledge/gateway/banks?privacyMode=full_local');
    await banks.api.banks({ conversationId: CONVERSATION_ID, privacyMode: 'company_allowed' });
    expect(call(banks.fetch, 3).url).toBe(
      `/api/knowledge/gateway/banks?conversationId=${CONVERSATION_ID}&privacyMode=company_allowed`,
    );

    const settings = apiWith(() => json(knowledgeSettings()));
    await expect(settings.api.settings.get()).resolves.toEqual(knowledgeSettings());
    expect(call(settings.fetch)).toMatchObject({ url: '/api/knowledge/settings', method: 'GET' });

    const saved = apiWith(() => json(knowledgeSettings({ privacyMode: 'full_local' })));
    await saved.api.settings.update({ privacyMode: 'full_local', banks: [] });
    expect(call(saved.fetch)).toEqual({
      url: '/api/knowledge/settings',
      method: 'PUT',
      body: { privacyMode: 'full_local', banks: [] },
    });
  });

  it('lists the skills’ modes and sets one (the name goes in the path)', async () => {
    const list = apiWith(() => json({ items: [skillSetting()] }));
    await expect(list.api.skills.list()).resolves.toEqual({ items: [skillSetting()] });
    expect(call(list.fetch).url).toBe('/api/knowledge/skills');

    const set = apiWith(() => json(skillSetting({ privacyMode: 'full_local' })));
    await set.api.skills.set('favori-testi', 'full_local');
    expect(call(set.fetch)).toEqual({
      url: '/api/knowledge/skills/favori-testi',
      method: 'PUT',
      body: { privacyMode: 'full_local' },
    });
    const cleared = apiWith(() => json(skillSetting()));
    await cleared.api.skills.set('favori-testi', null);
    expect(call(cleared.fetch).body).toEqual({ privacyMode: null });
  });

  it('posts recall, explore and reflect as the contract shapes them', async () => {
    const recall = apiWith(() => json(recallResponse()));
    await recall.api.recall({ query: 'favori sınırı', banks: ['jqs-kb-favoriler'] });
    expect(call(recall.fetch)).toEqual({
      url: '/api/knowledge/recall',
      method: 'POST',
      body: { query: 'favori sınırı', banks: ['jqs-kb-favoriler'] },
    });

    const explore = apiWith(() => json(exploreResponse()));
    await expect(
      explore.api.explore({
        question: 'Favoriler kuralları?',
        areas: ['business_rules'],
        queryId: QUERY_ID,
      }),
    ).resolves.toEqual(exploreResponse());
    // K-241: the client's query id goes with the question (its stages come under it).
    expect(call(explore.fetch)).toEqual({
      url: '/api/knowledge/explore',
      method: 'POST',
      body: { question: 'Favoriler kuralları?', areas: ['business_rules'], queryId: QUERY_ID },
    });

    const reflect = apiWith(() => json(reflectResponse()));
    await reflect.api.reflect({
      query: 'Favoriler kuralları?',
      bank: 'jqs-kb-favoriler',
      authorize: true,
    });
    expect(call(reflect.fetch)).toEqual({
      url: '/api/knowledge/reflect',
      method: 'POST',
      body: { query: 'Favoriler kuralları?', bank: 'jqs-kb-favoriler', authorize: true },
    });
  });

  describe('K-423: explore line by line', () => {
    const lines = (...values: unknown[]) =>
      new Response(values.map((value) => JSON.stringify(value) + '\n').join(''), {
        headers: { 'content-type': 'application/x-ndjson' },
      });
    const soFar = recallResponse({ status: 'partial', documents: [], facts: [] });
    const ask = (response: () => Response) => {
      const { api, fetch } = apiWith(response);
      const seen: KnowledgeExploreResponse[] = [];
      const answer = api.explore({ question: 'favori' }, { onPartial: (part) => seen.push(part) });
      return { answer, seen, fetch };
    };

    it('asks for lines, gives each part, and resolves to the whole answer', async () => {
      const { answer, seen, fetch } = ask(() =>
        lines({ type: 'partial', recall: soFar }, { type: 'done', response: exploreResponse() }),
      );
      await expect(answer).resolves.toEqual(exploreResponse());
      expect(seen).toEqual([{ recall: soFar, synthesis: null }]);
      expect(new Headers(fetch.mock.calls[0]![1]!.headers).get('accept')).toContain(
        'application/x-ndjson',
      );
    });

    it('takes the plain body of a server that knows no lines', async () => {
      const { answer, seen } = ask(() => json(exploreResponse()));
      await expect(answer).resolves.toEqual(exploreResponse());
      expect(seen).toEqual([]);
    });

    it('a failure told in a line is the server’s own error; a broken-off answer is no answer', async () => {
      const failed = ask(() =>
        lines({
          type: 'error',
          error: { code: 'knowledge_unavailable', message: 'ulaşılamadı', requestId: 'r1' },
        }),
      );
      const error = await failed.answer.catch((e: unknown) => e);
      expect(error).toMatchObject({ kind: 'api', serverCode: 'knowledge_unavailable' });
      expect(knowledgeSlowness(error)).toBe('unreachable');
      const cut = ask(() => lines({ type: 'partial', recall: soFar }));
      await expect(cut.answer).rejects.toMatchObject({ kind: 'network' });
      expect(cut.seen).toHaveLength(1);
      const odd = ask(() => lines({ type: 'partial', recall: { queryId: 1 } }));
      await expect(odd.answer).rejects.toMatchObject({ kind: 'invalid_response' });
    });
  });

  it('a cancelled ask closes its HTTP request (the fetch itself is aborted, K-240)', async () => {
    const explore = apiWith(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          ),
        ),
    );
    const controller = new AbortController();
    const asked = explore.api.explore(
      { question: 'yavaş soru', queryId: QUERY_ID },
      { signal: controller.signal },
    );
    const sent = explore.fetch.mock.calls[0]![1]!.signal!;
    expect(sent.aborted).toBe(false);
    controller.abort();
    expect(sent.aborted).toBe(true);
    await expect(asked).rejects.toBeTruthy();
  });

  it('keeps a document id (it holds "/") in the query, and reads usage by one id', async () => {
    const document = apiWith(() => json(gatewayDocument()));
    await document.api.document(REF);
    expect(call(document.fetch)).toMatchObject({
      url: '/api/knowledge/gateway/document?bank=jqs-kb-favoriler&documentId=markdown%2Ffavoriler%2Fa+b%2Fkurallar.md',
      method: 'GET',
    });

    const usage = apiWith(() => json({ items: [], localDocumentIds: [] }));
    await usage.api.usage({ conversationId: CONVERSATION_ID });
    expect(call(usage.fetch).url).toBe(`/api/knowledge/usage?conversationId=${CONVERSATION_ID}`);
    await usage.api.usage({ agentRunId: RUN_ID });
    expect(call(usage.fetch, 1).url).toBe(`/api/knowledge/usage?agentRunId=${RUN_ID}`);
  });

  it('tells "module off" apart, and refuses an answer that is not contract shaped', async () => {
    const off = apiWith(() => apiError(409, 'knowledge_disabled'));
    expect(isKnowledgeDisabled(await off.api.status().catch((error: unknown) => error))).toBe(true);
    const bad = apiWith(() => json({ queryId: 'x' }));
    await expect(bad.api.explore({ question: 'ab' })).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });
});

describe('knowledge gateway hooks', () => {
  it('reads nothing until the module is known to be on', async () => {
    const status = vi.spyOn(knowledgeGatewayApi, 'status').mockResolvedValue(gatewayStatus());
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useKnowledgeGatewayStatus(enabled),
      { initialProps: { enabled: false } },
    );
    expect(result.current.fetchStatus).toBe('idle');
    expect(status).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toEqual(gatewayStatus()));
  });

  it('keys the banks by conversation and keeps the last list on screen while the next is read', async () => {
    const banks = vi
      .spyOn(knowledgeGatewayApi, 'banks')
      .mockResolvedValueOnce(bankList())
      .mockImplementationOnce(() => new Promise(() => {}));
    const { result, rerender } = renderHook(
      ({ conversation }: { conversation: string | null }) => useKnowledgeBanks(true, conversation),
      { initialProps: { conversation: null as string | null } },
    );
    await waitFor(() => expect(result.current.data).toEqual(bankList()));
    expect(banks.mock.calls[0]![0]).toEqual({});
    rerender({ conversation: CONVERSATION_ID });
    await waitFor(() => expect(banks).toHaveBeenCalledTimes(2));
    expect(banks.mock.calls[1]![0]).toEqual({ conversationId: CONVERSATION_ID });
    expect(result.current.data).toEqual(bankList());
    expect(result.current.isPlaceholderData).toBe(true);
  });

  it('previews the banks in a mode not saved under the conversation’s key (K-242)', async () => {
    const banks = vi
      .spyOn(knowledgeGatewayApi, 'banks')
      .mockImplementation(async (params) =>
        bankList(undefined, { privacyMode: params?.privacyMode ?? 'company_and_code_derived' }),
      );
    const { result, rerender } = renderHook(
      ({ mode }: { mode: 'full_local' | null }) => useKnowledgeBanks(true, null, mode),
      { initialProps: { mode: null as 'full_local' | null } },
    );
    await waitFor(() => expect(result.current.data?.privacyMode).toBe('company_and_code_derived'));
    rerender({ mode: 'full_local' });
    await waitFor(() => expect(result.current.data?.privacyMode).toBe('full_local'));
    expect(banks.mock.calls[1]![0]).toEqual({ privacyMode: 'full_local' });
    expect(queryClient.getQueryData(knowledgeGatewayKeys.banksPreview(null, 'full_local'))).toEqual(
      bankList(undefined, { privacyMode: 'full_local' }),
    );
    // Under the conversation's key: whatever makes its banks stale makes the preview stale too.
    expect(knowledgeGatewayKeys.banksPreview(null, 'full_local').slice(0, 4)).toEqual([
      ...knowledgeGatewayKeys.banksOf(null),
    ]);
  });

  it('keeps the stages of one screen query only, from its own events (K-241)', () => {
    const { monitor, emit } = fakeMonitor();
    const OTHER = '77777777-7777-4777-8777-777777777777';
    const stage = (over: Partial<KnowledgeActivity>) =>
      event({
        type: 'knowledge.activity',
        payload: activity({ conversationId: null, agentRunId: null, queryId: QUERY_ID, ...over }),
      });
    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) => useKnowledgeQueryStages(id, monitor),
      { initialProps: { id: null as string | null } },
    );
    act(() => emit(stage({ id: 's0' })));
    expect(result.current).toEqual([]);
    rerender({ id: QUERY_ID });
    act(() => {
      emit(stage({ id: 's1', stage: 'permission_filtering', status: 'started' }));
      // Another query's stage, and a task flow's (a conversation), are not this ask's.
      emit(stage({ id: 's2', stage: 'technical_docs', queryId: OTHER }));
      emit(stage({ id: 's3', stage: 'jira_records', conversationId: CONVERSATION_ID }));
      emit(
        stage({
          id: 's4',
          stage: 'permission_filtering',
          status: 'completed',
          at: '2026-12-20T08:00:01.000Z',
        }),
      );
      emit(stage({ id: 's4', stage: 'permission_filtering', status: 'completed' }));
      emit(
        stage({
          id: 's5',
          stage: 'technical_docs',
          status: 'started',
          at: '2026-12-20T08:00:02.000Z',
        }),
      );
    });
    expect(result.current.map((item) => [item.stage, item.status])).toEqual([
      ['permission_filtering', 'completed'],
      ['technical_docs', 'started'],
    ]);
    // A new ask starts again.
    rerender({ id: OTHER });
    expect(result.current).toEqual([]);
    act(() => emit(stage({ id: 's6', queryId: OTHER, stage: 'technical_docs' })));
    expect(result.current.map((item) => item.stage)).toEqual(['technical_docs']);
  });

  it('cuts a search still on its way when a new one starts; its late answer never lands', async () => {
    const signals: AbortSignal[] = [];
    let lateAnswer: ((value: ReturnType<typeof exploreResponse>) => void) | null = null;
    vi.spyOn(knowledgeGatewayApi, 'explore').mockImplementation((_body, read) => {
      signals.push(read!.signal!);
      // The first answer ignores the abort and arrives late: it must still be dropped.
      return signals.length === 1
        ? new Promise((resolve) => (lateAnswer = resolve))
        : Promise.resolve(exploreResponse());
    });
    const { result, unmount } = renderHook(() => useKnowledgeExplore());
    act(() => result.current.ask({ question: 'ilk soru' }));
    expect(result.current.state.phase).toBe('pending');
    act(() => result.current.ask({ question: 'ikinci soru' }));
    await waitFor(() => expect(result.current.state.phase).toBe('success'));
    expect(signals[0]!.aborted).toBe(true);
    const late = exploreResponse();
    late.recall.queryId = '99999999-9999-4999-8999-999999999999';
    await act(async () => lateAnswer!(late));
    expect(result.current.state).toEqual({ phase: 'success', data: exploreResponse() });
    unmount();
    expect(signals[1]!.aborted).toBe(false);
    // Answers live in the component, never in the cache.
    expect(queryClient.getMutationCache().getAll()).toEqual([]);
  });

  it('cancels a search: the request is aborted, the screen says so, nothing lands later', async () => {
    let read: AbortSignal | undefined;
    let answer: ((value: ReturnType<typeof exploreResponse>) => void) | null = null;
    const explore = vi.spyOn(knowledgeGatewayApi, 'explore').mockImplementation((_body, opts) => {
      read = opts!.signal!;
      return new Promise((resolve) => (answer = resolve));
    });
    const { result, unmount } = renderHook(() => useKnowledgeExplore());
    act(() => result.current.ask({ question: 'yavaş soru' }, { timeoutMs: 40_000 }));
    expect(explore.mock.calls[0]![1]).toMatchObject({ timeoutMs: 40_000 });
    const pending = result.current.state;
    expect(pending.phase === 'pending' && typeof pending.startedAt === 'number').toBe(true);
    act(() => result.current.cancel());
    expect(read!.aborted).toBe(true);
    expect(result.current.state).toEqual({ phase: 'cancelled' });
    await act(async () => answer!(exploreResponse()));
    expect(result.current.state).toEqual({ phase: 'cancelled' });
    // Cancel with nothing on its way changes nothing; reset forgets.
    act(() => result.current.cancel());
    expect(result.current.state).toEqual({ phase: 'cancelled' });
    act(() => result.current.reset());
    expect(result.current.state).toEqual({ phase: 'idle' });
    unmount();
  });

  it('K-423: shows what has come so far, keeps it when the search is stopped or fails', async () => {
    type Ask = Parameters<typeof knowledgeGatewayApi.explore>[1];
    const asks: { opts: Ask; fail: (error: Error) => void }[] = [];
    vi.spyOn(knowledgeGatewayApi, 'explore').mockImplementation(
      (_body, opts) => new Promise((_resolve, fail) => asks.push({ opts, fail })),
    );
    const { result } = renderHook(() => useKnowledgeExplore());
    const part = exploreResponse();
    act(() => result.current.ask({ question: 'ilk soru' }));
    expect(result.current.state).not.toHaveProperty('soFar');
    act(() => asks[0]!.opts!.onPartial!(part));
    expect(result.current.state).toMatchObject({ phase: 'pending', soFar: part });
    act(() => result.current.cancel());
    expect(result.current.state).toEqual({ phase: 'cancelled', soFar: part });
    // Nothing of a stopped or replaced search lands any more.
    act(() => asks[0]!.opts!.onPartial!(exploreResponse()));
    expect(result.current.state).toEqual({ phase: 'cancelled', soFar: part });
    act(() => result.current.ask({ question: 'ikinci soru' }));
    act(() => asks[0]!.opts!.onPartial!(part));
    expect(result.current.state).not.toHaveProperty('soFar');
    act(() => asks[1]!.opts!.onPartial!(part));
    await act(async () => asks[1]!.fail(new ApiClientError('network', 'x')));
    expect(result.current.state).toMatchObject({ phase: 'error', soFar: part });
  });

  it('aborts the ask on its way when the screen is left', () => {
    let read: AbortSignal | undefined;
    vi.spyOn(knowledgeGatewayApi, 'reflect').mockImplementation((_body, opts) => {
      read = opts!.signal!;
      return new Promise(() => {});
    });
    const { result, unmount } = renderHook(() => useKnowledgeReflect());
    act(() => result.current.ask({ query: 'soru', bank: 'b', authorize: true }));
    unmount();
    expect(read!.aborted).toBe(true);
  });

  it('gives a recall and a synthesis the server’s limit plus a margin, and names slowness', () => {
    expect(recallDeadlineMs(undefined)).toBe(35_000);
    expect(recallDeadlineMs({ recallTimeoutMs: 30_000 })).toBe(130_000);
    expect(recallDeadlineMs({ recallTimeoutMs: 3_000 })).toBe(35_000);
    // K-394: a question takes two minutes at most, so the client waits no longer than that.
    expect(recallDeadlineMs({ recallTimeoutMs: 120_000 })).toBe(130_000);
    expect(recallDeadlineMs({ recallTimeoutMs: 60_000 })).toBe(130_000);
    expect(reflectDeadlineMs({ reflectTimeoutMs: 120_000 })).toBe(130_000);
    expect(knowledgeSlowness(new ApiClientError('timeout', 'x'))).toBe('slow');
    expect(knowledgeSlowness(new ApiClientError('network', 'x'))).toBe('unreachable');
    expect(
      knowledgeSlowness(
        new ApiClientError('api', 'x', { status: 503, serverCode: 'knowledge_unavailable' }),
      ),
    ).toBe('unreachable');
    expect(knowledgeSlowness(new ApiClientError('http', 'x', { status: 502 }))).toBe('unreachable');
    expect(
      knowledgeSlowness(
        new ApiClientError('api', 'x', { status: 400, serverCode: 'validation_failed' }),
      ),
    ).toBeNull();
    expect(knowledgeSlowness(new Error('x'))).toBeNull();
  });
});

describe('a gateway document is read on the click only and not kept (#249)', () => {
  it('reads nothing without a document, and forgets the text when it is closed', async () => {
    const read = vi.spyOn(knowledgeGatewayApi, 'document').mockResolvedValue(gatewayDocument());
    const { result, rerender } = renderHook(
      ({ ref }: { ref: typeof REF | null }) => useKnowledgeGatewayDocument(ref),
      { initialProps: { ref: null as typeof REF | null } },
    );
    expect(read).not.toHaveBeenCalled();
    rerender({ ref: REF });
    await waitFor(() => expect(result.current.data).toEqual(gatewayDocument()));
    // Under the content key: the page's "drop every document text" covers it as well.
    expect(knowledgeGatewayKeys.documentOf(REF).slice(0, 2)).toEqual([...knowledgeKeys.content]);
    dropKnowledgeGatewayDocument();
    expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain('hunter2');
  });

  it('is dropped by the page-wide drop too, and never re-read by an event or a reconnect', async () => {
    const read = vi.spyOn(knowledgeGatewayApi, 'document').mockResolvedValue(gatewayDocument());
    vi.spyOn(knowledgeGatewayApi, 'status').mockResolvedValue(gatewayStatus());
    const { listeners, monitor, emit } = fakeMonitor();
    const stops = [
      startKnowledgeGatewaySync(monitor, queryClient),
      startKnowledgeSync(monitor, queryClient),
    ];
    const { result, unmount } = renderHook(() => useKnowledgeGatewayDocument(REF));
    await waitFor(() => expect(result.current.data).toEqual(gatewayDocument()));
    emit(event({ type: 'knowledge.settings.changed', payload: { conversationId: null } }));
    emit(event({ type: 'knowledge.profile.changed', payload: {} }));
    listeners.sync.forEach((listener) => listener());
    listeners.boot.forEach((listener) => listener());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(read).toHaveBeenCalledTimes(1);
    unmount();
    dropKnowledgeDocumentContent();
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ queryKey: knowledgeKeys.content })).toEqual([]),
    );
    for (const stop of stops) stop();
  });
});

describe('knowledge.* events (gateway reads)', () => {
  it('names what an event made stale: ids only, never search answers or document text', () => {
    expect(
      staleKnowledgeGatewayKeysForEvent(
        event({ type: 'knowledge.settings.changed', payload: { conversationId: null } }),
      ),
    ).toEqual([
      knowledgeGatewayKeys.settings,
      knowledgeGatewayKeys.status,
      knowledgeGatewayKeys.banks,
      knowledgeGatewayKeys.skills,
    ]);
    // A conversation's own setting moves only that conversation's banks' access.
    expect(
      staleKnowledgeGatewayKeysForEvent(
        event({ type: 'knowledge.settings.changed', payload: { conversationId: CONVERSATION_ID } }),
      ),
    ).toEqual([knowledgeGatewayKeys.banksOf(CONVERSATION_ID)]);
    expect(
      staleKnowledgeGatewayKeysForEvent(
        event({
          type: 'knowledge.usage.changed',
          payload: { conversationId: CONVERSATION_ID, agentRunId: RUN_ID, draftId: null },
        }),
      ),
    ).toEqual([
      knowledgeGatewayKeys.usageOf({ conversationId: CONVERSATION_ID }),
      knowledgeGatewayKeys.usageOf({ agentRunId: RUN_ID }),
    ]);
    expect(
      staleKnowledgeGatewayKeysForEvent(
        event({
          type: 'knowledge.source.changed',
          payload: { sourceId: SOURCE_ID, deleted: false },
        }),
      ),
    ).toEqual([knowledgeGatewayKeys.status, knowledgeGatewayKeys.banks]);
    expect(
      staleKnowledgeGatewayKeysForEvent(event({ type: 'knowledge.profile.changed', payload: {} })),
    ).toEqual([knowledgeGatewayKeys.status]);
  });

  it('drops a settings read on its way before asking again, so an old answer cannot land last', async () => {
    const signals: AbortSignal[] = [];
    const get = vi.spyOn(knowledgeGatewayApi.settings, 'get').mockImplementation((read) => {
      signals.push(read!.signal!);
      if (signals.length === 1)
        return new Promise((_resolve, reject) =>
          read!.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          ),
        );
      return Promise.resolve(knowledgeSettings({ privacyMode: 'full_local' }));
    });
    const { monitor, emit } = fakeMonitor();
    const stop = startKnowledgeGatewaySync(monitor, queryClient);
    const { result } = renderHook(() => useKnowledgeSettings(true));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    emit(event({ type: 'knowledge.settings.changed', payload: { conversationId: null } }));
    await waitFor(() => expect(result.current.data?.privacyMode).toBe('full_local'));
    expect(signals[0]!.aborted).toBe(true);
    stop();
  });

  it('reads the status again when the profile or Hindsight’s reachability changes; the old answer never lands, its request is not aborted', async () => {
    const reads: Array<unknown> = [];
    let late: (value: ReturnType<typeof gatewayStatus>) => void = () => {};
    const status = vi.spyOn(knowledgeGatewayApi, 'status').mockImplementation((read) => {
      reads.push(read);
      if (reads.length === 1)
        return new Promise((resolve) => {
          late = resolve;
        });
      return Promise.resolve(gatewayStatus({ available: false }));
    });
    const { monitor, emit } = fakeMonitor();
    const stop = startKnowledgeGatewaySync(monitor, queryClient);
    const { result } = renderHook(() => useKnowledgeGatewayStatus(true));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    emit(event({ type: 'knowledge.profile.changed', payload: {} }));
    await waitFor(() => expect(result.current.data?.available).toBe(false));
    // No signal is given to the request: nothing on the wire is dropped (a spec counts an
    // aborted request as a failure), and the older answer, arriving late, changes nothing.
    expect(reads).toEqual([undefined, undefined]);
    late(gatewayStatus({ available: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.data?.available).toBe(false);
    stop();
  });

  it('reads the gateway lists again after a gap; a saved answer goes in at once', async () => {
    const status = vi.spyOn(knowledgeGatewayApi, 'status').mockResolvedValue(gatewayStatus());
    const { listeners, monitor } = fakeMonitor();
    const stop = startKnowledgeGatewaySync(monitor, queryClient);
    renderHook(() => useKnowledgeGatewayStatus(true));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    listeners.sync.forEach((listener) => listener());
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));

    applyKnowledgeSettings(knowledgeSettings({ privacyMode: 'company_allowed' }), queryClient);
    expect(queryClient.getQueryData(knowledgeGatewayKeys.settings)).toMatchObject({
      privacyMode: 'company_allowed',
    });
    // The status carries the defaults: it is read again.
    await waitFor(() => expect(status).toHaveBeenCalledTimes(3));
    stop();
  });
});
