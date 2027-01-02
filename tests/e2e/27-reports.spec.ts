import type { Page } from '@playwright/test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RunReport, type TestRun } from '../../packages/contracts/src/index.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll, overlaySettled, serverSkill } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  isTerminal,
  serverAssertions,
  serverEvidence,
  serverRun,
  startRun,
  stopRun,
  stopTarget,
  TARGET_PASSWORD,
  waitForRunState,
  type RunMarkerName,
} from './helpers/faz4.ts';
import {
  clearFaults,
  downloadExport,
  fault,
  htmlFacts,
  metricsOf,
  openRecord,
  openReport,
  reportPage,
  rerunAndWait,
  serverExport,
  serverList,
  serverNarrative,
  serverReport,
  serverRerunPlan,
  startFaultTarget,
  uiCounts,
  uiMetrics,
} from './helpers/faz6.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';
import { SINGLE_PORT } from './helpers/ports.ts';
import { startBackend, type Backend } from './helpers/server.ts';

/**
 * FAZ 6 — run history and reports, in the browser (`faz6.md` "Kabul" 1, 2, 4 and 5; 3 and 6 are
 * in 28-rerun-compare). The runs are REAL: the scripted model drives the real execution engine
 * against "Pazar", and where a test needs the product to fail, the target itself is made to
 * fail (`/__control/fault`). Every number a test reads on the page is compared with the
 * server's report (`GET …/report`), with the run's own records (`GET …`, `…/assertions`) and
 * with both downloaded files.
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 150_000 });
test.beforeAll(async () => {
  target = await startFaultTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

const RESULTS = [
  'passed',
  'failed',
  'blocked',
  'skipped',
  'inconclusive',
  'error',
  'cancelled',
] as const;

/** The page shows this report: technical ending, verdict, every count and every metric. */
async function expectPageShows(page: Page, report: RunReport): Promise<void> {
  await expect(reportPage(page)).toHaveAttribute('data-verdict', report.verdict.overall);
  await expect(page.getByTestId('report-decision')).toHaveAttribute(
    'data-verdict',
    report.verdict.overall,
  );
  await expect(page.getByTestId('report-technical')).toHaveAttribute(
    'data-state',
    report.technical.state,
  );
  for (const reason of report.verdict.reasons)
    await expect(page.getByTestId('report-verdict-reasons')).toContainText(reason.message);
  expect(await uiCounts(page)).toEqual(report.counts);
  expect(await uiMetrics(page)).toEqual(metricsOf(report));
  for (const testCase of report.cases) {
    const row = page.getByTestId(`report-case-${testCase.id}`);
    await expect(row).toHaveAttribute('data-result', testCase.result ?? 'none');
    await expect(row).toHaveAttribute('data-category', testCase.category);
  }
}

/**
 * From the report page just checked: the runs list names the same verdict in the same words
 * (`verdict`, not the result the run record holds), with the report's first reason as the
 * hover text. The recorded result stays visible beside it and keeps the row's `data-result`.
 */
async function expectListShowsVerdict(page: Page, baseUrl: string, report: RunReport) {
  const label = (await page.getByTestId('report-verdict-overall').textContent())!.trim();
  const listed = (await serverList(baseUrl, '?limit=100')).items.find(
    (item) => item.id === report.run.id,
  )!;
  expect(listed.verdict).toBe(report.verdict.overall);
  expect(listed.verdictLabel).toBe(label);
  expect(listed.verdictReasonCode ?? null).toBe(report.verdict.reasons[0]?.code ?? null);
  await page.getByTestId('report-back-runs').click();
  const row = page.getByTestId(`run-row-${report.run.id}`);
  await expect(row).toHaveAttribute('data-verdict', report.verdict.overall);
  await expect(row).toHaveAttribute('data-result', listed.result ?? 'none');
  const verdict = row.getByTestId('run-verdict');
  await expect(verdict).toHaveText(label);
  if (listed.verdictReason) await expect(verdict).toHaveAttribute('title', listed.verdictReason);
  await expect(row.getByTestId('run-result')).toHaveAttribute(
    'data-result',
    listed.result ?? 'none',
  );
  return { label, listed, row };
}

/** The run's own records, counted here: what the report's numbers must come from. */
async function recordCounts(baseUrl: string, runId: string) {
  const detail = await serverRun(baseUrl, runId);
  const assertions = (await serverAssertions(baseUrl, runId)).filter(
    (item) => item.source === 'deterministic',
  );
  const counts: Record<string, number> = { total: detail.cases.length, open: 0 };
  for (const result of RESULTS) counts[result] = 0;
  for (const testCase of detail.cases) counts[testCase.result ?? 'open']! += 1;
  return {
    detail,
    counts,
    assertionsPassed: assertions.filter((item) => item.status === 'passed').length,
    assertionsFailed: assertions.filter((item) => item.status === 'failed').length,
    assertionsTotal: assertions.length,
  };
}

/* ---- Kabul 1: passed, failed and mixed runs; UI = JSON = HTML = records ---- */

const KINDS: Array<{ name: RunMarkerName; kind: string; verdict: string }> = [
  { name: 'run-login', kind: 'ui', verdict: 'passed' },
  { name: 'run-login-fail', kind: 'ui', verdict: 'failed' },
  { name: 'run-api', kind: 'api', verdict: 'failed' },
  { name: 'run-mixed', kind: 'mixed', verdict: 'passed' },
];

for (const { name, kind, verdict } of KINDS) {
  test(`F6-1 ${name}: the page, report.json and report.html carry the same totals as the server's records`, async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await finishedRun(studio.url, name);
    const report = await serverReport(studio.url, run.id);
    expect(report.run.kind).toBe(kind);
    expect(report.verdict.overall).toBe(verdict);

    // The source records: tests by result, deterministic assertions by status.
    const records = await recordCounts(studio.url, run.id);
    expect(report.counts).toEqual(records.counts);
    expect(report.cases.map((item) => [item.id, item.result])).toEqual(
      records.detail.cases.map((item) => [item.id, item.result]),
    );
    const metrics = metricsOf(report);
    expect(metrics['assertions_passed']).toBe(
      `${records.assertionsPassed}/${records.assertionsTotal}`,
    );
    expect(metrics['assertions_failed']).toBe(
      `${records.assertionsFailed}/${records.assertionsTotal}`,
    );
    expect(metrics['tests_passed']).toBe(`${records.counts['passed']}/${records.counts['total']}`);
    expect(metrics['tests_failed']).toBe(`${records.counts['failed']}/${records.counts['total']}`);

    // The page.
    await gotoConnected(page, `/runs/${run.id}/report`);
    await openReport(page, run.id);
    await expect(reportPage(page)).toHaveAttribute('data-kind', kind);
    await expectPageShows(page, report);
    // Technical ending and verdict are two boxes: a run that ended normally is not "passed".
    await expect(page.getByTestId('report-technical')).toBeVisible();
    await expect(page.getByTestId('report-technical-state')).toContainText('Tamamlandı');
    if (verdict !== 'passed')
      await expect(page.getByTestId('report-verdict-overall')).not.toContainText('Geçti');
    // No acceptance criteria were given: no percentage, and the server's reason instead.
    expect(report.traceability.coverage).toBeNull();
    await expect(page.getByTestId('report-trace-percent')).toHaveCount(0);
    await expect(page.getByTestId('report-trace-no-percent')).toBeVisible();
    await expect(page.getByTestId('report-trace-coverage')).toContainText(
      report.traceability.coverageReason!,
    );
    // Failures are detailed only for failed tests, each with expected / actual / evidence.
    for (const failure of report.failures) {
      const box = page.getByTestId(`report-failure-${failure.caseId}`);
      await expect(box.getByTestId('report-failure-expected')).toContainText(failure.expected!);
      await expect(box.getByTestId('report-failure-actual')).toContainText(failure.actual!);
      await expect(box.getByTestId('report-category')).toHaveAttribute(
        'data-category',
        failure.category,
      );
    }
    if (report.failures.length === 0)
      await expect(page.getByTestId('report-failures-none')).toBeVisible();

    // report.json, downloaded with the page's own button.
    const json = await downloadExport(page, 'json');
    expect(json.name).toBe(`jarqa-rapor-${run.id}.json`);
    const exported = RunReport.parse(JSON.parse(json.text));
    expect(exported.run.id).toBe(run.id);
    expect(exported.counts).toEqual(report.counts);
    expect(exported.verdict).toEqual(report.verdict);
    expect(metricsOf(exported)).toEqual(metrics);
    expect(exported.cases.map((item) => [item.id, item.result, item.category])).toEqual(
      report.cases.map((item) => [item.id, item.result, item.category]),
    );
    expect(exported.assertions.map((item) => [item.id, item.status])).toEqual(
      report.assertions.map((item) => [item.id, item.status]),
    );

    // report.html, downloaded the same way.
    const html = await downloadExport(page, 'html');
    expect(html.name).toBe(`jarqa-rapor-${run.id}.html`);
    const facts = htmlFacts(html.text);
    expect(facts.counts).toEqual(report.counts);
    expect(facts.verdict).toBe(report.verdict.overall);
    expect(facts.technical).toBe(report.technical.state);
    for (const metric of report.metrics)
      expect(facts.metrics[metric.id], `html metric ${metric.id}`).toBe(
        // Without a denominator the file says "no ratio" beside the number.
        metric.denominator === null
          ? `${metric.numerator}(oranyok)`
          : `${metric.numerator}/${metric.denominator}`,
      );
    for (const testCase of report.cases) expect(html.text).toContain(`data-case="${testCase.id}"`);

    // The runs list says the same verdict as the report.
    await expectListShowsVerdict(page, studio.url, report);
  });
}

test('F6-1 traceability: requirement → scenario → check → evidence; verified, planned-not-run and not-covered are apart, and coverage is the server’s fraction', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-planned');
  const report = await serverReport(studio.url, run.id);
  const byId = new Map(report.traceability.requirements.map((item) => [item.id, item]));
  expect([...byId.values()].map((item) => [item.id, item.status])).toEqual([
    ['R1', 'verified'],
    ['R2', 'planned_not_run'],
    ['R3', 'not_covered'],
  ]);
  const coverage = report.traceability.coverage!;
  expect(coverage).not.toBeNull();

  await gotoConnected(page, `/runs/${run.id}/report`);
  await openReport(page, run.id);
  await expectPageShows(page, report);
  for (const requirement of report.traceability.requirements) {
    const row = page.getByTestId(`report-trace-${requirement.id}`);
    await expect(row).toContainText(requirement.text);
    await expect(row).toHaveAttribute('data-status', requirement.status);
    await expect(page.getByTestId(`report-trace-group-${requirement.status}`)).toHaveAttribute(
      'data-count',
      '1',
    );
  }
  // The verified requirement is followed down to its check and to the evidence file.
  const verified = byId.get('R1')!;
  expect(verified.assertionIds.length).toBeGreaterThan(0);
  expect(verified.evidenceIds.length).toBeGreaterThan(0);
  const row = page.getByTestId('report-trace-R1');
  await expect(row.getByTestId('report-trace-assertions').locator('li')).toHaveCount(
    verified.assertionIds.length,
  );
  await expect(
    row.locator(`[data-testid="report-evidence"][data-evidence="${verified.evidenceIds[0]}"]`),
  ).toBeVisible();
  // The other two have nothing measured below them.
  expect(byId.get('R2')!.assertionIds).toEqual([]);
  expect(byId.get('R3')!.scenarioIds).toEqual([]);
  // Coverage: shown only because the server sent it, as numerator / denominator.
  const box = page.getByTestId('report-trace-coverage');
  await expect(box.getByTestId('report-trace-no-percent')).toHaveCount(0);
  await expect(box).toContainText(String(coverage.numerator));
  await expect(box).toContainText(String(coverage.denominator));
  await expect(box.locator('[data-numerator]')).toHaveAttribute(
    'data-denominator',
    String(coverage.denominator),
  );
  await expect(box.getByTestId('report-trace-percent')).toBeVisible();
  // The plan the run started with is named in the header.
  await expect(page.getByTestId('report-plan')).not.toContainText('yok');
  const html = (await downloadExport(page, 'html')).text;
  for (const requirement of report.traceability.requirements)
    expect(html).toContain(requirement.id);
});

/* ---- Kabul 2: zero tests, blocked, technical error, cancelled, missing evidence ---- */

test('F6-2a zero tests: a run that opened no test is "Test yok", never a pass, on the page, in the list and in both files', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  // The API of the product is down: the agent cannot even read the contract and opens no test.
  await fault('api_500', '/api/');
  const run = await finishedRun(studio.url, 'run-api');
  await clearFaults();
  const report = await serverReport(studio.url, run.id);
  expect(report.counts.total).toBe(0);
  expect(report.verdict.overall).toBe('no_tests');
  expect((await serverRun(studio.url, run.id)).cases).toEqual([]);

  await gotoConnected(page, `/runs/${run.id}/report`);
  await openReport(page, run.id);
  await expectPageShows(page, report);
  const decision = page.getByTestId('report-decision');
  await expect(decision).toContainText('Test yok');
  await expect(decision).not.toContainText('Geçti');
  // The run itself ended normally; that is said apart from the verdict.
  await expect(page.getByTestId('report-technical-state')).toContainText('Tamamlandı');
  const warning = report.warnings.find((item) => item.code === 'no_tests')!;
  await expect(page.getByTestId('report-warnings')).toContainText(warning.message);
  await expect(page.getByTestId('report-sections-empty')).toBeVisible();
  for (const result of RESULTS)
    await expect(page.getByTestId(`report-count-${result}`)).toHaveAttribute('data-count', '0');

  expect(htmlFacts((await downloadExport(page, 'html')).text)).toMatchObject({
    verdict: 'no_tests',
    counts: report.counts,
  });
  expect(RunReport.parse(JSON.parse((await downloadExport(page, 'json')).text)).verdict).toEqual(
    report.verdict,
  );

  // The list does not call it passed either: it says "Test yok", as the report does, even
  // though the run record holds `inconclusive` (what the result filter matches).
  const { label, listed, row } = await expectListShowsVerdict(page, studio.url, report);
  expect(label).toBe('Test yok');
  expect(listed.result).not.toBe('passed');
  await expect(row.getByTestId('run-verdict')).toHaveText('Test yok');
  await expect(row.getByTestId('run-verdict')).not.toContainText('Belirsiz');
});

test('F6-2b blocked: a test a rerun could not execute closes "Engelli" with the server’s reason; it is neither passed nor failed', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const source = await finishedRun(studio.url, 'run-login-fail');
  const failed = (await serverRun(studio.url, source.id)).cases.find(
    (item) => item.result === 'failed',
  )!;
  // The failed test used a value that is stored masked (the password typed into the login
  // form of its setup): it cannot be replayed. The server says so BEFORE the rerun, test by
  // test, and the rerun then records exactly that.
  const plan = await serverRerunPlan(studio.url, source.id, `?scope=failed&caseIds=${failed.id}`);
  expect(plan.predictions).toHaveLength(1);
  const prediction = plan.predictions![0]!;
  expect(prediction).toMatchObject({ caseId: failed.id, outcome: 'will_be_blocked' });
  expect(plan.cases.willBeBlocked).toBe(1);
  const rerun = await rerunAndWait(studio.url, source.id, {
    scope: 'failed',
    caseIds: [failed.id],
  });
  const report = await serverReport(studio.url, rerun.id);
  expect(report.counts).toMatchObject({ total: 1, blocked: 1, passed: 0, failed: 0 });
  expect(report.verdict.overall).toBe('blocked');
  const blocked = report.cases[0]!;
  expect(blocked.category).toBe('blocked');
  // Prediction = outcome: the reason recorded is the reason that was predicted.
  expect(blocked.resultReason).toBe(prediction.reason);

  await gotoConnected(page, `/runs/${rerun.id}/report`);
  await openReport(page, rerun.id);
  await expectPageShows(page, report);
  await expect(page.getByTestId('report-decision')).toContainText('Engelli');
  await expect(page.getByTestId('report-count-blocked')).toHaveAttribute('data-count', '1');
  await expect(page.getByTestId('report-count-failed')).toHaveAttribute('data-count', '0');
  await expect(page.getByTestId(`report-case-${blocked.id}`)).toContainText(blocked.resultReason!);
  // A blocked test is not a failure: no failure detail, no product defect.
  expect(report.failures.filter((item) => item.productDefect)).toEqual([]);
  await expect(
    page.locator('[data-testid="report-category"][data-category="product_defect"]'),
  ).toHaveCount(0);
  expect(htmlFacts((await serverExport(studio.url, rerun.id, 'html')).text)).toMatchObject({
    verdict: 'blocked',
    counts: report.counts,
  });
  expect((await expectListShowsVerdict(page, studio.url, report)).label).toBe('Engelli');
});

test('F6-2c technical error: a request that never answers is a technical failure of the test, not a product defect', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  // The listing endpoint hangs: the tool gives up; nothing was measured about the product.
  await fault('api_timeout', '/api/listings');
  const run = await finishedRun(studio.url, 'run-api');
  await clearFaults();
  const report = await serverReport(studio.url, run.id);
  const technical = report.cases.find((item) => item.result === 'error')!;
  expect(technical.category).toBe('technical');
  expect(report.counts.error).toBe(1);

  await gotoConnected(page, `/runs/${run.id}/report`);
  await openReport(page, run.id);
  await expectPageShows(page, report);
  await expect(page.getByTestId('report-count-error')).toHaveAttribute('data-count', '1');
  const row = page.getByTestId(`report-case-${technical.id}`);
  await expect(row.getByTestId('report-category')).toHaveAttribute('data-category', 'technical');
  await expect(row.getByTestId('report-category')).toContainText('ürün hatası değil');
  // Its failure detail (when the server gives one) is not labelled a product defect.
  const detail = report.failures.find((item) => item.caseId === technical.id);
  if (detail !== undefined) {
    expect(detail.productDefect).toBe(false);
    await expect(
      page.getByTestId(`report-failure-${technical.id}`).getByTestId('report-category'),
    ).toHaveAttribute('data-category', 'technical');
  }
  // The other test of the same run really failed and IS a defect: the two are kept apart.
  const defect = report.cases.find((item) => item.category === 'product_defect')!;
  await expect(
    page.getByTestId(`report-case-${defect.id}`).getByTestId('report-category'),
  ).toHaveAttribute('data-category', 'product_defect');
  // Assertions that could not be measured are counted as such, not as failed.
  const unmeasured = report.metrics.find((metric) => metric.id === 'assertions_unmeasured')!;
  expect(unmeasured.numerator).toBeGreaterThan(0);
  await expect(page.getByTestId('report-metric-assertions_unmeasured')).toHaveAttribute(
    'data-numerator',
    String(unmeasured.numerator),
  );
  await expectListShowsVerdict(page, studio.url, report);
});

test('F6-2d cancelled: a live run has an interim report and no verdict yet; stopped, its report says "İptal edildi" and gives no verdict about the product', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await startRun(studio.url, 'run-slow', (item) => item.state === 'running');
  // While it works the report address says so and leads to the run screen. K-430: under that line
  // stands what is known so far; the record and the downloads come with the end of the run.
  await gotoConnected(page, `/runs/${run.id}/report`);
  await expect(page.getByTestId('report-live')).toBeVisible();
  await expect(page.getByTestId('report-overview')).toBeVisible();
  await expect(page.getByTestId('report-record-toggle')).toHaveCount(0);
  await expect(page.getByTestId('report-download')).toHaveCount(0);
  await expect(page.getByTestId('report-live-open')).toHaveAttribute('href', `/runs/${run.id}`);

  expect(await stopRun(studio.url, run.id)).toBe(200);
  await waitForRunState(studio.url, run.id, isTerminal);
  // The page follows the run's events: the report appears without a reload.
  await expect(reportPage(page)).toHaveAttribute('data-final', 'true', { timeout: 20_000 });
  await openRecord(page);
  const report = await serverReport(studio.url, run.id);
  expect(report.technical.state).toBe('cancelled');
  expect(report.verdict.overall).toBe('cancelled');
  await expectPageShows(page, report);
  await expect(page.getByTestId('report-technical')).toHaveAttribute('data-state', 'cancelled');
  await expect(page.getByTestId('report-count-cancelled')).toHaveAttribute(
    'data-count',
    String(report.counts.cancelled),
  );
  await expect(page.getByTestId('report-count-passed')).toHaveAttribute('data-count', '0');
  await expect(page.getByTestId('report-count-failed')).toHaveAttribute('data-count', '0');
  expect(htmlFacts((await serverExport(studio.url, run.id, 'html')).text)).toMatchObject({
    verdict: 'cancelled',
    technical: 'cancelled',
  });
  expect((await expectListShowsVerdict(page, studio.url, report)).label).toBe('İptal edildi');
});

test('F6-2e missing evidence: a file that is gone is marked on the page, in the drawer and in both exports; the recorded results stay as they were', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-api');
  const before = await serverReport(studio.url, run.id);
  const failure = before.failures[0]!;
  const lost = (await serverEvidence(studio.url, run.id)).find(
    (item) => item.id === failure.evidenceIds[0],
  )!;
  expect(lost.missing).toBe(false);
  // The file disappears from the disk (cleanup, a broken volume): the record stays.
  await rm(path.join(studio.dataDir, lost.relativePath));
  // SERVER FINDING: the record learns that the file is gone only when the file is read.
  const content = await fetch(`${studio.url}/api/evidence/${lost.id}/content`);
  await content.arrayBuffer();
  expect(content.status).toBe(410);

  const report = await serverReport(studio.url, run.id);
  const record = report.evidence.find((item) => item.id === lost.id)!;
  expect(record).toMatchObject({ missing: true, export: 'omitted_missing' });
  const warning = report.warnings.find(
    (item) => item.code === 'evidence_missing' && item.evidenceId === lost.id,
  )!;
  // Nothing recorded was rewritten: the same tests, the same results, the same assertions.
  expect(report.counts).toEqual(before.counts);
  // (Each assertion additionally names which of its evidence is gone.)
  const recorded = (items: typeof report.assertions) =>
    items.map(({ missingEvidenceIds: _missing, ...rest }) => rest);
  expect(recorded(report.assertions)).toEqual(recorded(before.assertions));
  expect(report.assertions.flatMap((item) => item.missingEvidenceIds)).toContain(lost.id);
  expect(report.cases.map((item) => [item.id, item.result])).toEqual(
    before.cases.map((item) => [item.id, item.result]),
  );

  await gotoConnected(page, `/runs/${run.id}/report`);
  await openReport(page, run.id);
  await expectPageShows(page, report);
  await expect(page.getByTestId('report-warnings')).toContainText(warning.message);
  const link = page
    .getByTestId(`report-failure-${failure.caseId}`)
    .getByTestId('report-failure-evidence')
    .locator(`[data-testid="report-evidence"][data-evidence="${lost.id}"]`);
  await expect(link).toHaveAttribute('data-missing', 'true');
  await expect(link.getByTestId('report-evidence-missing')).toBeVisible();
  // The export bar names it among what the files leave out.
  const omitted = page
    .getByTestId('report-export')
    .locator(`[data-testid="report-export-omitted-item"][data-evidence-id="${lost.id}"]`);
  await expect(omitted).toHaveAttribute('data-export', 'omitted_missing');
  // The drawer says the file is gone, asks the server for nothing and offers no download.
  await link.getByTestId('report-evidence-link').click();
  const preview = page.getByTestId('report-evidence-preview');
  await expect(preview).toHaveAttribute('data-evidence-id', lost.id);
  await expect(preview.getByTestId('evidence-gone')).toBeVisible();
  await expect(preview.getByTestId('report-evidence-download')).toHaveCount(0);
  await expect(preview.getByTestId('report-evidence-export-mode')).toContainText(/yok/i);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);

  const html = (await downloadExport(page, 'html')).text;
  expect(html).toContain('data-export="omitted_missing"');
  const json = RunReport.parse(JSON.parse((await downloadExport(page, 'json')).text));
  expect(json.evidence.find((item) => item.id === lost.id)).toMatchObject({
    missing: true,
    export: 'omitted_missing',
  });
});

/* ---- Kabul 4: a skill changed after the run; the old report keeps the original version ---- */

test('F6-4 a skill updated after the run and a restart: the old report opens with the recorded version and the same results', async ({
  page,
  studio,
  studioEnv,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-login-fail');
  const before = await serverReport(studio.url, run.id);
  const recorded = before.snapshot.skills.find((item) => item.name === 'form-validation')!;
  expect(recorded).toMatchObject({ version: '1.0.0', revision: 1, source: 'recorded' });
  expect(recorded.drift).toBe('same');

  // The skill gets a new version (a user copy shadows the built-in one).
  const skill = await serverSkill(studio.url, 'form-validation');
  const response = await fetch(`${studio.url}/api/skills/form-validation`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      markdown: `${skill.markdown.replace('studio-version: 1.0.0', 'studio-version: 2.0.0')}\n- FAZ 6: sürüm sonradan değişti.\n`,
      baseRevision: skill.skill.revision,
    }),
  });
  expect(response.status).toBe(200);
  const updated = await serverSkill(studio.url, 'form-validation');
  expect(updated.skill).toMatchObject({ version: '2.0.0', revision: 2 });

  await studio.stop();
  let again: Backend | undefined;
  try {
    again = await startBackend({ port: SINGLE_PORT, dataDir: studio.dataDir, env: studioEnv });
    const report = await serverReport(again.url, run.id);
    // What ran is still the recorded version; the change is named, not applied.
    const now = report.snapshot.skills.find((item) => item.name === 'form-validation')!;
    expect(now).toMatchObject({
      version: '1.0.0',
      revision: 1,
      sha256: recorded.sha256,
      source: 'recorded',
      drift: 'changed',
      currentRevision: 2,
    });
    expect(report.counts).toEqual(before.counts);
    expect(report.verdict).toEqual(before.verdict);
    expect(report.metrics).toEqual(before.metrics);
    expect(report.cases).toEqual(before.cases);
    expect(report.steps).toEqual(before.steps);
    expect(report.assertions).toEqual(before.assertions);
    expect(report.failures).toEqual(before.failures);

    await gotoConnected(page, `/runs/${run.id}/report`);
    await openReport(page, run.id);
    await expectPageShows(page, report);
    const row = page.getByTestId('report-skills').locator('[data-definition="form-validation"]');
    await expect(row).toHaveAttribute('data-revision', '1');
    await expect(row).toHaveAttribute('data-source', 'recorded');
    await expect(row).toHaveAttribute('data-drift', 'changed');
    await expect(row).toContainText('form-validation@1.0.0');
    await expect(row).not.toContainText('2.0.0');
    const warning = report.warnings.find((item) => item.code === 'definition_changed')!;
    await expect(page.getByTestId('report-warnings')).toContainText(warning.message);
    // The exported file names the recorded version as well.
    const html = (await downloadExport(page, 'html')).text;
    expect(html).toContain('1.0.0');
    expect(htmlFacts(html).counts).toEqual(before.counts);
  } finally {
    await again?.stop();
  }
});

/* ---- Kabul 5: model unreachable; the report is complete; the HTML works offline ---- */

test('F6-5 with the model unreachable the old report opens complete, the narrative says why it cannot be written, and the HTML file opens offline without script or secrets', async ({
  page,
  studio,
  browser,
}, testInfo) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-login-fail');
  const auth = await finishedRun(studio.url, 'run-api-auth');
  const before = await serverReport(studio.url, run.id);

  await studio.stop();
  let again: Backend | undefined;
  try {
    again = await startBackend({
      port: SINGLE_PORT,
      dataDir: studio.dataDir,
      env: { STUDIO_TEST_PROVIDER_STATE: 'disconnected' },
    });
    const report = await serverReport(again.url, run.id);
    expect(report.counts).toEqual(before.counts);
    expect(report.verdict).toEqual(before.verdict);

    await gotoConnected(page, `/runs/${run.id}/report`);
    await openReport(page, run.id);
    // Every part of the base report is there, from the records.
    await expectPageShows(page, report);
    for (const id of [
      'report-header',
      'report-verdict',
      'report-trace',
      'report-sections',
      'report-failures',
      'report-export',
    ])
      await expect(page.getByTestId(id)).toBeVisible();

    // The narrative: nothing written; asking is allowed and answers with the reason.
    const box = page.getByTestId('report-narrative');
    await expect(box).toHaveAttribute('data-status', 'none');
    await expect(box.getByTestId('report-narrative-note')).toBeVisible();
    await box.getByTestId('report-narrative-generate').click();
    await box.getByTestId('report-narrative-confirm-accept').click();
    await expect(box).toHaveAttribute('data-status', 'provider_unavailable');
    const narrative = await serverNarrative(again.url, run.id);
    expect(narrative.status).toBe('provider_unavailable');
    expect(narrative.error).not.toBeNull();
    await expect(box.getByTestId('report-narrative-reason')).toHaveText(narrative.error!);
    // The button stays open: the provider may come back, and the server answers either way.
    await expect(box.getByTestId('report-narrative-generate')).toBeEnabled();
    await expect(box.getByTestId('report-narrative-retry-note')).toBeVisible();
    // Nothing above changed.
    await expectPageShows(page, report);

    // The HTML file, saved and opened from the disk with the network off.
    const download = await downloadExport(page, 'html');
    const file = testInfo.outputPath('rapor.html');
    await writeFile(file, download.text);
    const offline = await browser.newContext({ offline: true });
    try {
      const view = await offline.newPage();
      const requests: string[] = [];
      const problems: string[] = [];
      view.on('request', (request) => requests.push(request.url()));
      view.on('console', (message) => {
        if (message.type() === 'error') problems.push(message.text());
      });
      view.on('pageerror', (error) => problems.push(error.message));
      await view.goto(`file://${file}`);
      await expect(view.locator('#verdict')).toHaveAttribute(
        'data-verdict',
        report.verdict.overall,
      );
      for (const [key, value] of Object.entries(report.counts))
        await expect(view.locator(`#counts td[data-count="${key}"]`)).toHaveText(String(value));
      for (const testCase of report.cases)
        await expect(view.locator(`[data-case="${testCase.id}"]`).first()).toBeVisible();
      // Only the file itself was requested (embedded pictures are `data:` addresses).
      expect(requests.filter((url) => !url.startsWith('data:'))).toEqual([`file://${file}`]);
      expect(problems).toEqual([]);
      const dom = await view.evaluate(() => ({
        scripts: document.querySelectorAll('script').length,
        frames: document.querySelectorAll('iframe, frame, object, embed').length,
        forms: document.querySelectorAll('form').length,
        external: [...document.querySelectorAll('[src], link[href]')]
          .map((node) => node.getAttribute('src') ?? node.getAttribute('href') ?? '')
          .filter((address) => !address.startsWith('data:')),
        handlers: [...document.querySelectorAll('*')].filter((node) =>
          [...node.attributes].some((attribute) => attribute.name.startsWith('on')),
        ).length,
        links: [...document.querySelectorAll('a[href]')]
          .map((node) => node.getAttribute('href') ?? '')
          .filter((address) => !address.startsWith('#')),
      }));
      expect(dom).toEqual({
        scripts: 0,
        frames: 0,
        forms: 0,
        external: [],
        handlers: 0,
        links: [],
      });
    } finally {
      await offline.close();
    }

    // Controlled test values never leave: the password typed into the form, the API token, the
    // Authorization header and the session cookie are in neither file of either run.
    for (const runId of [run.id, auth.id]) {
      for (const format of ['html', 'json'] as const) {
        const { text } = await serverExport(again.url, runId, format);
        expect(text.includes(TARGET_PASSWORD), `${format} of ${runId}: password`).toBe(false);
        // The target's tokens and session ids are 48 hex characters (sha256 digests are 64).
        expect(text, `${format} of ${runId}: token`).not.toMatch(
          /(?<![0-9a-f])[0-9a-f]{48}(?![0-9a-f])/,
        );
        expect(text, `${format} of ${runId}: bearer`).not.toMatch(/Bearer [A-Za-z0-9._-]{8,}/);
      }
    }
    // The exchange of the login is in the report, with the masked values in their place.
    const authReport = await serverReport(again.url, auth.id);
    expect(authReport.sections.api?.exchanges.length).toBeGreaterThan(0);

    // The provider comes back: the stored "unavailable" is read as "not written yet".
    await again.stop();
    again = await startBackend({ port: SINGLE_PORT, dataDir: studio.dataDir, env: {} });
    expect((await serverNarrative(again.url, run.id)).status).toBe('none');
    await page.reload();
    // The record is found as it was left: open (K-386).
    await expect(page.getByTestId('report-narrative')).toHaveAttribute('data-status', 'none');
  } finally {
    await again?.stop();
  }
});

/* ---- The narrative with the (scripted) model reachable ---- */

test('F6 narrative: written only after the confirmation; every statement shown cites a record of the report, dropped ones are counted, and the numbers do not move', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-api');
  const report = await serverReport(studio.url, run.id);
  await gotoConnected(page, `/runs/${run.id}/report`);
  await openReport(page, run.id);
  const box = page.getByTestId('report-narrative');
  await expect(box).toHaveAttribute('data-status', 'none');
  await box.getByTestId('report-narrative-generate').click();
  expect((await serverNarrative(studio.url, run.id)).status).toBe('none');
  await box.getByTestId('report-narrative-confirm-accept').click();
  await expect(box).toHaveAttribute('data-status', 'ready', { timeout: 20_000 });

  const narrative = await serverNarrative(studio.url, run.id);
  expect(narrative.status).toBe('ready');
  expect(narrative.summary.length).toBeGreaterThan(0);
  const statements = box.getByTestId('report-narrative-summary').getByTestId('report-statement');
  await expect(statements).toHaveCount(narrative.summary.length);
  const known = new Set([
    ...report.cases.map((item) => item.id),
    ...report.assertions.map((item) => item.id),
    ...report.evidence.map((item) => item.id),
    ...report.traceability.requirements.map((item) => item.id),
  ]);
  for (const [index, statement] of narrative.summary.entries()) {
    await expect(statements.nth(index)).toContainText(statement.text);
    const citations = statements.nth(index).getByTestId('report-citation');
    await expect(citations).toHaveCount(statement.citations.length);
    expect(statement.citations.length).toBeGreaterThan(0);
    for (const [at, citation] of statement.citations.entries()) {
      expect(known.has(citation.id), `citation ${citation.id} is a record of the report`).toBe(
        true,
      );
      await expect(citations.nth(at)).toHaveAttribute('data-id', citation.id);
      await expect(citations.nth(at)).toHaveAttribute('data-kind', citation.kind);
    }
  }
  // The scripted model also wrote a statement without a reference: dropped, and counted.
  expect(narrative.droppedStatements).toBeGreaterThan(0);
  await expect(box.getByTestId('report-narrative-dropped')).toContainText(
    String(narrative.droppedStatements),
  );
  // A cited piece of evidence is the report's own evidence link: one click previews it here.
  const cited = narrative.summary
    .flatMap((statement) => statement.citations)
    .find((citation) => citation.kind === 'evidence')!;
  await box
    .locator(`[data-testid="report-citation"][data-id="${cited.id}"]`)
    .getByTestId('report-evidence-link')
    .click();
  const preview = page.getByTestId('report-evidence-preview');
  await expect(preview).toHaveAttribute('data-evidence-id', cited.id);
  await expect(preview).toHaveAttribute('data-run-id', run.id);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  // The base report is what it was.
  await expectPageShows(page, report);
  expect((await serverReport(studio.url, run.id)).counts).toEqual(report.counts);
});

/* ---- The list: filters, permanent address, paging ---- */

test('F6 runs list: search and filters are the server’s, live in the address, survive a reload, and pages follow the server’s cursor', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const login = await finishedRun(studio.url, 'run-login');
  const api = await finishedRun(studio.url, 'run-api');
  // 20 reruns of the API run: 22 runs, more than one page (20).
  const reruns: TestRun[] = [];
  for (let index = 0; index < 20; index += 1) reruns.push(await rerunAndWait(studio.url, api.id));
  const all = await serverList(studio.url, '?limit=100&includeTotal=1');
  expect(all.items).toHaveLength(22);

  await gotoConnected(page, '/runs');
  const rows = page.getByTestId('run-list').locator('> li');
  const ids = () =>
    rows.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-testid')!.replace('run-row-', '')),
    );
  // First page: the server's first 20, in the server's order, and the server's total.
  await expect(rows).toHaveCount(20);
  expect(await ids()).toEqual(all.items.slice(0, 20).map((item) => item.id));
  await expect(page.getByTestId('runs-shown')).toHaveAttribute('data-total', '22');
  await page.getByTestId('runs-more').click();
  await expect(rows).toHaveCount(22);
  expect(await ids()).toEqual(all.items.map((item) => item.id));
  await expect(page.getByTestId('runs-more')).toHaveCount(0);
  // A rerun names its source; an ended run opens on its report.
  const first = page.getByTestId(`run-row-${reruns[0]!.id}`);
  await expect(first).toHaveAttribute('data-opens', 'report');
  await expect(first.getByTestId('run-source-link')).toHaveAttribute(
    'href',
    `/runs/${api.id}/report`,
  );

  // Result filter: only passed runs. The address carries it.
  // K-467: the result choices are behind the filter button until a filter of theirs is set.
  await page.getByTestId('runs-filters-toggle').click();
  await page.getByTestId('runs-filter-result').locator('input[data-value="passed"]').check();
  await expect(page).toHaveURL(/[?&]result=passed/);
  const passed = await serverList(studio.url, '?result=passed&limit=100');
  await expect(rows).toHaveCount(passed.items.length);
  expect(await ids()).toEqual(passed.items.map((item) => item.id));
  expect(passed.items.map((item) => item.id)).toEqual([login.id]);
  await expect(page.getByTestId('runs-filter-active')).toBeVisible();

  // Search by a word of a test title, together with the facet the server offered.
  await page.getByTestId('runs-filter-clear').click();
  await expect(rows).toHaveCount(22);
  await page.getByTestId('runs-search').fill('Hatalı parola');
  await expect(page).toHaveURL(/[?&]q=/);
  const found = await serverList(studio.url, `?q=${encodeURIComponent('Hatalı parola')}&limit=100`);
  expect(found.items.map((item) => item.id)).toEqual([login.id]);
  await expect(rows).toHaveCount(1);
  expect(await ids()).toEqual([login.id]);

  // The address is the filter: a reload and a pasted link show the same list.
  const address = page.url();
  await page.reload();
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  await expect(page.getByTestId('runs-search')).toHaveValue('Hatalı parola');
  await expect(rows).toHaveCount(1);
  expect(await ids()).toEqual([login.id]);
  expect(page.url()).toBe(address);

  // A link with several filters at once: replays that failed, ended.
  await page.goto('/runs?result=failed&phase=ended&q=yeniden');
  const query = `?result=failed&phase=ended&q=yeniden&limit=20&includeTotal=1`;
  const page1 = await serverList(studio.url, query);
  expect(page1.total).toBe(20);
  await expect(rows).toHaveCount(page1.items.length);
  expect(await ids()).toEqual(page1.items.map((item) => item.id));
  await expect(
    page.getByTestId('runs-filter-result').locator('input[data-value="failed"]'),
  ).toBeChecked();

  // A filter that matches nothing says so and offers to clear it; it is not "no runs yet".
  await page.goto('/runs?q=boyle-bir-kosu-yok');
  await expect(page.getByTestId('runs-empty-filter')).toBeVisible();
  await expect(page.getByTestId('runs-empty')).toHaveCount(0);
  await page.getByTestId('runs-empty-clear').click();
  await expect(rows).toHaveCount(20);
  // Jira keys came with FAZ 7: the filter is open (what it filters is in 32-jira-report-defect).
  await expect(page.getByTestId('runs-filter-jira')).toBeEnabled();
});

test('F6 runs list: a working run opens on its run screen, an ended one on its report', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const ended = await finishedRun(studio.url, 'run-api');
  const live = await startRun(studio.url, 'run-slow', (item) => item.state === 'running');
  await gotoConnected(page, '/runs?phase=live');
  const rows = page.getByTestId('run-list').locator('> li');
  await expect(rows).toHaveCount(1);
  const row = page.getByTestId(`run-row-${live.id}`);
  await expect(row).toHaveAttribute('data-opens', 'live');
  await expect(row.getByTestId('run-link')).toHaveAttribute('href', `/runs/${live.id}`);

  await page.goto('/runs?phase=ended');
  await expect(rows).toHaveCount(1);
  const done = page.getByTestId(`run-row-${ended.id}`);
  await expect(done).toHaveAttribute('data-opens', 'report');
  await done.getByTestId('run-link').click();
  await expect(page).toHaveURL(new RegExp(`/runs/${ended.id}/report$`));
  await expect(reportPage(page)).toHaveAttribute('data-run-id', ended.id);
  await stopRun(studio.url, live.id);
  await waitForRunState(studio.url, live.id, isTerminal);
});

/* ---- Accessibility and sizes ---- */

test('F6 a11y (axe): the runs list with filters, the report (with the evidence drawer open) have no serious violation', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-api');
  await rerunAndWait(studio.url, run.id);
  await gotoConnected(page, '/runs?result=failed');
  await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(2);
  expect(blocking(await scan(page, 'faz6-runs'))).toEqual([]);

  await page.goto(`/runs/${run.id}/report`);
  await openReport(page, run.id);
  await expect(page.getByTestId('report-export-html-size')).not.toContainText('…');
  expect(blocking(await scan(page, 'faz6-report'))).toEqual([]);

  await page
    .getByTestId('report-failure-evidence')
    .first()
    .getByTestId('report-evidence-link')
    .first()
    .click();
  await expect(page.getByTestId('report-evidence-preview')).toBeVisible();
  await overlaySettled(page);
  expect(blocking(await scan(page, 'faz6-report-drawer'))).toEqual([]);
});

for (const size of [
  { name: '1024', width: 1024, height: 768 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`${size.width}x${size.height}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`F6 ${size.name}: the list, its filters, the report and the evidence drawer fit without sideways scroll`, async ({
      page,
      studio,
    }) => {
      await createEnvironment(studio.url);
      const run = await finishedRun(studio.url, 'run-api');
      await gotoConnected(page, '/runs');
      await expect(page.getByTestId(`run-row-${run.id}`)).toBeVisible();
      const toggle = page.getByTestId('runs-filters-toggle');
      if (await toggle.isVisible()) await toggle.click();
      await expect(page.getByTestId('runs-filter-result')).toBeVisible();
      await expectNoSidewaysScroll(page);

      await page.goto(`/runs/${run.id}/report`);
      await openReport(page, run.id);
      const report = await serverReport(studio.url, run.id);
      await expectPageShows(page, report);
      await expectNoSidewaysScroll(page);
      for (const id of ['report-export', 'report-narrative', 'report-failures']) {
        await page.getByTestId(id).scrollIntoViewIfNeeded();
        await expect(page.getByTestId(id)).toBeVisible();
      }
      await expectNoSidewaysScroll(page);
      if (size.width < 500)
        expect(blocking(await scan(page, `faz6-report-${size.name}`))).toEqual([]);

      await page
        .getByTestId('report-failure-evidence')
        .first()
        .getByTestId('report-evidence-link')
        .first()
        .click();
      const preview = page.getByTestId('report-evidence-preview');
      await expect(preview).toBeVisible();
      await overlaySettled(page);
      // The drawer slides in: it has arrived when its right edge is inside the window.
      await expect
        .poll(async () => {
          const box = (await preview.boundingBox())!;
          return box.x >= 0 && box.x + box.width <= size.width + 1;
        })
        .toBe(true);
      await expectNoSidewaysScroll(page);
    });
  });
}
