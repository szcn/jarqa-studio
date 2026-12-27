import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProviderStatus, ProvidersResponse } from '@studio/contracts';
import { createElement, useCallback, type ReactNode } from 'react';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { api } from './client';
import { deploymentApi } from './deployment';
import { providersApi } from './providers';

/** The app's one query cache. Exported for `definitionQueries.ts`, which reads it without a provider. */
export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

/**
 * Query cache for the pages that read server facts. It lives here, not in the app root, so the
 * query library loads with those pages instead of with the shell.
 */
export function ServerFactsProvider({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

/**
 * Server facts for the Connections and Settings pages.
 *
 * Health is not fetched here: the connection monitor is the only poller of `/api/health`, and
 * its latest answer (version, uptime, boot id) lives in the connection store. Readiness and
 * install metadata are read only while the server is reachable and are keyed by `bootId`, so
 * a restarted server is read again automatically.
 */
export function useServerFacts() {
  const online = useConnection(isOnline);
  const bootId = useConnection((state) => state.bootId);
  const version = useConnection((state) => state.serverVersion);
  const uptimeMs = useConnection((state) => state.serverUptimeMs);
  const options = { enabled: online, retry: false, staleTime: 0 } as const;

  const ready = useQuery({
    queryKey: ['ready', bootId],
    queryFn: api.ready,
    refetchInterval: 15_000,
    ...options,
  });
  const meta = useQuery({ queryKey: ['meta', bootId], queryFn: api.meta, ...options });

  return {
    online,
    /** From the monitor's latest successful health check; null until there has been one. */
    health: online && version !== null ? { version, uptimeMs } : null,
    ready,
    meta,
  };
}

/**
 * Model providers as the server last detected them (`GET /api/providers`). Nothing here is
 * invented on the client: the model list, the default model and every state come from that
 * answer. Read only while the server is reachable and keyed by `bootId`, like the facts above.
 *
 * `apply` folds the status returned by a check, test or credential write back into the cache.
 * API keys never pass through this cache.
 */
export function useProviders() {
  const online = useConnection(isOnline);
  const bootId = useConnection((state) => state.bootId);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['providers', bootId],
    queryFn: providersApi.list,
    enabled: online,
    retry: false,
    staleTime: 0,
  });
  const { refetch } = query;

  const apply = useCallback(
    async (status: ProviderStatus): Promise<void> => {
      const current = client.getQueryData<ProvidersResponse>(['providers', bootId]);
      if (current === undefined) {
        await refetch();
        return;
      }
      client.setQueryData<ProvidersResponse>(['providers', bootId], {
        ...current,
        providers: current.providers.map((entry) => (entry.kind === status.kind ? status : entry)),
      });
    },
    [client, bootId, refetch],
  );

  return { online, query, apply };
}

/**
 * Keeps the provider list fresh: the server announces provider changes (`runtime.*`), and a
 * failed reply often is one, too. One subscription for the whole app, not one per composer: a
 * reply can fail in the moment between the new-conversation screen and the conversation, when
 * no composer is mounted to hear it, and the notice above the composer must still be true.
 */
/**
 * FAZ 10 (K-342): the deployment facts (`GET /api/me`) — mode, signed-in person, whether a
 * personal Claude token is required and present, and which local-only capabilities exist. Read
 * only while the server is reachable and keyed by `bootId`, like the facts above, so a restarted
 * server (which may have been started with a different deployment mode) is read again.
 *
 * In the `local` deployment this still answers (mode `local`, nothing required); in a pod a
 * request with no identity answers 401 — the query error carries that, and the UI shows the
 * "sign in" page for it. `reload` re-reads after the account is saved or removed.
 */
export function useDeployment() {
  const online = useConnection(isOnline);
  const bootId = useConnection((state) => state.bootId);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['deployment', bootId],
    queryFn: deploymentApi.me,
    enabled: online,
    retry: false,
    staleTime: 0,
  });
  const reload = useCallback(
    () => client.invalidateQueries({ queryKey: ['deployment'] }),
    [client],
  );
  return { online, query, reload };
}

export function startProviderSync(
  monitor: Pick<ConnectionMonitor, 'onEvent'>,
  client: QueryClient = queryClient,
): () => void {
  const filter = { queryKey: ['providers'] };
  return monitor.onEvent((event) => {
    if (event.type.startsWith('runtime.') || event.type === 'message.failed') {
      // An answer that is already on its way was written before this event and must not land
      // after it. Marking the list stale is not enough for that: a read that has no data yet
      // (the first one after page load) is not restarted by an invalidation, its old answer
      // arrives and clears the mark, and the notice then shows the state before the event for
      // as long as nothing else asks. So the read in flight is dropped first, then asked again.
      void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
    }
  });
}
