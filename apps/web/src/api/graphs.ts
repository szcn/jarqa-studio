/**
 * FAZ 8 §3, §4, §11: the task graph of a conversation as the workspace reads it (`multi_agent`,
 * `workflow_graph`). The contract is `packages/contracts/src/graph.ts`. Routes (paket A; the
 * live view paket E):
 *
 *  - `GET /api/conversations/:id/graphs` → `GraphListResponse` (newest first).
 *  - `GET /api/graphs/:id` → `TaskGraph` (tasks, edges, issues, counts).
 *  - `GET /api/graphs/:id/live` → `GraphLiveView` (one live row per task, `asOf`).
 *  - `POST /api/graphs/:id/start` → `TaskGraph` (`planned` → `running`; else 409 `graph_started`).
 *  - `POST /api/graphs/:id/cancel` → `TaskGraph` (idempotent: an ended graph comes back as it is).
 *  - `GET /api/graph-policy` → `ParallelPolicy`.
 *  A task's agent is changed in `graph/useGraphTaskAgent.ts` (`PUT …/tasks/:taskId/agent`).
 *
 * Rules (the same as `knowledgeContext.ts`): the app's one cache, reads only while the server is
 * reachable, a null id keeps a query idle. `graph.*` events carry ids, codes and counts only:
 * what they made stale is read again from REST, the read already on its way dropped first
 * (cancel, then invalidate), so an answer written before the event cannot land after it. An
 * event whose `revision` the cached copy already has changes nothing (`docs/EVENTS.md`).
 *
 * The live rows also count tool calls and evidence (`GraphLiveTask.toolCalls`, `evidenceCount`).
 * Those move with `tool.*` and `run.evidence.added` events of the tasks' agent and test runs,
 * which no `graph.*` event announces: such an event reads the live view of the graph it belongs
 * to again, at most once per `GRAPH_LIVE_WINDOW_MS` (the last one of a burst is never lost).
 *
 * `useGraphActivity` keeps, per conversation, the newest graph the events told about (status and
 * how many tasks run at once). It is what the deterministic workspace view reads (`view.ts`): the
 * multi-agent view comes forward while a graph runs tasks in parallel. Events only, in memory.
 */
import {
  GraphListResponse,
  GraphLiveView,
  ParallelPolicy,
  TaskGraph,
  WorkspaceViewSuggestion,
  type ExecutionEvent,
  type GraphStatus,
} from '@studio/contracts';
import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { create } from 'zustand';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { queryClient } from './queries';
import { seg, write } from './request';
import { isRetryableRead } from './runQueries';

export type GraphsApi = ReturnType<typeof createGraphsApi>;

export function createGraphsApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const read = (options: ReadOptions = {}) => (options.signal ? { signal: options.signal } : {});
  return {
    list: (conversationId: string, options?: ReadOptions) =>
      request(GraphListResponse, `/api/conversations/${seg(conversationId)}/graphs`, read(options)),
    get: (graphId: string, options?: ReadOptions) =>
      request(TaskGraph, `/api/graphs/${seg(graphId)}`, read(options)),
    live: (graphId: string, options?: ReadOptions) =>
      request(GraphLiveView, `/api/graphs/${seg(graphId)}/live`, read(options)),
    /** The parallel policy in force (the server's ceilings). */
    policy: (options?: ReadOptions) => request(ParallelPolicy, '/api/graph-policy', read(options)),
    /** Starts a planned graph; anything but `planned` answers 409 `graph_started`. */
    start: (graphId: string) =>
      request(TaskGraph, `/api/graphs/${seg(graphId)}/start`, write('POST')),
    /** Cancels the graph (its running tasks too); an ended graph is returned unchanged. */
    cancel: (graphId: string) =>
      request(TaskGraph, `/api/graphs/${seg(graphId)}/cancel`, write('POST')),
    /** FAZ 8 §10 (paket E): the Workspace Agent's newest view suggestion of a conversation. */
    workspaceView: (conversationId: string, options?: ReadOptions) =>
      request(
        WorkspaceViewSuggestion,
        `/api/conversations/${seg(conversationId)}/workspace-view`,
        read(options),
      ),
  };
}

export const graphsApi = createGraphsApi();

/* ------------------------------------------------------------------- keys */

export const graphKeys = {
  all: ['graphs'] as const,
  lists: ['graphs', 'list'] as const,
  list: (conversationId: string) => ['graphs', 'list', conversationId] as const,
  details: ['graphs', 'detail'] as const,
  detail: (graphId: string) => ['graphs', 'detail', graphId] as const,
  lives: ['graphs', 'live'] as const,
  live: (graphId: string) => ['graphs', 'live', graphId] as const,
};

const NONE = ['graphs', 'none'] as const;

function useGraphQuery<T>(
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

/** The conversation's graphs, newest first; null reads nothing. */
export function useConversationGraphs(conversationId: string | null) {
  return useGraphQuery(
    conversationId === null ? NONE : graphKeys.list(conversationId),
    (read) => graphsApi.list(conversationId!, read),
    conversationId !== null,
  );
}

/** The whole graph (tasks, edges, issues); null reads nothing. */
export function useTaskGraph(graphId: string | null) {
  return useGraphQuery(
    graphId === null ? NONE : graphKeys.detail(graphId),
    (read) => graphsApi.get(graphId!, read),
    graphId !== null,
  );
}

/** The live rows of a graph (§11); null reads nothing. */
export function useGraphLive(graphId: string | null) {
  return useGraphQuery(
    graphId === null ? NONE : graphKeys.live(graphId),
    (read) => graphsApi.live(graphId!, read),
    graphId !== null,
  );
}

/* --------------------------------------------------------- live activity */

export interface GraphActivity {
  graphId: string;
  status: GraphStatus;
  /** Tasks running now, as the newest `graph.updated` counted them. */
  running: number;
  /** The most tasks this graph ran at once, as far as events told. */
  peakRunning: number;
  revision: number;
  /** Sequence and time of the event that said it. */
  seq: number;
  at: string;
}

interface GraphActivityState {
  byConversation: Record<string, GraphActivity>;
}

/** Newest graph per conversation, from `graph.created` / `graph.updated` only. */
export const useGraphActivity = create<GraphActivityState>(() => ({ byConversation: {} }));

/** Folds one event into `useGraphActivity`; anything but `graph.created|updated` is ignored. */
export function foldGraphActivity(
  state: GraphActivityState,
  event: ExecutionEvent,
): GraphActivityState {
  if (event.type !== 'graph.created' && event.type !== 'graph.updated') return state;
  const conversationId = event.payload.conversationId ?? event.sessionId;
  if (conversationId === null) return state;
  const current = state.byConversation[conversationId];
  const { graphId } = event.payload;
  // An event the copy is already past changes nothing.
  if (current !== undefined && current.seq >= event.sequence) return state;
  const same = current !== undefined && current.graphId === graphId;
  // The graph followed is the newest one created: an update of another (older) graph is ignored.
  if (event.type === 'graph.updated' && current !== undefined && !same) return state;
  let next: GraphActivity;
  if (event.type === 'graph.created') {
    next = {
      graphId,
      status: 'planned',
      running: 0,
      peakRunning: 0,
      revision: 1,
      seq: event.sequence,
      at: event.timestamp,
    };
  } else {
    if (same && current.revision > event.payload.revision) return state;
    const running = event.payload.counts.running;
    next = {
      graphId,
      status: event.payload.status,
      running,
      peakRunning: Math.max(same ? current.peakRunning : 0, running),
      revision: event.payload.revision,
      seq: event.sequence,
      at: event.timestamp,
    };
  }
  return { byConversation: { ...state.byConversation, [conversationId]: next } };
}

/** The newest graph the events told about in a conversation, or null. */
export function useConversationGraphActivity(conversationId: string | null): GraphActivity | null {
  return useGraphActivity((state) =>
    conversationId === null ? null : (state.byConversation[conversationId] ?? null),
  );
}

/**
 * The newest graph of a conversation as far as this page knows: the events' newest created graph
 * first, else the head of the read list (`GET /api/conversations/:id/graphs`, newest first).
 * Null when neither has told yet. Reads nothing.
 */
export function newestConversationGraph(
  conversationId: string,
  client: QueryClient = queryClient,
): string | null {
  const fromEvents = useGraphActivity.getState().byConversation[conversationId]?.graphId;
  if (fromEvents !== undefined) return fromEvents;
  const list = client.getQueryData<GraphListResponse>(graphKeys.list(conversationId));
  return list?.items[0]?.id ?? null;
}

/* ------------------------------------------------------------------- sync */

/** Live reads caused by tool and evidence events start at most this often per graph. */
export const GRAPH_LIVE_WINDOW_MS = 1000;

/** Reads a key again so that an answer already on its way cannot undo the change. */
export function rereadGraphs(queryKey: QueryKey, client: QueryClient = queryClient): void {
  const filter = { queryKey };
  void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
}

/**
 * A graph the server answered a write with (start, cancel, a task's agent): it becomes the
 * cached copy unless that one is already newer, and the list and the live view, which also
 * carry its state, are read again.
 */
export function applyGraph(graph: TaskGraph, client: QueryClient = queryClient): void {
  const key = graphKeys.detail(graph.id);
  if (!hasRevision(client, key, graph.revision)) client.setQueryData(key, graph);
  if (!hasRevision(client, graphKeys.live(graph.id), graph.revision))
    rereadGraphs(graphKeys.live(graph.id), client);
  if (graph.conversationId !== null) rereadGraphs(graphKeys.list(graph.conversationId), client);
}

/** A cached copy already at (or past) this revision: the event brings nothing new. */
function hasRevision(client: QueryClient, queryKey: QueryKey, revision: number): boolean {
  const cached = client.getQueryData<{ revision: number }>(queryKey);
  return cached !== undefined && cached.revision >= revision;
}

/** What a `graph.*` event made stale. Pure but for reading the cached revisions. */
export function staleGraphKeysForEvent(
  event: ExecutionEvent,
  client: QueryClient = queryClient,
): QueryKey[] {
  switch (event.type) {
    case 'graph.created': {
      const conversationId = event.payload.conversationId ?? event.sessionId;
      return [conversationId === null ? graphKeys.lists : graphKeys.list(conversationId)];
    }
    case 'graph.updated':
    case 'graph.task.updated': {
      const { graphId, revision } = event.payload;
      const conversationId = event.payload.conversationId ?? event.sessionId;
      const keys: QueryKey[] = [];
      if (!hasRevision(client, graphKeys.detail(graphId), revision)) {
        keys.push(graphKeys.detail(graphId));
      }
      if (!hasRevision(client, graphKeys.live(graphId), revision)) {
        keys.push(graphKeys.live(graphId));
      }
      // The list carries each graph's status and counts.
      if (event.type === 'graph.updated' && conversationId !== null) {
        keys.push(graphKeys.list(conversationId));
      }
      return keys;
    }
    default:
      return [];
  }
}

/**
 * The graphs whose cached live view a tool or evidence event belongs to: a task's agent run
 * (`tool.*`, envelope `agentRunId`) or a task's test run (`run.evidence.added`).
 */
export function liveGraphsForEvent(
  event: ExecutionEvent,
  client: QueryClient = queryClient,
): string[] {
  const agentRunId = event.type.startsWith('tool.') ? (event.agentRunId ?? null) : null;
  const testRunId = event.type === 'run.evidence.added' ? (event.testRunId ?? null) : null;
  if (agentRunId === null && testRunId === null) return [];
  const out: string[] = [];
  for (const [, view] of client.getQueriesData<GraphLiveView>({ queryKey: graphKeys.lives })) {
    if (view === undefined) continue;
    const hit = view.tasks.some(
      (task) =>
        (agentRunId !== null && task.agentRunId === agentRunId) ||
        (testRunId !== null && task.testRunId === testRunId),
    );
    if (hit) out.push(view.graphId);
  }
  return out;
}

type GraphMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * The one subscription that keeps the graph queries fresh and `useGraphActivity` current.
 * Events read again what they made stale; everything is read again when events may have been
 * missed or another server process answers; a failed read worth another try and still on
 * screen is read again when a health check succeeds. Only mounted queries are fetched.
 */
export function startGraphSync(
  monitor: GraphMonitor,
  client: QueryClient = queryClient,
  windowMs: number = GRAPH_LIVE_WINDOW_MS,
): () => void {
  const windows = new Map<string, { again: boolean; timer: ReturnType<typeof setTimeout> }>();
  const rereadLive = (graphId: string) => {
    const open = windows.get(graphId);
    if (open !== undefined) {
      open.again = true;
      return;
    }
    rereadGraphs(graphKeys.live(graphId), client);
    const timer = setTimeout(() => {
      const closed = windows.get(graphId);
      windows.delete(graphId);
      if (closed?.again) rereadLive(graphId);
    }, windowMs);
    windows.set(graphId, { again: false, timer });
  };
  const rereadAll = () => rereadGraphs(graphKeys.all, client);
  const rereadFailed = () =>
    void client.refetchQueries({
      queryKey: graphKeys.all,
      type: 'active',
      predicate: (query) =>
        query.state.status === 'error' &&
        query.state.fetchStatus === 'idle' &&
        isRetryableRead(query.state.error),
    });

  const stops = [
    monitor.onEvent((event) => {
      if (event.type.startsWith('graph.')) {
        const before = useGraphActivity.getState();
        const after = foldGraphActivity(before, event);
        if (after !== before) useGraphActivity.setState(after, true);
        for (const queryKey of staleGraphKeysForEvent(event, client))
          rereadGraphs(queryKey, client);
        return;
      }
      for (const graphId of liveGraphsForEvent(event, client)) rereadLive(graphId);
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
    for (const { timer } of windows.values()) clearTimeout(timer);
    windows.clear();
  };
}
