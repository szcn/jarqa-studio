/**
 * K-332 — the query over `mcpConnections.ts` and the one subscription that keeps it fresh.
 *
 * Same rules as `jiraQueries.ts`: the app's one cache, read only while the server is reachable,
 * the query's `signal` cuts a read nobody waits for. `mcp.connection.changed` carries an id only;
 * the list is read again from REST. Writes are not mutations: the secret call must never pass
 * through a cache, and every other write is folded in with `applyMcpConnection`.
 */
import type { ExecutionEvent, McpConnection, McpConnectionListResponse } from '@studio/contracts';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { mcpConnectionsApi } from './mcpConnections';
import { queryClient } from './queries';
import { isRetryableRead } from './runQueries';

export const mcpKeys = {
  all: ['mcp'] as const,
  list: ['mcp', 'connections'] as const,
};

/** `{items, policy}` of `GET /api/mcp-connections`. */
export function useMcpConnections() {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: mcpKeys.list,
      queryFn: ({ signal }) => mcpConnectionsApi.list({ signal }),
      enabled: online,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/** Puts a saved connection into the list at once (the event reads the list again anyway). */
export function applyMcpConnection(saved: McpConnection, client: QueryClient = queryClient): void {
  client.setQueryData<McpConnectionListResponse>(mcpKeys.list, (current) =>
    current === undefined
      ? current
      : {
          ...current,
          items: current.items.some((item) => item.id === saved.id)
            ? current.items.map((item) => (item.id === saved.id ? saved : item))
            : [...current.items, saved],
        },
  );
  void client.invalidateQueries({ queryKey: mcpKeys.list });
}

/** Takes a deleted connection out of the list at once. */
export function dropMcpConnection(id: string, client: QueryClient = queryClient): void {
  client.setQueryData<McpConnectionListResponse>(mcpKeys.list, (current) =>
    current === undefined
      ? current
      : { ...current, items: current.items.filter((item) => item.id !== id) },
  );
  void client.invalidateQueries({ queryKey: mcpKeys.list });
}

/** Reads the list again (after a secret was set or removed: `secretsSet` changed). */
export const refreshMcpConnections = (client: QueryClient = queryClient) =>
  void client.invalidateQueries({ queryKey: mcpKeys.list });

type McpMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/** Whether an event makes the connection list stale. */
export const isMcpEvent = (event: ExecutionEvent): boolean =>
  event.type === 'mcp.connection.changed';

/**
 * The one subscription that keeps the MCP list fresh: `mcp.connection.changed` (a save, a delete,
 * a secret set or removed, by this page, another tab or `scripts/mcp-secret.ts`), a gap in the
 * events, another server process, and a failed read once a health check succeeds again.
 */
export function startMcpSync(monitor: McpMonitor, client: QueryClient = queryClient): () => void {
  const invalidateAll = () => void client.invalidateQueries({ queryKey: mcpKeys.all });
  const stops = [
    monitor.onEvent((event) => {
      if (isMcpEvent(event)) invalidateAll();
    }),
    monitor.onSyncNeeded(invalidateAll),
    monitor.onBootChanged(invalidateAll),
    useConnection.subscribe((state, previous) => {
      if (state.health === 'ok' && state.lastOkAt !== null && state.lastOkAt !== previous.lastOkAt)
        void client.refetchQueries({
          queryKey: mcpKeys.all,
          type: 'active',
          predicate: (query) =>
            query.state.status === 'error' &&
            query.state.fetchStatus === 'idle' &&
            isRetryableRead(query.state.error),
        });
    }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
