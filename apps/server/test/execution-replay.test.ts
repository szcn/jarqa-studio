import { describe, expect, it } from 'vitest';
import { RunControlResponse, TestRunDetailResponse } from '@studio/contracts';
import type { TestCase } from '@studio/contracts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import type { RunCaller } from '../src/execution/engine-api.ts';
import { evaluateCompare, readPath } from '../src/execution/replay.ts';
import { post } from './chat-helpers.ts';
import { button, CASE, LocatorError, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { waitFor } from './helpers.ts';

/** A finished case whose only assertion failed in the agent's own session (session 0). */
async function failedCase(r: Rig, runId: string, caller: RunCaller): Promise<TestCase> {
  await r.tools.beginCase(runId, CASE, caller);
  await r.tools.open(runId, '/login', caller);
  await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
  await r.tools.assertUi(runId, { description: 'Çıkış görünür', spec: VISIBLE }, caller);
  const { testCase } = await r.tools.endCase(runId, {}, caller);
  expect(testCase.result).toBe('failed');
  return testCase;
}

const failing = { status: 'failed', reason: 'görünmüyor' } as const;

async function done(r: Rig, runId: string): Promise<TestRunDetailResponse> {
  await waitFor(() =>
    ['completed', 'failed', 'error', 'cancelled'].includes(r.execution.runs.get(runId).state),
  );
  return r.execution.runs.detail(runId);
}

describe('test.verify', () => {
  it('consistent failure → product defect; the case stays failed and a defect can be reported', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.browser.onAssert = () => failing;
    const target = await failedCase(r, runId, caller);

    const before = r.browser.calls.length;
    const verified = await r.tools.verify(
      runId,
      { caseId: target.id, attempts: 3, allowSideEffects: false },
      caller,
    );
    expect(verified.verification).toMatchObject({
      attempts: 3,
      failures: 3,
      reproducibility: 'consistent',
      classification: 'product_defect',
    });
    expect(verified.testCase).toMatchObject({
      result: 'failed',
      verification: { classification: 'product_defect' },
    });
    expect(verified.step).toMatchObject({
      kind: 'verification',
      tool: 'test.verify',
      caseId: target.id,
      status: 'succeeded',
    });
    // Three fresh sessions replayed the recorded actions without a model, then closed.
    expect(r.browser.sessions).toHaveLength(4);
    expect(r.browser.open).toBe(1);
    expect(r.browser.calls.slice(before)).toEqual(
      Array.from({ length: 3 }, () => ['open /login', 'read state', 'act click', 'assert visible'])
        .flat()
        .filter((c) => c !== 'read state'),
    );
    expect(r.execution.runs.get(runId).state).toBe('running');
    expect(
      r.execution.runs
        .evidence(runId, { stepId: verified.step.id })
        .map((e) => e.type)
        .sort(),
    ).toEqual(['log', 'screenshot']);

    const reported = await r.tools.reportDefect(
      runId,
      target.id,
      {
        title: 'Çıkış yok',
        description: 'Girişten sonra çıkış düğmesi yok',
        preconditions: [],
        steps: ['Giriş yap'],
        expected: 'Çıkış görünür',
        actual: 'Görünmüyor',
      },
      caller,
    );
    expect(reported.testCase.defect).toMatchObject({
      title: 'Çıkış yok',
      reproducibility: 'consistent',
      environment: 'Mağaza (http://shop.test)',
    });
    expect(reported.testCase.defect?.evidenceIds).toHaveLength(1);
    expect((await r.tools.finish(runId, { summary: '' }, caller)).run.result).toBe('failed');
  });

  it('fails 2 of 3 → intermittent, flaky; the case becomes inconclusive and takes no defect', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.browser.onAssert = (_spec, session) => (session === 3 ? {} : failing);
    const target = await failedCase(r, runId, caller);
    const { verification, testCase } = await r.tools.verify(
      runId,
      { caseId: target.id, attempts: 3, allowSideEffects: false },
      caller,
    );
    expect(verification).toMatchObject({
      attempts: 3,
      failures: 2,
      reproducibility: 'intermittent',
      classification: 'flaky',
    });
    expect(testCase).toMatchObject({
      result: 'inconclusive',
      resultReason: expect.stringMatching(/Aralıklı: 2\/3/) as string,
    });
    await expect(
      r.tools.reportDefect(
        runId,
        target.id,
        { title: 't', description: 'd', preconditions: [], steps: [], expected: 'e', actual: 'a' },
        caller,
      ),
    ).rejects.toBeInstanceOf(ExecutionRefusal);
    // An inconclusive case is not verified again.
    await expect(
      r.tools.verify(runId, { caseId: target.id, attempts: 1, allowSideEffects: false }, caller),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  });

  it('not reproduced → inconclusive; the case stays failed, marked unverified', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.browser.onAssert = (_spec, session) => (session === 0 ? failing : {});
    const target = await failedCase(r, runId, caller);
    const { verification, testCase } = await r.tools.verify(
      runId,
      { caseId: target.id, attempts: 2, allowSideEffects: false },
      caller,
    );
    expect(verification).toMatchObject({
      attempts: 2,
      failures: 0,
      reproducibility: 'not_reproduced',
      classification: 'inconclusive',
    });
    expect(testCase).toMatchObject({
      result: 'failed',
      resultReason: expect.stringMatching(/Doğrulanmadı/) as string,
    });
  });

  it('a replay that breaks technically → technical; the case stays failed, marked unverified', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.browser.onAssert = () => failing;
    const target = await failedCase(r, runId, caller);
    r.browser.onAct = () =>
      new LocatorError({
        kind: 'not_found',
        message: 'Giriş düğmesi yok',
        matches: 0,
        candidates: [],
      });
    const { verification, testCase } = await r.tools.verify(
      runId,
      { caseId: target.id, attempts: 3, allowSideEffects: false },
      caller,
    );
    expect(verification).toMatchObject({
      failures: 0,
      reproducibility: 'not_verified',
      classification: 'technical',
      note: expect.stringMatching(/Giriş düğmesi yok/) as string,
    });
    expect(testCase).toMatchObject({
      result: 'failed',
      resultReason: expect.stringMatching(/Doğrulanmadı \(teknik\)/) as string,
    });
    await expect(
      r.tools.reportDefect(
        runId,
        target.id,
        { title: 't', description: 'd', preconditions: [], steps: [], expected: 'e', actual: 'a' },
        caller,
      ),
    ).rejects.toMatchObject({ code: 'invalid_state' });
    expect(r.browser.open).toBe(1);
  });

  it('side effects → not verified unless allowed; a typed password is replayed from memory', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.http.onRequest = () => ({ status: 500 });
    await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'Sipariş',
        spec: { method: 'POST', url: '/api/orders', json: { n: 1 } },
        assertions: [{ type: 'status', expected: 201 }],
      },
      caller,
    );
    const { testCase: order } = await r.tools.endCase(runId, {}, caller);
    expect(order).toMatchObject({ result: 'failed', hasSideEffects: true });

    const sent = r.http.requests.length;
    const refused = await r.tools.verify(
      runId,
      { caseId: order.id, attempts: 3, allowSideEffects: false },
      caller,
    );
    expect(refused.verification).toMatchObject({
      attempts: 0,
      reproducibility: 'not_verified',
      classification: 'inconclusive',
      note: expect.stringMatching(/yan etki/) as string,
    });
    expect(refused.testCase).toMatchObject({
      result: 'failed',
      resultReason: expect.stringMatching(/Doğrulanmadı/) as string,
    });
    expect(r.http.requests).toHaveLength(sent);

    const allowed = await r.tools.verify(
      runId,
      { caseId: order.id, attempts: 2, allowSideEffects: true },
      caller,
    );
    expect(allowed.verification).toMatchObject({
      attempts: 2,
      failures: 2,
      classification: 'product_defect',
    });
    expect(r.http.requests).toHaveLength(sent + 2);

    // A literal typed into a password field is not in the record, but the action as given stays
    // in memory while the run lives: the verification replays with the real value.
    r.browser.onRead = (_t, what, name) => (what === 'state' && name === 'type' ? 'password' : 'x');
    r.browser.onAssert = () => failing;
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.act(
      runId,
      { action: 'fill', target: { locator: { label: 'Parola' } }, value: 'duz-parola' },
      caller,
    );
    await r.tools.assertUi(runId, { description: 'a', spec: VISIBLE }, caller);
    const { testCase: login } = await r.tools.endCase(runId, {}, caller);
    const before = r.browser.sessions.length;
    const masked = await r.tools.verify(
      runId,
      { caseId: login.id, attempts: 3, allowSideEffects: true },
      caller,
    );
    expect(masked.verification).toMatchObject({
      attempts: 3,
      failures: 3,
      classification: 'product_defect',
    });
    const replays = r.browser.sessions.slice(before);
    expect(replays).toHaveLength(3);
    for (const session of replays) expect(session.typed).toEqual(['duz-parola']);
    // The record itself never had the value.
    const stored = JSON.stringify([
      r.execution.runs.steps(runId, { limit: 200 }),
      r.execution.runs.assertions(runId, { limit: 200 }),
      r.execution.runs.detail(runId),
    ]);
    expect(stored).not.toContain('duz-parola');
    expect(stored).toContain('••••••');

    await r.tools.beginCase(runId, CASE, caller);
    const { testCase: open } = await r.tools.endCase(
      runId,
      { outcome: 'skipped', reason: 'x' },
      caller,
    );
    await expect(
      r.tools.verify(runId, { caseId: open.id, attempts: 1, allowSideEffects: false }, caller),
    ).rejects.toMatchObject({ code: 'invalid_state' });
  });
});

describe('comparison paths', () => {
  it('a trailing .length on an array is its item count; nowhere else', () => {
    const body = { items: [{ title: 'a' }, { title: 'b' }], meta: { length: 7 }, name: 'xyz' };
    expect(readPath(body, 'items.length')).toEqual({ found: true, value: 2 });
    expect(readPath(body, '$.items.length')).toEqual({ found: true, value: 2 });
    expect(readPath([1, 2, 3], 'length')).toEqual({ found: true, value: 3 });
    expect(readPath(body, 'meta.length')).toEqual({ found: true, value: 7 });
    expect(readPath(body, 'name.length')).toEqual({ found: false, value: null });
    expect(readPath(body, 'items.length.x')).toEqual({ found: false, value: null });
    const record = {
      description: 'kart sayısı',
      ui: { target: button('Kart'), read: 'count' as const },
      api: { stepId: 's', path: 'items.length' },
      match: 'equals' as const,
    };
    expect(evaluateCompare(record, 2, readPath(body, 'items.length'))).toMatchObject({
      status: 'passed',
      expected: 2,
      actual: 2,
    });
    expect(evaluateCompare(record, 3, readPath(body, 'items.length'))).toMatchObject({
      status: 'failed',
    });
  });
});

describe('rerun', () => {
  /** passed · failed (UI) · failed with a side effect · UI/API comparison (passed). */
  async function sourceRun(r: Rig): Promise<{ runId: string; cases: TestCase[] }> {
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Geçen' }, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);

    r.browser.onAssert = () => failing;
    await r.tools.beginCase(runId, { ...CASE, title: 'Kalan' }, caller);
    // No navigation recorded in this case: the replay starts at the page it began on.
    await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
    await r.tools.assertUi(runId, { description: 'Çıkış görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);

    r.http.onRequest = () => ({ status: 500 });
    await r.tools.beginCase(runId, { ...CASE, title: 'Sipariş', kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'Sipariş',
        spec: { method: 'POST', url: '/api/orders' },
        assertions: [{ type: 'status', expected: 201 }],
      },
      caller,
    );
    await r.tools.endCase(runId, {}, caller);

    r.http.onRequest = () => ({ json: { total: 3 } });
    r.browser.onRead = () => 3;
    await r.tools.beginCase(runId, { ...CASE, title: 'Tutarlılık', kind: 'ui_api' }, caller);
    await r.tools.open(runId, '/cart', caller);
    const cart = await r.tools.request(
      runId,
      { description: 'Sepet', spec: { method: 'GET', url: '/api/cart' }, assertions: [] },
      caller,
    );
    await r.tools.compare(
      runId,
      {
        description: 'Adet aynı',
        ui: { target: button('Adet'), read: 'count' },
        api: { stepId: cart.step.id, path: 'total' },
      },
      caller,
    );
    await r.tools.endCase(runId, {}, caller);

    const finished = await r.tools.finish(runId, { summary: 'kaynak' }, caller);
    expect(finished.cases.map((c) => c.result)).toEqual(['passed', 'failed', 'failed', 'passed']);
    return { runId, cases: finished.cases };
  }

  it('replays only failed cases without a model; side effects stay blocked', async () => {
    const r = await rig();
    const source = await sourceRun(r);
    r.browser.onAssert = () => ({}); // the product was fixed
    const calls = r.browser.calls.length;

    const res = await post(r.app, `/api/test-runs/${source.runId}/rerun`, { scope: 'failed' });
    expect(res.statusCode, res.body).toBe(202);
    const started = RunControlResponse.parse(res.json()).run;
    expect(started).toMatchObject({
      mode: 'replay',
      rerunOf: source.runId,
      agentRunId: null,
      counts: { total: 2, open: 2 },
    });

    const detail = await done(r, started.id);
    expect(TestRunDetailResponse.parse(detail).run).toMatchObject({
      state: 'completed',
      result: 'inconclusive',
      counts: { passed: 1, blocked: 1 },
    });
    expect(detail.cases.map((c) => [c.title, c.result])).toEqual([
      ['Kalan', 'passed'],
      ['Sipariş', 'blocked'],
    ]);
    expect(detail.cases[1]?.resultReason).toMatch(/yan etki/);
    // "Kalan" was recorded on the page "Geçen" had opened: that case is not part of this run,
    // so its actions run first as unrecorded setup, in the same session.
    expect(r.browser.calls.slice(calls)).toEqual([
      'open /',
      'assert visible',
      'act click',
      'assert visible',
    ]);
    expect(r.browser.sessions).toHaveLength(2); // the source run's and one for the whole replay
    const steps = r.execution.runs.steps(started.id, { limit: 20 }).items;
    expect(steps.map((s) => [s.tool, s.status, s.agentId])).toEqual([
      ['browser.act', 'succeeded', null],
      ['browser.assert', 'succeeded', null],
    ]);
    expect(r.browser.open).toBe(0);
    // The source run is untouched.
    expect(r.execution.runs.detail(source.runId).cases.map((c) => c.result)).toEqual([
      'passed',
      'failed',
      'failed',
      'passed',
    ]);
  });

  it('replays everything when allowed, comparisons included, and derives results the same way', async () => {
    const r = await rig();
    const source = await sourceRun(r);
    r.http.onRequest = (spec) =>
      spec.method === 'POST' ? { status: 500 } : { json: { total: 4 } };
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'all',
      allowSideEffects: true,
    });
    const detail = await done(r, started.id);
    expect(detail.cases.map((c) => [c.title, c.result])).toEqual([
      ['Geçen', 'failed'], // the assertion still fails in the fake
      ['Kalan', 'failed'],
      ['Sipariş', 'failed'],
      ['Tutarlılık', 'failed'], // UI says 3, the API now says 4
    ]);
    expect(detail.run.result).toBe('failed');
    const compare = r.execution.runs
      .assertions(started.id, { limit: 50 })
      .items.find((a) => a.type === 'compare.equals');
    expect(compare).toMatchObject({ status: 'failed', expected: 4, actual: 3 });
    expect(r.browser.sessions.filter((s) => !s.closed)).toHaveLength(0);
  });

  it('a case that breaks technically is an error; a single case can be picked', async () => {
    const r = await rig();
    const source = await sourceRun(r);
    r.browser.onAct = () =>
      new LocatorError({ kind: 'not_found', message: 'düğme yok', matches: 0, candidates: [] });
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'all',
      caseIds: [source.cases[1]!.id],
      allowSideEffects: false,
    });
    const detail = await done(r, started.id);
    expect(detail.cases).toHaveLength(1);
    expect(detail.cases[0]).toMatchObject({
      title: 'Kalan',
      result: 'error',
      resultReason: expect.stringMatching(/teknik hata/) as string,
    });
    expect(detail.run).toMatchObject({ state: 'completed', result: 'error' });
  });

  it('refuses what cannot be rerun', async () => {
    const r = await rig();
    const caller = r.caller();
    const live = await r.startRun(caller);
    expect((await post(r.app, `/api/test-runs/${live}/rerun`, {})).statusCode).toBe(409); // still running
    await r.tools.finish(live, { summary: '' }, caller);
    expect((await post(r.app, `/api/test-runs/${live}/rerun`, {})).statusCode).toBe(409); // no cases
    expect((await post(r.app, '/api/test-runs/nope/rerun', {})).statusCode).toBe(404);

    const source = await sourceRun(r);
    expect(
      (await post(r.app, `/api/test-runs/${source.runId}/rerun`, { caseIds: ['x'] })).statusCode,
    ).toBe(400);
    expect(
      (await post(r.app, `/api/test-runs/${source.runId}/rerun`, { scope: 'some' })).statusCode,
    ).toBe(400);

    // Unreachable environment: the replay run fails and its cases are blocked, none passed.
    r.reachable.value = false;
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'failed',
      allowSideEffects: false,
    });
    const detail = await done(r, started.id);
    expect(detail.run).toMatchObject({ state: 'failed', result: null });
    expect(detail.cases.map((c) => c.result)).toEqual(['blocked', 'blocked']);

    // The environment was removed since: nothing to run against.
    r.reachable.value = true;
    r.execution.environments.remove(r.execution.environments.list()[0]!.id);
    expect((await post(r.app, `/api/test-runs/${source.runId}/rerun`, {})).statusCode).toBe(409);
  });

  it('K-322: steps taken outside any case (open, sign in) are repeated first as setup', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    // Exploration before the first case: the agent opens the application and signs in.
    await r.tools.open(runId, '/login', caller);
    await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
    r.browser.onAssert = () => failing;
    await r.tools.beginCase(runId, { ...CASE, title: 'Arama' }, caller);
    await r.tools.act(runId, { action: 'click', target: button('Ara') }, caller);
    await r.tools.assertUi(runId, { description: 'Sonuç görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    // Between the cases: a write request outside any case.
    await r.tools.request(
      runId,
      { description: 'Kayıt', spec: { method: 'POST', url: '/api/items' }, assertions: [] },
      caller,
    );
    await r.tools.beginCase(runId, { ...CASE, title: 'Liste' }, caller);
    await r.tools.act(runId, { action: 'click', target: button('Liste') }, caller);
    await r.tools.assertUi(runId, { description: 'Liste görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    await r.tools.finish(runId, { summary: 'kaynak' }, caller);

    r.browser.onAssert = () => ({});
    const calls = r.browser.calls.length;
    const started = await r.execution.runs.rerun(runId, { scope: 'all', allowSideEffects: false });
    const detail = await done(r, started.id);
    expect(detail.cases.map((c) => [c.title, c.result])).toEqual([
      ['Arama', 'passed'],
      ['Liste', 'blocked'],
    ]);
    expect(detail.cases[1]?.resultReason).toMatch(/test dışında yaptığı adımlar.*yan etki/s);
    // The sign-in ran unrecorded before the first case, in the same session.
    expect(r.browser.calls.slice(calls)).toEqual([
      'open /login',
      'act click',
      'act click',
      'assert visible',
    ]);
    expect(r.execution.runs.steps(started.id, { limit: 20 }).items.map((s) => s.tool)).toEqual([
      'browser.act',
      'browser.assert',
    ]);

    // Allowed: the out-of-case request is repeated too, between the two cases.
    const all = await r.execution.runs.rerun(runId, { scope: 'all', allowSideEffects: true });
    expect((await done(r, all.id)).cases.map((c) => c.result)).toEqual(['passed', 'passed']);
  });

  it('a replay run can be stopped', async () => {
    const r = await rig();
    const source = await sourceRun(r);
    r.browser.hold = { promise: new Promise<void>(() => {}), open: () => {} };
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'failed',
      allowSideEffects: false,
    });
    await waitFor(
      () =>
        r.browser.calls.at(-1) === 'act click' &&
        r.execution.runs.get(started.id).state === 'running',
    );
    const stopped = await r.execution.runs.stop(started.id);
    expect(stopped).toMatchObject({ state: 'cancelled', counts: { cancelled: 2 } });
    expect(r.browser.open).toBe(0);
  });
});
