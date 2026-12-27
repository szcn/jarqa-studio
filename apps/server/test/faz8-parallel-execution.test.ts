/**
 * FAZ 8 package G (K-258, K-259): a run per graph task, the data-scope lock, the parallel
 * ceilings, isolation, cascading cancellation and the review's controlled re-verification.
 * Fake browser and HTTP engines (`execution-fakes.ts`); the engine, store and routes are real.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REVIEW_MAX_REVERIFY_CASES,
  REVIEW_MAX_ROUNDS,
  TestRun,
  dataScopeKey,
} from '@studio/contracts';
import type { RunDataScope, TestCase } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { buildRunTools } from '../src/agents/run-tools.ts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { DEFAULT_EXECUTION_CONFIG } from '../src/config.ts';
import { DataScopeLocks, graphTaskHolder } from '../src/execution/data-scope.ts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import type { RunCaller, RunGraphBinding } from '../src/execution/engine-api.ts';
import { BASE_URL, button, CASE, gate, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { waitFor } from './helpers.ts';

async function refusal(promise: Promise<unknown>): Promise<ExecutionRefusal> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ExecutionRefusal) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

function conversation(app: FastifyInstance): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'Konuşma', 'auto', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

const settled = (r: Rig, runId: string): Promise<void> =>
  waitFor(() =>
    ['completed', 'failed', 'error', 'cancelled'].includes(r.execution.runs.get(runId).state),
  );

/** A rig whose parallel ceilings are given explicitly (independent of the measured defaults). */
function parallelRig(limits: {
  maxTestRuns?: number;
  maxConcurrentExecutors?: number;
  maxLiveRunsPerConversation?: number;
}) {
  return rig({
    config: {
      execution: {
        ...DEFAULT_EXECUTION_CONFIG,
        maxTestRuns: limits.maxTestRuns ?? 4,
        maxConcurrentExecutors: limits.maxConcurrentExecutors ?? 4,
        maxLiveRunsPerConversation: limits.maxLiveRunsPerConversation ?? 4,
      },
    },
  });
}

function envId(r: Rig): string {
  const env = r.execution.environments.list().find((e) => e.baseUrl === BASE_URL);
  if (!env) throw new Error('environment missing');
  return env.id;
}

const scope = (
  environmentId: string,
  access: RunDataScope['access'],
  account: string | null = 'SHOP_USER',
): RunDataScope => ({ environmentId, account, access });

function task(
  graphId: string,
  graphTaskId: string,
  dataScope: RunDataScope | null = null,
): RunGraphBinding {
  return { graphId, graphTaskId, dataScope };
}

/* ------------------------------------------------------------------ lock */

describe('data-scope lock (K-258)', () => {
  const env = 'env-1';

  it('serializes writers of one scope in arrival order; readers never wait', async () => {
    const locks = new DataScopeLocks();
    const order: string[] = [];
    expect(locks.tryAcquire(scope(env, 'write'), 'a')).toBe(true);
    const b = locks.acquire(scope(env, 'write'), 'b').then(() => order.push('b'));
    const c = locks.acquire(scope(env, 'write'), 'c').then(() => order.push('c'));
    // Readers of the same scope go at once, beside the writer.
    await locks.acquire(scope(env, 'read'), 'reader');
    expect(locks.tryAcquire(scope(env, 'read'), 'reader-2')).toBe(true);
    expect(locks.snapshot()).toMatchObject({
      held: [{ key: dataScopeKey(scope(env, 'write')), holder: 'a' }],
      waiting: [{ holder: 'b' }, { holder: 'c' }],
    });
    // A later writer cannot overtake the queue with tryAcquire.
    locks.release(scope(env, 'write'), 'a');
    expect(locks.tryAcquire(scope(env, 'write'), 'late')).toBe(false);
    await b;
    expect(order).toEqual(['b']);
    locks.release(scope(env, 'write'), 'b');
    await c;
    expect(order).toEqual(['b', 'c']);
  });

  it('other accounts and environments run in parallel; an unknown account locks the whole environment', () => {
    const locks = new DataScopeLocks();
    expect(locks.tryAcquire(scope(env, 'write', 'A'), 'a')).toBe(true);
    expect(locks.tryAcquire(scope(env, 'write', 'B'), 'b')).toBe(true);
    expect(locks.tryAcquire(scope('env-2', 'write', 'A'), 'c')).toBe(true);
    // `account: null` is the whole environment: it overlaps A and B.
    expect(locks.tryAcquire(scope(env, 'write', null), 'd')).toBe(false);
    expect(locks.blocker(scope(env, 'write', null), 'd')?.holder).toMatch(/^[ab]$/);
    locks.release(scope(env, 'write', 'A'), 'a');
    locks.release(scope(env, 'write', 'B'), 'b');
    expect(locks.tryAcquire(scope(env, 'write', null), 'd')).toBe(true);
    expect(locks.tryAcquire(scope(env, 'write', 'A'), 'e')).toBe(false);
  });

  it('is re-entrant per holder; an aborted wait leaves the queue; dropHolders cascades', async () => {
    const locks = new DataScopeLocks();
    expect(locks.tryAcquire(scope(env, 'write'), 'task:g/a')).toBe(true);
    expect(locks.tryAcquire(scope(env, 'write'), 'task:g/a')).toBe(true); // the run, again
    locks.release(scope(env, 'write'), 'task:g/a');
    expect(locks.snapshot().held).toHaveLength(1); // still held once

    const controller = new AbortController();
    const aborted = locks.acquire(scope(env, 'write'), 'task:g/b', controller.signal);
    controller.abort();
    await expect(aborted).rejects.toThrow(/iptal/);
    expect(locks.snapshot().waiting).toHaveLength(0);

    const waiting = locks.acquire(scope(env, 'write'), 'task:g/c');
    const other = locks.acquire(scope(env, 'write'), 'task:h/x');
    expect(locks.dropHolders((h) => h.startsWith('task:g/'))).toBe(2); // c's wait + a's hold
    await expect(waiting).rejects.toThrow(/iptal/);
    await other; // the other graph's writer goes next
    expect(locks.snapshot().held.map((h) => h.holder)).toEqual(['task:h/x']);
  });
});

/* ------------------------------------------------------------ task runs */

describe('a run per graph task (K-258)', () => {
  it('records graph ids and the data scope; tasks of one conversation run side by side, isolated', async () => {
    const r = await parallelRig({});
    const conversationId = conversation(r.app);
    const env = envId(r);
    const ui = r.caller({ conversationId, graph: task('g1', 'ui', scope(env, 'write')) });
    const api = r.caller({ conversationId, graph: task('g1', 'api', scope(env, 'read', 'API')) });
    const runUi = await r.startRun(ui);
    const runApi = await r.startRun(api);
    expect(runUi).not.toBe(runApi);

    const rec = TestRun.parse(r.execution.runs.get(runUi));
    expect(rec).toMatchObject({
      graphId: 'g1',
      graphTaskId: 'ui',
      dataScope: { environmentId: env, account: 'SHOP_USER', access: 'write' },
      environment: { allowWrites: true },
    });
    expect(r.execution.runs.get(runApi)).toMatchObject({
      graphTaskId: 'api',
      dataScope: { access: 'read', account: 'API' },
      // A reading task's run never changes data.
      environment: { allowWrites: false },
    });
    // Over REST too (the contract's schema).
    const res = await r.app.inject({ method: 'GET', url: `/api/test-runs/${runUi}` });
    expect(res.json()).toMatchObject({ run: { graphId: 'g1', graphTaskId: 'ui' } });

    // A conversation-level agent never sees (or joins) a task's run; each task finds its own.
    expect(r.tools.active(conversationId)).toBeNull();
    expect(r.tools.activeFor({ conversationId, graph: ui.graph })?.id).toBe(runUi);
    expect(r.tools.activeFor({ conversationId, graph: api.graph })?.id).toBe(runApi);
    expect((await refusal(r.startRun(ui))).code).toBe('run_exists');

    // Each task has its own browser context and its own evidence.
    await r.tools.beginCase(runUi, CASE, ui);
    await r.tools.beginCase(runApi, { ...CASE, title: 'API' }, api);
    await Promise.all([r.tools.open(runUi, '/ui', ui), r.tools.open(runApi, '/api', api)]);
    expect(r.browser.sessions).toHaveLength(2);
    expect(r.browser.sessions.map((s) => s.url).sort()).toEqual([
      `${BASE_URL}/api`,
      `${BASE_URL}/ui`,
    ]);
    await r.tools.screenshot(runUi, { title: 'ui', fullPage: false }, ui);
    await r.tools.screenshot(runApi, { title: 'api', fullPage: false }, api);
    const uiEvidence = r.execution.runs.evidence(runUi, {});
    const apiEvidence = r.execution.runs.evidence(runApi, {});
    expect(uiEvidence.every((e) => e.runId === runUi)).toBe(true);
    expect(apiEvidence.every((e) => e.runId === runApi)).toBe(true);
    expect(new Set([...uiEvidence, ...apiEvidence].map((e) => e.id)).size).toBe(
      uiEvidence.length + apiEvidence.length,
    );

    // The reading task cannot write, even though the environment allows writes.
    const write = await refusal(
      r.tools.request(
        runApi,
        { description: 'yaz', spec: { method: 'POST', url: '/api/items' }, assertions: [] },
        api,
      ),
    );
    expect(write.code).toBe('writes_not_allowed');

    // A conversation-level run can still open beside the tasks (K-058 per conversation level).
    const top = r.caller({ conversationId });
    const runTop = await r.startRun(top);
    expect(r.tools.active(conversationId)?.id).toBe(runTop);

    expect(
      r.execution.runs
        .graphRuns('g1')
        .map((x) => x.id)
        .sort(),
    ).toEqual([runUi, runApi].sort());
    expect(r.execution.runs.graphRuns('g1', 'api').map((x) => x.id)).toEqual([runApi]);

    // One task finishing leaves the other running.
    await r.tools.finish(runUi, { summary: 'ui' }, ui);
    expect(r.execution.runs.get(runApi).state).toBe('running');
    expect(r.browser.open).toBe(1);
  });

  it('serializes two writer tasks of one scope; a reader task goes beside them', async () => {
    const r = await parallelRig({});
    const conversationId = conversation(r.app);
    const env = envId(r);
    const w1 = r.caller({ conversationId, graph: task('g', 'w1', scope(env, 'write')) });
    const w2 = r.caller({ conversationId, graph: task('g', 'w2', scope(env, 'write')) });
    const rd = r.caller({ conversationId, graph: task('g', 'rd', scope(env, 'read')) });
    const first = await r.startRun(w1);
    let secondId: string | null = null;
    const second = r.startRun(w2).then((id) => (secondId = id));
    const reader = await r.startRun(rd); // not blocked by the writer
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(secondId).toBeNull();
    expect(r.execution.runs.dataScopes()).toMatchObject({
      held: [{ holder: graphTaskHolder('g', 'w1') }],
      waiting: [{ holder: graphTaskHolder('g', 'w2') }],
    });
    // Nothing of the waiting task is recorded yet.
    expect(
      r.execution.runs
        .list({ conversationId, limit: 10 })
        .map((x) => x.id)
        .sort(),
    ).toEqual([first, reader].sort());
    await r.tools.finish(first, { summary: 'w1' }, w1);
    await second;
    expect(secondId).not.toBeNull();
    expect(r.execution.runs.get(secondId!).dataScope).toMatchObject({ access: 'write' });
    expect(r.execution.runs.dataScopes().held).toEqual([
      expect.objectContaining({ holder: graphTaskHolder('g', 'w2') }),
    ]);
  });

  it('FAZ 8 fix #423: a task run that waits for its lock says so, and when the wait ends', async () => {
    const r = await parallelRig({});
    const conversationId = conversation(r.app);
    const env = envId(r);
    const waits: Array<[string, string, boolean]> = [];
    const off = r.execution.runs.onDataScopeWait((g, t, waiting) => waits.push([g, t, waiting]));
    const w1 = r.caller({ conversationId, graph: task('g', 'w1', scope(env, 'write')) });
    // An unscoped task gets the whole environment (K-268): it overlaps w1's account.
    const loose = r.caller({ conversationId, graph: task('g', 'loose') });
    const first = await r.startRun(w1);
    expect(waits).toEqual([]);
    const second = r.startRun(loose);
    await waitFor(() => waits.length === 1);
    expect(waits).toEqual([['g', 'loose', true]]);
    await r.tools.finish(first, { summary: 'w1' }, w1);
    await second;
    expect(waits).toEqual([
      ['g', 'loose', true],
      ['g', 'loose', false],
    ]);
    off();
  });

  it('the scheduler may take the lock first; the task run takes it again and both give it back', async () => {
    const r = await parallelRig({});
    const env = envId(r);
    const binding = task('g', 'w', scope(env, 'write'));
    const other = task('g', 'x', scope(env, 'write'));
    expect(r.execution.runs.tryAcquireDataScope(binding)).toBe(true);
    expect(r.execution.runs.tryAcquireDataScope(other)).toBe(false);
    const caller = r.caller({ graph: binding });
    const runId = await r.startRun(caller); // re-entrant: does not wait for itself
    await r.tools.finish(runId, { summary: '' }, caller);
    expect(r.execution.runs.dataScopes().held).toHaveLength(1); // the scheduler's hold
    r.execution.runs.releaseDataScope(binding);
    expect(r.execution.runs.tryAcquireDataScope(other)).toBe(true);
  });

  it('a task without a declared scope gets the most cautious one; another environment is refused', async () => {
    const r = await parallelRig({});
    const env = envId(r);
    const runId = await r.startRun(r.caller({ graph: task('g', 'loose') }));
    expect(r.execution.runs.get(runId).dataScope).toEqual({
      environmentId: env,
      account: null,
      access: 'write',
    });
    const wrong = await refusal(
      r.startRun(r.caller({ graph: task('g', 'elsewhere', scope('other-env', 'read')) })),
    );
    expect(wrong.code).toBe('data_scope_mismatch');
  });

  it('applies the conversation and per-graph ceilings; FAZ 4 refusals stay', async () => {
    const r = await parallelRig({
      maxTestRuns: 4,
      maxLiveRunsPerConversation: 2,
      maxConcurrentExecutors: 1,
    });
    expect(r.execution.runs.parallelLimits()).toEqual({
      maxTestRuns: 4,
      maxConcurrentExecutors: 1,
      maxLiveRunsPerConversation: 2,
    });
    const conversationId = conversation(r.app);
    const env = envId(r);
    await r.startRun(r.caller({ conversationId, graph: task('g', 'a', scope(env, 'read')) }));
    const executor = await refusal(
      r.startRun(r.caller({ conversationId, graph: task('g', 'b', scope(env, 'read')) })),
    );
    expect(executor.code).toBe('executor_limit');
    await r.startRun(r.caller({ conversationId, graph: task('h', 'a', scope(env, 'read')) }));
    const full = await refusal(r.startRun(r.caller({ conversationId })));
    expect(full.code).toBe('conversation_run_limit');
    // Another conversation is not affected until the server-wide ceiling.
    await r.startRun(r.caller());
    await r.startRun(r.caller());
    expect((await refusal(r.startRun(r.caller()))).code).toBe('too_many_runs');
  });

  it('never lets the per-graph or per-conversation ceiling pass the server-wide one', async () => {
    const r = await parallelRig({
      maxTestRuns: 2,
      maxConcurrentExecutors: 5,
      maxLiveRunsPerConversation: 5,
    });
    expect(r.execution.runs.parallelLimits()).toEqual({
      maxTestRuns: 2,
      maxConcurrentExecutors: 2,
      maxLiveRunsPerConversation: 2,
    });
  });
});

/* -------------------------------------------------- failure, cancellation */

describe('failure isolation and cascading cancellation', () => {
  it('a task whose agent fails or that is stopped ends alone; the other task keeps running', async () => {
    const r = await parallelRig({});
    const conversationId = conversation(r.app);
    const env = envId(r);
    const a = r.caller({ conversationId, graph: task('g', 'a', scope(env, 'read')) });
    const b = r.caller({ conversationId, graph: task('g', 'b', scope(env, 'read')) });
    const c = r.caller({ conversationId, graph: task('g', 'c', scope(env, 'read')) });
    const runA = await r.startRun(a);
    const runB = await r.startRun(b);
    const runC = await r.startRun(c);
    await r.tools.beginCase(runB, CASE, b);
    await r.tools.open(runB, '/b', b);

    await r.tools.agentRunEnded(a.agentRunId!, 'failed', 'model hatası');
    expect(r.execution.runs.get(runA).state).toBe('failed');
    await r.execution.runs.stop(runC);
    expect(r.execution.runs.get(runC).state).toBe('cancelled');
    expect(r.execution.runs.get(runB).state).toBe('running');
    await r.tools.assertUi(runB, { description: 'b', spec: VISIBLE }, b);
    expect((await r.tools.finish(runB, { summary: 'b' }, b)).run.result).toBe('passed');
  });

  it('an unreachable environment fails only that task’s start', async () => {
    const r = await parallelRig({});
    const conversationId = conversation(r.app);
    const env = envId(r);
    const a = r.caller({ conversationId, graph: task('g', 'a', scope(env, 'write')) });
    const b = r.caller({ conversationId, graph: task('g', 'b', scope(env, 'write')) });
    const runA = await r.startRun(a);
    r.reachable.value = false;
    const waiting = refusal(r.startRun(b)); // waits for A's writer lock, then finds no environment
    await r.tools.finish(runA, { summary: '' }, a);
    expect((await waiting).code).toBe('environment_unreachable');
    // The failed start gave its lock back.
    await waitFor(() => r.execution.runs.dataScopes().held.length === 0);
  });

  it('cancelGraph closes every run of the graph, its browser contexts, waits and locks; nothing else', async () => {
    const r = await parallelRig({});
    const conversationId = conversation(r.app);
    const env = envId(r);
    const ui = r.caller({ conversationId, graph: task('g', 'ui', scope(env, 'write')) });
    const api = r.caller({ conversationId, graph: task('g', 'api', scope(env, 'read')) });
    const queued = r.caller({ conversationId, graph: task('g', 'w2', scope(env, 'write')) });
    const elsewhere = r.caller({ conversationId, graph: task('h', 'x', scope(env, 'read')) });
    const runUi = await r.startRun(ui);
    const runApi = await r.startRun(api);
    const runOther = await r.startRun(elsewhere);
    const waiting = refusal(r.startRun(queued));
    await r.tools.beginCase(runUi, CASE, ui);
    await r.tools.open(runUi, '/ui', ui);
    await r.tools.beginCase(runApi, CASE, api);
    await r.tools.open(runApi, '/api', api);
    await r.tools.beginCase(runOther, CASE, elsewhere);
    await r.tools.open(runOther, '/x', elsewhere);
    // A step in flight is cut off too.
    r.browser.hold = gate();
    const inFlight = r.tools
      .act(runUi, { action: 'click', target: button('Kaydet') }, ui)
      .catch((err: unknown) => err);
    expect(r.browser.open).toBe(3);

    expect(await r.execution.runs.cancelGraph('g', { reason: 'Kullanıcı grafiği durdurdu.' })).toBe(
      2,
    );
    expect((await waiting).code).toBe('run_not_active');
    expect(await inFlight).toBeInstanceOf(ExecutionRefusal);
    for (const id of [runUi, runApi]) {
      const run = r.execution.runs.get(id);
      expect(run).toMatchObject({ state: 'cancelled', stateReason: 'Kullanıcı grafiği durdurdu.' });
      expect(r.execution.runs.detail(id).cases.every((x) => x.result === 'cancelled')).toBe(true);
      expect(existsSync(path.join(r.dataDir, 'workspaces', 'runs', id))).toBe(false);
    }
    expect(r.execution.runs.get(runOther).state).toBe('running');
    expect(r.browser.open).toBe(1); // only the other graph's context is open
    expect(r.execution.runs.dataScopes()).toEqual({ held: [], waiting: [] });
    // The tools of the cancelled task are told the run ended.
    expect((await refusal(r.tools.observe(runUi, {}, ui))).code).toBe('run_not_active');
    r.browser.hold.open();
  });

  it('cancelGraph with a task id ends that task only', async () => {
    const r = await parallelRig({});
    const env = envId(r);
    const a = r.caller({ graph: task('g', 'a', scope(env, 'read')) });
    const b = r.caller({ graph: task('g', 'b', scope(env, 'read')) });
    const runA = await r.startRun(a);
    const runB = await r.startRun(b);
    expect(await r.execution.runs.cancelGraph('g', { graphTaskId: 'a' })).toBe(1);
    expect(r.execution.runs.get(runA).state).toBe('cancelled');
    expect(r.execution.runs.get(runB).state).toBe('planning');
  });
});

/* ------------------------------------------------------------ reverify */

describe('controlled re-verification for the review (K-259)', () => {
  /** A finished run with one failed and one passed UI case; returns both. */
  async function finishedRun(
    r: Rig,
    caller: RunCaller,
  ): Promise<{ runId: string; failed: TestCase; passed: TestCase }> {
    const runId = await r.startRun(caller);
    r.browser.onAssert = (spec) =>
      spec.type === 'visible' ? { status: 'failed', reason: 'görünmüyor' } : {};
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
    await r.tools.assertUi(runId, { description: 'Çıkış görünür', spec: VISIBLE }, caller);
    const failed = (await r.tools.endCase(runId, {}, caller)).testCase;
    await r.tools.beginCase(runId, { ...CASE, title: 'Başlık' }, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(
      runId,
      { description: 'Başlık doğru', spec: { type: 'title', expected: 'Sayfa' } },
      caller,
    );
    const passed = (await r.tools.endCase(runId, {}, caller)).testCase;
    await r.tools.finish(runId, { summary: '' }, caller);
    expect([failed.result, passed.result]).toEqual(['failed', 'passed']);
    return { runId, failed, passed };
  }

  it('replays the cases without a model or side effects and measures them against the source', async () => {
    const r = await parallelRig({});
    const caller = r.caller({ conversationId: conversation(r.app) });
    const { runId, failed, passed } = await finishedRun(r, caller);

    const outcome = await r.execution.runs.reverify({
      testRunId: runId,
      caseIds: [failed.id, passed.id],
      attempts: 2,
    });
    expect(outcome).toMatchObject({ status: 'done', refusedCode: null, round: 1 });
    expect(outcome.results).toEqual([
      { caseId: failed.id, reproducibility: 'consistent', attempts: 2 },
      { caseId: passed.id, reproducibility: 'consistent', attempts: 2 },
    ]);
    expect(outcome.replayRunIds).toHaveLength(2);
    for (const id of outcome.replayRunIds)
      expect(r.execution.runs.get(id)).toMatchObject({
        mode: 'replay',
        rerunOf: runId,
        state: 'completed',
        // A reverify replay never changes data.
        environment: { allowWrites: false },
      });
    // The engine's results of the source run are untouched (K-052).
    expect(r.execution.runs.detail(runId).cases.map((c) => c.result)).toEqual(['failed', 'passed']);

    // Now the failure is gone in the replay: not reproduced.
    r.browser.onAssert = () => ({});
    const second = await r.execution.runs.reverify({ testRunId: runId, caseIds: [failed.id] });
    expect(second).toMatchObject({
      status: 'done',
      round: 2,
      results: [{ caseId: failed.id, reproducibility: 'not_reproduced', attempts: 1 }],
    });

    // The round limit holds (the count is in the database).
    const third = await r.execution.runs.reverify({ testRunId: runId, caseIds: [failed.id] });
    expect(third).toMatchObject({ status: 'refused', refusedCode: 'round_limit', round: null });
    expect(REVIEW_MAX_ROUNDS).toBe(2);
  });

  it('refuses a live run, too many cases, an unfinished case and a case with side effects', async () => {
    const r = await parallelRig({});
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const open = r.execution.runs.detail(runId).cases[0]!;
    expect(await r.execution.runs.reverify({ testRunId: runId, caseIds: [open.id] })).toMatchObject(
      { status: 'refused', refusedCode: 'run_live' },
    );
    await r.tools.finish(runId, { summary: '' }, caller);
    const tooMany = Array.from({ length: REVIEW_MAX_REVERIFY_CASES + 1 }, () => randomUUID());
    expect(await r.execution.runs.reverify({ testRunId: runId, caseIds: tooMany })).toMatchObject({
      status: 'refused',
      refusedCode: 'case_limit',
    });
    // Closed by the end of the run without an assertion: not passed/failed.
    expect(await r.execution.runs.reverify({ testRunId: runId, caseIds: [open.id] })).toMatchObject(
      { status: 'refused', refusedCode: 'case_not_finished' },
    );

    const writer = r.caller();
    const writes = await r.startRun(writer);
    await r.tools.beginCase(writes, CASE, writer);
    r.http.onRequest = () => ({ status: 201, json: { id: 1 } });
    await r.tools.request(
      writes,
      { description: 'ekle', spec: { method: 'POST', url: '/api/items' }, assertions: [] },
      writer,
    );
    await r.tools.endCase(writes, {}, writer);
    await r.tools.finish(writes, { summary: '' }, writer);
    const sideEffect = r.execution.runs.detail(writes).cases[0]!;
    expect(sideEffect.hasSideEffects).toBe(true);
    expect(
      await r.execution.runs.reverify({ testRunId: writes, caseIds: [sideEffect.id] }),
    ).toMatchObject({ status: 'refused', refusedCode: 'side_effects' });
    // Refusals use no round.
    expect(r.execution.store.reverifyRounds(runId)).toBe(0);
  });

  it('binds the replay to the reviewer’s graph task as a reader and stops with the reviewer', async () => {
    const r = await parallelRig({});
    const caller = r.caller();
    const { runId, failed } = await finishedRun(r, caller);
    const controller = new AbortController();
    r.browser.hold = gate();
    const started = r.execution.runs.reverify({
      testRunId: runId,
      caseIds: [failed.id],
      graph: task('g', 'review', null),
      signal: controller.signal,
    });
    await waitFor(() => r.execution.runs.list({ limit: 5 }).some((x) => x.rerunOf === runId));
    const replay = r.execution.runs.list({ limit: 5 }).find((x) => x.rerunOf === runId)!;
    expect(replay).toMatchObject({
      graphId: 'g',
      graphTaskId: 'review',
      dataScope: { access: 'read' },
    });
    controller.abort();
    r.browser.hold.open();
    const outcome = await started;
    await settled(r, replay.id);
    expect(r.execution.runs.get(replay.id).state).toBe('cancelled');
    expect(outcome.results).toEqual([
      { caseId: failed.id, reproducibility: 'not_verified', attempts: 1 },
    ]);
  });
});

/* -------------------------------------------------------- agent tools */

describe('execution tools inside a graph task', () => {
  function context(
    r: Rig,
    conversationId: string,
    graphTask: RunGraphBinding | null,
  ): ToolRunContext {
    const runId = randomUUID();
    return {
      conversationId,
      messageId: null,
      runId,
      rootRunId: runId,
      origin: {
        task: 'Görev',
        agent: { id: 'ui-test-expert', name: 'UI uzmanı', version: '1.0.0' },
        skills: () => [],
      },
      agentId: 'ui-test-expert',
      providerKind: 'claude-local',
      depth: 0,
      signal: new AbortController().signal,
      sink: { addPart: () => {}, requestHandoff: () => ({ continues: false }) },
      model: null,
      runSkills: { set: () => {}, forConversation: () => [] },
      instructionMarker: 'm',
      knowledgeSkills: { own: [], inherited: [] },
      ...(graphTask ? { graphTask } : {}),
    };
  }
  const skills = { get: () => undefined };

  it('run.start opens the task’s own run; the conversation agent opens its own beside it', async () => {
    const r = await parallelRig({});
    const conversationId = conversation(r.app);
    const env = envId(r);
    const binding = task('g', 'ui', scope(env, 'write'));
    const inTask = buildRunTools(context(r, conversationId, binding), r.tools, skills);
    const top = buildRunTools(context(r, conversationId, null), r.tools, skills);

    const opened = await inTask['run.start']().run({ title: 'UI', baseUrl: BASE_URL });
    expect(opened.isError).toBeUndefined();
    const taskRun = r.tools.activeFor({ conversationId, graph: binding })!;
    expect(taskRun).toMatchObject({ graphId: 'g', graphTaskId: 'ui' });
    // Again from the task: joins its own run.
    const again = await inTask['run.start']().run({ title: 'UI', baseUrl: BASE_URL });
    expect(again.text).toMatch(/Bu görevin zaten canlı bir koşusu var/);
    // The conversation agent gets its own run, not the task's.
    await top['run.start']().run({ title: 'Sohbet', baseUrl: BASE_URL });
    const topRun = r.tools.active(conversationId)!;
    expect(topRun.id).not.toBe(taskRun.id);
    expect(topRun.graphTaskId).toBeUndefined();
    // A case opened from the task lands in the task's run.
    const begun = await inTask['run.case']().run({
      action: 'begin',
      ...CASE,
      requirement: 'R1: giriş yapılır',
    });
    expect(begun.isError, begun.text).toBeUndefined();
    expect(r.execution.runs.detail(taskRun.id).cases).toHaveLength(1);
    expect(r.execution.runs.detail(topRun.id).cases).toHaveLength(0);

    // A task planned for another environment cannot open a run elsewhere.
    const other = buildRunTools(
      context(r, conversationId, task('g', 'api', scope('other-env', 'read'))),
      r.tools,
      skills,
    );
    const refused = await other['run.start']().run({ title: 'API', baseUrl: BASE_URL });
    expect(refused).toMatchObject({ isError: true, code: 'refused_data_scope_mismatch' });
  });
});
