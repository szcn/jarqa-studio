/**
 * FAZ 7.4: company knowledge where the work happens (Skill Mode, the skill page, the workspace
 * panel `knowledge_sources`, the test plan). The contract is
 * `packages/contracts/src/knowledge-gateway.ts`; the Bilgi screen's own gateway parts live in
 * `knowledgeGateway.ts`. Routes:
 *
 *  - `GET` · `PUT /api/knowledge/conversations/:id`: a conversation's knowledge settings, the
 *    privacy mode in force, the sources it used and the stages of its last task flow.
 *  - `GET /api/knowledge/skills` · `PUT /api/knowledge/skills/:name` (a skill's privacy mode) and
 *    `GET /api/knowledge/usage?agentRunId=` (what one agent run used) are read through
 *    `knowledgeGateway.ts` (one key each, shared with the Bilgi screen); the save that also
 *    refreshes the conversations in view is here (`saveSkillKnowledgeMode`).
 *  - `GET /api/knowledge/trace/document?documentId=&bank=`: the scenarios, agent runs and test
 *    runs a document reached. `GET /api/knowledge/trace/scenario?draftId=&scenarioId=`: the
 *    documents a scenario rests on.
 *  - `GET /api/knowledge/gateway/document?bank=&documentId=` (`knowledgeGatewayApi.document`): a
 *    document's stored text, read only on the user's click and never kept (`gcTime: 0`, under
 *    `knowledgeKeys.content`).
 *
 * Rules (same as `knowledgeQueries.ts`): the app's one cache, reads only while the server is
 * reachable, a null id keeps a query idle, `knowledge.*` events carry ids, stages and counts only
 * and what they made stale is read again from REST, the read already on its way dropped first.
 * The client decides nothing about permission: it sends the user's choices and shows the
 * server's answer, a refusal in the server's own words.
 */
import {
  ConversationKnowledge,
  KnowledgeDocumentTrace,
  KnowledgeScenarioTrace,
  type ExecutionEvent,
  type KnowledgeSkillSetting,
  type KnowledgeActivity,
  type KnowledgePrivacyMode,
  type UpdateConversationKnowledgeRequest,
} from '@studio/contracts';
import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import {
  createApiClient,
  type ApiClientOptions,
  type ReadOptions,
  type RequestOptions,
} from './client';
import { KNOWLEDGE_WRITE_TIMEOUT_MS } from './knowledge';
import {
  applyKnowledgeSkillSetting,
  currentStages,
  knowledgeGatewayApi,
  knowledgeGatewayKeys,
  type KnowledgeGatewayApi,
} from './knowledgeGateway';
import { knowledgeKeys } from './knowledgeQueries';
import { queryClient } from './queries';
import { queryString, seg } from './request';
import { isRetryableRead } from './runQueries';

/** A document in a bank. Ids hold `/`: they travel in the query, never in the path. */
export interface KnowledgeDocRef {
  bank: string;
  documentId: string;
}

/** A document whose bank may be unknown (a trace asks by id; the bank only narrows). */
export interface KnowledgeTraceDocRef {
  documentId: string;
  bank?: string;
}

export interface KnowledgeScenarioRef {
  draftId: string;
  scenarioId: string;
}

export type KnowledgeContextApi = ReturnType<typeof createKnowledgeContextApi>;

export function createKnowledgeContextApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const base = '/api/knowledge';
  const get = (read: ReadOptions = {}, timeoutMs?: number): RequestOptions => ({
    ...(read.signal ? { signal: read.signal } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const put = (body: unknown): RequestOptions => ({
    method: 'PUT',
    body: JSON.stringify(body),
    timeoutMs: KNOWLEDGE_WRITE_TIMEOUT_MS,
  });

  return {
    conversation: {
      get: (conversationId: string, read?: ReadOptions) =>
        request(ConversationKnowledge, `${base}/conversations/${seg(conversationId)}`, get(read)),
      /** A partial change, or `{ inherit: true }` (the general default applies again). */
      update: (conversationId: string, body: UpdateConversationKnowledgeRequest) =>
        request(ConversationKnowledge, `${base}/conversations/${seg(conversationId)}`, put(body)),
    },
    trace: {
      document: (ref: KnowledgeTraceDocRef, read?: ReadOptions) =>
        request(
          KnowledgeDocumentTrace,
          `${base}/trace/document${queryString({ documentId: ref.documentId, bank: ref.bank })}`,
          get(read),
        ),
      scenario: (ref: KnowledgeScenarioRef, read?: ReadOptions) =>
        request(
          KnowledgeScenarioTrace,
          `${base}/trace/scenario${queryString({ draftId: ref.draftId, scenarioId: ref.scenarioId })}`,
          get(read),
        ),
    },
  };
}

export const knowledgeContextApi = createKnowledgeContextApi();

/* ------------------------------------------------------------------- keys */

export const knowledgeContextKeys = {
  all: ['knowledge-context'] as const,
  conversations: ['knowledge-context', 'conversation'] as const,
  conversation: (id: string) => ['knowledge-context', 'conversation', id] as const,
  documentTraces: ['knowledge-context', 'trace', 'document'] as const,
  documentTrace: (ref: KnowledgeTraceDocRef) =>
    ['knowledge-context', 'trace', 'document', ref.documentId, ref.bank ?? null] as const,
  scenarioTraces: ['knowledge-context', 'trace', 'scenario'] as const,
  scenarioTracesOf: (draftId: string) =>
    ['knowledge-context', 'trace', 'scenario', draftId] as const,
  scenarioTrace: (ref: KnowledgeScenarioRef) =>
    ['knowledge-context', 'trace', 'scenario', ref.draftId, ref.scenarioId] as const,
  /**
   * Document text sits under the Bilgi screen's `content` key: whatever drops document text
   * there (`dropKnowledgeDocumentContent`) drops this as well.
   */
  documentText: (ref: KnowledgeDocRef) =>
    [...knowledgeKeys.content, 'context', ref.bank, ref.documentId] as const,
};

const NONE = ['knowledge-context', 'none'] as const;

function useContextQuery<T>(
  queryKey: QueryKey,
  queryFn: (read: ReadOptions) => Promise<T>,
  enabled: boolean,
) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey,
      queryFn: ({ signal }) => queryFn({ signal }),
      enabled: online && enabled,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/* ------------------------------------------------------------------ hooks */

/** A conversation's knowledge state; null reads nothing (a conversation not created yet). */
export function useConversationKnowledge(conversationId: string | null) {
  return useContextQuery(
    conversationId === null ? NONE : knowledgeContextKeys.conversation(conversationId),
    (read) => knowledgeContextApi.conversation.get(conversationId!, read),
    conversationId !== null,
  );
}

/** "Which tests does this document reach": scenarios, agent runs, test runs. */
export function useKnowledgeDocumentTrace(ref: KnowledgeTraceDocRef | null) {
  return useContextQuery(
    ref === null ? NONE : knowledgeContextKeys.documentTrace(ref),
    (read) => knowledgeContextApi.trace.document(ref!, read),
    ref !== null,
  );
}

/** "Which documents does this scenario rest on" (the plan's latest iteration). */
export function useKnowledgeScenarioTrace(ref: KnowledgeScenarioRef | null) {
  return useContextQuery(
    ref === null ? NONE : knowledgeContextKeys.scenarioTrace(ref),
    (read) => knowledgeContextApi.trace.scenario(ref!, read),
    ref !== null,
  );
}

/**
 * The stored text of the ONE document the user opened; `null` reads nothing. It is not kept:
 * `gcTime: 0` removes it as soon as the excerpt closes, nothing reads it again on its own, and
 * a failed read is not retried.
 */
export function useKnowledgeDocumentText(ref: KnowledgeDocRef | null) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: ref === null ? NONE : knowledgeContextKeys.documentText(ref),
      queryFn: ({ signal }) => knowledgeGatewayApi.document(ref!, { signal }),
      enabled: online && ref !== null,
      retry: false,
      staleTime: Infinity,
      gcTime: 0,
      refetchOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );
}

/** The excerpt closed: the text read for it (or still on its way) leaves the cache now. */
export function dropKnowledgeDocumentText(ref: KnowledgeDocRef, client: QueryClient = queryClient) {
  const filter = { queryKey: knowledgeContextKeys.documentText(ref) };
  void client.cancelQueries(filter);
  client.removeQueries(filter);
}

/* ----------------------------------------------------------------- writes */

/**
 * Reads a key again in a way an answer already on its way cannot undo: that answer was
 * written before the change, so the read in flight is dropped first and then asked again.
 */
export function rereadKnowledgeContext(queryKey: QueryKey, client: QueryClient = queryClient) {
  const filter = { queryKey };
  void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
}

/**
 * Saves a conversation's choice and shows the server's answer. A read already on its way was
 * answered before the change: it is dropped before the answer is written. The refusal (409
 * `knowledge_refused`, 400 `validation_failed`, …) is thrown to the caller, untouched.
 */
export async function saveConversationKnowledge(
  conversationId: string,
  body: UpdateConversationKnowledgeRequest,
  client: QueryClient = queryClient,
  api: KnowledgeContextApi = knowledgeContextApi,
): Promise<ConversationKnowledge> {
  const answer = await api.conversation.update(conversationId, body);
  const queryKey = knowledgeContextKeys.conversation(conversationId);
  await client.cancelQueries({ queryKey });
  client.setQueryData(queryKey, answer);
  return answer;
}

/**
 * Saves a skill's privacy mode (null: none), the one way every screen does it (the Bilgi
 * settings, the skill page): the answer is folded into the one list (`knowledgeGatewayKeys.skills`)
 * after the read on its way is dropped, and the conversations on screen ask again (their mode in
 * force may come from a skill). The refusal is thrown to the caller, untouched.
 */
export async function saveSkillKnowledgeMode(
  skill: string,
  privacyMode: KnowledgePrivacyMode | null,
  client: QueryClient = queryClient,
  api: Pick<KnowledgeGatewayApi, 'skills'> = knowledgeGatewayApi,
): Promise<KnowledgeSkillSetting> {
  const answer = await api.skills.set(skill, privacyMode);
  await client.cancelQueries({ queryKey: knowledgeGatewayKeys.skills });
  applyKnowledgeSkillSetting(answer, client);
  rereadKnowledgeContext(knowledgeContextKeys.conversations, client);
  return answer;
}

/* ------------------------------------------------------------------- live */

/**
 * Folds one `knowledge.activity` into the stages a conversation shows, without a read: the
 * event is the real progress. An activity of a new task flow (another `queryId`) starts the
 * list again, the way the server's "last flow" does; a repeat of the same id is ignored.
 */
export function foldKnowledgeActivity(
  activities: readonly KnowledgeActivity[],
  activity: KnowledgeActivity,
): KnowledgeActivity[] {
  if (activities.some((item) => item.id === activity.id)) return [...activities];
  const flows = new Set(activities.map((item) => item.queryId).filter((id) => id !== null));
  const newFlow = activity.queryId !== null && flows.size > 0 && !flows.has(activity.queryId);
  const next = newFlow ? [activity] : [...activities, activity];
  return next.sort((a, b) => a.at.localeCompare(b.at));
}

/** The stages of the task flow as they stand (one entry per stage; shared with the explorer). */
export { currentStages };

export function applyKnowledgeActivity(
  activity: KnowledgeActivity,
  client: QueryClient = queryClient,
): boolean {
  if (activity.conversationId === null) return false;
  const queryKey = knowledgeContextKeys.conversation(activity.conversationId);
  const current = client.getQueryData<ConversationKnowledge>(queryKey);
  if (current === undefined) return false;
  client.setQueryData<ConversationKnowledge>(queryKey, {
    ...current,
    activity: foldKnowledgeActivity(current.activity, activity),
  });
  return true;
}

/** What a `knowledge.*` event made stale here. `knowledge.activity` is folded, not read. */
export function staleKnowledgeContextKeysForEvent(event: ExecutionEvent): QueryKey[] {
  switch (event.type) {
    case 'knowledge.usage.changed': {
      const { conversationId, draftId } = event.payload;
      return [
        ...(conversationId === null ? [] : [knowledgeContextKeys.conversation(conversationId)]),
        // (A run's usage is the gateway's key: `startKnowledgeGatewaySync`.)
        // Which document reaches which test may have changed anywhere the plan points.
        knowledgeContextKeys.documentTraces,
        ...(draftId === null ? [] : [knowledgeContextKeys.scenarioTracesOf(draftId)]),
      ];
    }
    case 'knowledge.settings.changed':
      // The general default (null) applies to every conversation that inherits it.
      return event.payload.conversationId === null
        ? [knowledgeContextKeys.conversations]
        : [knowledgeContextKeys.conversation(event.payload.conversationId)];
    case 'knowledge.source.changed':
      // A source switched off or removed: its documents are no longer offered or used.
      return [knowledgeContextKeys.conversations, knowledgeContextKeys.documentTraces];
    default:
      return [];
  }
}

type KnowledgeContextMonitor = Pick<
  ConnectionMonitor,
  'onEvent' | 'onSyncNeeded' | 'onBootChanged'
>;

/** Everything but document text, which is only read on the user's click. */
const LISTS: QueryKey[] = [
  knowledgeContextKeys.conversations,
  knowledgeContextKeys.documentTraces,
  knowledgeContextKeys.scenarioTraces,
];

/**
 * The one subscription that keeps these queries fresh: events fold (activity) or read again
 * (usage, settings, sources); everything is read again when events may have been missed or
 * another server process answers; a failed read worth another try and still on screen is read
 * again when a health check succeeds. Only mounted queries are fetched.
 */
export function startKnowledgeContextSync(
  monitor: KnowledgeContextMonitor,
  client: QueryClient = queryClient,
): () => void {
  const rereadAll = () => {
    for (const queryKey of LISTS) rereadKnowledgeContext(queryKey, client);
  };
  const rereadFailed = () =>
    void client.refetchQueries({
      queryKey: knowledgeContextKeys.all,
      type: 'active',
      predicate: (query) =>
        query.state.status === 'error' &&
        query.state.fetchStatus === 'idle' &&
        isRetryableRead(query.state.error),
    });

  const stops = [
    monitor.onEvent((event) => {
      if (!event.type.startsWith('knowledge.')) return;
      if (event.type === 'knowledge.activity') {
        // Not on screen yet: the first read brings it. On screen: folded in place.
        applyKnowledgeActivity(event.payload, client);
        return;
      }
      for (const queryKey of staleKnowledgeContextKeysForEvent(event))
        rereadKnowledgeContext(queryKey, client);
    }),
    monitor.onSyncNeeded(rereadAll),
    monitor.onBootChanged(rereadAll),
    useConnection.subscribe((state, previous) => {
      if (state.health === 'ok' && state.lastOkAt !== null && state.lastOkAt !== previous.lastOkAt)
        rereadFailed();
    }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
