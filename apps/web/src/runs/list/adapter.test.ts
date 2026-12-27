import { TestRunListQuery } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../../api/client';
import { apiError, call, json, withFetch } from '../../test/fetch';
import { runFacets, runListPage } from '../../test/reports';
import { finishedRun } from '../../test/runs';
import { createRunListApi, RUN_PAGE_SIZE, runListParams } from './adapter';
import { EMPTY_FILTER, type RunListFilter } from './filters';

const f = (over: Partial<RunListFilter>): RunListFilter => ({ ...EMPTY_FILTER, ...over });
const first = { cursor: null };
const setup = withFetch(createRunListApi);
const queryOf = (url: string | undefined) =>
  Object.fromEntries(new URL(url!, 'http://x').searchParams);

describe('runListParams', () => {
  it('asks for one page and nothing else when there is no filter', () => {
    expect(runListParams(EMPTY_FILTER, first)).toEqual({ limit: String(RUN_PAGE_SIZE) });
    expect(runListParams(EMPTY_FILTER, { cursor: 'abc', limit: 50, includeTotal: true })).toEqual({
      cursor: 'abc',
      limit: '50',
      includeTotal: '1',
    });
  });

  it('sends every filter under the endpoint’s own parameter names', () => {
    const params = runListParams(
      f({
        q: '  İLAN  ',
        environmentId: 'env-1',
        phase: 'ended',
        state: ['completed', 'cancelled'],
        result: ['failed', 'none'],
        agentId: 'api-ajani',
        skill: 'api-sozlesme',
        jira: 'DEMO-1',
      }),
      first,
    );
    expect(params).toEqual({
      q: 'İLAN',
      environmentId: 'env-1',
      phase: 'ended',
      state: 'completed,cancelled',
      result: 'failed,none',
      agentId: 'api-ajani',
      skill: 'api-sozlesme',
      jira: 'DEMO-1',
      limit: String(RUN_PAGE_SIZE),
    });
    // What leaves is a query the contract's own schema accepts, lists included.
    expect(TestRunListQuery.parse(params)).toMatchObject({
      state: ['completed', 'cancelled'],
      result: ['failed', 'none'],
    });
  });

  it('turns whole days of the viewer’s calendar into a half-open range of UTC instants', () => {
    const params = runListParams(f({ from: '2026-12-01', to: '2026-12-19' }), first);
    // Local midnight at the start of the first day …
    expect(params.from).toBe(new Date(2026, 11, 1).toISOString());
    // … up to, but not including, local midnight after the last day: the last day is in.
    expect(params.to).toBe(new Date(2026, 11, 20).toISOString());
    expect(params.from).toMatch(/Z$/);
    expect(runListParams(f({ to: '2026-12-31' }), first)).toMatchObject({
      to: new Date(2027, 0, 1).toISOString(),
    });
    expect(runListParams(f({ from: '2026-12-19' }), first).to).toBeUndefined();
  });

  it('never sends a Jira key: runs carry none before FAZ 7', () => {
    expect(Object.keys(runListParams(f({ q: 'QA-1' }), first))).not.toContain('jira');
  });

  it('caps the page size at what the server allows', () => {
    expect(runListParams(EMPTY_FILTER, { cursor: null, limit: 5000 }).limit).toBe('200');
  });
});

describe('runListApi', () => {
  it('reads a page with the query as given and answers what the server answered', async () => {
    const page = runListPage([finishedRun('run-1')], {
      nextCursor: 'c-2',
      hasMore: true,
      total: 7,
    });
    const { api, fetch } = setup(() => json(page));
    const answer = await api.list(
      runListParams(f({ state: ['completed', 'cancelled'], q: 'giriş' }), {
        cursor: 'c-1',
        includeTotal: true,
      }),
    );
    expect(answer).toEqual(page);
    expect(call(fetch).url).toMatch(/^\/api\/test-runs\?/);
    expect(queryOf(call(fetch).url)).toEqual({
      q: 'giriş',
      state: 'completed,cancelled',
      cursor: 'c-1',
      limit: String(RUN_PAGE_SIZE),
      includeTotal: '1',
    });
  });

  it('reads the filter options with their run counts', async () => {
    const { api, fetch } = setup(() => json(runFacets()));
    expect(await api.facets()).toEqual(runFacets());
    expect(call(fetch).url).toBe('/api/test-runs/facets');
  });

  it('reports an answer that is not the contract’s, and a refused cursor, as failures', async () => {
    const broken = setup(() => json({ items: [{ id: 'run-1' }] }));
    await expect(broken.api.list({ limit: '20' })).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    const refused = setup(() => apiError(400, 'validation_failed'));
    await expect(refused.api.list({ cursor: 'bozuk', limit: '20' })).rejects.toBeInstanceOf(
      ApiClientError,
    );
  });
});
