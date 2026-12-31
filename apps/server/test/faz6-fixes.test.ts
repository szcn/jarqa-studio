import { unlinkSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunReport, TestRunListResponse } from '@studio/contracts';
import { button, LocatorError } from './execution-fakes.ts';
import { blockedCase, ended, failedCase, get, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

/**
 * Fixes after the FAZ 6 interface session: evidence that vanished is seen when the report is
 * built (not only when read), and the run list shows the report's verdict.
 */

const report = async (w: World, runId: string): Promise<RunReport> => {
  const res = await get(w, `/api/test-runs/${runId}/report`);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return RunReport.parse(res.json());
};
const exportedJson = async (w: World, runId: string): Promise<RunReport> =>
  RunReport.parse((await get(w, `/api/test-runs/${runId}/report.json`)).json());
const html = async (w: World, runId: string): Promise<string> =>
  (await get(w, `/api/test-runs/${runId}/report.html`)).body;

/** What a report says about vanished evidence, everywhere it says it. */
function missingFacts(built: RunReport) {
  return {
    flagged: built.evidence.filter((e) => e.missing).map((e) => e.id),
    omitted: built.evidence.filter((e) => e.export === 'omitted_missing').map((e) => e.id),
    warned: built.warnings.filter((x) => x.code === 'evidence_missing').map((x) => x.evidenceId),
    counted: built.export!.counts.omitted_missing,
    available: built.metrics.find((m) => m.id === 'evidence_available')!.numerator,
    assertionGaps: built.assertions.flatMap((a) => a.missingEvidenceIds),
  };
}

describe('missing evidence is seen when the report is built', () => {
  it('a file deleted by hand shows at once in the report, the JSON and the HTML, cache or not', async () => {
    const w = await world();
    const c = w.caller();
    const run = await start(w, c);
    await uiCase(w, run.id, c);
    await uiCase(w, run.id, c, { title: 'İkinci giriş' });
    await w.tools.finish(run.id, { summary: '' }, c);

    const first = await report(w, run.id);
    // Cached: the same build answers again.
    expect((await report(w, run.id)).generatedAt).toBe(first.generatedAt);
    expect(missingFacts(first).flagged).toEqual([]);
    const shot = first.evidence.find((e) => e.type === 'screenshot' && e.export === 'embedded')!;
    expect(shot).toBeDefined();
    const before = first.metrics.find((m) => m.id === 'evidence_available')!;

    // Removed behind the server's back: no read, no retention, nothing marked the record.
    const record = w.execution.store.getEvidence(shot.id)!;
    unlinkSync(path.join(w.dataDir, ...record.relativePath.split('/')));
    expect(w.execution.store.getEvidence(shot.id)!.missing).toBe(false);

    // The very next report read sees it (the cache does not hide it), without reading content.
    const after = await report(w, run.id);
    expect(after.generatedAt).not.toBe(first.generatedAt);
    const facts = missingFacts(after);
    expect(facts).toMatchObject({
      flagged: [shot.id],
      omitted: [shot.id],
      warned: [shot.id],
      counted: 1,
      available: before.numerator - 1,
    });
    expect(facts.assertionGaps).toContain(shot.id);
    expect(w.execution.store.getEvidence(shot.id)!.missing).toBe(true);
    // The pass stays; the gap is said on the case.
    expect(after.verdict.overall).toBe('passed');
    expect(after.cases.some((x) => x.checks.evidenceAvailable === false)).toBe(true);

    // JSON and HTML say exactly the same.
    expect(missingFacts(await exportedJson(w, run.id))).toEqual(facts);
    const page = await html(w, run.id);
    expect(page).toContain('kanıt dosyası artık yok');
    expect(page.match(/data-export="omitted_missing"/g)).toHaveLength(1);
    expect(page).toContain(
      `data-metric="evidence_available">${facts.available} / ${after.evidence.length}<`,
    );
    // K-395: the header's own mark is not evidence.
    expect(page.replace(/<header class="marka">.*?<\/header>/s, '').match(/<img /g)).toHaveLength(
      after.evidence.filter((e) => e.export === 'embedded').length,
    );
    // And it stays cached from there on.
    expect((await report(w, run.id)).generatedAt).toBe(after.generatedAt);
  });

  it('a whole run directory removed: every record missing, the counts agree', async () => {
    const w = await world();
    const c = w.caller();
    const run = await start(w, c);
    await uiCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    const first = await report(w, run.id);
    expect(first.evidence.length).toBeGreaterThan(0);
    rmSync(path.join(w.dataDir, 'runs', run.id), { recursive: true, force: true });
    const gone = await report(w, run.id);
    const facts = missingFacts(gone);
    expect(facts.flagged).toHaveLength(first.evidence.length);
    expect(facts.counted).toBe(first.evidence.length);
    expect(facts.warned).toHaveLength(first.evidence.length);
    expect(facts.available).toBe(0);
    expect(missingFacts(await exportedJson(w, run.id))).toEqual(facts);
    const page = await html(w, run.id);
    expect(page.replace(/<header class="marka">.*?<\/header>/s, '')).not.toContain('<img');
    expect(page.match(/data-export="omitted_missing"/g)).toHaveLength(first.evidence.length);
  });
});

describe('the run list shows the report verdict', () => {
  it('list verdict == report verdict for passed, failed, no tests, blocked, technical error, technical end, cancelled and an unsound pass', async () => {
    const w = await world();
    const sqlite = w.app.studio.database.sqlite;
    const made: Record<string, string> = {};

    let c = w.caller();
    let run = await start(w, c, { title: 'Geçen' });
    await uiCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    made.passed = run.id;

    c = w.caller();
    run = await start(w, c, { title: 'Başarısız' });
    await uiCase(w, run.id, c);
    await failedCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    made.failed = run.id;

    c = w.caller();
    run = await start(w, c, { title: 'Testsiz' });
    await w.tools.finish(run.id, { summary: '' }, c);
    made.no_tests = run.id;

    c = w.caller();
    run = await start(w, c, { title: 'Engelli' });
    await blockedCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    made.blocked = run.id;

    c = w.caller();
    run = await start(w, c, { title: 'Teknik' });
    await w.tools.beginCase(
      run.id,
      { title: 'Sepet', kind: 'ui', technique: 'positive', requirement: null, expected: 'olur' },
      c,
    );
    await w.tools.open(run.id, '/cart', c);
    w.browser.onAct = () =>
      new LocatorError({ kind: 'not_found', message: 'Öğe yok', matches: 0, candidates: [] });
    await w.tools.act(run.id, { action: 'click', target: button('Öde') }, c).catch(() => {});
    w.browser.onAct = () => ({});
    await w.tools.endCase(run.id, {}, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    made.technical_error = run.id;

    c = w.caller();
    run = await start(w, c, { title: 'Durdurulan' });
    await uiCase(w, run.id, c);
    await w.execution.runs.stop(run.id);
    await ended(w, run.id);
    made.cancelled = run.id;

    // A stored "passed" the records do not support: a second passed case with no check at all.
    c = w.caller();
    run = await start(w, c, { title: 'Kontrolsüz geçti' });
    const sound = await uiCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    const columns = (
      sqlite.prepare("SELECT name FROM pragma_table_info('test_cases')").all() as { name: string }[]
    ).map((row) => row.name);
    const values = columns.map((name) =>
      name === 'id' ? '?' : name === 'idx' ? 'idx + 1' : name === 'title' ? "'Kontrolsüz'" : name,
    );
    sqlite
      .prepare(
        `INSERT INTO test_cases (${columns.join(', ')}) SELECT ${values.join(', ')} FROM test_cases WHERE id = ?`,
      )
      .run('unsound-case', sound.id);
    made.unsound = run.id;

    // A technical end of the run itself (provider, limit, infrastructure).
    c = w.caller();
    run = await start(w, c, { title: 'Teknik bitiş' });
    await uiCase(w, run.id, c);
    await w.tools.finish(run.id, { summary: '' }, c);
    sqlite
      .prepare("UPDATE test_runs SET state = 'error', state_reason = 'tavan' WHERE id = ?")
      .run(run.id);
    made.technical_end = run.id;

    const list = TestRunListResponse.parse((await get(w, '/api/test-runs?limit=50')).json()).items;
    const byId = new Map(list.map((item) => [item.id, item]));
    const seen: Record<string, [string | undefined, string]> = {};
    for (const [name, id] of Object.entries(made)) {
      const row = byId.get(id)!;
      const built = await report(w, id);
      // The same verdict, label and first reason; the stored result is still there as it was.
      expect(row.verdict, name).toBe(built.verdict.overall);
      expect(row.verdictLabel, name).toBe(built.verdict.label);
      expect(row.verdictReasonCode, name).toBe(built.verdict.reasons[0]?.code ?? null);
      expect(row.verdictReason, name).toBe(built.verdict.reasons[0]?.message ?? null);
      expect(row.result, name).toBe(built.verdict.result);
      seen[name] = [row.verdict, String(row.result)];
    }
    expect(seen).toEqual({
      passed: ['passed', 'passed'],
      failed: ['failed', 'failed'],
      // The finding: the stored result of a run without tests is "inconclusive"; the verdict
      // (list and report alike) is "no tests".
      no_tests: ['no_tests', 'inconclusive'],
      blocked: ['blocked', 'blocked'],
      technical_error: ['technical_error', 'error'],
      cancelled: ['cancelled', 'null'],
      unsound: ['inconclusive', 'passed'],
      technical_end: ['technical_error', 'passed'],
    });
    // A live run is in progress in both.
    c = w.caller();
    run = await start(w, c, { title: 'Süren' });
    const live = TestRunListResponse.parse(
      (await get(w, `/api/test-runs?q=${encodeURIComponent('Süren')}`)).json(),
    ).items[0]!;
    expect(live.verdict).toBe('in_progress');
    expect((await report(w, run.id)).verdict.overall).toBe('in_progress');
  });
});
