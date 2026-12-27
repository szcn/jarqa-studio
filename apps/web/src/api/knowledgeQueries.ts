/**
 * FAZ 7.3: query hooks over `knowledge.ts` and the one subscription that keeps them fresh.
 *
 * Same rules as `jiraQueries.ts`: the app's one cache, reads only while the server is
 * reachable, a null id keeps the query idle, the query's `signal` cuts a read nobody waits for.
 * `knowledge.*` events carry ids and counts only; what they made stale is read again from REST.
 *
 * Document text is the exception to "cached" (#249): it is unmasked, so it is read only for the
 * preview that is open and thrown away the moment that preview closes (`gcTime: 0`, and
 * `dropKnowledgeDocumentContent` on close). It is never prefetched, persisted or logged.
 */
import type { ExecutionEvent, KnowledgeDocumentRef, KnowledgeHealth } from '@studio/contracts';
import { useInfiniteQuery, useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import type { ReadOptions } from './client';
import { knowledgeApi } from './knowledge';
import { queryClient } from './queries';
import { isRetryableRead } from './runQueries';

export const knowledgeKeys = {
  all: ['knowledge'] as const,
  health: ['knowledge', 'health'] as const,
  sources: ['knowledge', 'sources'] as const,
  runs: ['knowledge', 'runs'] as const,
  documents: ['knowledge', 'documents'] as const,
  documentsOf: (sourceId: string) => ['knowledge', 'documents', sourceId] as const,
  /** Unmasked text: see the note above. Everything under this key is dropped on close. */
  content: ['knowledge', 'content'] as const,
  contentOf: (ref: KnowledgeDocumentRef) =>
    ['knowledge', 'content', ref.sourceId, ref.documentId] as const,
};

const NONE = ['knowledge', 'none'] as const;
export const KNOWLEDGE_DOCUMENT_PAGE = 100;
export const KNOWLEDGE_RUN_LIMIT = 50;

function useKnowledgeQuery<T>(
  queryKey: QueryKey,
  queryFn: (read: ReadOptions) => Promise<T>,
  enabled = true,
  more: { refetchInterval?: number } = {},
) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey,
      queryFn: ({ signal }) => queryFn({ signal }),
      enabled: online && enabled,
      retry: false,
      staleTime: 0,
      ...more,
    },
    queryClient,
  );
}

/** How often the health card asks again while the page is open. */
export const KNOWLEDGE_HEALTH_INTERVAL_MS = 30_000;

/** Answers with the module off, too: `enabled: false` is what turns the other reads off. */
export function useKnowledgeHealth() {
  return useKnowledgeQuery(knowledgeKeys.health, (read) => knowledgeApi.health(read), true, {
    refetchInterval: KNOWLEDGE_HEALTH_INTERVAL_MS,
  });
}

/** `{items, adapters, roots, bankPrefix}`. Idle until the module is known to be on. */
export function useKnowledgeSources(enabled: boolean) {
  return useKnowledgeQuery(
    knowledgeKeys.sources,
    (read) => knowledgeApi.sources.list(read),
    enabled,
  );
}

/** Newest first: the run in progress (if any) and the history. */
export function useKnowledgeRuns(enabled: boolean) {
  return useKnowledgeQuery(
    knowledgeKeys.runs,
    (read) => knowledgeApi.runs.list({ limit: KNOWLEDGE_RUN_LIMIT }, read),
    enabled,
  );
}

/** The documents of one source, a page at a time (`next` is the last id of the page). */
export function useKnowledgeDocuments(sourceId: string | null) {
  const online = useConnection(isOnline);
  return useInfiniteQuery(
    {
      queryKey: sourceId === null ? NONE : knowledgeKeys.documentsOf(sourceId),
      queryFn: ({ signal, pageParam }) =>
        knowledgeApi.documents.list(
          {
            sourceId: sourceId!,
            limit: KNOWLEDGE_DOCUMENT_PAGE,
            ...(pageParam === null ? {} : { after: pageParam }),
          },
          { signal },
        ),
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.next,
      enabled: online && sourceId !== null,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/**
 * The stored text of the ONE document whose preview is open; `null` reads nothing. Not kept:
 * `gcTime: 0` removes the answer as soon as the preview unmounts, nothing refetches it behind
 * the user's back, and a failed read is not retried.
 */
export function useKnowledgeDocumentContent(ref: KnowledgeDocumentRef | null) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: ref === null ? NONE : knowledgeKeys.contentOf(ref),
      queryFn: ({ signal }) => knowledgeApi.documents.content(ref!, { signal }),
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

/** Closing a preview: any text read for it (or still on its way) leaves the cache now. */
export function dropKnowledgeDocumentContent(client: QueryClient = queryClient): void {
  void client.cancelQueries({ queryKey: knowledgeKeys.content });
  client.removeQueries({ queryKey: knowledgeKeys.content });
}

/** Folds a profile answer (`PUT /profile`) into the health that is shown, then asks again. */
export function applyKnowledgeProfile(
  profile: NonNullable<KnowledgeHealth['profile']>,
  client: QueryClient = queryClient,
): void {
  client.setQueryData<KnowledgeHealth>(knowledgeKeys.health, (current) =>
    current === undefined ? current : { ...current, profile },
  );
  void client.invalidateQueries({ queryKey: knowledgeKeys.health });
}

/** What a `knowledge.*` event made stale. Document text is never among them. */
export function staleKnowledgeKeysForEvent(event: ExecutionEvent): QueryKey[] {
  if (event.type === 'knowledge.source.changed')
    return [
      knowledgeKeys.sources,
      knowledgeKeys.runs,
      knowledgeKeys.documentsOf(event.payload.sourceId),
    ];
  if (event.type === 'knowledge.sync.changed')
    return [
      knowledgeKeys.runs,
      knowledgeKeys.sources,
      knowledgeKeys.documentsOf(event.payload.sourceId),
    ];
  // The declared profile moved (another tab): the health card and its profile.
  if (event.type === 'knowledge.profile.changed') return [knowledgeKeys.health];
  return [];
}

/** Everything but the document text (which is only ever read on the user's click). */
const LISTS: QueryKey[] = [
  knowledgeKeys.health,
  knowledgeKeys.sources,
  knowledgeKeys.runs,
  knowledgeKeys.documents,
];

/**
 * Reads a key again in a way an answer already on its way cannot undo: that answer was written
 * before the change, so the read in flight is dropped first and then asked again (the lesson of
 * `startProviderSync`: an invalidation alone does not restart a first read that has no data).
 */
export function rereadKnowledge(queryKey: QueryKey, client: QueryClient = queryClient): void {
  const filter = { queryKey };
  void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
}

type KnowledgeMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * The one subscription that keeps the knowledge queries fresh. Everything (but document text)
 * is read again when events may have been missed (reconnect, gap) or another server process
 * answers; a read that failed for a reason worth another try and is still on screen is read
 * again when a health check succeeds. Only mounted queries are fetched.
 */
export function startKnowledgeSync(
  monitor: KnowledgeMonitor,
  client: QueryClient = queryClient,
): () => void {
  const rereadAll = () => {
    for (const queryKey of LISTS) rereadKnowledge(queryKey, client);
  };
  const rereadFailed = () =>
    void client.refetchQueries({
      queryKey: knowledgeKeys.all,
      type: 'active',
      predicate: (query) =>
        query.queryKey[1] !== 'content' &&
        query.state.status === 'error' &&
        query.state.fetchStatus === 'idle' &&
        isRetryableRead(query.state.error),
    });

  const stops = [
    monitor.onEvent((event) => {
      if (!event.type.startsWith('knowledge.')) return;
      for (const queryKey of staleKnowledgeKeysForEvent(event)) rereadKnowledge(queryKey, client);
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
