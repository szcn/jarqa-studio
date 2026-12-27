import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { queryClient } from '../../api/queries';
import { isRetryableRead, runKeys, runReadRetry } from '../../api/runQueries';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { RUN_PAGE_SIZE, runListApi, runListParams } from './adapter';
import {
  activeFilterCount,
  filterKey,
  parseRunSearch,
  toRunSearch,
  type RunListFilter,
} from './filters';

/**
 * The filter of `/runs`, read from and written to the address. `replace` is for a value that
 * is still being typed (one history entry per search, not per letter); every other change is
 * its own entry, so back and forward step through the filters.
 */
export function useRunListFilter() {
  const search: Record<string, unknown> = useRouterState({
    select: (state) => state.location.search as Record<string, unknown>,
  });
  const key = filterKey(parseRunSearch(search));
  // Keyed by content: the router may hand out a new object for the same address.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filter = useMemo(() => parseRunSearch(search), [key]);
  const navigate = useNavigate();
  const setFilter = useCallback(
    (next: RunListFilter, options: { replace?: boolean } = {}) =>
      void navigate({
        to: '/runs',
        search: toRunSearch(next) as never,
        replace: options.replace ?? false,
      }),
    [navigate],
  );
  return { filter, setFilter };
}

/**
 * Query keys of the list. Both sit below `runKeys.lists`, so `run.created`, `run.state` and
 * `run.case.updated` (`startRunSync`) read the pages and the filter options again.
 */
export const runListKeys = {
  pages: (filter: RunListFilter) => [...runKeys.lists, 'pages', filterKey(filter)] as const,
  facets: [...runKeys.lists, 'facets'] as const,
};

const retry = (failures: number, error: unknown) =>
  failures < runReadRetry.retries && isRetryableRead(error);
const retryDelay = (attempt: number) => runReadRetry.baseMs * 2 ** attempt;

/**
 * The runs that match `filter`, page by page, as the server answers them: it searches, filters,
 * orders and cuts the pages (`cursor`), and it counts the matches (`total`). The filter options
 * are the server's facets. A run that is created or changes state refreshes both without
 * polling.
 */
export function useRunList(filter: RunListFilter) {
  const online = useConnection(isOnline);
  const pages = useInfiniteQuery(
    {
      queryKey: runListKeys.pages(filter),
      queryFn: ({ pageParam, signal }) =>
        runListApi.list(
          runListParams(filter, { cursor: pageParam, limit: RUN_PAGE_SIZE, includeTotal: true }),
          { signal },
        ),
      initialPageParam: null as string | null,
      getNextPageParam: (last) =>
        last.hasMore === true && typeof last.nextCursor === 'string' ? last.nextCursor : undefined,
      enabled: online,
      retry,
      retryDelay,
      staleTime: 0,
      // While another filter is being read the rows of the last one stay (marked as such).
      placeholderData: keepPreviousData,
    },
    queryClient,
  );
  const facets = useQuery(
    {
      queryKey: runListKeys.facets,
      queryFn: ({ signal }) => runListApi.facets({ signal }),
      enabled: online,
      retry,
      retryDelay,
      staleTime: 0,
    },
    queryClient,
  );

  const read = pages.data?.pages;
  const items = useMemo(() => read?.flatMap((page) => page.items) ?? null, [read]);
  const last = read?.at(-1);
  const filtered = activeFilterCount(filter) > 0;

  return {
    /** Null until the first answer. */
    items,
    /** Runs that match the filter, as the server counted them; null when it did not say. */
    total: last?.total ?? null,
    hasMore: pages.hasNextPage,
    loadMore: () => void pages.fetchNextPage(),
    loadingMore: pages.isFetchingNextPage,
    /** The next page could not be read; the rows already shown stay. */
    moreFailed: pages.isFetchNextPageError,
    /** The rows shown belong to the previous filter; the new one is still being read. */
    settling: pages.isPlaceholderData,
    /** Null until read (or when the read failed): the filter still works, without options. */
    facets: facets.data ?? null,
    /** The server knows no run at all (as opposed to: none matches). */
    isEmpty:
      facets.data !== undefined
        ? facets.data.totalRuns === 0
        : !filtered && items !== null && items.length === 0,
    isPending: pages.isPending,
    isError: pages.isError,
    error: pages.error,
    refetch: () => {
      void pages.refetch();
      if (facets.isError) void facets.refetch();
    },
  };
}
