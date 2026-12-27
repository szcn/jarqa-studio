/**
 * FAZ 7 — query hooks over `jira.ts` and the one subscription that keeps them fresh.
 * J2–J4 bunu kullanır: Jira okumaları için kanca buradan alınır; eksik bir kanca gerekiyorsa
 * bu dosyaya KÜÇÜK bir ek yazılır (önce dosya yeniden okunur).
 *
 * Same rules as `runQueries.ts`: the app's one cache (no provider, so a workspace panel can use
 * the hooks as well as a page), reads only while the server is reachable, a null id keeps the
 * query idle, and the query's `signal` cuts a read nobody waits for. Freshness comes from
 * `startJiraSync` (`jira.*` events carry ids only; the content is read again from REST).
 *
 * Writes are NOT wrapped in mutations here. The two calls that carry a token
 * (`jiraApi.connections.create` / `putCredential`) must never go through a mutation or query
 * cache: call `jiraApi` directly and fold the ANSWER (which has no token) in with
 * `applyJiraConnection`.
 */
import type {
  ConversationJiraContext,
  ExecutionEvent,
  JiraConnection,
  JiraConnectionListResponse,
  JiraRunLink,
} from '@studio/contracts';
import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { ApiClientError, type ReadOptions } from './client';
import { jiraApi } from './jira';
import { queryClient } from './queries';
import { isRetryableRead, runKeys } from './runQueries';

/** Query keys of everything FAZ 7 reads. All start with `jira`. */
export const jiraKeys = {
  all: ['jira'] as const,

  /** The list and everything below one connection (fields, an issue's reads). */
  connections: ['jira', 'connections'] as const,
  connectionList: ['jira', 'connections', 'list'] as const,
  connection: (id: string) => ['jira', 'connections', 'one', id] as const,
  fields: (id: string) => ['jira', 'connections', 'one', id, 'fields'] as const,
  projects: (id: string) => ['jira', 'connections', 'one', id, 'projects'] as const,
  issueReads: (id: string, issueKey: string) =>
    ['jira', 'connections', 'one', id, 'reads', issueKey] as const,

  /** A read is immutable; its diff depends on what it is compared with. */
  read: (readId: string) => ['jira', 'reads', readId] as const,
  diff: (readId: string, against: string | null = null) =>
    ['jira', 'reads', readId, 'diff', against] as const,

  conversations: ['jira', 'conversation'] as const,
  conversation: (conversationId: string) => ['jira', 'conversation', conversationId] as const,

  /** Regression candidates of one issue: finished runs, so a new link or a finished run stales them. */
  regressions: ['jira', 'regression'] as const,
  regression: (issueKey: string, connectionId: string | null = null) =>
    ['jira', 'regression', issueKey, connectionId] as const,

  runs: ['jira', 'run'] as const,
  run: (runId: string) => ['jira', 'run', runId] as const,

  drafts: ['jira', 'drafts'] as const,
  draftLists: ['jira', 'drafts', 'list'] as const,
  draftList: (runId: string | null = null) => ['jira', 'drafts', 'list', { runId }] as const,
  draft: (draftId: string) => ['jira', 'drafts', 'one', draftId] as const,
  approvals: (draftId: string) => ['jira', 'drafts', 'one', draftId, 'approvals'] as const,
};

const NONE = ['jira', 'none'] as const;

function useJiraQuery<T>(
  queryKey: QueryKey,
  queryFn: (read: ReadOptions) => Promise<T>,
  enabled = true,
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

/** `{items, secureStoreAvailable, testMode}`. */
export function useJiraConnections() {
  return useJiraQuery(jiraKeys.connectionList, (read) => jiraApi.connections.list(read));
}

/**
 * The site's fields, for the acceptance-criteria mapping. The server asks Jira, so this is
 * read only when asked for (`enabled`), not with every render of a connection.
 */
export function useJiraFields(connectionId: string | null, enabled = true) {
  return useJiraQuery(
    connectionId === null ? NONE : jiraKeys.fields(connectionId),
    (read) => jiraApi.connections.fields(connectionId!, read),
    connectionId !== null && enabled,
  );
}

/**
 * The projects the account can see. Like the fields, the server asks Jira, so this is read
 * only when asked for.
 */
export function useJiraProjects(connectionId: string | null, enabled = true) {
  return useJiraQuery(
    connectionId === null ? NONE : jiraKeys.projects(connectionId),
    (read) => jiraApi.connections.projects(connectionId!, read),
    connectionId !== null && enabled,
  );
}

/** Stored reads of one issue, newest first. */
export function useJiraIssueReads(connectionId: string | null, issueKey: string | null) {
  const idle = connectionId === null || issueKey === null;
  return useJiraQuery(
    idle ? NONE : jiraKeys.issueReads(connectionId, issueKey),
    (read) => jiraApi.connections.issueReads(connectionId!, issueKey!, read),
    !idle,
  );
}

export function useJiraRead(readId: string | null) {
  return useJiraQuery(
    readId === null ? NONE : jiraKeys.read(readId),
    (read) => jiraApi.reads.get(readId!, read),
    readId !== null,
  );
}

/** Difference to `against`, or to the previous read of the same issue when left out. */
export function useJiraDiff(readId: string | null, against?: string) {
  return useJiraQuery(
    readId === null ? NONE : jiraKeys.diff(readId, against ?? null),
    (read) => jiraApi.reads.diff(readId!, against, read),
    readId !== null,
  );
}

/**
 * The conversation's Jira context (the Jira panel, the thread's cards). The read is NOT cut when
 * its reader goes away: it is one small local GET that the thread mounts with every conversation
 * view, a view may be replaced within the same tick (Skill Mode leaving a conversation), and a
 * cut read shows as a failed request of a healthy app. Its answer stays in the cache.
 */
export function useConversationJira(conversationId: string | null) {
  return useJiraQuery(
    conversationId === null ? NONE : jiraKeys.conversation(conversationId),
    () => jiraApi.conversation.context(conversationId!),
    conversationId !== null,
  );
}

/**
 * The read a conversation's Jira panel (`jira_viewer` targeted by `conversationId` alone) shows:
 * the conversation's focus as far as this page knows, or null. Reads nothing. The workspace uses
 * it so the chat card's tab (`readId`) and the view's tab (`conversationId`) are one tab.
 */
export function conversationJiraFocus(
  conversationId: string,
  client: QueryClient = queryClient,
): { readId: string; issueKey: string } | null {
  const focus = client.getQueryData<ConversationJiraContext>(
    jiraKeys.conversation(conversationId),
  )?.focus;
  return focus ? { readId: focus.readId, issueKey: focus.issueKey } : null;
}

/**
 * The run's linked issue. A run without one answers 404; that is an ordinary state, so the
 * data is `null` then (not an error).
 */
export function useRunJiraLink(runId: string | null) {
  return useJiraQuery<JiraRunLink | null>(
    runId === null ? NONE : jiraKeys.run(runId),
    async (read) => {
      try {
        return await jiraApi.runs.link(runId!, read);
      } catch (error) {
        if (error instanceof ApiClientError && error.kind === 'api' && error.status === 404)
          return null;
        throw error;
      }
    },
    runId !== null,
  );
}

/**
 * Regression candidates of one issue (finished runs of the issue and of its linked issues).
 * Studio's own records; nothing is asked of Jira.
 */
export function useJiraRegressionCandidates(
  issueKey: string | null,
  connectionId: string | null = null,
  enabled = true,
) {
  return useJiraQuery(
    issueKey === null ? NONE : jiraKeys.regression(issueKey, connectionId),
    (read) => jiraApi.issues.regressionCandidates(issueKey!, connectionId ?? undefined, read),
    issueKey !== null && enabled,
  );
}

/** Local defect drafts; of one run when `runId` is given. */
export function useJiraDefectDrafts(runId: string | null = null, enabled = true) {
  return useJiraQuery(
    jiraKeys.draftList(runId),
    (read) => jiraApi.defectDrafts.list(runId === null ? {} : { runId }, read),
    enabled,
  );
}

export function useJiraDefectDraft(draftId: string | null) {
  return useJiraQuery(
    draftId === null ? NONE : jiraKeys.draft(draftId),
    (read) => jiraApi.defectDrafts.get(draftId!, read),
    draftId !== null,
  );
}

/** The draft's write approvals (at most one is live; a new one invalidates the previous). */
export function useJiraWriteApprovals(draftId: string | null) {
  return useJiraQuery(
    draftId === null ? NONE : jiraKeys.approvals(draftId),
    (read) => jiraApi.defectDrafts.approvals(draftId!, read),
    draftId !== null,
  );
}

/* ------------------------------------------------------------- cache folds */

/**
 * Folds a connection a write answered with (create, update, check, credential) into the cached
 * list, so the card shows it without waiting for the event. A `JiraConnection` never carries a
 * token; nothing else may be put into this cache.
 */
export function applyJiraConnection(
  connection: JiraConnection,
  client: QueryClient = queryClient,
): void {
  const current = client.getQueryData<JiraConnectionListResponse>(jiraKeys.connectionList);
  if (current === undefined) {
    void client.invalidateQueries({ queryKey: jiraKeys.connectionList });
    return;
  }
  const known = current.items.some((item) => item.id === connection.id);
  client.setQueryData<JiraConnectionListResponse>(jiraKeys.connectionList, {
    ...current,
    items: known
      ? current.items.map((item) => (item.id === connection.id ? connection : item))
      : [...current.items, connection],
  });
}

/** Drops a deleted connection from the cached list and forgets what was read below it. */
export function dropJiraConnection(id: string, client: QueryClient = queryClient): void {
  const current = client.getQueryData<JiraConnectionListResponse>(jiraKeys.connectionList);
  if (current !== undefined)
    client.setQueryData<JiraConnectionListResponse>(jiraKeys.connectionList, {
      ...current,
      items: current.items.filter((item) => item.id !== id),
    });
  client.removeQueries({ queryKey: jiraKeys.connection(id) });
}

/* -------------------------------------------------------------------- sync */

/**
 * What a `jira.*` event made stale. The payloads carry ids only, so where an id is missing
 * (which conversation a linked run belongs to, which run a new read concerns) the whole branch
 * is named; only mounted queries are fetched.
 */
export function staleJiraKeysForEvent(event: ExecutionEvent): QueryKey[] {
  switch (event.type) {
    case 'jira.connection.changed':
      return [jiraKeys.connections];
    case 'jira.issue.read': {
      const { connectionId, issueKey, conversationId } = event.payload;
      return [
        jiraKeys.issueReads(connectionId, issueKey),
        // A recheck is a read as well: a run's `latest` + `diff` may have changed.
        jiraKeys.runs,
        ...(conversationId === null ? [] : [jiraKeys.conversation(conversationId)]),
      ];
    }
    case 'jira.context.changed':
      return [jiraKeys.conversation(event.payload.conversationId)];
    case 'jira.run.linked':
      // The run list's Jira source and `?jira=KEY` filter read the link, too.
      return [
        jiraKeys.run(event.payload.runId),
        jiraKeys.conversations,
        jiraKeys.regressions,
        runKeys.lists,
      ];
    case 'jira.defect.changed':
      return [jiraKeys.draft(event.payload.draftId), jiraKeys.draftLists];
    case 'jira.write.changed':
      // `consumed` publishes the draft; the approvals sit below the draft's key.
      return [jiraKeys.draft(event.payload.draftId), jiraKeys.draftLists];
    default:
      return [];
  }
}

type JiraMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * The one subscription that keeps FAZ 7 queries fresh. Everything is invalidated when events
 * may have been missed (reconnect, gap) or another server process answers. A read that failed
 * for a reason worth another try and is still on screen is read again when a health check
 * succeeds. Only mounted queries are fetched; nothing is ever sent to Jira from here.
 */
export function startJiraSync(monitor: JiraMonitor, client: QueryClient = queryClient): () => void {
  const invalidateAll = () => void client.invalidateQueries({ queryKey: jiraKeys.all });
  const rereadFailed = () =>
    void client.refetchQueries({
      queryKey: jiraKeys.all,
      type: 'active',
      predicate: (query) =>
        query.state.status === 'error' &&
        query.state.fetchStatus === 'idle' &&
        isRetryableRead(query.state.error),
    });

  const stops = [
    monitor.onEvent((event) => {
      if (!event.type.startsWith('jira.')) return;
      for (const queryKey of staleJiraKeysForEvent(event))
        void client.invalidateQueries({ queryKey });
    }),
    monitor.onSyncNeeded(invalidateAll),
    monitor.onBootChanged(invalidateAll),
    useConnection.subscribe((state, previous) => {
      if (state.health === 'ok' && state.lastOkAt !== null && state.lastOkAt !== previous.lastOkAt)
        rereadFailed();
    }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
