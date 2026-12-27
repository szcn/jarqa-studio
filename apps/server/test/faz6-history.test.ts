import { describe, expect, it } from 'vitest';
import {
  RerunPlan,
  RerunResponse,
  RunComparison,
  RunReport,
  TestRunFacets,
  TestRunListResponse,
} from '@studio/contracts';
import type { TestRun } from '@studio/contracts';
import { expectApiError, post } from './chat-helpers.ts';
import { BASE_URL } from './execution-fakes.ts';
import {
  blockedCase,
  ended,
  failedCase,
  get,
  rowsOf,
  start,
  uiCase,
  world,
} from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { skillMd } from './skill-fixtures.ts';

const list = async (w: World, query = ''): Promise<TestRunListResponse> => {
  const res = await get(w, `/api/test-runs${query === '' ? '' : `?${query}`}`);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return TestRunListResponse.parse(res.json());
};
const ids = async (w: World, query: string): Promise<string[]> =>
  (await list(w, query)).items.map((run) => run.id);
const report = async (w: World, runId: string): Promise<RunReport> => {
  const res = await get(w, `/api/test-runs/${runId}/report`);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return RunReport.parse(res.json());
};

/** One finished run with the given cases. */
async function finished(
  w: World,
  title: string,
  build: (runId: string, caller: ReturnType<World['caller']>) => Promise<unknown>,
  overrides: { task?: string; skills?: string[] } = {},
): Promise<TestRun> {
  const caller = w.caller();
  const run = await start(w, caller, { title, ...overrides });
  await build(run.id, caller);
  await w.tools.finish(run.id, { summary: '' }, caller);
  return w.execution.runs.get(run.id);
}

describe('run list query', () => {
  it('searches, filters and pages; the old call still answers', async () => {
    const w = await world();
    const sqlite = w.app.studio.database.sqlite;
    const a = await finished(w, 'İLAN listesi', (id, c) => uiCase(w, id, c, { title: 'Arama' }));
    const b = await finished(
      w,
      'Sepet',
      (id, c) => failedCase(w, id, c, { title: 'ilan detayı' }),
      {
        skills: ['form-validation', 'api-contract'],
      },
    );
    const c = await finished(w, 'Ödeme', (id, cl) => blockedCase(w, id, cl), {
      task: 'Şirket ödemesini sına',
    });
    const caller = w.caller();
    const live = await start(w, caller, { title: 'Süren koşu' });
    const empty = await finished(w, 'Boş', async () => {});
    // Known moments, so the time window is exact.
    const at = (runId: string, iso: string): void => {
      sqlite.prepare('UPDATE test_runs SET started_at = ? WHERE id = ?').run(iso, runId);
    };
    at(a.id, '2026-12-01T00:00:00.000Z');
    at(b.id, '2026-12-02T00:00:00.000Z');
    at(c.id, '2026-12-03T00:00:00.000Z');
    at(live.id, '2026-12-04T00:00:00.000Z');
    sqlite
      .prepare('UPDATE test_runs SET started_at = NULL, created_at = ? WHERE id = ?')
      .run('2026-12-05T00:00:00.000Z', empty.id);

    // Backwards compatible: no parameter, newest first, paging fields added.
    const all = await list(w);
    expect(all.items).toHaveLength(5);
    expect(all.hasMore).toBe(false);
    expect(all.nextCursor).toBeNull();
    expect(all.total).toBeUndefined();
    // A row carries what the list shows, without another request.
    const row = all.items.find((run) => run.id === b.id)!;
    expect(row).toMatchObject({
      title: 'Sepet',
      state: 'completed',
      result: 'failed',
      counts: { total: 1, failed: 1 },
      environment: { name: 'Mağaza', baseUrl: BASE_URL },
      agents: [{ id: 'ui-test-expert' }],
      rerunOfTitle: null,
      jiraKey: null,
    });
    expect(row.skills.map((s) => s.name)).toEqual(['form-validation', 'api-contract']);
    expect(row.durationMs).not.toBeNull();
    expect(typeof row.hasSensitiveEvidence).toBe('boolean');

    // Turkish folding: run title and case title, every spelling.
    for (const q of ['İLAN', 'ilan', 'ılan', 'ILAN', 'İlan'])
      expect((await ids(w, `q=${encodeURIComponent(q)}`)).sort(), q).toEqual([a.id, b.id].sort());
    expect(await ids(w, `q=${encodeURIComponent('sirket odemesi')}`)).toEqual([c.id]);
    expect(await ids(w, `q=${encodeURIComponent('ŞİRKET ÖDEMESİ')}`)).toEqual([c.id]);
    expect(await ids(w, 'q=yok-boyle-bir-sey')).toEqual([]);
    // Exact id and id prefix.
    expect(await ids(w, `q=${a.id}`)).toEqual([a.id]);
    expect(await ids(w, `q=${a.id.slice(0, 8).toUpperCase()}`)).toContain(a.id);

    // Half-open [from, to) over startedAt ?? createdAt.
    expect(await ids(w, 'from=2026-12-02T00:00:00.000Z&to=2026-12-04T00:00:00.000Z')).toEqual([
      c.id,
      b.id,
    ]);
    expect(await ids(w, 'from=2026-12-05T00:00:00.000Z')).toEqual([empty.id]);
    expect(await ids(w, 'to=2026-12-01T00:00:00.001Z')).toEqual([a.id]);

    // State, phase, result (with `none`).
    expect(await ids(w, 'phase=live')).toEqual([live.id]);
    expect((await ids(w, 'phase=ended')).sort()).toEqual([a.id, b.id, c.id, empty.id].sort());
    expect(await ids(w, 'state=running,created&phase=ended')).toEqual([]);
    expect((await ids(w, 'result=failed&result=passed')).sort()).toEqual([a.id, b.id].sort());
    expect(await ids(w, 'result=none')).toEqual([live.id]);
    expect((await ids(w, 'result=blocked,inconclusive')).sort()).toEqual([c.id, empty.id].sort());

    // Agent, skill, environment, Jira (reserved: nothing has a key before FAZ 7).
    expect(await ids(w, 'skill=api-contract')).toEqual([b.id]);
    expect((await ids(w, 'agentId=ui-test-expert')).length).toBe(5);
    expect(await ids(w, 'agentId=baska-ajan')).toEqual([]);
    const environmentId = a.environment.id;
    expect((await ids(w, `environmentId=${environmentId}`)).length).toBe(5);
    expect(await ids(w, 'jira=ABC-1')).toEqual([]);

    // Cursor paging, stable, with the total on request.
    const first = await list(w, 'limit=2&includeTotal=1');
    expect(first).toMatchObject({ hasMore: true, total: 5 });
    const second = await list(w, `limit=2&cursor=${first.nextCursor}`);
    const third = await list(w, `limit=2&cursor=${second.nextCursor}`);
    expect(third).toMatchObject({ hasMore: false, nextCursor: null });
    expect([...first.items, ...second.items, ...third.items].map((r) => r.id)).toEqual(
      all.items.map((r) => r.id),
    );
    expectApiError(await get(w, '/api/test-runs?cursor=bozuk'), 400, 'validation_failed');
    expectApiError(await get(w, '/api/test-runs?state=nope'), 400, 'validation_failed');
    expectApiError(await get(w, '/api/test-runs?from=dun'), 400, 'validation_failed');

    // Facets: only what occurs, with counts.
    const facets = TestRunFacets.parse((await get(w, '/api/test-runs/facets')).json());
    expect(facets.totalRuns).toBe(5);
    expect(facets.environments).toEqual([{ id: environmentId, name: 'Mağaza', count: 5 }]);
    expect(facets.agents).toEqual([{ id: 'ui-test-expert', name: 'UI Test Expert', count: 5 }]);
    expect(facets.skills).toEqual([
      { name: 'form-validation', count: 5 },
      { name: 'api-contract', count: 1 },
    ]);
  });

  it('a run is found by a case title added after it started (the search text follows)', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller, { title: 'Genel' });
    expect(await ids(w, 'q=cikis')).toEqual([]);
    await uiCase(w, run.id, caller, { title: 'ÇIKIŞ düğmesi' });
    expect(await ids(w, 'q=cikis')).toEqual([run.id]);
    expect(await ids(w, `q=${encodeURIComponent('çıkış')}`)).toEqual([run.id]);
  });
});

describe('rerun and comparison', () => {
  it('reruns the failed cases as a new linked run; the source stays byte-identical', async () => {
    const w = await world();
    const source = await finished(w, 'Kaynak', async (id, c) => {
      await uiCase(w, id, c, { title: 'Giriş' });
      await failedCase(w, id, c, { title: 'Başlık' });
    });
    const sourceReport = await report(w, source.id);
    const before = rowsOf(w, source.id);

    // What it would do, without starting anything.
    const plan = RerunPlan.parse(
      (await get(w, `/api/test-runs/${source.id}/rerun-plan?scope=failed`)).json(),
    );
    expect(plan).toMatchObject({
      mode: 'replay',
      usesModel: false,
      hasMissingDefinitions: false,
      blocker: null,
      cases: { selected: 1, withSideEffects: 0, willBeBlocked: 0 },
    });
    expect(plan.definitions.map((d) => [d.kind, d.name, d.status])).toEqual([
      ['agent', 'ui-test-expert', 'recorded_available'],
      ['skill', 'form-validation', 'recorded_available'],
    ]);
    expect(rowsOf(w, source.id)).toBe(before);

    // The product was fixed.
    const res = await post(w.app, `/api/test-runs/${source.id}/rerun`, { scope: 'failed' });
    expect(res.statusCode, res.body).toBe(202);
    const started = RerunResponse.parse(res.json());
    expect(started.run).toMatchObject({ mode: 'replay', rerunOf: source.id });
    expect(started.run.id).not.toBe(source.id);
    expect(started.rerun).toMatchObject({ mode: 'replay', cases: { selected: 1 } });
    const fixed = await ended(w, started.run.id);
    expect(fixed).toMatchObject({ state: 'completed', result: 'passed' });

    // A second rerun: the failure is back.
    w.browser.onAssert = () => ({ status: 'failed', reason: 'görünmüyor' });
    const again = await w.execution.runs.rerun(source.id, {
      scope: 'failed',
      allowSideEffects: false,
    });
    const repeated = await ended(w, again.id);
    w.browser.onAssert = () => ({});
    expect(repeated.result).toBe('failed');

    // The first record did not move: not by the reruns, not by any report read.
    await report(w, fixed.id);
    await get(w, `/api/test-runs/${source.id}/compare/${fixed.id}`);
    expect(rowsOf(w, source.id)).toBe(before);

    // The source names its reruns; each failed case lists them as executions, apart from tests.
    const after = await report(w, source.id);
    expect(after.counts).toEqual(sourceReport.counts);
    expect(after.run.reruns.map((r) => [r.id, r.state, r.result])).toEqual([
      [fixed.id, 'completed', 'passed'],
      [repeated.id, 'completed', 'failed'],
    ]);
    const failedCaseId = sourceReport.cases[1]!.id;
    expect(after.cases[1]!.attempts.map((x) => [x.kind, x.ordinal, x.result, x.runId])).toEqual([
      ['first', 1, 'failed', null],
      ['rerun', 1, 'passed', fixed.id],
      ['rerun', 2, 'failed', repeated.id],
    ]);
    const rerunReport = await report(w, fixed.id);
    expect(rerunReport.run).toMatchObject({ rerunOf: source.id, rerunOfTitle: 'Kaynak' });
    expect(rerunReport.cases[0]!.sourceCaseId).toBe(failedCaseId);
    // It carries the source's recorded definitions, not today's.
    expect(rerunReport.snapshot.inheritedFrom).toBe(source.id);
    expect(rerunReport.snapshot.skills.map((s) => [s.name, s.revision, s.source])).toEqual([
      ['form-validation', 1, 'recorded'],
    ]);
    const listed = (await list(w, `rerunOf=${source.id}`)).items;
    expect(listed.map((r) => [r.id, r.rerunOfTitle])).toEqual([
      [repeated.id, 'Kaynak'],
      [fixed.id, 'Kaynak'],
    ]);

    // Comparison by source case: fixed, still failing, and the case that was not rerun.
    const compare = async (a: string, b: string): Promise<RunComparison> => {
      const out = await get(w, `/api/test-runs/${a}/compare/${b}`);
      expect(out.statusCode, out.body.slice(0, 300)).toBe(200);
      return RunComparison.parse(out.json());
    };
    const toFixed = await compare(source.id, fixed.id);
    expect(toFixed).toMatchObject({ relation: 'rerun', matchedBy: 'source_case' });
    expect(toFixed.counts).toEqual({
      new_failure: 0,
      fixed: 1,
      unchanged_pass: 0,
      unchanged_fail: 0,
      not_comparable: 1,
    });
    const fixedItem = toFixed.items.find((item) => item.classification === 'fixed')!;
    expect(fixedItem.base).toMatchObject({ caseId: failedCaseId, result: 'failed' });
    expect(fixedItem.base!.failedAssertionIds).toHaveLength(1);
    expect(fixedItem.base!.evidenceIds.length).toBeGreaterThan(0);
    expect(fixedItem.target).toMatchObject({ result: 'passed' });
    expect(fixedItem.target!.evidenceIds.length).toBeGreaterThan(0);
    expect(toFixed.items.find((item) => item.classification === 'not_comparable')).toMatchObject({
      reason: 'Test yeniden koşuya alınmadı.',
      target: null,
    });
    expect((await compare(source.id, repeated.id)).counts.unchanged_fail).toBe(1);
    // Reversed order: the rerun is the base; the same pair, the other way round.
    expect((await compare(fixed.id, source.id)).counts.new_failure).toBe(1);

    // Unrelated runs are matched by title and technique.
    const other = await finished(w, 'Başka', async (id, c) => {
      await failedCase(w, id, c, { title: 'GİRİŞ' });
      await uiCase(w, id, c, { title: 'Başlık' });
      await uiCase(w, id, c, { title: 'Yeni' });
    });
    const unrelated = await compare(source.id, other.id);
    expect(unrelated).toMatchObject({ relation: 'unrelated', matchedBy: 'title_technique' });
    expect(unrelated.counts).toEqual({
      new_failure: 1,
      fixed: 1,
      unchanged_pass: 0,
      unchanged_fail: 0,
      not_comparable: 1,
    });
    expect(unrelated.items.find((item) => item.classification === 'not_comparable')!.reason).toBe(
      'Test yalnız ikinci koşuda var.',
    );

    expectApiError(
      await get(w, `/api/test-runs/${source.id}/compare/${source.id}`),
      400,
      'validation_failed',
    );
    expectApiError(await get(w, `/api/test-runs/${source.id}/compare/yok`), 404, 'not_found');
  });

  it('judges side effects against the environment as it is now, and names missing versions', async () => {
    const w = await world();
    w.app.studio.skills.create(skillMd('ozel-kontrol', { body: 'ÖZGÜN' }));
    const source = await finished(
      w,
      'Yazan',
      async (id, c) => {
        await w.tools.beginCase(
          id,
          {
            title: 'Sipariş',
            kind: 'api',
            technique: 'positive',
            requirement: null,
            expected: '201',
          },
          c,
        );
        w.http.onRequest = () => ({ status: 201, json: { id: 1 } });
        await w.tools.request(
          id,
          {
            description: 'Sipariş ver',
            spec: { method: 'POST', url: '/api/orders' },
            assertions: [{ type: 'status', expected: 201 }],
          },
          c,
        );
        await w.tools.endCase(id, {}, c);
      },
      { skills: ['ozel-kontrol'] },
    );
    expect(w.execution.store.listCases(source.id)[0]!.hasSideEffects).toBe(true);
    const planOf = async (query: string): Promise<RerunPlan> =>
      RerunPlan.parse((await get(w, `/api/test-runs/${source.id}/rerun-plan?${query}`)).json());

    expect(await planOf('allowSideEffects=1')).toMatchObject({
      sideEffects: { requested: true, effective: true, recordedAllowsWrites: true },
      cases: { selected: 1, withSideEffects: 1, willBeBlocked: 0 },
    });
    // The environment no longer allows writes: the permission asked for does not apply.
    const environment = w.execution.environments.list()[0]!;
    await w.execution.environments.update(environment.id, {
      name: environment.name,
      baseUrl: environment.baseUrl,
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const readOnly = await planOf('allowSideEffects=1');
    expect(readOnly.sideEffects).toMatchObject({
      requested: true,
      environmentAllowsWrites: false,
      recordedAllowsWrites: true,
      effective: false,
    });
    expect(readOnly.sideEffects.note).toMatch(/ŞU AN yazmaya izin vermiyor/);
    expect(readOnly.cases.willBeBlocked).toBe(1);
    const res = await post(w.app, `/api/test-runs/${source.id}/rerun`, { allowSideEffects: true });
    expect(res.statusCode, res.body).toBe(202);
    const rerun = await ended(w, RerunResponse.parse(res.json()).run.id);
    const detail = w.execution.runs.detail(rerun.id);
    expect(detail.cases[0]).toMatchObject({ result: 'blocked' });
    expect(detail.cases[0]!.resultReason).toMatch(/yan etki/);

    // A recorded skill that is gone from the library: said per definition.
    w.app.studio.skills.delete('ozel-kontrol');
    const gone = await planOf('scope=all');
    expect(gone.hasMissingDefinitions).toBe(true);
    const skill = gone.definitions.find((d) => d.kind === 'skill')!;
    expect(skill).toMatchObject({ status: 'recorded_missing', drift: 'deleted' });
    expect(skill.message).toMatch(/artık kitaplıkta yok.*modelsiz/);

    // Nothing to rerun, unknown run.
    expect((await planOf('caseIds=00000000-0000-4000-8000-000000000000')).blocker).toBe(
      'Yeniden yürütülecek test yok.',
    );
    expectApiError(await get(w, '/api/test-runs/yok/rerun-plan'), 404, 'not_found');
  });
});
