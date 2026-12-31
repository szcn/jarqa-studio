/**
 * The query over `appBuilds.ts` and the subscription that keeps it fresh; the same rules as
 * `mcpQueries.ts`. The token never passes through this cache: a write is folded in as its status.
 */
import type { AppBuildsOverview, BitriseTokenStatus } from '@studio/contracts';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { appBuildsApi } from './appBuilds';
import { queryClient } from './queries';
import { isRetryableRead } from './runQueries';

export const appBuildKeys = {
  all: ['app-builds'] as const,
  overview: ['app-builds', 'overview'] as const,
};

/** `GET /api/app-builds`. */
export function useAppBuilds() {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: appBuildKeys.overview,
      queryFn: ({ signal }) => appBuildsApi.overview({ signal }),
      enabled: online,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/** Reads the overview again (a token write failed, so what is stored now is not known). */
export const refreshAppBuilds = (client: QueryClient = queryClient) =>
  void client.invalidateQueries({ queryKey: appBuildKeys.overview });

/** Shows what a token write answered at once, and reads the overview again. */
export function applyTokenStatus(
  { tokenStored }: BitriseTokenStatus,
  client: QueryClient = queryClient,
): void {
  client.setQueryData<AppBuildsOverview>(appBuildKeys.overview, (current) =>
    current === undefined ? current : { ...current, tokenStored },
  );
  refreshAppBuilds(client);
}

type AppBuildMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * Keeps the overview fresh: `app.build.changed`, a gap in the events, another server process, and
 * a failed read once a health check succeeds again. The same event makes the chat card's agent
 * run (`staleKeysForEvent`) and the run screen (`staleRunKeysForEvent`) stale in their own syncs.
 */
export function startAppBuildSync(
  monitor: AppBuildMonitor,
  client: QueryClient = queryClient,
): () => void {
  const invalidateAll = () => void client.invalidateQueries({ queryKey: appBuildKeys.all });
  const stops = [
    monitor.onEvent((event) => {
      if (event.type === 'app.build.changed') invalidateAll();
    }),
    monitor.onSyncNeeded(invalidateAll),
    monitor.onBootChanged(invalidateAll),
    useConnection.subscribe((state, previous) => {
      if (state.health === 'ok' && state.lastOkAt !== null && state.lastOkAt !== previous.lastOkAt)
        void client.refetchQueries({
          queryKey: appBuildKeys.all,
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
