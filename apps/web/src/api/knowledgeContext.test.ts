import type { ExecutionEvent, ExecutionEventInput } from '@studio/contracts';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { apiError, call, json, withFetch } from '../test/fetch';
import {
  activity,
  AGENT_RUN,
  BANK,
  CONV,
  conversationKnowledge,
  DOC_ID,
  documentTrace,
  DRAFT,
  scenarioTrace,
} from '../test/knowledgeContext';
import { viewEvent } from '../test/viewmodel';
import { ApiClientError } from './client';
import {
  applyKnowledgeActivity,
  createKnowledgeContextApi,
  currentStages,
  foldKnowledgeActivity,
  knowledgeContextApi,
  knowledgeContextKeys,
  saveConversationKnowledge,
  saveSkillKnowledgeMode,
  staleKnowledgeContextKeysForEvent,
  startKnowledgeContextSync,
  useConversationKnowledge,
  useKnowledgeDocumentText,
} from './knowledgeContext';
import { knowledgeGatewayApi, knowledgeGatewayKeys } from './knowledgeGateway';
import { knowledgeKeys } from './knowledgeQueries';
import { queryClient } from './queries';

const apiWith = withFetch(createKnowledgeContextApi);
const AT = '2026-12-20T08:00:00.000Z';

function fakeMonitor() {
  const listeners = {
    event: new Set<(event: ExecutionEvent) => void>(),
    sync: new Set<() => void>(),
    boot: new Set<() => void>(),
  };
  const subscribe =
    <T>(set: Set<T>) =>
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
    } as unknown as Parameters<typeof startKnowledgeContextSync>[0],
    emit: (value: ExecutionEvent) => listeners.event.forEach((listener) => listener(value)),
  };
}

const event = (input: ExecutionEventInput) => viewEvent(1, input);

beforeEach(() => useConnection.setState({ ...initialConnectionState, health: 'ok' }));
afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('knowledge context api', () => {
  it('reads and changes a conversation’s knowledge settings', async () => {
    const read = apiWith(() => json(conversationKnowledge()));
    await expect(read.api.conversation.get(CONV)).resolves.toEqual(conversationKnowledge());
    expect(call(read.fetch)).toMatchObject({
      url: `/api/knowledge/conversations/${CONV}`,
      method: 'GET',
    });

    const off = conversationKnowledge({ inherited: false, overrides: { enabled: false } });
    const update = apiWith(() => json(off));
    await expect(update.api.conversation.update(CONV, { enabled: false })).resolves.toEqual(off);
    expect(call(update.fetch)).toEqual({
      url: `/api/knowledge/conversations/${CONV}`,
      method: 'PUT',
      body: { enabled: false },
    });

    const inherit = apiWith(() => json(conversationKnowledge()));
    await inherit.api.conversation.update(CONV, { inherit: true });
    expect(call(inherit.fetch).body).toEqual({ inherit: true });
  });

  it('sends document ids in the query, never in the path', async () => {
    const doc = apiWith(() => json(documentTrace()));
    await doc.api.trace.document({ documentId: DOC_ID, bank: BANK });
    const url = new URL(call(doc.fetch).url!, 'http://studio.test');
    expect(url.pathname).toBe('/api/knowledge/trace/document');
    expect(url.searchParams.get('documentId')).toBe(DOC_ID);
    expect(url.searchParams.get('bank')).toBe(BANK);

    const noBank = apiWith(() => json(documentTrace()));
    await noBank.api.trace.document({ documentId: DOC_ID });
    expect(new URL(call(noBank.fetch).url!, 'http://x').searchParams.has('bank')).toBe(false);

    const scenario = apiWith(() => json(scenarioTrace()));
    await scenario.api.trace.scenario({ draftId: DRAFT, scenarioId: 'S1' });
    expect(call(scenario.fetch).url).toBe(
      `/api/knowledge/trace/scenario?draftId=${DRAFT}&scenarioId=S1`,
    );
  });

  it('hands a refusal over as it came', async () => {
    const refused = apiWith(() => apiError(409, 'knowledge_refused'));
    const error = await refused.api.conversation
      .update(CONV, { privacyMode: 'company_allowed' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiClientError);
    expect((error as ApiClientError).serverCode).toBe('knowledge_refused');
  });
});

describe('task flow stages', () => {
  it('folds activities of one flow and starts again on a new one', () => {
    const first = activity({ id: 'a1', at: '2026-12-20T08:00:01.000Z' });
    const second = activity({ id: 'a2', status: 'completed', at: '2026-12-20T08:00:02.000Z' });
    const folded = foldKnowledgeActivity(foldKnowledgeActivity([], first), second);
    expect(folded.map((item) => item.id)).toEqual(['a1', 'a2']);
    // The same event twice changes nothing.
    expect(foldKnowledgeActivity(folded, second).map((item) => item.id)).toEqual(['a1', 'a2']);
    const next = activity({ id: 'b1', queryId: 'q-2', at: '2026-12-20T08:01:00.000Z' });
    expect(foldKnowledgeActivity(folded, next).map((item) => item.id)).toEqual(['b1']);
  });

  it('keeps one entry per stage: its latest word, in the order stages were reached', () => {
    const stages = currentStages([
      activity({ id: '1', stage: 'jira_records', status: 'started', at: '2026-12-20T08:00:01Z' }),
      activity({ id: '2', stage: 'business_rules', status: 'started', at: '2026-12-20T08:00:02Z' }),
      activity({ id: '3', stage: 'jira_records', status: 'completed', at: '2026-12-20T08:00:03Z' }),
    ]);
    expect(stages.map((item) => [item.stage, item.status])).toEqual([
      ['jira_records', 'completed'],
      ['business_rules', 'started'],
    ]);
  });

  it('folds an activity into the conversation on screen only', () => {
    expect(applyKnowledgeActivity(activity(), queryClient)).toBe(false);
    queryClient.setQueryData(knowledgeContextKeys.conversation(CONV), conversationKnowledge());
    expect(applyKnowledgeActivity(activity(), queryClient)).toBe(true);
    expect(
      queryClient.getQueryData<ReturnType<typeof conversationKnowledge>>(
        knowledgeContextKeys.conversation(CONV),
      )?.activity,
    ).toHaveLength(1);
    expect(applyKnowledgeActivity(activity({ conversationId: null }), queryClient)).toBe(false);
  });
});

describe('knowledge.* events', () => {
  it('names what an event made stale', () => {
    expect(
      staleKnowledgeContextKeysForEvent(
        event({
          type: 'knowledge.usage.changed',
          payload: { conversationId: CONV, agentRunId: AGENT_RUN, draftId: DRAFT },
        }),
      ),
    ).toEqual([
      // A run's usage is the gateway's key (one owner: `startKnowledgeGatewaySync`).
      knowledgeContextKeys.conversation(CONV),
      knowledgeContextKeys.documentTraces,
      knowledgeContextKeys.scenarioTracesOf(DRAFT),
    ]);
    expect(
      staleKnowledgeContextKeysForEvent(
        event({ type: 'knowledge.settings.changed', payload: { conversationId: null } }),
      ),
    ).toEqual([knowledgeContextKeys.conversations]);
    expect(
      staleKnowledgeContextKeysForEvent(
        event({ type: 'knowledge.settings.changed', payload: { conversationId: CONV } }),
      ),
    ).toEqual([knowledgeContextKeys.conversation(CONV)]);
  });

  it('moves the stages on screen with each activity, without a read', async () => {
    const get = vi
      .spyOn(knowledgeContextApi.conversation, 'get')
      .mockResolvedValue(conversationKnowledge());
    const { monitor, emit } = fakeMonitor();
    const stop = startKnowledgeContextSync(monitor, queryClient);
    const { result } = renderHook(() => useConversationKnowledge(CONV));
    await waitFor(() => expect(result.current.data?.activity).toEqual([]));
    emit(event({ type: 'knowledge.activity', payload: activity() }));
    await waitFor(() => expect(result.current.data?.activity).toHaveLength(1));
    expect(get).toHaveBeenCalledTimes(1);
    stop();
  });

  it('drops a read on its way before reading again on a usage change', async () => {
    const signals: AbortSignal[] = [];
    const fresh = conversationKnowledge({ usedSources: [] });
    const get = vi
      .spyOn(knowledgeContextApi.conversation, 'get')
      .mockImplementation((_id, read) => {
        signals.push(read!.signal!);
        if (signals.length === 1)
          return new Promise((_resolve, reject) => {
            read!.signal!.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          });
        return Promise.resolve(fresh);
      });
    const { monitor, emit } = fakeMonitor();
    const stop = startKnowledgeContextSync(monitor, queryClient);
    const { result } = renderHook(() => useConversationKnowledge(CONV));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    emit(
      event({
        type: 'knowledge.usage.changed',
        payload: { conversationId: CONV, agentRunId: null, draftId: null },
      }),
    );
    await waitFor(() => expect(result.current.data).toEqual(fresh));
    expect(signals[0]!.aborted).toBe(true);
    stop();
  });

  it('never reads document text again on its own', async () => {
    const text = vi.spyOn(knowledgeGatewayApi, 'document').mockResolvedValue({
      document: documentTrace().document!,
      text: 'Metin',
      truncated: false,
    });
    const { listeners, monitor } = fakeMonitor();
    const stop = startKnowledgeContextSync(monitor, queryClient);
    const ref = { bank: BANK, documentId: DOC_ID };
    const { result } = renderHook(() => useKnowledgeDocumentText(ref));
    await waitFor(() => expect(result.current.data?.text).toBe('Metin'));
    // Kept under the Bilgi screen's content key: whatever drops document text drops this.
    expect(knowledgeContextKeys.documentText(ref).slice(0, 2)).toEqual([...knowledgeKeys.content]);
    listeners.sync.forEach((listener) => listener());
    listeners.boot.forEach((listener) => listener());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(text).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('writes', () => {
  it('drops a read on its way and shows the server’s answer', async () => {
    const answer = conversationKnowledge({ inherited: false, overrides: { enabled: false } });
    const api = { conversation: { update: vi.fn().mockResolvedValue(answer) } };
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    await saveConversationKnowledge(
      CONV,
      { enabled: false },
      queryClient,
      api as unknown as Parameters<typeof saveConversationKnowledge>[3],
    );
    expect(api.conversation.update).toHaveBeenCalledWith(CONV, { enabled: false });
    expect(cancel).toHaveBeenCalledWith({ queryKey: knowledgeContextKeys.conversation(CONV) });
    expect(queryClient.getQueryData(knowledgeContextKeys.conversation(CONV))).toEqual(answer);
  });

  it('folds a skill’s new mode into the one list (shared with the Bilgi screen)', async () => {
    queryClient.setQueryData(knowledgeGatewayKeys.skills, {
      items: [{ skill: 'a', privacyMode: 'company_allowed', updatedAt: AT }],
    });
    const answer = { skill: 'b', privacyMode: 'full_local' as const, updatedAt: AT };
    const api = { skills: { set: vi.fn().mockResolvedValue(answer) } };
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    await saveSkillKnowledgeMode(
      'b',
      'full_local',
      queryClient,
      api as unknown as Parameters<typeof saveSkillKnowledgeMode>[3],
    );
    expect(api.skills.set).toHaveBeenCalledWith('b', 'full_local');
    expect(cancel).toHaveBeenCalledWith({ queryKey: knowledgeGatewayKeys.skills });
    expect(queryClient.getQueryData(knowledgeGatewayKeys.skills)).toEqual({
      items: [{ skill: 'a', privacyMode: 'company_allowed', updatedAt: AT }, answer],
    });
    // `null` keeps the skill listed, choosing none (K-243: the list names every active skill);
    // the server keeps no row, so no saved moment either.
    api.skills.set.mockResolvedValue({ skill: 'a', privacyMode: null, updatedAt: AT });
    await saveSkillKnowledgeMode(
      'a',
      null,
      queryClient,
      api as unknown as Parameters<typeof saveSkillKnowledgeMode>[3],
    );
    expect(queryClient.getQueryData(knowledgeGatewayKeys.skills)).toEqual({
      items: [{ skill: 'a', privacyMode: null, updatedAt: null }, answer],
    });
  });
});
