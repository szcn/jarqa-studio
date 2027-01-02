/**
 * The query over `sources.ts`; the same rules as `appBuildsQueries.ts`. A token never passes
 * through this cache: a write is folded in as its status.
 */
import type { DesignTokenStatus, SourcesOverview } from '@studio/contracts';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { queryClient } from './queries';
import { sourcesApi } from './sources';

export const sourceKeys = {
  overview: ['sources', 'overview'] as const,
};

/** `GET /api/sources`: both cards read the one answer. */
export function useSources() {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: sourceKeys.overview,
      queryFn: ({ signal }) => sourcesApi.overview({ signal }),
      enabled: online,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/** Reads the overview again (a token write failed, so what is stored now is not known). */
export const refreshSources = (client: QueryClient = queryClient) =>
  void client.invalidateQueries({ queryKey: sourceKeys.overview });

/** Shows what a token write answered at once, and reads the overview again. */
export function applyDesignTokenStatus(
  status: DesignTokenStatus,
  client: QueryClient = queryClient,
): void {
  client.setQueryData<SourcesOverview>(sourceKeys.overview, (current) =>
    current === undefined
      ? current
      : {
          ...current,
          providers: current.providers.map((item) =>
            item.provider === status.provider ? status : item,
          ),
        },
  );
  refreshSources(client);
}
