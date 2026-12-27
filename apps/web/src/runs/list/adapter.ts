/*
 * The one place `/runs` talks to the server: `GET /api/test-runs` (`TestRunListQuery` →
 * `TestRunListResponse`) and `GET /api/test-runs/facets` (`TestRunFacets`). Searching,
 * filtering, ordering and paging are the server's; nothing is filtered, counted or paged here.
 * What this file does is translate: the page's filter (whole days of the viewer's calendar,
 * lists of values) into the query string the endpoint takes.
 */
import {
  TEST_RUN_LIST_MAX,
  TestRunFacets,
  TestRunListQuery,
  TestRunListResponse,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions, type ReadOptions } from '../../api/client';
import { queryString } from '../../api/request';
import { dayEnd, dayStart, type RunListFilter } from './filters';

/** Rows per page. The server allows up to `TEST_RUN_LIST_MAX`. */
export const RUN_PAGE_SIZE = 20;

export interface RunListPageRequest {
  /** Opaque: the `nextCursor` of the previous page, or null for the first page. */
  cursor: string | null;
  limit?: number;
  /** Ask for the number of runs that match the filter (`total`). */
  includeTotal?: boolean;
}

/** The endpoint's query parameters, as they go on the wire. */
export type RunListParams = Record<string, string>;

const instant = (ms: number | null) => (ms === null ? undefined : new Date(ms).toISOString());

/**
 * Filter + page → query parameters. A day range of the viewer's calendar becomes the half-open
 * UTC range the endpoint takes: `from` is local midnight at the start of the first day, `to`
 * local midnight at the END of the last day (so the last day is included). The result is
 * checked against the contract's own query schema: what leaves here is a query the server
 * accepts.
 */
export function runListParams(filter: RunListFilter, page: RunListPageRequest): RunListParams {
  const q = filter.q.trim();
  const given: Record<string, string | undefined> = {
    q: q === '' ? undefined : q,
    from: filter.from === null ? undefined : instant(dayStart(filter.from)),
    to: filter.to === null ? undefined : instant(dayEnd(filter.to)),
    phase: filter.phase ?? undefined,
    state: filter.state.length > 0 ? filter.state.join(',') : undefined,
    result: filter.result.length > 0 ? filter.result.join(',') : undefined,
    environmentId: filter.environmentId ?? undefined,
    agentId: filter.agentId ?? undefined,
    skill: filter.skill ?? undefined,
    jira: filter.jira ?? undefined,
    cursor: page.cursor ?? undefined,
    limit: String(Math.min(page.limit ?? RUN_PAGE_SIZE, TEST_RUN_LIST_MAX)),
    includeTotal: page.includeTotal ? '1' : undefined,
  };
  const params: RunListParams = {};
  for (const [key, value] of Object.entries(given)) if (value !== undefined) params[key] = value;
  TestRunListQuery.parse(params);
  return params;
}

export type RunListApi = ReturnType<typeof createRunListApi>;

export function createRunListApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  const base = '/api/test-runs';
  return {
    /** One page, newest first, exactly as the server filtered and cut it. */
    list: (params: RunListParams, read: ReadOptions = {}) =>
      request(TestRunListResponse, `${base}${queryString(params)}`, read),

    /** Environments, agents and skills that occur in recorded runs, each with its run count. */
    facets: (read: ReadOptions = {}) => request(TestRunFacets, `${base}/facets`, read),
  };
}

export const runListApi = createRunListApi();
