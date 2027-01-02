import { cpSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RunNarrative,
  RunReport,
  RunSnapshot,
  RunSummary,
  SNAPSHOT_ABSENT_NOTE,
  SNAPSHOT_CURRENT_NOTE,
  SnapshotDefinitionContent,
} from '@studio/contracts';
import type { Evidence } from '@studio/contracts';
import { openDatabase } from '../src/db/connection.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';
import { renderReportHtml } from '../src/reports/html.ts';
import { EMBED_MAX_BYTES, EMBED_TOTAL_MAX_BYTES, exportModes } from '../src/reports/report.ts';
import { sha256Of } from '../src/reports/store.ts';
import { expectApiError, post } from './chat-helpers.ts';
import { BASE_URL, button, LocatorError } from './execution-fakes.ts';
import { agentScript } from './fake-provider.ts';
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
import { startApp, tempDir } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';

const report = async (w: World, runId: string): Promise<RunReport> => {
  const res = await get(w, `/api/test-runs/${runId}/report`);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return RunReport.parse(res.json());
};
const snapshotOf = async (w: World, runId: string): Promise<RunSnapshot> =>
  RunSnapshot.parse((await get(w, `/api/test-runs/${runId}/snapshot`)).json());
const contentOf = async (w: World, runId: string, name: string) =>
  SnapshotDefinitionContent.parse(
    (await get(w, `/api/test-runs/${runId}/snapshot/definitions/skill/${name}`)).json(),
  );

/** The numbers of the counts table of the HTML export. */
function htmlCounts(html: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const match of html.matchAll(/data-count="([a-z]+)">(\d+)</g))
    out[match[1]!] = Number(match[2]);
  return out;
}

/**
 * The export must be inert and offline: nothing that loads, runs or links. Every recorded text
 * is escaped, so a raw `<` only ever opens a tag the renderer wrote: the tags and their
 * attributes are what is checked (an escaped `onerror=` inside a text or an `alt` is only text).
 */
const ALLOWED_TAGS = new Set(
  // K-386: `details` opens a test, `input` + `label` are the filters (CSS only, no form).
  'html head meta title style body main h1 h2 h3 h4 p div span strong em code pre table thead tbody tr th td dl dt dd ul ol li figure img figcaption section header footer br small details summary input label'.split(
    ' ',
  ),
);
function expectInert(html: string): void {
  expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
  const tags = [...html.slice('<!DOCTYPE html>'.length).matchAll(/<\/?([a-zA-Z0-9]+)([^>]*)>/g)];
  expect(tags.length).toBeGreaterThan(10);
  for (const [whole, name, rest] of tags) {
    expect(ALLOWED_TAGS.has(name!.toLowerCase()), whole).toBe(true);
    for (const attr of rest!.matchAll(/\s([a-zA-Z-]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g)) {
      const key = attr[1]!.toLowerCase();
      expect(key.startsWith('on'), whole).toBe(false);
      expect(
        ['href', 'action', 'srcset', 'poster', 'formaction', 'xlink:href'],
        whole,
      ).not.toContain(key);
      expect(attr[2] === undefined || attr[2].startsWith('"'), whole).toBe(true);
      if (key === 'src')
        expect(attr[2]).toMatch(/^"data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]*"$/);
    }
  }
  const css = [...html.matchAll(/<style>([^<]*)<\/style>/g)].map((m) => m[1]).join('');
  expect(css).not.toMatch(/url\(|@import|expression\(/i);
  expect(html).toContain(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`,
  );
}

describe('run snapshot', () => {
  it('keeps the versions and the content a run started with, whatever happens to the definitions', async () => {
    const w = await world();
    w.app.studio.skills.create(skillMd('ozel-kontrol', { body: 'ÖZGÜN-İÇERİK' }));
    const caller = w.caller();
    const run = await start(w, caller, {
      task: 'Formu sına',
      skills: ['form-validation', 'ozel-kontrol'],
    });
    // Recorded before the first step: the run has executed nothing yet.
    const early = await snapshotOf(w, run.id);
    expect(early).toMatchObject({ status: 'recorded', task: 'Formu sına' });
    expect(early.skills.map((s) => [s.name, s.source])).toEqual([
      ['form-validation', 'recorded'],
      ['ozel-kontrol', 'recorded'],
    ]);
    await uiCase(w, run.id, caller);
    await w.tools.finish(run.id, { summary: 'bitti' }, caller);

    const original = w.app.studio.skills.get('form-validation');
    const before = await snapshotOf(w, run.id);
    expect(before.environment).toMatchObject({
      name: 'Mağaza',
      baseUrl: BASE_URL,
      allowWrites: true,
    });
    expect(before.agents).toHaveLength(1);
    expect(before.agents[0]).toMatchObject({
      name: 'ui-test-expert',
      source: 'recorded',
      drift: 'same',
    });
    const form = before.skills.find((s) => s.name === 'form-validation')!;
    expect(form).toMatchObject({
      revision: 1,
      version: '1.0.0',
      drift: 'same',
      source: 'recorded',
    });
    expect(form.sha256).toBe(sha256Of(original.markdown));
    expect(before.plan).toBeNull();
    expect(before.scope).toBeNull();

    // A new revision, a deleted skill and a changed environment.
    w.app.studio.skills.update('form-validation', {
      markdown: original.markdown.replace('FORM-SKILL-GÖVDESİ', 'DEĞİŞMİŞ-GÖVDE'),
      baseRevision: original.skill.revision,
    });
    w.app.studio.skills.delete('ozel-kontrol');
    const environment = w.execution.environments.list()[0]!;
    await w.execution.environments.update(environment.id, {
      name: 'Yeni ad',
      baseUrl: environment.baseUrl,
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });

    const check = async (app: World): Promise<RunSnapshot> => {
      const after = await snapshotOf(app, run.id);
      expect(after.environment).toMatchObject({ name: 'Mağaza', allowWrites: true });
      const changed = after.skills.find((s) => s.name === 'form-validation')!;
      expect(changed).toMatchObject({
        revision: 1,
        version: '1.0.0',
        source: 'recorded',
        drift: 'changed',
        currentRevision: 2,
        sha256: form.sha256,
      });
      expect(after.skills.find((s) => s.name === 'ozel-kontrol')).toMatchObject({
        revision: 1,
        source: 'recorded',
        drift: 'deleted',
        currentRevision: null,
      });
      const text = await contentOf(app, run.id, 'form-validation');
      expect(text.markdown).toBe(original.markdown);
      expect(text.markdown).not.toContain('DEĞİŞMİŞ-GÖVDE');
      expect((await contentOf(app, run.id, 'ozel-kontrol')).markdown).toContain('ÖZGÜN-İÇERİK');
      const built = await report(app, run.id);
      expect(built.warnings.filter((x) => x.code === 'definition_changed')).toHaveLength(2);
      expect(built.snapshot).toEqual(after);
      expect(built.verdict.overall).toBe('passed');
      return after;
    };
    const after = await check(w);

    // The same after a restart: nothing of it lives in memory.
    await w.app.close();
    const restarted = await startApp({ dataDir: w.dataDir, config: { libraryDir: w.libraryDir } });
    await restarted.app.ready();
    expect(await check(restarted as unknown as World)).toEqual(after);
    expectApiError(
      await get(
        restarted as unknown as World,
        `/api/test-runs/${run.id}/snapshot/definitions/skill/yok`,
      ),
      404,
      'not_found',
    );
  });

  it('records, checks and evidence of a run cannot be rewritten', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller);
    await failedCase(w, run.id, caller);
    await w.tools.finish(run.id, { summary: '' }, caller);
    const sqlite = w.app.studio.database.sqlite;
    const refused = (sql: string): void => {
      expect(() => sqlite.prepare(sql).run(), sql).toThrow(/immutable|append-only/);
    };
    refused(`UPDATE assertions SET status = 'passed'`);
    refused(`UPDATE evidence SET title = 'x'`);
    refused(`UPDATE evidence SET sha256 = 'x', sensitive = 0`);
    refused(`UPDATE run_snapshots SET task = 'başka görev'`);
    refused(`UPDATE run_snapshots SET environment_json = '{}'`);
    refused(`UPDATE run_definitions SET revision = 9`);
    refused(`UPDATE definition_blobs SET content = 'x'`);
    refused(`UPDATE case_result_history SET to_result = 'passed'`);
    // The one thing that may change on an evidence record: its file went away.
    expect(sqlite.prepare('UPDATE evidence SET missing = 1').run().changes).toBeGreaterThan(0);
    expect((await report(w, run.id)).verdict.overall).toBe('failed');
  });

  it('a run recorded before FAZ 6 says so, and falls back to the current definitions', async () => {
    const dataDir = tempDir();
    const upTo7 = path.join(tempDir(), 'migrations');
    cpSync(MIGRATIONS_DIR, upTo7, { recursive: true });
    for (const file of readdirSync(upTo7)) if (file >= '0008') rmSync(path.join(upTo7, file));
    const old = openDatabase(dataDir, upTo7);
    const environment = {
      id: 'env-1',
      name: 'Mağaza',
      baseUrl: BASE_URL,
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
    };
    old.sqlite
      .prepare(
        `INSERT INTO test_runs (id, title, task, mode, state, result, agents_json, skills_json,
           environment_json, browser_json, limits_json, created_at, started_at, finished_at)
         VALUES ('old-run', 'Eski koşu', 'Girişi sına', 'agent', 'completed', 'passed', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        JSON.stringify([{ id: 'ui-test-expert', name: 'UI Test Expert', version: '2.0.0' }]),
        JSON.stringify([
          { name: 'form-validation', version: '0.9.0', revision: 1 },
          { name: 'silinmis-skill', version: '1.0.0', revision: 3 },
        ]),
        JSON.stringify(environment),
        JSON.stringify({
          engine: 'chromium',
          headless: true,
          viewport: { width: 1280, height: 720 },
          mobile: false,
          trace: true,
        }),
        JSON.stringify({ maxDurationMs: 60_000, maxSteps: 10, maxEvidenceBytes: 1000 }),
        '2026-11-01T10:00:00.000Z',
        '2026-11-01T10:00:01.000Z',
        '2026-11-01T10:00:09.000Z',
      );
    old.sqlite
      .prepare(
        `INSERT INTO test_cases (id, run_id, idx, title, kind, technique, expected, state, result, agent_id)
         VALUES ('old-case', 'old-run', 0, 'Giriş', 'ui', 'positive', 'olur', 'finished', 'passed', 'ui-test-expert')`,
      )
      .run();
    const before = old.sqlite.prepare('SELECT * FROM test_runs').all();
    await old.close();

    const w = await world({ dataDir });
    // The migration kept the run as it was and added nothing it could not know.
    const sqlite = w.app.studio.database.sqlite;
    expect(
      (sqlite.prepare('SELECT * FROM test_runs').all() as Record<string, unknown>[]).map(
        ({
          jira_key: jira,
          // FAZ 8 (K-258, K-259): nullable columns a pre-FAZ-8 run never had.
          graph_id: graphId,
          graph_task_id: graphTaskId,
          data_scope_json: dataScope,
          reverify_round: reverifyRound,
          // K-330: who gave the verdict (skill mode); an old run has none.
          verdict_source: verdictSource,
          agent_verdict_json: agentVerdict,
          // K-359: the knowledge settings a run started with; an old run has none.
          knowledge_json: knowledge,
          // The mobile builds of a run (`app.acquire`); an old run has none.
          app_builds_json: appBuilds,
          // K-385: the tested app's versions; an old run has none.
          app_versions_json: appVersions,
          // K-390: the devices a run drove; an old run has none.
          devices_json: devices,
          // K-441: the documents and designs behind a run; an old run has none.
          sources_json: sources,
          ...rest
        }) => {
          expect([
            jira,
            graphId,
            graphTaskId,
            dataScope,
            reverifyRound,
            verdictSource,
            agentVerdict,
            knowledge,
            appBuilds,
            appVersions,
            devices,
            sources,
          ]).toEqual(Array.from({ length: 12 }, () => null));
          return rest;
        },
      ),
    ).toEqual(before);
    expect(sqlite.prepare('SELECT count(*) AS n FROM run_snapshots').get()).toEqual({ n: 0 });

    const snapshot = await snapshotOf(w, 'old-run');
    expect(snapshot).toMatchObject({
      status: 'absent',
      note: SNAPSHOT_ABSENT_NOTE,
      capturedAt: null,
      task: 'Girişi sına',
      plan: null,
    });
    expect(SNAPSHOT_ABSENT_NOTE).toBe('anlık görüntü yok (FAZ 6 öncesi koşu)');
    expect(SNAPSHOT_CURRENT_NOTE).toBe('güncel tanımdan, kayıt anında saklanmamıştı');
    // Version and revision are what the run row said; the TEXT is today's and labelled so.
    const form = snapshot.skills.find((s) => s.name === 'form-validation')!;
    expect(form).toMatchObject({
      version: '0.9.0',
      revision: 1,
      source: 'current',
      note: SNAPSHOT_CURRENT_NOTE,
      sha256: null,
    });
    expect(snapshot.skills.find((s) => s.name === 'silinmis-skill')).toMatchObject({
      source: 'unavailable',
      drift: 'deleted',
    });
    expect(snapshot.agents[0]).toMatchObject({ name: 'ui-test-expert', source: 'current' });
    expect((await contentOf(w, 'old-run', 'form-validation')).markdown).toContain(
      'FORM-SKILL-GÖVDESİ',
    );
    expect((await contentOf(w, 'old-run', 'silinmis-skill')).markdown).toBeNull();

    const built = await report(w, 'old-run');
    const codes = built.warnings.map((x) => x.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'snapshot_absent',
        'definition_not_recorded',
        'definition_unavailable',
      ]),
    );
    // An old "passed" without any recorded check is not presented as a pass.
    expect(built.verdict).toMatchObject({ overall: 'inconclusive', result: 'passed' });
    expect(built.verdict.reasons.map((x) => x.code)).toEqual(['missing_required_check']);
    const html = (await get(w, '/api/test-runs/old-run/report.html')).body;
    expect(html).toContain(SNAPSHOT_ABSENT_NOTE);
    expect(html).toContain(SNAPSHOT_CURRENT_NOTE);
    // The list finds it too (search text is written at startup for old runs).
    expect((await get(w, '/api/test-runs?q=ESKİ')).json().items).toHaveLength(1);
  });
});

describe('run report', () => {
  it('agrees with the run row and the run summary, in the model, the JSON and the HTML', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller, { title: 'Karma koşu' });
    await uiCase(w, run.id, caller, { title: 'Giriş' });
    await failedCase(w, run.id, caller, { title: 'Başlık' });
    await blockedCase(w, run.id, caller);
    await uiCase(w, run.id, caller, { title: 'Çıkış' });
    await w.tools.finish(run.id, { summary: 'İki geçti.' }, caller);
    const before = rowsOf(w, run.id);

    const stored = w.execution.runs.get(run.id);
    const summary = RunSummary.parse((await get(w, `/api/test-runs/${run.id}/summary`)).json());
    const built = await report(w, run.id);
    expect(built.counts).toEqual(stored.counts);
    expect(built.counts).toEqual(summary.counts);
    expect(built.counts).toMatchObject({ total: 4, passed: 2, failed: 1, blocked: 1 });
    expect(built.verdict).toMatchObject({ overall: 'failed', result: stored.result });
    expect(stored.result).toBe('failed');
    expect(built.technical).toMatchObject({ state: 'completed', final: true, endedNormally: true });
    expect(built.run).toMatchObject({ kind: 'ui', mode: 'agent', rerunOf: null, reruns: [] });
    expect(built.cases.map((c) => [c.title, c.result, c.category])).toEqual([
      ['Giriş', 'passed', 'passed'],
      ['Başlık', 'failed', 'unverified_failure'],
      ['Ödeme', 'blocked', 'blocked'],
      ['Çıkış', 'passed', 'passed'],
    ]);
    // Per case the report says the same as the summary.
    expect(built.cases.map((c) => [c.id, c.result])).toEqual(
      summary.cases.map((c) => [c.id, c.result]),
    );
    const metric = (id: string) => built.metrics.find((m) => m.id === id)!;
    expect(metric('tests_passed')).toMatchObject({ numerator: 2, denominator: 4 });
    expect(metric('assertions_failed')).toMatchObject({ numerator: 1, denominator: 3 });
    expect(metric('assertions_passed').numerator).toBe(summary.assertions.passed);

    // Failure details: expected, actual, recorded steps, evidence; not labelled a product defect.
    expect(built.failures).toHaveLength(1);
    const failure = built.failures[0]!;
    expect(failure).toMatchObject({
      title: 'Başlık',
      category: 'unverified_failure',
      productDefect: false,
      expected: 'Çıkış düğmesi görünür',
      reproductionSource: 'recorded_steps',
      attempts: null,
    });
    expect(failure.actual).toContain('görünmüyor');
    expect(failure.reproduction.length).toBeGreaterThanOrEqual(2);
    expect(failure.failedAssertionIds).toHaveLength(1);
    expect(failure.evidenceIds.length).toBeGreaterThan(0);
    expect(built.sections.ui?.caseIds).toHaveLength(4);
    expect(built.sections.api).toBeNull();
    expect(built.traceability).toMatchObject({ source: 'none', coverage: null });
    expect(built.warnings.map((x) => x.code)).toContain('plan_absent');

    const json = await get(w, `/api/test-runs/${run.id}/report.json`);
    const exported = RunReport.parse(json.json());
    expect(exported.counts).toEqual(built.counts);
    expect(exported.verdict).toEqual(built.verdict);
    expect(exported.cases.map((c) => c.result)).toEqual(built.cases.map((c) => c.result));

    const page = await get(w, `/api/test-runs/${run.id}/report.html`);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['content-disposition']).toMatch(/^inline; filename="jarqa-rapor-/);
    expect(htmlCounts(page.body)).toEqual(built.counts);
    expect(page.body).toContain('data-verdict="failed"');
    expect(page.body).toContain('data-state="completed"');
    expect(page.body.match(/data-case="/g)).toHaveLength(4);
    expect(page.body.match(/data-failure="/g)).toHaveLength(1);
    expectInert(page.body);
    // Screenshots under the cap are inside the file.
    expect(page.body).toMatch(/<img alt="[^"]*" src="data:image\/png;base64,iVBORw0KGgo=">/);
    const download = await get(w, `/api/test-runs/${run.id}/report.html?download=1`);
    expect(download.headers['content-disposition']).toMatch(/^attachment;/);

    // Reading is all it did.
    expect(rowsOf(w, run.id)).toBe(before);
    expectApiError(await get(w, '/api/test-runs/yok/report'), 404, 'not_found');
    expectApiError(await get(w, '/api/test-runs/yok/report.html'), 404, 'not_found');
    expectApiError(await get(w, '/api/test-runs/yok/report.json'), 404, 'not_found');
  });

  it('tells zero tests, blocked, technical error, cancelled and missing evidence apart', async () => {
    const w = await world();
    const caller = (): ReturnType<World['caller']> => w.caller();

    // Zero tests.
    let c = caller();
    const empty = await start(w, c, { title: 'Boş' });
    await w.tools.finish(empty.id, { summary: '' }, c);
    const none = await report(w, empty.id);
    expect(none.verdict.overall).toBe('no_tests');
    expect(none.counts.total).toBe(0);
    expect(none.run.kind).toBe('none');
    expect(none.warnings.map((x) => x.code)).toContain('no_tests');
    expect(none.traceability.coverage).toBeNull();

    // Blocked.
    c = caller();
    const blocked = await start(w, c, { title: 'Engelli' });
    await blockedCase(w, blocked.id, c);
    await w.tools.finish(blocked.id, { summary: '' }, c);
    const blockedReport = await report(w, blocked.id);
    expect(blockedReport.verdict.overall).toBe('blocked');
    expect(blockedReport.failures).toEqual([]);

    // Technical error: the tool broke, the product was not judged.
    c = caller();
    const broken = await start(w, c, { title: 'Teknik' });
    await w.tools.beginCase(
      broken.id,
      { title: 'Sepet', kind: 'ui', technique: 'positive', requirement: null, expected: 'olur' },
      c,
    );
    await w.tools.open(broken.id, '/cart', c);
    w.browser.onAct = () =>
      new LocatorError({
        kind: 'not_found',
        message: 'Öğe bulunamadı',
        matches: 0,
        candidates: [],
      });
    await w.tools.act(broken.id, { action: 'click', target: button('Öde') }, c).catch(() => {});
    w.browser.onAct = () => ({});
    const closed = await w.tools.endCase(broken.id, {}, c);
    await w.tools.finish(broken.id, { summary: '' }, c);
    const technical = await report(w, broken.id);
    expect(closed.testCase.result).toBe('error');
    expect(technical.verdict.overall).toBe('technical_error');
    expect(technical.failures).toHaveLength(1);
    expect(technical.failures[0]).toMatchObject({
      category: 'technical',
      productDefect: false,
      label: 'Teknik arıza (ürün hatası değil)',
    });
    const technicalHtml = (await get(w, `/api/test-runs/${broken.id}/report.html`)).body;
    expect(technicalHtml).toContain('Bu kayıt ürün hatası DEĞİLDİR.');
    expect(technicalHtml).not.toContain('Ürün hatası (yinelemelerde tutarlı)');

    // Cancelled.
    c = caller();
    const stopped = await start(w, c, { title: 'Durdurulan' });
    await uiCase(w, stopped.id, c);
    await w.tools.beginCase(
      stopped.id,
      { title: 'Yarım', kind: 'ui', technique: 'positive', requirement: null, expected: 'olur' },
      c,
    );
    await w.execution.runs.stop(stopped.id);
    await ended(w, stopped.id);
    const cancelled = await report(w, stopped.id);
    expect(cancelled.technical).toMatchObject({ state: 'cancelled', endedNormally: false });
    expect(cancelled.verdict.overall).toBe('cancelled');
    expect(cancelled.counts).toMatchObject({ passed: 1, cancelled: 1 });

    // Missing evidence: the pass stays, the gap is said.
    c = caller();
    const kept = await start(w, c, { title: 'Kanıtsız' });
    await uiCase(w, kept.id, c);
    await w.tools.finish(kept.id, { summary: '' }, c);
    rmSync(path.join(w.dataDir, 'runs', kept.id), { recursive: true, force: true });
    w.execution.store.markRunEvidenceMissing(kept.id);
    const gone = await report(w, kept.id);
    expect(gone.verdict.overall).toBe('passed');
    expect(gone.cases[0]!.checks).toMatchObject({ evidenceLinked: true, evidenceAvailable: false });
    expect(gone.evidence.every((e) => e.export === 'omitted_missing')).toBe(true);
    expect(gone.warnings.map((x) => x.code)).toContain('evidence_missing');
    expect(gone.assertions[0]!.missingEvidenceIds).toHaveLength(1);
    const goneHtml = (await get(w, `/api/test-runs/${kept.id}/report.html`)).body;
    expect(goneHtml).toContain('kanıt dosyası artık yok');
    // K-395: the header's own marks are pictures too; no evidence picture is in the file.
    expect(goneHtml.replace(/<header class="marka">.*?<\/header>/s, '')).not.toContain('<img');

    // Five runs, five different verdicts.
    expect(
      new Set([none, blockedReport, technical, cancelled, gone].map((x) => x.verdict.overall)).size,
    ).toBe(5);

    // A live run is "in progress", not a verdict.
    c = caller();
    const live = await start(w, c, { title: 'Süren' });
    await uiCase(w, live.id, c);
    const running = await report(w, live.id);
    expect(running.verdict.overall).toBe('in_progress');
    expect(running.technical.final).toBe(false);
    expect(running.warnings.map((x) => x.code)).toContain('run_not_final');
  });

  it('keeps the first failure, the verification attempts and a retraction as separate records', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller);
    const target = await failedCase(w, run.id, caller);
    // Verified: fails again in both replays.
    w.browser.onAssert = () => ({ status: 'failed', reason: 'görünmüyor' });
    await w.tools.verify(
      run.id,
      { caseId: target.id, attempts: 2, allowSideEffects: false },
      caller,
    );
    w.browser.onAssert = () => ({});
    const verified = await report(w, run.id);
    expect(verified.cases[0]).toMatchObject({ result: 'failed', category: 'product_defect' });
    expect(verified.failures[0]).toMatchObject({
      category: 'product_defect',
      productDefect: true,
      attempts: { count: 2, failures: 2 },
    });
    // Attempts are listed, and are not tests.
    expect(verified.counts.total).toBe(1);
    expect(
      verified.cases[0]!.attempts.map((a) => [a.kind, a.ordinal, a.result, a.outcome]),
    ).toEqual([
      ['first', 1, 'failed', null],
      ['verification', 1, null, 'reproduced'],
      ['verification', 2, null, 'reproduced'],
    ]);
    expect(verified.metrics.find((m) => m.id === 'verification_attempts')).toMatchObject({
      numerator: 2,
      denominator: 2,
    });

    await w.tools.finish(run.id, { summary: '' }, caller);
    const assertionsBefore = w.app.studio.database.sqlite
      .prepare('SELECT * FROM assertions WHERE run_id = ?')
      .all(run.id);
    w.execution.runs.retractByUser(
      run.id,
      target.id,
      'Beklenen düğme adı yanlış yazılmıştı; ürün doğru.',
    );
    const retracted = await report(w, run.id);
    const item = retracted.cases[0]!;
    expect(item).toMatchObject({ result: 'inconclusive', category: 'test_error', retracted: true });
    // The original record is still there.
    expect(item.firstFailure).not.toBeNull();
    expect(item.firstFailure!.assertionIds).toHaveLength(1);
    expect(item.attempts[0]).toMatchObject({ kind: 'first', result: 'failed' });
    expect(item.history.map((h) => [h.cause, h.fromResult, h.toResult])).toEqual([
      ['closed', null, 'failed'],
      ['verified', 'failed', 'failed'],
      ['retracted', 'failed', 'inconclusive'],
    ]);
    expect(
      w.app.studio.database.sqlite.prepare('SELECT * FROM assertions WHERE run_id = ?').all(run.id),
    ).toEqual(assertionsBefore);
    expect(retracted.failures[0]).toMatchObject({
      category: 'test_error',
      productDefect: false,
      retracted: true,
    });
    expect(retracted.verdict.overall).toBe('inconclusive');
    expect(retracted.counts).toEqual(w.execution.runs.get(run.id).counts);
    const html = (await get(w, `/api/test-runs/${run.id}/report.html`)).body;
    expect(html).toContain('Geri çekildi (test tanımı hatalıydı)');
    expect(html).toContain('Sonuç geçmişi');
  });

  it('shows API exchanges, contract differences and UI–API comparisons as their own sections', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller, { title: 'Karma' });
    await w.tools.beginCase(
      run.id,
      { title: 'Liste', kind: 'api', technique: 'positive', requirement: null, expected: '200' },
      caller,
    );
    w.http.onRequest = () => ({ status: 500, json: { error: 'patladı' } });
    const listed = await w.tools.request(
      run.id,
      {
        description: 'İlan listesi',
        spec: { method: 'GET', url: '/api/items' },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await w.tools.endCase(run.id, {}, caller);
    await w.tools.beginCase(
      run.id,
      { title: 'Sayı', kind: 'ui_api', technique: 'positive', requirement: null, expected: 'eşit' },
      caller,
    );
    w.http.onRequest = () => ({ json: { total: 35 } });
    const counted = await w.tools.request(
      run.id,
      {
        description: 'Toplam',
        spec: { method: 'GET', url: '/api/items?page=1' },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await w.tools.open(run.id, '/listings', caller);
    w.browser.onRead = () => '34';
    await w.tools.compare(
      run.id,
      {
        description: 'Sayfadaki toplam API ile aynı',
        ui: { target: button('Toplam'), read: 'text' },
        api: { stepId: counted.step.id, path: 'total' },
      },
      caller,
    );
    await w.tools.endCase(run.id, {}, caller);
    await w.tools.finish(run.id, { summary: '' }, caller);

    const built = await report(w, run.id);
    expect(built.run.kind).toBe('mixed');
    const api = built.sections.api!;
    expect(api.caseIds).toHaveLength(2);
    expect(api.exchanges).toHaveLength(2);
    expect(api.exchanges[0]).toMatchObject({
      evidenceId: listed.evidence.id,
      method: 'GET',
      status: 500,
      unavailable: null,
    });
    expect(api.exchanges[0]!.responseBody).toContain('patladı');
    expect(api.contractChecked).toBe(false);
    const mixed = built.sections.mixed!;
    expect(mixed.comparisons).toHaveLength(1);
    expect(mixed.comparisons[0]).toMatchObject({ status: 'failed', uiValue: '34', apiValue: 35 });
    const html = (await get(w, `/api/test-runs/${run.id}/report.html`)).body;
    for (const heading of [
      'API testleri',
      'Arayüz–API tutarlılığı',
      'HTTP alışverişleri (maskeli)',
    ])
      expect(html).toContain(heading);
    expect(html).toContain('Bu koşuda sözleşme doğrulaması yapılmadı.');
    expectInert(html);
  });
});

describe('report export', () => {
  const CANARY = {
    password: 'KANARYA-Parola-9f3!x',
    bearer: 'KANARYAbearer0a1b2c3d4e5f',
    cookie: 'KANARYAcookie7788aabb',
    apiKey: 'KANARYAkey5566ccdd',
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJrYW5hcnlhIjoiMTIzNDU2Nzg5MCJ9.KANARYAimza0011',
  };

  it('no password, bearer token, cookie or API key reaches the JSON or the HTML bytes', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller, {
      title: `Giriş ?api_key=${CANARY.apiKey}`,
      task: `Şu hesapla gir: parola: ${CANARY.password} ve Authorization: Bearer ${CANARY.bearer}`,
    });
    await w.tools.beginCase(
      run.id,
      {
        title: `Oturum Cookie: sid=${CANARY.cookie}`,
        kind: 'ui_api',
        technique: 'positive',
        requirement: `token ${CANARY.jwt}`,
        expected: `password=${CANARY.password} kabul edilir`,
      },
      caller,
    );
    await w.tools.open(run.id, `/login?api_key=${CANARY.apiKey}&next=/home`, caller);
    await w.tools.act(
      run.id,
      { action: 'fill', target: { locator: { label: 'Parola' } }, value: CANARY.password },
      caller,
    );
    // The fake engine stores the response as it came: only the export layer can catch these.
    w.http.onRequest = () => ({
      json: {
        access_token: CANARY.jwt,
        user: { password: CANARY.password, note: `Set-Cookie: sid=${CANARY.cookie}; Path=/` },
        debug: `Authorization: Bearer ${CANARY.bearer}`,
      },
    });
    await w.tools.request(
      run.id,
      {
        description: `Giriş isteği x-api-key: ${CANARY.apiKey}`,
        spec: {
          method: 'POST',
          url: `/api/login?api_key=${CANARY.apiKey}`,
          headers: {
            Authorization: `Bearer ${CANARY.bearer}`,
            Cookie: `sid=${CANARY.cookie}`,
            'X-Api-Key': CANARY.apiKey,
          },
          json: { email: 'ayse@example.test', password: CANARY.password },
        },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    w.browser.onAssert = () => ({
      status: 'failed',
      actual: `Bearer ${CANARY.bearer}`,
      reason: `sayfada "password: ${CANARY.password}" yazıyor`,
    });
    await w.tools.assertUi(
      run.id,
      { description: 'Çıkış görünür', spec: { type: 'visible', target: button('Çıkış') } },
      caller,
    );
    w.browser.onAssert = () => ({});
    await w.tools.endCase(run.id, {}, caller);
    await w.tools.finish(
      run.id,
      { summary: `Bitti. Cookie: sid=${CANARY.cookie} ve api_key=${CANARY.apiKey}` },
      caller,
    );

    const json = (await get(w, `/api/test-runs/${run.id}/report.json`)).rawPayload;
    const html = (await get(w, `/api/test-runs/${run.id}/report.html`)).rawPayload;
    // The test is only worth something if the canaries really are in the stored run.
    const stored =
      rowsOf(w, run.id) +
      JSON.stringify(
        w.execution.runs.evidence(run.id, {}).filter((e: Evidence) => e.type === 'http_exchange'),
      );
    expect(stored).toContain(CANARY.cookie);
    for (const [name, value] of Object.entries(CANARY)) {
      for (const [kind, bytes] of [
        ['json', json],
        ['html', html],
      ] as const) {
        expect(bytes.includes(Buffer.from(value, 'utf8')), `${name} in ${kind}`).toBe(false);
        expect(
          bytes.includes(Buffer.from(encodeURIComponent(value), 'utf8')),
          `${name} in ${kind} (encoded)`,
        ).toBe(false);
        expect(
          bytes.includes(Buffer.from(Buffer.from(value).toString('base64'), 'utf8')),
          `${name} in ${kind} (base64)`,
        ).toBe(false);
      }
    }
    expect(json.toString('utf8')).toContain('••••••');
    // The snapshot keeps the task masked, also in the application's own view.
    const snapshot = (await get(w, `/api/test-runs/${run.id}/snapshot`)).body;
    for (const value of [CANARY.password, CANARY.bearer, CANARY.apiKey])
      expect(snapshot).not.toContain(value);
    // What is not a secret is still there to read.
    // (The fake HTTP engine stores no request body; the response body is stored.)
    expect(html.toString('utf8')).toContain('access_token');
    expect(html.toString('utf8')).toContain('next=/home');
    expectInert(html.toString('utf8'));

    // The narrative's model sees the same sanitised data.
    w.provider.script = agentScript(w.provider, [
      { structured: { summary: [], recommendations: [] } },
    ]);
    await post(w.app, `/api/test-runs/${run.id}/report/narrative`, {});
    await w.app.studio.reports.narrative.settled(run.id);
    const prompt = w.provider.calls.at(-1)!.prompt;
    expect(prompt).toContain('Rapor özeti');
    for (const value of Object.values(CANARY)) expect(prompt).not.toContain(value);
  });

  it('escapes everything a run recorded: markup, attribute breakers, script addresses', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller, {
      title: '<script>alert("başlık")</script>',
      task: '</pre><script src="https://evil.example/x.js"></script><img src=x onerror=alert(1)>',
    });
    await w.tools.beginCase(
      run.id,
      {
        title: '"><img src=x onerror=alert(2)>',
        kind: 'ui',
        technique: 'positive',
        requirement: "' onmouseover='alert(3)",
        expected: 'javascript:alert(4)',
      },
      caller,
    );
    await w.tools.open(run.id, '/login', caller);
    w.browser.onAssert = () => ({
      status: 'failed',
      actual: '<a href="javascript:alert(5)">tıkla</a>',
      reason: '<style>body{display:none}</style><link rel=stylesheet href=//evil.example/a.css>',
    });
    await w.tools.assertUi(
      run.id,
      {
        description: '<iframe src="https://evil.example"></iframe>',
        spec: {
          type: 'text',
          target: button('X'),
          expected: 'data:text/html,<script>6</script>',
          match: 'equals',
        },
      },
      caller,
    );
    w.browser.onAssert = () => ({});
    await w.tools.endCase(run.id, {}, caller);
    await w.tools.finish(run.id, { summary: '<svg onload=alert(7)>' }, caller);

    const html = (await get(w, `/api/test-runs/${run.id}/report.html`)).body;
    expectInert(html);
    expect(html).not.toMatch(
      /<(img|svg|style|a)\b[^>]*(onerror|onload|javascript:|evil\.example)/i,
    );
    expect(html.match(/<style>/g)).toHaveLength(1);
    expect(html).not.toContain('<svg');
    // The text is there, as text.
    expect(html).toContain('&lt;script&gt;alert(&quot;başlık&quot;)&lt;/script&gt;');
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(2)&gt;');
    expect(html).toContain('javascript:alert(4)');
    expect(html).toContain('&#39; onmouseover=&#39;alert(3)');
    // The title element cannot be closed from inside.
    expect(html).toMatch(/<title>[^<]*&lt;script&gt;[^<]*<\/title>/);
  });

  it('leaves sensitive and oversized evidence out, and says so', async () => {
    const evidence = (id: string, overrides: Partial<Evidence>): Evidence => ({
      id,
      runId: 'r',
      caseId: null,
      stepId: null,
      agentId: null,
      type: 'screenshot',
      title: id,
      mediaType: 'image/png',
      sizeBytes: 1000,
      sha256: 'x'.repeat(64),
      relativePath: `runs/r/screenshots/${id}.png`,
      missing: false,
      sensitive: false,
      metadata: {},
      createdAt: '2026-12-01T00:00:00.000Z',
      ...overrides,
    });
    const half = Math.floor(EMBED_MAX_BYTES * 0.9);
    const many = Array.from({ length: Math.ceil(EMBED_TOTAL_MAX_BYTES / half) + 1 }, (_, i) =>
      evidence(`m${i}`, { sizeBytes: half }),
    );
    const modes = exportModes([
      evidence('ok', {}),
      evidence('secret', { sensitive: true }),
      evidence('big', { sizeBytes: EMBED_MAX_BYTES + 1 }),
      evidence('gone', { missing: true }),
      evidence('trace', { type: 'trace', mediaType: 'application/zip', sensitive: true }),
      evidence('storage', { type: 'log', mediaType: 'application/json', sensitive: true }),
      evidence('exchange', { type: 'http_exchange', mediaType: 'application/json' }),
      evidence('svg', { mediaType: 'image/svg+xml' }),
      ...many,
    ]);
    expect(Object.fromEntries([...modes].filter(([id]) => !id.startsWith('m')))).toEqual({
      ok: 'embedded',
      secret: 'omitted_sensitive',
      big: 'omitted_large',
      gone: 'omitted_missing',
      trace: 'omitted_sensitive',
      storage: 'omitted_sensitive',
      exchange: 'referenced',
      svg: 'referenced',
    });
    // The total cap: the last screenshots are left out, never silently.
    expect(modes.get('m0')).toBe('embedded');
    expect(modes.get(`m${many.length - 1}`)).toBe('omitted_large');

    // In a real run: a sensitive screenshot is a placeholder in the file.
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller);
    await uiCase(w, run.id, caller);
    await w.tools.finish(run.id, { summary: '' }, caller);
    const built = (await w.app.studio.reports.exported(run.id))!;
    const shot = built.evidence.find((e) => e.type === 'screenshot')!;
    const html = renderReportHtml(
      {
        ...built,
        evidence: built.evidence.map((e) =>
          e.id === shot.id ? { ...e, sensitive: true, export: 'omitted_sensitive' as const } : e,
        ),
        failures: [],
      },
      // K-395: a value the header's own mark cannot hold by chance.
      new Map([[shot.id, { mediaType: 'image/png', base64: 'c2Vuc2l0aXZlLXNob3Q=' }]]),
    );
    expect(html).toContain('hassas kanıt dışa aktarılmadı');
    expect(html).not.toContain('c2Vuc2l0aXZlLXNob3Q=');
    const large = renderReportHtml({
      ...built,
      evidence: built.evidence.map((e) => ({ ...e, export: 'omitted_large' as const })),
    });
    expect(large).toContain('büyük kanıt dışa aktarılmadı');
    expect(large.replace(/<header class="marka">.*?<\/header>/s, '')).not.toContain('<img');
    // Traces and browser state never travel: the run's trace is marked, not embedded.
    const trace = built.evidence.find((e) => e.type === 'trace');
    if (trace) expect(trace.export).toBe('omitted_sensitive');
  });
});

describe('report narrative', () => {
  async function failingRun(w: World): Promise<string> {
    const caller = w.caller();
    const run = await start(w, caller);
    await uiCase(w, run.id, caller);
    await failedCase(w, run.id, caller);
    await w.tools.finish(run.id, { summary: '' }, caller);
    return run.id;
  }
  const narrative = async (w: World, runId: string): Promise<RunNarrative> =>
    RunNarrative.parse((await get(w, `/api/test-runs/${runId}/report/narrative`)).json());

  it('the base report does not depend on the provider', async () => {
    const w = await world({ providers: [] });
    const runId = await failingRun(w);
    expect(await narrative(w, runId)).toMatchObject({
      status: 'none',
      summary: [],
      references: [],
    });
    const res = await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    expect(res.statusCode).toBe(200);
    expect(RunNarrative.parse(res.json())).toMatchObject({
      status: 'provider_unavailable',
      summary: [],
      model: null,
    });
    expect((await narrative(w, runId)).status).toBe('provider_unavailable');
    // Report, JSON and HTML open all the same.
    expect((await report(w, runId)).verdict.overall).toBe('failed');
    expect((await get(w, `/api/test-runs/${runId}/report.json`)).statusCode).toBe(200);
    const html = await get(w, `/api/test-runs/${runId}/report.html`);
    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('Claude anlatımı bu dosyaya dahil değildir');
  });

  it('a signed-out provider is a state too, not an error', async () => {
    const w = await world();
    const runId = await failingRun(w);
    // Signed out after the run: the narrative looks again instead of trusting the cached state.
    w.provider.discovery = {
      ...w.provider.discovery,
      state: 'authentication_required',
      authenticated: false,
      detail: 'Giriş gerekli.',
    };
    const callsBefore = w.provider.calls.length;
    const res = await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    expect(res.statusCode).toBe(200);
    expect(RunNarrative.parse(res.json())).toMatchObject({
      status: 'provider_unavailable',
      error: 'Giriş gerekli.',
    });
    expect(w.provider.calls).toHaveLength(callsBefore);
    expect((await narrative(w, runId)).status).toBe('provider_unavailable');

    // Signed in again: the stored "unavailable" reads as "none" and a new generation can start.
    const events: { type: string; testRunId: string | null; payload: unknown }[] = [];
    w.app.studio.bus.subscribe((e) => events.push(e));
    w.provider.discovery = {
      ...w.provider.discovery,
      state: 'connected',
      authenticated: true,
      detail: null,
    };
    expect((await post(w.app, '/api/providers/claude-local/check', {})).statusCode).toBe(200);
    expect(await narrative(w, runId)).toMatchObject({ status: 'none', error: null });
    w.provider.script = agentScript(w.provider, [
      {
        structured: {
          summary: [{ text: 'Başlık testi kaldı.', refs: ['C2'] }],
          recommendations: [],
        },
      },
    ]);
    const again = await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    expect(again.statusCode).toBe(202);
    await w.app.studio.reports.narrative.settled(runId);
    const ready = await narrative(w, runId);
    expect(ready.status).toBe('ready');
    // Every stored change was announced, scoped to the run; the client need not poll.
    const announced = events.filter((e) => e.type === 'report.narrative.updated');
    expect(announced.map((e) => (e.payload as { status: string }).status)).toEqual([
      'generating',
      'ready',
    ]);
    for (const e of announced) expect(e.testRunId).toBe(runId);
    expect(announced[1]!.payload).toMatchObject({
      testRunId: runId,
      generatedAt: ready.generatedAt,
      model: ready.model,
    });

    // Signed out again: POST is allowed from `ready` too and says so, keeping the narrative.
    w.provider.discovery = { ...w.provider.discovery, state: 'authentication_required' };
    const down = await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    expect(RunNarrative.parse(down.json()).status).toBe('provider_unavailable');
    expect((await narrative(w, runId)).status).toBe('ready');
  });

  it('a failed narrative can be generated again', async () => {
    const w = await world();
    const runId = await failingRun(w);
    // One answer per generation: the first cites nothing real, the second does.
    const answers = [
      { summary: [{ text: 'Dayanaksız.', refs: ['Z1'] }], recommendations: [] },
      { summary: [{ text: 'Başlık testi kaldı.', refs: ['C2'] }], recommendations: [] },
    ];
    let call = 0;
    w.provider.script = (input, n) =>
      agentScript(w.provider, [{ structured: answers[Math.min(call++, 1)] }])(input, n);
    await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    await w.app.studio.reports.narrative.settled(runId);
    expect((await narrative(w, runId)).status).toBe('failed');
    const retry = await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    expect(retry.statusCode).toBe(202);
    await w.app.studio.reports.narrative.settled(runId);
    expect((await narrative(w, runId)).status).toBe('ready');
  });

  it('keeps only statements that cite records of the report', async () => {
    const w = await world();
    const runId = await failingRun(w);
    const built = await report(w, runId);
    w.provider.script = agentScript(w.provider, [
      {
        structured: {
          summary: [
            { text: 'Giriş testi geçti.', refs: ['C1'] },
            { text: 'Başlık testi başarısız: düğme görünmüyor.', refs: ['C2', 'A1', 'E1', 'E999'] },
            { text: 'Ödeme akışı da bozuk.', refs: ['C9', 'uydurma'] },
            { text: 'Başvurusuz bir iddia.', refs: [] },
          ],
          recommendations: [{ text: 'Düğmenin adını denetleyin.', refs: ['C2'] }],
        },
      },
    ]);
    const res = await post(w.app, `/api/test-runs/${runId}/report/narrative`, { model: 'alpha' });
    expect(res.statusCode).toBe(202);
    expect(RunNarrative.parse(res.json()).status).toBe('generating');
    await w.app.studio.reports.narrative.settled(runId);

    const ready = await narrative(w, runId);
    expect(ready).toMatchObject({
      status: 'ready',
      providerKind: 'claude-local',
      model: 'alpha',
      droppedStatements: 2,
      stale: false,
      error: null,
    });
    expect(ready.generatedAt).not.toBeNull();
    expect(ready.summary.map((s) => s.text)).toEqual([
      'Giriş testi geçti.',
      'Başlık testi başarısız: düğme görünmüyor.',
    ]);
    expect(ready.summary[1]!.droppedCitations).toBe(1);
    // Every citation is an id of the report, with the report's own label.
    const known = new Set([
      ...built.cases.map((c) => c.id),
      ...built.assertions.map((a) => a.id),
      ...built.evidence.map((e) => e.id),
    ]);
    const citations = [...ready.summary, ...ready.recommendations].flatMap((s) => s.citations);
    expect(citations.length).toBeGreaterThanOrEqual(5);
    for (const citation of citations) expect(known.has(citation.id), citation.id).toBe(true);
    expect(ready.summary[0]!.citations[0]).toEqual({
      kind: 'case',
      id: built.cases[0]!.id,
      label: 'Giriş',
    });
    // The evidence the statements cite, once each, with the report's own name.
    const e1 = built.evidence.filter((e) => !e.sensitive)[0]!;
    expect(ready.references).toEqual([{ evidenceId: e1.id, label: e1.title }]);
    // The model was asked without tools, with the digest only.
    const call = w.provider.calls.at(-1)!;
    expect(call.profile?.tools).toEqual([]);
    expect(call.ephemeral).toBe(true);
    expect(call.prompt).not.toContain(built.cases[0]!.id);

    // The narrative is stored apart: the report is the same with and without it.
    const again = await report(w, runId);
    expect({ ...again, generatedAt: '' }).toEqual({ ...built, generatedAt: '' });
    expect(JSON.stringify(again)).not.toContain('Düğmenin adını denetleyin');

    // The run's records moved on (a retraction): the narrative says it is out of date.
    w.execution.runs.retractByUser(
      runId,
      built.cases[1]!.id,
      'Beklenen düğme adı yanlıştı; ürün doğru.',
    );
    expect((await narrative(w, runId)).stale).toBe(true);
  });

  it('fails cleanly when the model answers nothing usable, and refuses a live run', async () => {
    const w = await world();
    const runId = await failingRun(w);
    w.provider.script = agentScript(w.provider, [
      { structured: { summary: [{ text: 'Uydurma.', refs: ['Z1'] }], recommendations: [] } },
    ]);
    await post(w.app, `/api/test-runs/${runId}/report/narrative`, {});
    await w.app.studio.reports.narrative.settled(runId);
    const failed = await narrative(w, runId);
    expect(failed).toMatchObject({ status: 'failed', summary: [], droppedStatements: 1 });
    expect(failed.error).toMatch(/rapordaki bir kayda dayanmıyordu/);

    const caller = w.caller();
    const live = await start(w, caller);
    expectApiError(
      await post(w.app, `/api/test-runs/${live.id}/report/narrative`, {}),
      409,
      'conflict',
    );
    expectApiError(await post(w.app, '/api/test-runs/yok/report/narrative', {}), 404, 'not_found');
    expectApiError(
      await post(w.app, `/api/test-runs/${runId}/report/narrative`, { extra: 1 }),
      400,
      'validation_failed',
    );
  });
});
