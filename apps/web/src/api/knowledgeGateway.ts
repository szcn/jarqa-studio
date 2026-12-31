/**
 * FAZ 7.4: the knowledge gateway (`packages/contracts/src/knowledge-gateway.ts`,
 * `docs/KNOWLEDGE.md` "Bilgi geçidi"): the API client and the query hooks of the Bilgi screen's
 * gateway parts (overview status, explorer, settings).
 *
 *  - Every query goes through the server's gateway; the client never talks to Hindsight and never
 *    decides what is permitted. It sends the user's choices and draws what comes back.
 *  - Knowledge text (facts, a synthesis, a document) is held only while it is on screen: search
 *    and synthesis answers live in the asking component's state (`useKnowledgeAsk`, never in the
 *    cache), a document's text is read only on "Belgeyi aç" and lives under
 *    `knowledgeKeys.content` (dropped with `dropKnowledgeDocumentContent`, never re-read by an
 *    event or a reconnect). Nothing here logs.
 *  - This module is the one owner of the gateway reads every screen shares: the skills' modes
 *    (`/skills`) and the usage log (`/usage`) are read here, under one key each, by the Bilgi
 *    screen, the skill page and the workspace panel alike.
 *  - `knowledge.*` events carry ids only; what they made stale is read again from REST, the read
 *    on its way dropped first (`rereadKnowledge`).
 */
import {
  ErrorCode,
  KNOWLEDGE_EXPLORE_LINES,
  KnowledgeBankListResponse,
  KnowledgeBankStatesResponse,
  KnowledgeExploreLine,
  KnowledgeExploreResponse,
  KnowledgeGatewayDocument,
  KnowledgeGatewayStatus,
  KnowledgeRecallResponse,
  KnowledgeReflectResponse,
  KnowledgeSettings,
  KnowledgeSkillSetting,
  KnowledgeSkillSettingList,
  KnowledgeUsageResponse,
  type ExecutionEvent,
  type KnowledgeActivity,
  type KnowledgeExploreRequest,
  type KnowledgePrivacyMode,
  type KnowledgeRecallRequest,
  type KnowledgeReflectRequest,
  type UpdateKnowledgeSettingsRequest,
} from '@studio/contracts';
import { keepPreviousData, useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isOnline } from '../connection/machine';
import { connectionMonitor, useConnection, type ConnectionMonitor } from '../connection/monitor';
import { ApiClientError, createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { KNOWLEDGE_REMOTE_TIMEOUT_MS, KNOWLEDGE_WRITE_TIMEOUT_MS } from './knowledge';
import { knowledgeKeys, rereadKnowledge } from './knowledgeQueries';
import { queryClient } from './queries';
import { queryString, seg } from './request';

/**
 * A synthesis is Hindsight's LLM writing an answer (`reflectTimeoutMs` on the server; a local
 * model is slow). The client waits a little longer than any sane server limit.
 */
export const KNOWLEDGE_REFLECT_TIMEOUT_MS = 2 * 60_000 + 5000;

/** The document a cited source points at: ids travel in the query (they hold `/`). */
export interface KnowledgeGatewayDocumentRef {
  bank: string;
  documentId: string;
}

/** Exactly one of the two (the contract refuses both or neither). */
export type KnowledgeUsageRef = { conversationId: string } | { agentRunId: string };

/** A read the caller may give its own deadline (a recall's follows the server's limit). */
export interface AskOptions<R = never> extends ReadOptions {
  timeoutMs?: number;
  /** K-423: the answer so far, each time a bank adds to it (`explore` only). */
  onPartial?: (soFar: R) => void;
}

export type KnowledgeGatewayApi = ReturnType<typeof createKnowledgeGatewayApi>;

export function createKnowledgeGatewayApi(options: ApiClientOptions = {}) {
  const { request, requestLines } = createApiClient(options);
  const base = '/api/knowledge';
  const read = (opts: ReadOptions = {}, timeoutMs = KNOWLEDGE_REMOTE_TIMEOUT_MS) => ({
    ...(opts.signal ? { signal: opts.signal } : {}),
    timeoutMs,
  });
  const send = (
    method: 'POST' | 'PUT',
    body: unknown,
    timeoutMs: number,
    opts: ReadOptions = {},
  ) => ({
    method,
    timeoutMs,
    body: JSON.stringify(body),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });

  return {
    /** Connection, profile, permitted banks, sync counts, defaults and limits (numbers only). */
    status: (opts?: ReadOptions) =>
      request(KnowledgeGatewayStatus, `${base}/gateway/status`, read(opts)),
    /**
     * The banks this install permits and how open each is to agents in the mode in force: the
     * conversation's (`conversationId`), else the general default. `privacyMode` previews a mode
     * not saved (K-242; nothing is stored, with `conversationId` it replaces the mode only). The
     * answer names the mode it is for.
     */
    banks: (
      params: { conversationId?: string; privacyMode?: KnowledgePrivacyMode } = {},
      opts?: ReadOptions,
    ) =>
      request(
        KnowledgeBankListResponse,
        `${base}/gateway/banks${queryString(params)}`,
        read(opts, KNOWLEDGE_WRITE_TIMEOUT_MS),
      ),

    /**
     * What the attached banks really hold and whether the key is accepted: the server asks
     * Hindsight with the key (a few seconds at worst) and keeps the answer for a minute. Apart
     * from the status on purpose, so the status never waits for it.
     */
    bankStates: (opts?: ReadOptions) =>
      request(KnowledgeBankStatesResponse, `${base}/gateway/bank-states`, read(opts)),

    settings: {
      /** The global default (what a conversation without its own setting uses). */
      get: (opts?: ReadOptions) =>
        request(KnowledgeSettings, `${base}/settings`, read(opts, KNOWLEDGE_WRITE_TIMEOUT_MS)),
      /** A partial update; every privacy mode may be the default (K-222). */
      update: (body: UpdateKnowledgeSettingsRequest) =>
        request(
          KnowledgeSettings,
          `${base}/settings`,
          send('PUT', body, KNOWLEDGE_WRITE_TIMEOUT_MS),
        ),
    },

    skills: {
      /** The privacy mode each skill chooses (`null`: it chooses none). */
      list: (opts?: ReadOptions) =>
        request(
          KnowledgeSkillSettingList,
          `${base}/skills`,
          read(opts, KNOWLEDGE_WRITE_TIMEOUT_MS),
        ),
      set: (skill: string, privacyMode: KnowledgePrivacyMode | null) =>
        request(
          KnowledgeSkillSetting,
          `${base}/skills/${seg(skill)}`,
          send('PUT', { privacyMode }, KNOWLEDGE_WRITE_TIMEOUT_MS),
        ),
    },

    /** Facts and the documents they rest on, after the gateway's filtering. */
    recall: (body: KnowledgeRecallRequest, opts?: AskOptions<KnowledgeRecallResponse>) =>
      request(
        KnowledgeRecallResponse,
        `${base}/recall`,
        send('POST', body, opts?.timeoutMs ?? KNOWLEDGE_REMOTE_TIMEOUT_MS, opts),
      ),
    /** An authorized synthesis in one bank: `authorize: true` is the user's explicit consent. */
    reflect: (body: KnowledgeReflectRequest, opts?: AskOptions<KnowledgeReflectResponse>) =>
      request(
        KnowledgeReflectResponse,
        `${base}/reflect`,
        send('POST', body, opts?.timeoutMs ?? KNOWLEDGE_REFLECT_TIMEOUT_MS, opts),
      ),
    /**
     * The explorer's question: a recall, plus a synthesis only when `synthesize` is asked. With
     * `onPartial` the answer comes line by line (K-423): what the banks that answered found, then
     * the whole answer, which is what this resolves to either way.
     */
    explore: async (
      body: KnowledgeExploreRequest,
      opts?: AskOptions<KnowledgeExploreResponse>,
    ): Promise<KnowledgeExploreResponse> => {
      const path = `${base}/explore`;
      const init = send(
        'POST',
        body,
        opts?.timeoutMs ??
          (body.synthesize ? KNOWLEDGE_REFLECT_TIMEOUT_MS : KNOWLEDGE_REMOTE_TIMEOUT_MS),
        opts,
      );
      const { onPartial } = opts ?? {};
      if (onPartial === undefined) return request(KnowledgeExploreResponse, path, init);
      let whole: KnowledgeExploreResponse | undefined;
      const unreadable = (cause: unknown) =>
        new ApiClientError('invalid_response', `Response does not match the contract: ${path}`, {
          cause,
        });
      const plain = await requestLines(
        path,
        { ...init, headers: { accept: `${KNOWLEDGE_EXPLORE_LINES}, application/json` } },
        (value) => {
          const line = KnowledgeExploreLine.safeParse(value);
          if (!line.success) throw unreadable(line.error);
          if (line.data.type === 'partial')
            onPartial({ recall: line.data.recall, synthesis: null });
          else if (line.data.type === 'done') whole = line.data.response;
          else {
            const { code, message, requestId } = line.data.error;
            const known = ErrorCode.safeParse(code);
            throw new ApiClientError('api', message, {
              code: known.success ? known.data : 'unknown',
              serverCode: code,
              requestId,
            });
          }
        },
      );
      if (whole !== undefined) return whole;
      // One JSON body (an older server), or lines that ended before the answer did.
      const parsed = KnowledgeExploreResponse.safeParse(plain);
      if (parsed.success) return parsed.data;
      if (plain === undefined)
        throw new ApiClientError('network', `The answer ended before it was whole: ${path}`);
      throw unreadable(parsed.error);
    },
    /** One document's info and stored text (to the local user; at most 100 000 characters). */
    document: (ref: KnowledgeGatewayDocumentRef, opts?: ReadOptions) =>
      request(
        KnowledgeGatewayDocument,
        `${base}/gateway/document${queryString({ bank: ref.bank, documentId: ref.documentId })}`,
        read(opts),
      ),
    /** Which sources a conversation or an agent run gave to a model (ids and counts). */
    usage: (ref: KnowledgeUsageRef, opts?: ReadOptions) =>
      request(
        KnowledgeUsageResponse,
        `${base}/usage${queryString({ ...ref })}`,
        read(opts, KNOWLEDGE_WRITE_TIMEOUT_MS),
      ),
  };
}

export const knowledgeGatewayApi = createKnowledgeGatewayApi();

/* --------------------------------------------------------------------- keys */

export const knowledgeGatewayKeys = {
  gateway: ['knowledge', 'gateway'] as const,
  status: ['knowledge', 'gateway', 'status'] as const,
  banks: ['knowledge', 'gateway', 'banks'] as const,
  /** The attached banks' real counts and the key check; apart from `banks` (its own read). */
  bankStates: ['knowledge', 'gateway', 'bank-states'] as const,
  /** The banks in the mode in force for a conversation (null: the general default). */
  banksOf: (conversationId: string | null) =>
    ['knowledge', 'gateway', 'banks', conversationId ?? 'default'] as const,
  /**
   * The banks in a mode named in the read (K-242: a preview of a mode not saved), under the
   * conversation's key: whatever makes the conversation's banks stale makes these stale too.
   */
  banksPreview: (conversationId: string | null, mode: KnowledgePrivacyMode) =>
    ['knowledge', 'gateway', 'banks', conversationId ?? 'default', 'preview', mode] as const,
  settings: ['knowledge', 'gateway', 'settings'] as const,
  skills: ['knowledge', 'gateway', 'skills'] as const,
  usage: ['knowledge', 'gateway', 'usage'] as const,
  usageOf: (ref: KnowledgeUsageRef) =>
    'conversationId' in ref
      ? (['knowledge', 'gateway', 'usage', 'conversation', ref.conversationId] as const)
      : (['knowledge', 'gateway', 'usage', 'run', ref.agentRunId] as const),
  /**
   * A gateway document's text: under the content key on purpose, so everything that keeps
   * document text out of the cache (`dropKnowledgeDocumentContent`, the reconnect re-read that
   * skips `content`) holds for it as well.
   */
  documentOf: (ref: KnowledgeGatewayDocumentRef) =>
    [...knowledgeKeys.content, 'gateway', ref.bank, ref.documentId] as const,
};

const NONE = ['knowledge', 'none'] as const;

/* -------------------------------------------------------------------- hooks */

function useGatewayQuery<T>(
  queryKey: QueryKey,
  queryFn: (read: ReadOptions) => Promise<T>,
  enabled: boolean,
  keepPrevious = false,
) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey,
      queryFn: ({ signal }) => queryFn({ signal }),
      enabled: online && enabled,
      retry: false,
      staleTime: 0,
      ...(keepPrevious ? { placeholderData: keepPreviousData } : {}),
    },
    queryClient,
  );
}

/**
 * The gateway status: the one knowledge read the server answers with the module off, so every
 * other knowledge read waits for it (`enabled`). One app-level query shared by every screen; its
 * request is never aborted (no signal): a component that unmounts, a navigation or an event's
 * re-read lets the answer on its way land instead of dropping the request (#394 follow-up).
 */
export function useKnowledgeGatewayStatus(enabled: boolean) {
  return useGatewayQuery(knowledgeGatewayKeys.status, () => knowledgeGatewayApi.status(), enabled);
}

/**
 * The attached banks' real document counts and the key check (the overview). Its own read: the
 * status is on screen before this answers, and a failure here leaves the status as it is.
 */
export function useKnowledgeBankStates(enabled: boolean) {
  return useGatewayQuery(
    knowledgeGatewayKeys.bankStates,
    (read) => knowledgeGatewayApi.bankStates(read),
    enabled,
    true,
  );
}

/** True once the status says the module is on; false while unknown, off or unreadable. */
export function useKnowledgeModuleOn(): boolean {
  return useKnowledgeGatewayStatus(true).data?.enabled === true;
}

/**
 * The permitted banks as agents see them in the mode in force: a conversation's
 * (`conversationId`), else the general default (`null`); with `privacyMode`, in that mode
 * instead (K-242: a choice not saved yet can be previewed; the server stores nothing). A re-read
 * keeps the last list on screen (the banks are the same; only their access moves with the mode):
 * the answer's `privacyMode` says which mode the list on screen is for.
 */
export function useKnowledgeBanks(
  enabled: boolean,
  conversationId: string | null = null,
  privacyMode: KnowledgePrivacyMode | null = null,
) {
  return useGatewayQuery(
    privacyMode === null
      ? knowledgeGatewayKeys.banksOf(conversationId)
      : knowledgeGatewayKeys.banksPreview(conversationId, privacyMode),
    (read) =>
      knowledgeGatewayApi.banks(
        {
          ...(conversationId === null ? {} : { conversationId }),
          ...(privacyMode === null ? {} : { privacyMode }),
        },
        read,
      ),
    enabled,
    true,
  );
}

export function useKnowledgeSettings(enabled: boolean) {
  return useGatewayQuery(
    knowledgeGatewayKeys.settings,
    (read) => knowledgeGatewayApi.settings.get(read),
    enabled,
  );
}

/** Every skill's privacy mode choice (a skill with no row chooses none). The one read of it. */
export function useKnowledgeSkillSettings(enabled = true) {
  return useGatewayQuery(
    knowledgeGatewayKeys.skills,
    (read) => knowledgeGatewayApi.skills.list(read),
    enabled,
  );
}

/** A conversation's or a run's used sources; `null` reads nothing. */
export function useKnowledgeUsage(ref: KnowledgeUsageRef | null) {
  return useGatewayQuery(
    ref === null ? NONE : knowledgeGatewayKeys.usageOf(ref),
    (read) => knowledgeGatewayApi.usage(ref!, read),
    ref !== null,
  );
}

/**
 * The text of the ONE gateway document the user opened; `null` reads nothing. Same rule as a
 * source document's text (#249): read on the click, not kept (`gcTime: 0`), not refetched behind
 * the user's back, a failed read not retried.
 */
export function useKnowledgeGatewayDocument(ref: KnowledgeGatewayDocumentRef | null) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: ref === null ? NONE : knowledgeGatewayKeys.documentOf(ref),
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

/** Closing a gateway document (or leaving the explorer): its text leaves the cache now. */
export function dropKnowledgeGatewayDocument(client: QueryClient = queryClient): void {
  const filter = { queryKey: [...knowledgeKeys.content, 'gateway'] };
  void client.cancelQueries(filter);
  client.removeQueries(filter);
}

/**
 * Where an ask stands. `pending` carries when it started (the screen shows the time passed and
 * the server's limit); `cancelled` is the user's own stop, not a failure. `soFar` is what had come
 * of an answer that grows (K-423): a stopped or broken-off ask keeps it.
 */
export type KnowledgeAskState<R> =
  | { phase: 'idle' }
  | { phase: 'pending'; startedAt: number; soFar?: R }
  | { phase: 'success'; data: R }
  | { phase: 'error'; error: unknown; soFar?: R }
  | { phase: 'cancelled'; soFar?: R };

export interface KnowledgeAsk<B, R> {
  state: KnowledgeAskState<R>;
  /** Starts an ask; one still on its way is cut first (its late answer is never shown). */
  ask(body: B, options?: { timeoutMs?: number }): void;
  /** Stops the ask on its way (the request is aborted; nothing it still brings is shown). */
  cancel(): void;
  /** Forgets the answer (and stops an ask on its way). */
  reset(): void;
}

const kept = <R>(soFar: R | undefined): { soFar?: R } => (soFar === undefined ? {} : { soFar });

/**
 * A POST whose answer is knowledge text, kept only in the asking component (never in the
 * cache), never retried. Each ask has its own controller and number: a cancelled or replaced ask
 * is aborted and, should anything of it still arrive, it is dropped, so it can never overwrite
 * what is on screen. Leaving the screen aborts the ask on its way.
 */
export function useKnowledgeAsk<B, R>(
  call: (body: B, options: AskOptions<R>) => Promise<R>,
): KnowledgeAsk<B, R> {
  const [state, setState] = useState<KnowledgeAskState<R>>({ phase: 'idle' });
  const current = useRef<{ seq: number; controller: AbortController; soFar?: R } | null>(null);
  const seq = useRef(0);
  useEffect(
    () => () => {
      current.current?.controller.abort();
      current.current = null;
    },
    [],
  );

  const stop = useCallback((next: KnowledgeAskState<R>) => {
    const own = current.current;
    current.current = null;
    own?.controller.abort();
    setState(next);
  }, []);

  const ask = useCallback(
    (body: B, options: { timeoutMs?: number } = {}) => {
      current.current?.controller.abort();
      seq.current += 1;
      const own: NonNullable<typeof current.current> = {
        seq: seq.current,
        controller: new AbortController(),
      };
      current.current = own;
      const startedAt = Date.now();
      setState({ phase: 'pending', startedAt });
      const settle = (next: KnowledgeAskState<R>) => {
        if (current.current?.seq !== own.seq) return;
        current.current = null;
        setState(next);
      };
      const onPartial = (soFar: R) => {
        if (current.current?.seq !== own.seq) return;
        own.soFar = soFar;
        setState({ phase: 'pending', startedAt, soFar });
      };
      call(body, { signal: own.controller.signal, onPartial, ...options }).then(
        (data) => settle({ phase: 'success', data }),
        (error: unknown) => settle({ phase: 'error', error, ...kept(own.soFar) }),
      );
    },
    [call],
  );

  const cancel = useCallback(() => {
    if (current.current !== null) stop({ phase: 'cancelled', ...kept(current.current.soFar) });
  }, [stop]);
  const reset = useCallback(() => stop({ phase: 'idle' }), [stop]);

  return { state, ask, cancel, reset };
}

const explore = (body: KnowledgeExploreRequest, options: AskOptions<KnowledgeExploreResponse>) =>
  knowledgeGatewayApi.explore(body, options);
const recall = (body: KnowledgeRecallRequest, options: AskOptions<KnowledgeRecallResponse>) =>
  knowledgeGatewayApi.recall(body, options);
const reflect = (body: KnowledgeReflectRequest, options: AskOptions<KnowledgeReflectResponse>) =>
  knowledgeGatewayApi.reflect(body, options);

/** The explorer's search (recall through `/explore`, a synthesis only when asked). */
export function useKnowledgeExplore() {
  return useKnowledgeAsk(explore);
}

/** A recall outside the explorer (same filters, plus domains, projects, budget). */
export function useKnowledgeRecall() {
  return useKnowledgeAsk(recall);
}

/** The authorized synthesis; the screen asks the user before it calls this. */
export function useKnowledgeReflect() {
  return useKnowledgeAsk(reflect);
}

/** A margin over the server's own limit: its answer (even "timeout") comes before ours. */
const ASK_MARGIN_MS = 10_000;

/**
 * The client deadline of a recall (`/explore` without synthesis) given the server's limit. K-367:
 * the server lets a question that asks many banks take up to four times its limit.
 */
export function recallDeadlineMs(limits: { recallTimeoutMs: number } | undefined): number {
  return limits === undefined
    ? KNOWLEDGE_REMOTE_TIMEOUT_MS
    : Math.max(
        KNOWLEDGE_REMOTE_TIMEOUT_MS,
        // K-394: four times the limit, but no question takes more than two minutes (or the
        // limit itself when that is longer).
        Math.min(limits.recallTimeoutMs * 4, Math.max(limits.recallTimeoutMs, 120_000)) +
          ASK_MARGIN_MS,
      );
}

/** The client deadline of a synthesis given the server's limit. */
export function reflectDeadlineMs(limits: { reflectTimeoutMs: number } | undefined): number {
  return limits === undefined
    ? KNOWLEDGE_REFLECT_TIMEOUT_MS
    : Math.max(KNOWLEDGE_REMOTE_TIMEOUT_MS, limits.reflectTimeoutMs + ASK_MARGIN_MS);
}

/**
 * "Bilgi şu an yavaş ya da erişilemez": the answer did not come in time, Studio's server could
 * not be reached, or the gateway says Hindsight could not be asked (503 `knowledge_unavailable`).
 * `slow` when it was a deadline, `unreachable` otherwise; null for any other failure (a refusal
 * is shown in the server's words instead).
 */
export function knowledgeSlowness(error: unknown): 'slow' | 'unreachable' | null {
  if (!(error instanceof ApiClientError)) return null;
  if (error.kind === 'timeout') return 'slow';
  if (error.kind === 'network') return 'unreachable';
  if (error.kind === 'api' && error.serverCode === 'knowledge_unavailable') return 'unreachable';
  if (error.kind === 'http' && (error.status ?? 0) >= 500) return 'unreachable';
  return null;
}

/** A settings answer goes into the cache at once; the event that follows reads it again. */
export function applyKnowledgeSettings(
  settings: KnowledgeSettings,
  client: QueryClient = queryClient,
): void {
  client.setQueryData(knowledgeGatewayKeys.settings, settings);
  // The status carries the defaults; the banks' agent access follows the default mode.
  rereadKnowledge(knowledgeGatewayKeys.status, client);
  rereadKnowledge(knowledgeGatewayKeys.banks, client);
}

/**
 * A skill's new mode folded into the one list. The list names every active skill (K-243): `null`
 * keeps the skill listed, choosing none, with no saved moment (the server keeps no row for it, so
 * that is what its next read says).
 */
export function applyKnowledgeSkillSetting(
  setting: KnowledgeSkillSetting,
  client: QueryClient = queryClient,
): void {
  client.setQueryData<KnowledgeSkillSettingList>(knowledgeGatewayKeys.skills, (current) => {
    const rest = (current?.items ?? []).filter((item) => item.skill !== setting.skill);
    const folded: KnowledgeSkillSetting =
      setting.privacyMode === null ? { ...setting, updatedAt: null } : setting;
    return { items: [...rest, folded].sort((a, b) => a.skill.localeCompare(b.skill)) };
  });
}

/* ------------------------------------------------------------------- stages */

/**
 * The stages of a flow as they stand: one entry per stage, the latest word on it, in the order
 * the stages were first reached.
 */
export function currentStages(activities: readonly KnowledgeActivity[]): KnowledgeActivity[] {
  // A Map keeps the place of its first insertion when a key is set again.
  const byStage = new Map<string, KnowledgeActivity>();
  for (const activity of [...activities].sort((a, b) => a.at.localeCompare(b.at)))
    byStage.set(activity.stage, activity);
  return [...byStage.values()];
}

/** A new id for one ask of the Bilgi screen: its stages are published under it (K-241). */
export function newKnowledgeQueryId(): string {
  return crypto.randomUUID();
}

const NO_STAGES: KnowledgeActivity[] = [];

/**
 * K-241: the real stages of ONE Bilgi screen query (`queryId`; null: none), from the
 * `knowledge.activity` events the server broadcasts under that id while the query runs
 * (`conversationId` null). They are never stored, so there is nothing to read back: a stage not
 * seen is not shown, and the caller keeps its elapsed time. Events of any other query are
 * ignored; a new id starts again. Kept in the asking component only, ids, stages and counts.
 */
export function useKnowledgeQueryStages(
  queryId: string | null,
  monitor: Pick<ConnectionMonitor, 'onEvent'> = connectionMonitor,
): KnowledgeActivity[] {
  const [seen, setSeen] = useState<{ queryId: string | null; items: KnowledgeActivity[] }>({
    queryId: null,
    items: NO_STAGES,
  });
  useEffect(() => {
    if (queryId === null) return;
    return monitor.onEvent((event) => {
      if (event.type !== 'knowledge.activity') return;
      const activity = event.payload;
      if (activity.queryId !== queryId || activity.conversationId !== null) return;
      setSeen((current) => {
        const items = current.queryId === queryId ? current.items : NO_STAGES;
        if (items.some((item) => item.id === activity.id)) return current;
        return { queryId, items: [...items, activity] };
      });
    });
  }, [queryId, monitor]);
  return useMemo(
    () => (queryId !== null && seen.queryId === queryId ? currentStages(seen.items) : NO_STAGES),
    [seen, queryId],
  );
}

/* ------------------------------------------------------------------- events */

/** What a `knowledge.*` event made stale among the gateway reads. Document text never. */
export function staleKnowledgeGatewayKeysForEvent(event: ExecutionEvent): QueryKey[] {
  switch (event.type) {
    // The global default (null) changed: settings, the defaults in the status, every banks'
    // list (each conversation without its own mode follows the default); a skill's mode is
    // announced the same way. A conversation's own change moves its banks' access only.
    case 'knowledge.settings.changed':
      return event.payload.conversationId === null
        ? [
            knowledgeGatewayKeys.settings,
            knowledgeGatewayKeys.status,
            knowledgeGatewayKeys.banks,
            knowledgeGatewayKeys.skills,
          ]
        : [knowledgeGatewayKeys.banksOf(event.payload.conversationId)];
    case 'knowledge.usage.changed': {
      const keys: QueryKey[] = [];
      if (event.payload.conversationId !== null)
        keys.push(knowledgeGatewayKeys.usageOf({ conversationId: event.payload.conversationId }));
      if (event.payload.agentRunId !== null)
        keys.push(knowledgeGatewayKeys.usageOf({ agentRunId: event.payload.agentRunId }));
      return keys;
    }
    // Sources and runs move the status's sync counts and the banks' sources and counts.
    case 'knowledge.source.changed':
    case 'knowledge.sync.changed':
      return [knowledgeGatewayKeys.status, knowledgeGatewayKeys.banks];
    // The profile, and (K-244) Hindsight becoming reachable or not: the status says both.
    case 'knowledge.profile.changed':
      return [knowledgeGatewayKeys.status];
    default:
      return [];
  }
}

const GATEWAY_LISTS: QueryKey[] = [
  knowledgeGatewayKeys.status,
  knowledgeGatewayKeys.banks,
  knowledgeGatewayKeys.settings,
  knowledgeGatewayKeys.skills,
  knowledgeGatewayKeys.usage,
];

type KnowledgeMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * Keeps the gateway reads fresh: events, a gap or reconnect, another server process. Started
 * once for the app (`main.tsx`): the skills' modes, the usage and the banks are on screen outside
 * the Bilgi page too (skill page, Skill Mode, the workspace panel). Only mounted queries are
 * fetched. (A failed read is retried after a good health check by `startKnowledgeSync`, which
 * covers every `knowledge` key but document text.) Search answers and document text are never
 * re-read. Returns the unsubscribe.
 */
export function startKnowledgeGatewaySync(
  monitor: KnowledgeMonitor,
  client: QueryClient = queryClient,
): () => void {
  const rereadAll = () => {
    for (const queryKey of GATEWAY_LISTS) rereadKnowledge(queryKey, client);
  };
  const stops = [
    monitor.onEvent((event) => {
      if (!event.type.startsWith('knowledge.')) return;
      for (const queryKey of staleKnowledgeGatewayKeysForEvent(event))
        rereadKnowledge(queryKey, client);
    }),
    monitor.onSyncNeeded(rereadAll),
    monitor.onBootChanged(rereadAll),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
