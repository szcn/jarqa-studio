import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import { rerunPlan, runComparison, runSnapshot } from '../test/rerun';
import { runAt, testRun } from '../test/runs';
import { ApiClientError } from './client';
import {
  createRerunApi,
  createRerunKeys,
  findLiveRerun,
  readComparison,
  rerunApi,
  rerunBody,
  rerunPlanQuery,
} from './rerun';

const apiWith = withFetch(createRerunApi);

afterEach(() => vi.restoreAllMocks());

describe('rerun api', () => {
  it('asks for the plan with the same selection a start would send', async () => {
    const plan = rerunPlan();
    const { api, fetch } = apiWith(() => json(plan));
    await expect(api.plan('run 1', { scope: 'all', allowSideEffects: false })).resolves.toEqual(
      plan,
    );
    await api.plan('r1', { scope: 'failed', caseIds: ['c1', 'c2'], allowSideEffects: true });
    expect(call(fetch, 0)).toMatchObject({
      url: '/api/test-runs/run%201/rerun-plan?scope=all&allowSideEffects=0',
      method: 'GET',
    });
    expect(call(fetch, 1).url).toBe(
      '/api/test-runs/r1/rerun-plan?scope=failed&caseIds=c1%2Cc2&allowSideEffects=1',
    );
  });

  it('leaves an empty test list out of the query and the body', () => {
    const selection = { scope: 'all', caseIds: [], allowSideEffects: false } as const;
    expect(rerunPlanQuery(selection).caseIds).toBeUndefined();
    expect(rerunBody(selection)).toEqual({ scope: 'all', allowSideEffects: false });
  });

  it('starts a rerun and answers with the new run and the plan that was applied', async () => {
    const answer = { run: testRun('r2', { mode: 'replay', rerunOf: 'r1' }), rerun: rerunPlan() };
    const { api, fetch } = apiWith(() => json(answer, 202));
    await expect(
      api.start('r1', { scope: 'failed', caseIds: ['c2'], allowSideEffects: true }),
    ).resolves.toEqual(answer);
    expect(call(fetch)).toEqual({
      url: '/api/test-runs/r1/rerun',
      method: 'POST',
      body: { scope: 'failed', caseIds: ['c2'], allowSideEffects: true },
    });
  });

  it('accepts a rerun answer without the plan (older server)', async () => {
    const answer = { run: testRun('r2', { mode: 'replay', rerunOf: 'r1' }) };
    const { api } = apiWith(() => json(answer, 202));
    await expect(api.start('r1', { scope: 'all', allowSideEffects: false })).resolves.toEqual(
      answer,
    );
  });

  it('reads a comparison (base before, target after) and a snapshot', async () => {
    const comparison = runComparison();
    const compare = apiWith(() => json(comparison));
    await expect(compare.api.compare('a 1', 'b/2')).resolves.toEqual(comparison);
    expect(call(compare.fetch).url).toBe('/api/test-runs/a%201/compare/b%2F2');

    const snapshot = runSnapshot('r1');
    const read = apiWith(() => json(snapshot));
    await expect(read.api.snapshot('r1')).resolves.toEqual(snapshot);
    expect(call(read.fetch).url).toBe('/api/test-runs/r1/snapshot');
  });

  it('refuses an answer that is not the contract and passes the server refusal on', async () => {
    const bad = apiWith(() => json({ ...rerunPlan(), mode: 'model' }));
    await expect(
      bad.api.plan('r1', { scope: 'all', allowSideEffects: false }),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
    const same = apiWith(() => apiError(400, 'validation_failed'));
    await expect(same.api.compare('r1', 'r1')).rejects.toMatchObject({ status: 400 });
  });
});

describe('readComparison', () => {
  it('keeps the order when the first run is the older one', async () => {
    const comparison = runComparison();
    const compare = vi.spyOn(rerunApi, 'compare').mockResolvedValue(comparison);
    await expect(readComparison('run-1', 'run-2')).resolves.toBe(comparison);
    expect(compare).toHaveBeenCalledTimes(1);
  });

  it('asks again the other way round when the address names the newer run first', async () => {
    const backwards = runComparison({
      base: { runId: 'run-2', createdAt: runAt(600) },
      target: { runId: 'run-1', createdAt: runAt(0) },
    });
    const forwards = runComparison();
    const compare = vi
      .spyOn(rerunApi, 'compare')
      .mockImplementation(async (base) => (base === 'run-2' ? backwards : forwards));
    await expect(readComparison('run-2', 'run-1')).resolves.toBe(forwards);
    expect(compare.mock.calls.map(([base, target]) => [base, target])).toEqual([
      ['run-2', 'run-1'],
      ['run-1', 'run-2'],
    ]);
  });
});

describe('#160 rerun idempotency (K-133)', () => {
  it('keeps the key only for a request whose answer was lost', () => {
    let n = 0;
    const keys = createRerunKeys(() => `key-${++n}-abcdef`);
    const body = { scope: 'all', allowSideEffects: false };
    const first = keys.keyFor('run-1', body);
    expect(keys.keyFor('run-1', body)).toBe(first);
    keys.settle(new ApiClientError('network', 'fetch failed'));
    expect(keys.keyFor('run-1', body)).toBe(first);
    // Another selection or another run is another request.
    expect(keys.keyFor('run-1', { ...body, scope: 'failed' })).not.toBe(first);
    const answered = keys.keyFor('run-2', body);
    keys.settle();
    expect(keys.keyFor('run-2', body)).not.toBe(answered);
    const refused = keys.keyFor('run-2', body);
    keys.settle(new ApiClientError('api', 'çakışma', { status: 409, code: 'conflict' }));
    expect(keys.keyFor('run-2', body)).not.toBe(refused);
  });

  it('sends the key with the start, and finds the live rerun of a source', async () => {
    const { api, fetch } = apiWith(() => json({ run: testRun('run-9') }));
    await api.start('run-1', { scope: 'all', allowSideEffects: false }, 'abcdefgh-1');
    expect(call(fetch).body).toMatchObject({
      clientRequestId: 'abcdefgh-1',
    });
    expect(rerunBody({ scope: 'all', allowSideEffects: false })).not.toHaveProperty(
      'clientRequestId',
    );
    const list = vi.fn().mockResolvedValue({ items: [testRun('run-7')] });
    await expect(findLiveRerun('run-1', { list })).resolves.toBe('run-7');
    expect(list).toHaveBeenCalledWith({ rerunOf: 'run-1', phase: 'live', limit: '1' });
    await expect(
      findLiveRerun('run-1', { list: vi.fn().mockResolvedValue({ items: [] }) }),
    ).resolves.toBeNull();
    await expect(
      findLiveRerun('run-1', { list: vi.fn().mockRejectedValue(new Error('x')) }),
    ).resolves.toBeNull();
  });
});
