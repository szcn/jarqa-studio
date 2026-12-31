import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  RerunPlan,
  RerunResponse,
  RunComparison,
  RunNarrative,
  RunReport,
  TestRunDetailResponse,
  TestRunListResponse,
} from '@studio/contracts';
import type { TestRun } from '@studio/contracts';
import { REPO_ROOT } from '../src/paths.ts';
import { onCleanup, tempDir } from './helpers.ts';

/**
 * FAZ 6 markers of the E2E server (`tests/e2e/helpers/test-server.ts`), proven without a page:
 * the real server process, execution engine and browser against the fixture application "Pazar";
 * only the model is scripted. The server listens on 8908 (8907 is the FAZ 5 file's, and test
 * files run in parallel); the target application takes a free port.
 */
/**
 * The port is fixed so that a failure names it; `STUDIO_TEST_FAZ6_PORT` moves it when two working copies run
 * their unit tests on one machine at the same time (both would listen on 8908).
 */
const PORT = /^\d{4,5}$/.test(process.env.STUDIO_TEST_FAZ6_PORT ?? '')
  ? process.env.STUDIO_TEST_FAZ6_PORT!
  : '8908';
const SERVER = `http://127.0.0.1:${PORT}`;
let TARGET = '';

interface Started {
  child: ChildProcess;
  output(): string;
}

function start(entry: string, env: Record<string, string>): Started {
  const child = spawn(process.execPath, [entry], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout!.on('data', (chunk) => (log += String(chunk)));
  child.stderr!.on('data', (chunk) => (log += String(chunk)));
  onCleanup(async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const forced = setTimeout(() => child.kill('SIGKILL'), 5000);
    await gone;
    clearTimeout(forced);
  });
  child.once('exit', (code) => {
    if (code !== null && code !== 0) process.stderr.write(`${entry} exited ${code}\n${log}\n`);
  });
  return { child, output: () => log };
}

async function until(condition: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function up(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1000) })).status < 500;
  } catch {
    return false;
  }
}

async function json<T>(url: string, schema: { parse(value: unknown): T }): Promise<T> {
  const res = await fetch(`${SERVER}${url}`);
  if (res.status !== 200) throw new Error(`GET ${url}: ${res.status} ${await res.text()}`);
  return schema.parse(await res.json());
}

const post = (url: string, body: unknown) =>
  fetch(`${SERVER}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function boot(): Promise<void> {
  if (await up(SERVER)) throw new Error(`${SERVER} is already in use; refusing to start`);
  const target = start('tests/fixtures/target-app/server.ts', {
    TARGET_APP_PORT: '0',
    TARGET_APP_CONTROL: '1',
  });
  await until(async () => /http:\/\/127\.0\.0\.1:\d+/.test(target.output()), 20_000);
  TARGET = /http:\/\/127\.0\.0\.1:\d+/.exec(target.output())![0];
  start('tests/e2e/helpers/test-server.ts', {
    STUDIO_HOST: '127.0.0.1',
    STUDIO_PORT: PORT,
    STUDIO_DATA_DIR: tempDir(),
    STUDIO_LOG_LEVEL: 'warn',
    // K-330: this suite asserts the guards (server verdict, write gates).
    STUDIO_GUARDS: 'on',
  });
  await until(
    async () => (await up(`${SERVER}/api/health`)) && (await up(`${TARGET}/login`)),
    20_000,
  );
  const created = await post('/api/environments', {
    name: 'Pazar (yerel)',
    baseUrl: TARGET,
    extraOrigins: [],
    kind: 'local',
    allowWrites: true,
  });
  expect(created.status, await created.text()).toBe(201);
}

/** Sends the marker to `ui-test-expert` and waits for the run it opens to end. */
async function runMarker(marker: string): Promise<TestRun> {
  const res = await post('/api/conversations', {
    text: `[[${marker}:${TARGET}]]`,
    clientRequestId: crypto.randomUUID(),
    agentId: 'ui-test-expert',
  });
  expect(res.status).toBeLessThan(300);
  const conversationId = ((await res.json()) as { conversation: { id: string } }).conversation.id;
  let run: TestRun | undefined;
  await until(async () => {
    const { items } = await json(
      `/api/test-runs?conversationId=${conversationId}`,
      TestRunListResponse,
    );
    run = items[0];
    return run !== undefined && run.finishedAt !== null;
  }, 60_000);
  // The agent's turn (and with it a verification) has ended too.
  await until(async () => {
    const res = await fetch(`${SERVER}/api/conversations/${conversationId}/messages`);
    const body = (await res.json()) as { items: Array<{ role: string; status: string }> };
    const last = body.items.at(-1);
    return last?.role === 'assistant' && last.status !== 'streaming';
  }, 60_000);
  return (await json(`/api/test-runs/${run!.id}`, TestRunDetailResponse)).run;
}

describe('FAZ 6 scripted markers', () => {
  it(
    '[[run-planned]] links requirement → scenario → case → assertion → evidence; the narrative cites the report',
    { timeout: 180_000 },
    async () => {
      await boot();
      const run = await runMarker('run-planned');
      expect(run).toMatchObject({ state: 'completed', result: 'passed' });

      const report = await json(`/api/test-runs/${run.id}/report`, RunReport);
      expect(report.snapshot.plan).toMatchObject({ phase: 'at_start' });
      expect(report.snapshot.scope).toEqual({
        inScope: ['Giriş formu', 'İlan listesi'],
        outOfScope: ['Kayıt akışı'],
      });
      const trace = report.traceability;
      expect(trace.source).toBe('plan');
      expect(trace.requirements.map((r) => [r.id, r.status])).toEqual([
        ['R1', 'verified'],
        ['R2', 'planned_not_run'],
        ['R3', 'not_covered'],
      ]);
      expect(trace.scenarios.map((s) => [s.id, s.status])).toEqual([
        ['S1', 'executed'],
        ['S2', 'not_run'],
      ]);
      expect(trace.coverage).toEqual({ numerator: 1, denominator: 3 });
      expect(trace.coverageReason).toBeNull();
      // The chain ends in the assertion and its screenshot.
      const r1 = trace.requirements[0]!;
      expect(r1.caseIds).toEqual([report.cases[0]!.id]);
      expect(report.cases[0]).toMatchObject({ scenarioId: 'S1', requirementIds: ['R1'] });
      expect(r1.assertionIds.length).toBeGreaterThan(0);
      const shot = report.evidence.find(
        (e) => r1.evidenceIds.includes(e.id) && e.type === 'screenshot',
      );
      expect(shot).toBeDefined();
      expect(report.metrics.find((m) => m.id === 'requirements_verified')).toMatchObject({
        numerator: 1,
        denominator: 3,
      });
      expect(report.warnings.map((w) => w.code)).not.toContain('plan_absent');

      const html = await (await fetch(`${SERVER}/api/test-runs/${run.id}/report.html`)).text();
      expect(html).toContain('İlan listesi sayfalara bölünür');
      expect(html).toContain('data-verdict="passed"');
      expect(html).not.toMatch(/<script/i);

      // The narrative: generated by the scripted model from the masked digest, cited, stored apart.
      const started = await post(`/api/test-runs/${run.id}/report/narrative`, {});
      expect(started.status).toBe(202);
      let narrative = RunNarrative.parse(await started.json());
      expect(narrative.status).toBe('generating');
      await until(async () => {
        narrative = await json(`/api/test-runs/${run.id}/report/narrative`, RunNarrative);
        return narrative.status !== 'generating';
      }, 30_000);
      expect(narrative).toMatchObject({ status: 'ready', droppedStatements: 1, stale: false });
      expect(narrative.summary).toHaveLength(2);
      expect(narrative.summary[1]!.droppedCitations).toBe(1);
      expect(narrative.references).toHaveLength(1);
      const known = new Set([
        ...report.cases.map((c) => c.id),
        ...report.assertions.map((a) => a.id),
        ...report.evidence.map((e) => e.id),
      ]);
      for (const citation of [...narrative.summary, ...narrative.recommendations].flatMap(
        (s) => s.citations,
      ))
        expect(known.has(citation.id)).toBe(true);
    },
  );

  it(
    '[[run-login-fail]] rerun: the plan predicts per case what the engine then does; a masked credential blocks, never fails',
    { timeout: 240_000 },
    async () => {
      await boot();
      const source = await runMarker('run-login-fail');
      const before = await json(`/api/test-runs/${source.id}`, TestRunDetailResponse);
      const [login, failing] = before.cases;

      for (const allow of [false, true]) {
        const plan = await json(
          `/api/test-runs/${source.id}/rerun-plan?scope=failed&allowSideEffects=${allow ? 1 : 0}`,
          RerunPlan,
        );
        // The failed case began in the session the login left: the login is replayed first, as
        // setup. Without permission it is refused for its POST; with permission for the password,
        // which was typed into a password field, so the record holds a mask, not the value.
        expect(plan.cases).toMatchObject({ selected: 1, willBeBlocked: 1, excluded: 0 });
        expect(plan.predictions).toEqual([
          expect.objectContaining({
            caseId: failing!.id,
            outcome: 'will_be_blocked',
            code: 'setup_blocked',
            setupCaseId: login!.id,
            // The rule: the case itself types no masked value; the setup it starts from does.
            setupCode: allow ? 'masked_value' : 'side_effects',
            secretNames: [],
          }),
        ]);
        // The same case chosen alone (as the report's "rerun this test" does): the same answer.
        const chosen = await json(
          `/api/test-runs/${source.id}/rerun-plan?caseIds=${failing!.id}&allowSideEffects=${allow ? 1 : 0}`,
          RerunPlan,
        );
        expect(chosen.predictions).toEqual(plan.predictions);
        // The login itself chosen: its OWN step needs the masked value (or the write permission).
        const own = await json(
          `/api/test-runs/${source.id}/rerun-plan?caseIds=${login!.id}&allowSideEffects=${allow ? 1 : 0}`,
          RerunPlan,
        );
        expect(own.predictions).toEqual([
          expect.objectContaining({
            caseId: login!.id,
            outcome: 'will_be_blocked',
            code: allow ? 'masked_value' : 'side_effects',
            setupCaseId: null,
            setupCode: null,
          }),
        ]);
        expect(plan.predictions![0]!.reason).toMatch(
          allow ? /kimlik bilgisi gerektiriyor/ : /yan etkiye izin verilmeden/,
        );
        expect(plan.needsSecrets).toEqual([]);

        const res = await post(`/api/test-runs/${source.id}/rerun`, {
          scope: 'failed',
          allowSideEffects: allow,
        });
        expect(res.status).toBe(202);
        const rerun = RerunResponse.parse(await res.json());
        expect(rerun.rerun).toMatchObject({ mode: 'replay', usesModel: false });
        expect(rerun.rerun!.predictions).toEqual(plan.predictions);
        let detail = await json(`/api/test-runs/${rerun.run.id}`, TestRunDetailResponse);
        await until(async () => {
          detail = await json(`/api/test-runs/${rerun.run.id}`, TestRunDetailResponse);
          return detail.run.finishedAt !== null;
        }, 60_000);
        // Prediction == what happened, reason for reason.
        expect(detail.cases.map((c) => [c.result, c.resultReason])).toEqual(
          plan.predictions!.map((p) => [
            p.outcome === 'will_be_blocked' ? 'blocked' : expect.any(String),
            p.reason ?? expect.anything(),
          ]),
        );
        const comparison = await json(
          `/api/test-runs/${source.id}/compare/${rerun.run.id}`,
          RunComparison,
        );
        expect(comparison).toMatchObject({ relation: 'rerun', matchedBy: 'source_case' });
        expect(comparison.counts).toMatchObject({ not_comparable: 2 });
        const blocked = comparison.items.find((i) => i.target !== null)!;
        expect(blocked.target).toMatchObject({ result: 'blocked' });
        expect(blocked.reason).toMatch(/Engelli/);
      }
      const after = await json(`/api/test-runs/${source.id}`, TestRunDetailResponse);
      expect(after.cases).toEqual(before.cases);
      expect(after.run.result).toBe(before.run.result);
      const report = await json(`/api/test-runs/${source.id}/report`, RunReport);
      expect(report.run.reruns).toHaveLength(2);
    },
  );

  it(
    '[[run-api]] with a fault: the known failures are rerun comparably — one fixed, one repeating; evidence refs carry kind and title',
    { timeout: 240_000 },
    async () => {
      await boot();
      // The listing endpoint answers 500 while the source run records.
      const fault = await fetch(`${TARGET}/__control/fault`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'api_500', path: '/api/listings' }),
      });
      expect(fault.status).toBe(200);
      const source = await runMarker('run-api');
      const before = await json(`/api/test-runs/${source.id}`, TestRunDetailResponse);
      // Every failed contract check is listed as a difference, with where it happened.
      const sourceReport = await json(`/api/test-runs/${source.id}/report`, RunReport);
      const contractFailures = sourceReport.assertions.filter(
        (a) => (a.type === 'api.openapi' || a.type === 'api.schema') && a.status !== 'passed',
      );
      expect(contractFailures).toHaveLength(1);
      const api = sourceReport.sections.api!;
      expect(api.contractChecked).toBe(true);
      expect(api.contractDifferences).toEqual([
        expect.objectContaining({
          assertionId: contractFailures[0]!.id,
          type: 'api.openapi',
          status: 'failed',
          method: 'GET',
          path: '/api/listings',
          responseStatus: 500,
          operation: 'GET /api/listings',
          errors: [],
          evidenceIds: contractFailures[0]!.evidenceIds,
        }),
      ]);
      expect(api.contractDifferences[0]!.difference).toMatch(/durum kodu sözleşmede yok/);
      expect(api.contractDifferences[0]!.evidenceIds.length).toBeGreaterThan(0);
      expect(before.cases.map((c) => c.result)).toEqual(['failed', 'failed']);
      await fetch(`${TARGET}/__control/clear`, { method: 'POST' });

      const plan = await json(`/api/test-runs/${source.id}/rerun-plan?scope=failed`, RerunPlan);
      expect(plan.cases).toMatchObject({ selected: 2, willBeBlocked: 0 });
      expect(plan.predictions!.map((p) => [p.title, p.outcome, p.code])).toEqual([
        ['İlan listesi', 'will_run', null],
        ['Sağlık ucu 404 döner', 'will_run', null],
      ]);
      expect(plan.missingVersion).toMatchObject({ applied: 'replay_recorded' });
      expect(plan.missingVersion!.options.map((o) => [o.value, o.excludesCaseIds])).toEqual([
        ['replay_recorded', []],
        ['exclude_cases', []],
      ]);

      const res = await post(`/api/test-runs/${source.id}/rerun`, { scope: 'failed' });
      expect(res.status).toBe(202);
      const rerun = RerunResponse.parse(await res.json());
      let detail = await json(`/api/test-runs/${rerun.run.id}`, TestRunDetailResponse);
      await until(async () => {
        detail = await json(`/api/test-runs/${rerun.run.id}`, TestRunDetailResponse);
        return detail.run.finishedAt !== null;
      }, 60_000);
      expect(detail.cases.map((c) => c.result)).toEqual(['passed', 'failed']);

      const comparison = await json(
        `/api/test-runs/${source.id}/compare/${rerun.run.id}`,
        RunComparison,
      );
      expect(comparison.counts).toMatchObject({ fixed: 1, unchanged_fail: 1, not_comparable: 0 });
      for (const item of comparison.items)
        for (const side of [item.base!, item.target!]) {
          expect(side.evidence!.map((e) => e.evidenceId)).toEqual(side.evidenceIds);
          expect(side.evidence!.length).toBeGreaterThan(0);
          for (const ref of side.evidence!) expect(ref.title).not.toBe('');
          expect(side.evidence!.map((e) => e.kind)).toContain('http_exchange');
        }

      const report = await json(
        `/api/test-runs/${rerun.run.id}`.replace(/$/, '/report'),
        RunReport,
      );
      const counts = report.export!.counts;
      expect(report.export!.total).toBe(report.evidence.length);
      expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(report.evidence.length);
      for (const mode of Object.keys(counts) as (keyof typeof counts)[])
        expect(counts[mode]).toBe(report.evidence.filter((e) => e.export === mode).length);

      // The scripted narrative cites what this report really has: it reaches `ready`.
      expect((await post(`/api/test-runs/${source.id}/report/narrative`, {})).status).toBe(202);
      let narrative = await json(`/api/test-runs/${source.id}/report/narrative`, RunNarrative);
      await until(async () => {
        narrative = await json(`/api/test-runs/${source.id}/report/narrative`, RunNarrative);
        return narrative.status !== 'generating';
      }, 30_000);
      expect(narrative).toMatchObject({ status: 'ready', droppedStatements: 1 });
      expect(narrative.summary[0]!.citations.map((c) => c.kind)).toEqual(['case', 'assertion']);

      // Asking to leave out cases of a missing definition changes nothing here (none is missing).
      const bad = await post(`/api/test-runs/${source.id}/rerun`, {
        scope: 'failed',
        onMissingVersion: 'use_current',
      });
      expect(bad.status).toBe(400);
    },
  );
  it(
    '[[run-api]] rerun of a rerun: the chain leads to the original records; prediction = outcome, compare follows the chain',
    { timeout: 240_000 },
    async () => {
      await boot();
      await fetch(`${TARGET}/__control/fault`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'api_500', path: '/api/listings' }),
      });
      const source = await runMarker('run-api');
      const before = await json(`/api/test-runs/${source.id}`, TestRunDetailResponse);
      await fetch(`${TARGET}/__control/clear`, { method: 'POST' });
      const rerunOnce = async (runId: string, body: Record<string, unknown>) => {
        const query = body.scope === 'failed' ? 'scope=failed' : 'scope=all';
        const plan = await json(`/api/test-runs/${runId}/rerun-plan?${query}`, RerunPlan);
        const res = await post(`/api/test-runs/${runId}/rerun`, body);
        expect(res.status).toBe(202);
        const started = RerunResponse.parse(await res.json());
        let detail = await json(`/api/test-runs/${started.run.id}`, TestRunDetailResponse);
        await until(async () => {
          detail = await json(`/api/test-runs/${started.run.id}`, TestRunDetailResponse);
          return detail.run.finishedAt !== null;
        }, 60_000);
        return { plan, detail };
      };
      const first = await rerunOnce(source.id, { scope: 'failed' });
      expect(first.detail.cases.map((c) => [c.title, c.result])).toEqual([
        ['İlan listesi', 'passed'],
        ['Sağlık ucu 404 döner', 'failed'],
      ]);
      const second = await rerunOnce(first.detail.run.id, { scope: 'all' });
      expect(second.detail.run.rerunOf).toBe(first.detail.run.id);
      // The second generation replays the ORIGINAL records: the OpenAPI document the source
      // loaded before "İlan listesi" (the first rerun loaded it unrecorded, as setup) is loaded
      // again, so the case runs instead of being blocked for a missing document.
      expect(second.plan.predictions!.map((p) => [p.title, p.outcome, p.code, p.reason])).toEqual([
        ['İlan listesi', 'will_run', null, null],
        ['Sağlık ucu 404 döner', 'will_run', null, null],
      ]);
      expect(second.detail.cases.map((c) => [c.title, c.result])).toEqual([
        ['İlan listesi', 'passed'],
        ['Sağlık ucu 404 döner', 'failed'],
      ]);
      // Parent and child: matched by the source case.
      const direct = await json(
        `/api/test-runs/${first.detail.run.id}/compare/${second.detail.run.id}`,
        RunComparison,
      );
      expect(direct).toMatchObject({ relation: 'rerun', matchedBy: 'source_case' });
      expect(direct.counts).toMatchObject({
        unchanged_pass: 1,
        unchanged_fail: 1,
        not_comparable: 0,
      });
      // Grandparent and grandchild: the chain is followed back to the original case.
      for (const [a, b] of [
        [source.id, second.detail.run.id],
        [second.detail.run.id, source.id],
      ] as const) {
        const chained = await json(`/api/test-runs/${a}/compare/${b}`, RunComparison);
        expect(chained).toMatchObject({ relation: 'rerun', matchedBy: 'source_case' });
        expect(chained.items.map((item) => item.key)).toEqual(before.cases.map((c) => c.id));
        expect(chained.counts).toMatchObject(
          a === source.id
            ? { fixed: 1, unchanged_fail: 1, not_comparable: 0 }
            : { new_failure: 1, unchanged_fail: 1, not_comparable: 0 },
        );
      }

      // A third generation, with the fault back: "İlan listesi" fails again, measured.
      await fetch(`${TARGET}/__control/fault`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'api_500', path: '/api/listings' }),
      });
      const third = await rerunOnce(second.detail.run.id, { scope: 'all' });
      expect(third.plan.predictions!.map((p) => p.outcome)).toEqual(['will_run', 'will_run']);
      expect(third.detail.cases.map((c) => c.result)).toEqual(['failed', 'failed']);
      const back = await json(
        `/api/test-runs/${second.detail.run.id}/compare/${third.detail.run.id}`,
        RunComparison,
      );
      expect(back.counts).toMatchObject({ new_failure: 1, unchanged_fail: 1 });
      await fetch(`${TARGET}/__control/clear`, { method: 'POST' });
    },
  );

  it(
    '[[run-login-fail]] rerun of a rerun: still blocked by the original setup, prediction = outcome',
    { timeout: 240_000 },
    async () => {
      await boot();
      const source = await runMarker('run-login-fail');
      const [login, failing] = (await json(`/api/test-runs/${source.id}`, TestRunDetailResponse))
        .cases;
      const rerun = async (runId: string) => {
        const plan = await json(
          `/api/test-runs/${runId}/rerun-plan?scope=all&allowSideEffects=1`,
          RerunPlan,
        );
        const res = await post(`/api/test-runs/${runId}/rerun`, {
          scope: 'all',
          allowSideEffects: true,
        });
        expect(res.status).toBe(202);
        const started = RerunResponse.parse(await res.json());
        let detail = await json(`/api/test-runs/${started.run.id}`, TestRunDetailResponse);
        await until(async () => {
          detail = await json(`/api/test-runs/${started.run.id}`, TestRunDetailResponse);
          return detail.run.finishedAt !== null;
        }, 60_000);
        return { plan, detail };
      };
      const first = await rerun(source.id);
      const second = await rerun(first.detail.run.id);
      for (const { plan, detail } of [first, second]) {
        expect(
          plan.predictions!.map((p) => [p.outcome, p.code, p.setupCaseId, p.setupCode]),
        ).toEqual([
          ['will_be_blocked', 'masked_value', null, null],
          ['will_be_blocked', 'setup_blocked', login!.id, 'masked_value'],
        ]);
        expect(detail.cases.map((c) => [c.result, c.resultReason])).toEqual(
          plan.predictions!.map((p) => ['blocked', p.reason]),
        );
      }
      expect(second.plan.predictions!.map((p) => p.reason)).toEqual(
        first.plan.predictions!.map((p) => p.reason),
      );
      expect(first.detail.cases.map((c) => c.id)).not.toContain(failing!.id);
    },
  );
});
