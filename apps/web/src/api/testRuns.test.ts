import { describe, expect, it } from 'vitest';
import { apiError, call, hangingFetch, json, withFetch } from '../test/fetch';
import {
  assertion,
  evidence,
  frameResponse,
  liveFrame,
  runAt,
  runInstruction,
  runStep,
  testCase,
  testRun,
  testRunDetail,
} from '../test/runs';
import { createTestRunsApi } from './testRuns';

const apiWith = withFetch(createTestRunsApi);

describe('test runs api: reads', () => {
  it('lists runs, of every conversation or of one', async () => {
    const items = [testRun('r2'), testRun('r1')];
    const { api, fetch } = apiWith(() => json({ items }));
    await expect(api.list()).resolves.toEqual({ items });
    await api.list({ conversationId: 'c 1', limit: 20 });
    expect(call(fetch, 0)).toMatchObject({ url: '/api/test-runs', method: 'GET' });
    expect(call(fetch, 1).url).toBe('/api/test-runs?conversationId=c+1&limit=20');
  });

  it('reads a run with its tests, open question and frame metadata', async () => {
    const detail = testRunDetail({ questionId: 'q1', frame: liveFrame(2) });
    const { api, fetch } = apiWith(() => json(detail));
    await expect(api.get('run 1')).resolves.toEqual(detail);
    expect(call(fetch).url).toBe('/api/test-runs/run%201');
  });

  it('pages steps by index and assertions by id, with their filters', async () => {
    const steps = apiWith(() => json({ items: [runStep()], hasMore: true }));
    await expect(steps.api.steps('r1', { caseId: 'c1', after: 0, limit: 50 })).resolves.toEqual({
      items: [runStep()],
      hasMore: true,
    });
    expect(call(steps.fetch).url).toBe('/api/test-runs/r1/steps?caseId=c1&after=0&limit=50');

    const assertions = apiWith(() => json({ items: [assertion()], hasMore: false }));
    await expect(
      assertions.api.assertions('r1', { caseId: 'c1', status: 'failed', after: 'as-9', limit: 10 }),
    ).resolves.toEqual({ items: [assertion()], hasMore: false });
    expect(call(assertions.fetch).url).toBe(
      '/api/test-runs/r1/assertions?caseId=c1&status=failed&after=as-9&limit=10',
    );
    await assertions.api.assertions('r1');
    expect(call(assertions.fetch, 1).url).toBe('/api/test-runs/r1/assertions');
  });

  it('lists the evidence of a run, a test, a step or a type', async () => {
    const items = [evidence('e1', 'http_exchange')];
    const { api, fetch } = apiWith(() => json({ items }));
    await expect(api.evidence('r1', { stepId: 's1', type: 'http_exchange' })).resolves.toEqual({
      items,
    });
    expect(call(fetch).url).toBe('/api/test-runs/r1/evidence?stepId=s1&type=http_exchange');
  });

  it('rejects an answer that does not match the contract', async () => {
    const { api } = apiWith(() => json({ items: [{ ...testRun(), state: 'bitti' }] }));
    await expect(api.list()).rejects.toMatchObject({ kind: 'invalid_response' });
    const paged = apiWith(() => json({ items: [runStep()] }));
    await expect(paged.api.steps('r1')).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});

describe('test runs api: controls', () => {
  it('pauses, resumes and stops with a POST without a body and answers the run', async () => {
    for (const action of ['pause', 'resume', 'stop'] as const) {
      const run = testRun('r1', { pausePending: action === 'pause' });
      const { api, fetch } = apiWith(() => json({ run }));
      await expect(api[action]('r1')).resolves.toEqual({ run });
      expect(call(fetch)).toEqual({
        url: `/api/test-runs/r1/${action}`,
        method: 'POST',
        body: undefined,
      });
    }
  });

  it('surfaces a control the run state refuses, with the server reason', async () => {
    const { api } = apiWith(() => apiError(409, 'conflict'));
    await expect(api.pause('r1')).rejects.toMatchObject({ status: 409, code: 'conflict' });
  });

  it('retracts the failure of a test with a reason, and surfaces a refusal', async () => {
    const run = testRun('r1');
    const retracted = testCase('case 2', {
      state: 'finished',
      result: 'inconclusive',
      resultReason: 'Geri çekildi: test yanlış kurulmuştu',
    });
    const { api, fetch } = apiWith(() => json({ run, case: retracted }));
    await expect(
      api.retract('r1', 'case 2', 'Test yanlış kurulmuştu; ürün doğru.'),
    ).resolves.toEqual({ run, case: retracted });
    expect(call(fetch)).toEqual({
      url: '/api/test-runs/r1/cases/case%202/retract',
      method: 'POST',
      body: { reason: 'Test yanlış kurulmuştu; ürün doğru.' },
    });

    const refused = apiWith(() => apiError(409, 'conflict'));
    await expect(refused.api.retract('r1', 'case-2', 'x'.repeat(20))).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
  });

  it('starts a rerun of everything, of the failed tests or of chosen tests', async () => {
    const run = testRun('r2', { mode: 'replay', rerunOf: 'r1', agentRunId: null });
    const { api, fetch } = apiWith(() => json({ run }, 202));
    await expect(api.rerun('r1')).resolves.toEqual({ run });
    await api.rerun('r1', { scope: 'failed' });
    await api.rerun('r1', { caseIds: ['case-2'], allowSideEffects: true });
    expect(call(fetch, 0)).toEqual({ url: '/api/test-runs/r1/rerun', method: 'POST', body: {} });
    expect(call(fetch, 1).body).toEqual({ scope: 'failed' });
    expect(call(fetch, 2).body).toEqual({ caseIds: ['case-2'], allowSideEffects: true });
  });

  it('reads the instructions and sends one', async () => {
    const list = apiWith(() => json({ items: [runInstruction()] }));
    await expect(list.api.instructions('r1')).resolves.toEqual({ items: [runInstruction()] });
    expect(call(list.fetch)).toMatchObject({
      url: '/api/test-runs/r1/instructions',
      method: 'GET',
    });

    const created = runInstruction('i2', { text: 'Bu testi atla.' });
    const send = apiWith(() => json(created, 201));
    await expect(send.api.instruct('r1', 'Bu testi atla.')).resolves.toEqual(created);
    expect(call(send.fetch)).toEqual({
      url: '/api/test-runs/r1/instructions',
      method: 'POST',
      body: { text: 'Bu testi atla.' },
    });
    const ended = apiWith(() => apiError(409, 'conflict'));
    await expect(ended.api.instruct('r1', 'x')).rejects.toMatchObject({ status: 409 });
  });

  it('does not cut a control off at the short read deadline, but does give up', async () => {
    const fetch = hangingFetch();
    const api = createTestRunsApi({
      fetch: fetch as typeof globalThis.fetch,
      timeoutMs: 5,
      controlTimeoutMs: 40,
    });
    const started = Date.now();
    await expect(api.stop('r1')).rejects.toMatchObject({ kind: 'timeout' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  });
});

describe('test runs api: live frame', () => {
  it('reads the frame as a blob with what its headers say', async () => {
    const { api, fetch } = apiWith(() => frameResponse(7, { capturedAt: runAt(7) }));
    const frame = await api.frame('run 1');
    expect(frame).toMatchObject({ sequence: 7, capturedAt: runAt(7), sensitive: false });
    expect(frame!.blob.size).toBeGreaterThan(0);
    expect(frame!.blob.type).toBe('image/jpeg');
    expect(call(fetch).url).toBe('/api/test-runs/run%201/frame');
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get('accept')).toBe('image/jpeg');
    expect(headers.get('content-type')).toBeNull();
  });

  it('marks a frame of a session that used a secret', async () => {
    const { api } = apiWith(() => frameResponse(1, { sensitive: true }));
    await expect(api.frame('r1')).resolves.toMatchObject({ sensitive: true });
  });

  it('answers null when the run has no frame, and throws every other failure', async () => {
    const none = apiWith(() => apiError(404, 'not_found'));
    await expect(none.api.frame('r1')).resolves.toBeNull();
    const bare = apiWith(() => new Response('', { status: 404 }));
    await expect(bare.api.frame('r1')).resolves.toBeNull();
    const down = apiWith(() => new Response('bad gateway', { status: 502 }));
    await expect(down.api.frame('r1')).rejects.toMatchObject({ kind: 'http', status: 502 });
    const refused = apiWith(() => apiError(403, 'forbidden'));
    await expect(refused.api.frame('r1')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('rejects a frame without usable headers instead of guessing its time', async () => {
    const noHeaders = apiWith(
      () => new Response('kare', { status: 200, headers: { 'content-type': 'image/jpeg' } }),
    );
    await expect(noHeaders.api.frame('r1')).rejects.toMatchObject({ kind: 'invalid_response' });
    const badTime = apiWith(() => frameResponse(1, { capturedAt: 'dün' }));
    await expect(badTime.api.frame('r1')).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});
