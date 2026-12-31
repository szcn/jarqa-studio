import type { Page } from '@playwright/test';
import type { RunComparison } from '../../packages/contracts/src/index.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll, overlaySettled, workspace } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  isTerminal,
  serverEvidence,
  serverRun,
  serverRuns,
  stopTarget,
  waitForRunState,
} from './helpers/faz4.ts';
import {
  clearFaults,
  fault,
  openReport,
  ownRecord,
  reportPage,
  rerunAndWait,
  serverComparison,
  serverExport,
  serverReport,
  serverRerunPlan,
  startFaultTarget,
} from './helpers/faz6.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * FAZ 6 — rerun and comparison in the browser (`faz6.md` "Kabul" 3 and 6). A known failure is
 * run again; the first run's records stay exactly as they were; the two runs are compared in
 * the server's classes. The product is made to fail and to recover for real: "Pazar" answers
 * 500 on its listing endpoint while a fault is on (`/__control/fault`) and is healthy again
 * when it is cleared. Nothing a test reads is typed in by the test.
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

const CLASSES = [
  'new_failure',
  'fixed',
  'unchanged_fail',
  'unchanged_pass',
  'not_comparable',
] as const;

/** The comparison page shows this comparison: both runs, every count, every item in its class. */
async function expectComparisonShown(page: Page, comparison: RunComparison): Promise<void> {
  const view = page.getByTestId('compare-page');
  await expect(view).toHaveAttribute('data-base', comparison.base.runId);
  await expect(view).toHaveAttribute('data-target', comparison.target.runId);
  await expect(page.getByTestId('compare-relation')).toHaveAttribute(
    'data-relation',
    comparison.relation,
  );
  for (const name of CLASSES) {
    await expect(page.getByTestId(`compare-count-${name}`)).toHaveAttribute(
      'data-count',
      String(comparison.counts[name]),
    );
    const items = comparison.items.filter((item) => item.classification === name);
    const group = page.getByTestId(`compare-group-${name}`);
    if (items.length === 0) {
      await expect(group).toHaveCount(0);
      continue;
    }
    await expect(group.getByTestId('compare-item')).toHaveCount(items.length);
    for (const item of items) {
      const row = group.locator(`[data-testid="compare-item"][data-key="${item.key}"]`);
      for (const role of ['base', 'target'] as const) {
        const side = item[role];
        const box = row.getByTestId(`compare-side-${role}`);
        await expect(box).toHaveAttribute('data-result', side?.result ?? 'none');
        if (side !== null) await expect(box).toHaveAttribute('data-case-id', side.caseId);
      }
      if (item.reason !== null)
        await expect(row.getByTestId('compare-item-reason')).toContainText(item.reason);
    }
  }
  for (const role of ['base', 'target'] as const)
    await expect(page.getByTestId(`compare-run-${role}`)).toHaveAttribute(
      'data-verdict',
      comparison[role].verdict,
    );
}

/* ---- Kabul 3 ---- */

test('F6-3 a known failure is run again from its report: the first report does not change, and the comparison shows the fix and the failure that repeats', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  // The product is broken while the first run works: the listing endpoint answers 500.
  await fault('api_500', '/api/listings');
  const source = await finishedRun(studio.url, 'run-api');
  const before = await serverReport(studio.url, source.id);
  expect(before.counts).toMatchObject({ total: 2, failed: 2 });
  const jsonBefore = (await serverExport(studio.url, source.id, 'json')).text;
  // A contract check that failed is listed with where it failed.
  const differences = before.sections.api!.contractDifferences;
  expect(differences.length).toBeGreaterThan(0);

  // The product is fixed.
  await clearFaults();

  await gotoConnected(page, `/runs/${source.id}/report`);
  await openReport(page, source.id);
  await expect(page.getByTestId('report-contract-diff')).toHaveAttribute(
    'data-count',
    String(differences.length),
  );
  await expect(page.getByTestId('report-reruns-none')).toBeVisible();
  await expect(page.getByTestId('compare-link')).toHaveCount(0);

  // From the failure's evidence to the rerun plan of exactly that test… the plan of ALL tests
  // is taken here from the run screen's section, as a user who wants the whole run again does.
  await page.getByTestId('report-open-run').click();
  await expect(page.getByTestId('run-page')).toHaveAttribute('data-run-id', source.id);
  await page.getByTestId('run-rerun').getByTestId('rerun-open').click();
  const dialog = page.getByTestId('rerun-dialog');
  await expect(dialog).toHaveAttribute('data-run-id', source.id);
  const plan = await serverRerunPlan(studio.url, source.id);
  await expect(dialog.getByTestId('rerun-plan')).toHaveAttribute(
    'data-selected',
    String(plan.cases.selected),
  );
  await expect(dialog.getByTestId('rerun-plan-note')).toHaveText(plan.note);
  // The server's prediction, test by test: both will run.
  expect(plan.predictions!.map((item) => item.outcome)).toEqual(['will_run', 'will_run']);
  const predictions = dialog.getByTestId('rerun-prediction');
  await expect(predictions).toHaveCount(2);
  for (const index of [0, 1])
    await expect(predictions.nth(index)).toHaveAttribute('data-outcome', 'will_run');
  // The recorded versions it will use are named.
  await expect(dialog.getByTestId('rerun-definition')).toHaveCount(plan.definitions.length);
  await overlaySettled(page);
  expect(blocking(await scan(page, 'faz6-rerun-dialog'))).toEqual([]);
  await dialog.getByTestId('rerun-start').click();

  // A NEW run with its own id that names its source.
  // The loading frame carries no run id: wait until the page shows a real id that is not the source's.
  let rerunId = '';
  await expect
    .poll(async () => {
      const id = await page.getByTestId('run-page').getAttribute('data-run-id');
      rerunId = id !== null && id !== source.id && /^[0-9a-f-]{36}$/.test(id) ? id : '';
      return rerunId;
    })
    .not.toBe('');
  await expect(page).toHaveURL(new RegExp(`/runs/${rerunId}$`));
  const rerun = await waitForRunState(studio.url, rerunId, isTerminal);
  expect(rerun).toMatchObject({ rerunOf: source.id, mode: 'replay' });
  await expect(page.getByTestId('run-source')).toHaveAttribute('href', `/runs/${source.id}`);

  // The first run's record is what it was: verdict, counts, metrics, every test, step,
  // assertion and evidence. Only the link to the new run and the rerun's attempt were added.
  const after = await serverReport(studio.url, source.id);
  expect(ownRecord(after)).toEqual(ownRecord(before));
  expect(after.run.reruns.map((item) => item.id)).toEqual([rerunId]);
  const strip = (text: string) => ownRecord(JSON.parse(text));
  expect(strip((await serverExport(studio.url, source.id, 'json')).text)).toEqual(
    strip(jsonBefore),
  );
  // The first failure is kept, and the rerun's result stands beside it as a further attempt.
  for (const [index, testCase] of after.cases.entries()) {
    expect(testCase.firstFailure).toEqual(before.cases[index]!.firstFailure);
    expect(testCase.attempts.filter((attempt) => attempt.runId === rerunId)).toHaveLength(1);
  }

  // The comparison: the listing is fixed, the health check still fails.
  const comparison = await serverComparison(studio.url, source.id, rerunId);
  expect(comparison.counts).toEqual({
    new_failure: 0,
    fixed: 1,
    unchanged_fail: 1,
    unchanged_pass: 0,
    not_comparable: 0,
  });
  expect(comparison.relation).toBe('rerun');
  await page.getByTestId('run-rerun-compare-source').getByTestId('compare-link').click();
  await expect(page).toHaveURL(new RegExp(`/runs/${rerunId}/compare/${source.id}$`));
  // Whichever id the address names first, the older run is "before".
  await expectComparisonShown(page, comparison);
  const fixed = page.getByTestId('compare-group-fixed').getByTestId('compare-item');
  await expect(fixed).toContainText('İlan listesi');
  await expect(fixed.getByTestId('compare-side-base')).toHaveAttribute('data-result', 'failed');
  await expect(fixed.getByTestId('compare-side-target')).toHaveAttribute('data-result', 'passed');
  // Evidence is named by the server's title, and leads into the run it belongs to.
  const side = comparison.items.find((item) => item.classification === 'fixed')!.base!;
  expect(side.evidence!.length).toBeGreaterThan(0);
  const link = fixed.getByTestId('compare-side-base').getByTestId('compare-evidence').first();
  await expect(link).toHaveText(side.evidence![0]!.title);
  await expect(link).toHaveAttribute('data-evidence', side.evidence![0]!.evidenceId);
  // What still fails can be run again from here; what was fixed cannot.
  await expect(
    page.getByTestId('compare-group-unchanged_fail').getByTestId('rerun-open'),
  ).toBeVisible();
  await expect(fixed.getByTestId('rerun-open')).toHaveCount(0);
  await expect(page.getByTestId('compare-readonly')).toBeVisible();
  expect(blocking(await scan(page, 'faz6-compare'))).toEqual([]);
  await expectNoSidewaysScroll(page);

  // The source's report now names the rerun and links to the same comparison.
  await page.goto(`/runs/${source.id}/report`);
  await openReport(page, source.id);
  const listed = page.getByTestId('report-reruns-list').locator('li');
  await expect(listed).toHaveCount(1);
  await expect(listed.getByTestId('report-rerun')).toHaveAttribute('data-run', rerunId);
  await expect(listed.getByTestId('compare-link')).toHaveAttribute(
    'href',
    `/runs/${source.id}/compare/${rerunId}`,
  );
  // And the rerun's report names its source, with the comparison beside it.
  await page.goto(`/runs/${rerunId}/report`);
  await openReport(page, rerunId);
  const from = page.getByTestId('report-source');
  await expect(from.getByTestId('report-source-link')).toHaveAttribute('data-run', source.id);
  await expect(from.getByTestId('compare-link')).toHaveAttribute(
    'href',
    `/runs/${rerunId}/compare/${source.id}`,
  );
});

test('F6-3b a test that passed and fails in the rerun is a new failure; the one that failed both times repeats', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const source = await finishedRun(studio.url, 'run-api');
  const before = await serverReport(studio.url, source.id);
  // The product breaks AFTER the first run.
  await fault('api_500', '/api/listings');
  const rerun = await rerunAndWait(studio.url, source.id);
  await clearFaults();
  expect(ownRecord(await serverReport(studio.url, source.id))).toEqual(ownRecord(before));

  const comparison = await serverComparison(studio.url, source.id, rerun.id);
  expect(comparison.counts).toMatchObject({ new_failure: 1, unchanged_fail: 1, fixed: 0 });
  await gotoConnected(page, `/runs/${source.id}/compare/${rerun.id}`);
  await expectComparisonShown(page, comparison);
  const fresh = page.getByTestId('compare-group-new_failure').getByTestId('compare-item');
  await expect(fresh).toContainText('İlan listesi');
  await expect(fresh.getByTestId('compare-side-base')).toHaveAttribute('data-result', 'passed');
  await expect(fresh.getByTestId('compare-side-target')).toHaveAttribute('data-result', 'failed');
  // The start records of the two runs are set side by side; the rerun inherited its source's.
  await expect(page.getByTestId('compare-inherited')).toBeVisible();

  // The same two runs, named the other way round, are the same comparison.
  await page.goto(`/runs/${rerun.id}/compare/${source.id}`);
  await expectComparisonShown(page, comparison);
  // A run compared with a run that does not exist says so.
  await page.goto(`/runs/${source.id}/compare/yok-boyle-bir-kosu`);
  await expect(page.getByTestId('compare-missing')).toBeVisible();
});

test('F6-3c a test that cannot be replayed: the plan predicts "engellenecek" with the reason, the rerun records exactly that, and it is not comparable', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const source = await finishedRun(studio.url, 'run-login-fail');
  const before = await serverReport(studio.url, source.id);
  const failure = before.failures[0]!;

  await gotoConnected(page, `/runs/${source.id}/report`);
  await openReport(page, source.id);
  // From the failure's evidence, the rerun of exactly that test.
  await page
    .getByTestId(`report-failure-${failure.caseId}`)
    .getByTestId('report-failure-evidence')
    .getByTestId('report-evidence-link')
    .first()
    .click();
  await page.getByTestId('report-evidence-preview').getByTestId('rerun-open').click();
  const dialog = page.getByTestId('rerun-dialog');
  await expect(dialog).toHaveAttribute('data-mode', 'chosen');
  await expect(dialog.getByTestId('rerun-test')).toHaveCount(1);
  await expect(dialog.getByTestId('rerun-test')).toHaveAttribute('data-case-id', failure.caseId);

  const plan = await serverRerunPlan(studio.url, source.id, `?caseIds=${failure.caseId}`);
  const predicted = plan.predictions![0]!;
  // The test starts in the session its setup (the login test) left behind, and that setup
  // cannot be replayed: the test is blocked by its setup (`setup_blocked`), never by a code of
  // its own. The setup's own code is `setupCode`: the login test changes data and the dialog
  // asks without the side-effect permission, and the engine checks that permission before the
  // masked password, so the setup's code is `side_effects`.
  expect(predicted.outcome).toBe('will_be_blocked');
  expect(predicted.code).toBe('setup_blocked');
  expect(predicted.setupCode).toBe('side_effects');
  expect(predicted.setupCaseId).not.toBeNull();
  const shown = dialog.getByTestId('rerun-prediction');
  await expect(shown).toHaveAttribute('data-outcome', 'will_be_blocked');
  await expect(shown).toHaveAttribute('data-code', 'setup_blocked');
  await expect(shown.getByTestId('rerun-prediction-reason')).toHaveText(predicted.reason!);
  const setupCode = shown.getByTestId('rerun-prediction-setup-code');
  await expect(setupCode).toHaveAttribute('data-code', 'side_effects');
  await expect(setupCode).toHaveText(
    'Kurulum testinin engeli: veri değiştiren adımı var, yan etki izni yok',
  );
  await expect(dialog.getByTestId('rerun-plan')).toHaveAttribute('data-will-be-blocked', '1');
  // It is a prediction, not a refusal: the rerun can still be started, and records it.
  await dialog.getByTestId('rerun-start').click();
  // The loading frame carries no run id: wait until the page shows a real id that is not the source's.
  let rerunId = '';
  await expect
    .poll(async () => {
      const id = await page.getByTestId('run-page').getAttribute('data-run-id');
      rerunId = id !== null && id !== source.id && /^[0-9a-f-]{36}$/.test(id) ? id : '';
      return rerunId;
    })
    .not.toBe('');
  await waitForRunState(studio.url, rerunId, isTerminal);

  // Prediction = outcome.
  const result = await serverRun(studio.url, rerunId);
  expect(result.run.rerunOf).toBe(source.id);
  expect(result.cases).toHaveLength(1);
  expect(result.cases[0]).toMatchObject({ result: 'blocked', resultReason: predicted.reason });
  expect(ownRecord(await serverReport(studio.url, source.id))).toEqual(ownRecord(before));

  const comparison = await serverComparison(studio.url, source.id, rerunId);
  expect(comparison.counts).toMatchObject({ fixed: 0, unchanged_fail: 0, new_failure: 0 });
  expect(comparison.counts.not_comparable).toBe(comparison.items.length);
  await page.goto(`/runs/${source.id}/compare/${rerunId}`);
  await expectComparisonShown(page, comparison);
  // A blocked test is neither "fixed" nor "still failing": each row says why.
  for (const item of comparison.items) expect(item.reason).not.toBeNull();
});

/* ---- Kabul 6 ---- */

test('F6-6 one flow: runs list → the failed run → its report → the failure → the screenshot → rerun; every id on the way is the server’s', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await finishedRun(studio.url, 'run-api');
  const source = await finishedRun(studio.url, 'run-login-fail');
  const report = await serverReport(studio.url, source.id);
  const failure = report.failures[0]!;
  const failedCase = report.cases.find((item) => item.id === failure.caseId)!;
  // The screenshot the engine took when the assertion failed, as the server records it.
  const records = await serverEvidence(studio.url, source.id);
  const shot = records.find(
    (item) => failure.evidenceIds.includes(item.id) && item.type === 'screenshot',
  )!;
  expect(shot.caseId).toBe(failedCase.id);
  expect(failedCase.stepIds).toContain(shot.stepId);

  // 1. History: the list, narrowed to failed runs of this conversation's kind.
  await gotoConnected(page, '/runs');
  await page.getByTestId('runs-search').fill('başlık');
  const row = page.getByTestId(`run-row-${source.id}`);
  await expect(row).toBeVisible();
  await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(1);
  await expect(row).toHaveAttribute('data-result', 'failed');
  await row.getByTestId('run-link').click();

  // 2. The report of that run.
  await expect(page).toHaveURL(new RegExp(`/runs/${source.id}/report$`));
  await expect(reportPage(page)).toHaveAttribute('data-run-id', source.id);
  await expect(reportPage(page)).toHaveAttribute('data-verdict', 'failed');

  // 3. The failure: the reader's row of the test, and from it the test's entry in the complete
  //    record (K-386): reproduction, expected, actual.
  const reader = page.getByTestId(`report-row-${failedCase.id}`);
  await reader.getByTestId('report-row-line').click();
  await expect(reader.getByTestId('report-box-expected')).toContainText(failure.expected!);
  await reader.getByTestId('report-row-record').click();
  const box = page.getByTestId(`report-failure-${failedCase.id}`);
  await expect(box).toBeInViewport();
  await expect(box.getByTestId('report-failure-expected')).toContainText(failure.expected!);
  await expect(box.getByTestId('report-failure-actual')).toContainText(failure.actual!);
  await expect(box.getByTestId('report-failure-repro').locator('li')).toHaveCount(
    failure.reproduction.length,
  );

  // 4. Its screenshot, in the drawer, with the ids of the record.
  const link = box
    .getByTestId('report-failure-evidence')
    .locator(`[data-testid="report-evidence-link"][data-evidence-id="${shot.id}"]`);
  await expect(link).toHaveAttribute('data-case-id', failedCase.id);
  await expect(link).toHaveAttribute('data-step-id', shot.stepId!);
  await link.click();
  const preview = page.getByTestId('report-evidence-preview');
  await expect(preview).toHaveAttribute('data-run-id', source.id);
  await expect(preview).toHaveAttribute('data-evidence-id', shot.id);
  await expect(preview).toHaveAttribute('data-case-id', failedCase.id);
  await expect(preview).toHaveAttribute('data-step-id', shot.stepId!);
  await expect(preview.getByTestId('report-evidence-id-run')).toHaveText(source.id);
  await expect(preview.getByTestId('report-evidence-id-evidence')).toHaveText(shot.id);
  await expect(preview.getByTestId('report-evidence-id-case')).toHaveText(failedCase.id);
  await expect(preview.getByTestId('report-evidence-id-step')).toHaveText(shot.stepId!);
  // The page was photographed after a login: the picture is drawn only when asked for.
  if (shot.sensitive) {
    await expect(preview.getByTestId('evidence-image')).toHaveCount(0);
    await preview.getByTestId('evidence-sensitive-show').click();
  }
  const image = preview.getByTestId('evidence-image');
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(300);
  // Still on the report, its record open.
  await expect(page).toHaveURL(new RegExp(`/runs/${source.id}/report\\?record=open$`));

  // 5. The same evidence on the run screen: the address names evidence, test and step, and a
  //    reload opens the same evidence again.
  const open = preview.getByTestId('report-evidence-open-run');
  await expect(open).toHaveAttribute(
    'href',
    `/runs/${source.id}#evidence=${shot.id}&case=${failedCase.id}&step=${shot.stepId}`,
  );
  await open.click();
  await expect(page).toHaveURL(
    new RegExp(`/runs/${source.id}#evidence=${shot.id}&case=${failedCase.id}&step=${shot.stepId}$`),
  );
  const viewer = workspace(page).getByTestId('evidence-viewer');
  await expect(viewer).toBeVisible();
  await expect(viewer.getByTestId('evidence-detail')).toContainText(shot.title);
  await page.reload();
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  await expect(workspace(page).getByTestId('evidence-viewer')).toBeVisible();
  await expect(
    workspace(page).getByTestId('evidence-viewer').getByTestId('evidence-detail'),
  ).toContainText(shot.title);
  await expect(workspace(page).locator('[role="tab"][aria-selected="true"]')).toHaveAttribute(
    'data-tab-id',
    'evidence-viewer',
  );

  // 6. Back on the report, from the screenshot to the rerun of exactly this test.
  await page.goBack();
  await expect(reportPage(page)).toHaveAttribute('data-run-id', source.id);
  await box
    .getByTestId('report-failure-evidence')
    .locator(`[data-testid="report-evidence-link"][data-evidence-id="${shot.id}"]`)
    .click();
  const rerunButton = page.getByTestId('report-evidence-preview').getByTestId('rerun-open');
  await expect(rerunButton).toHaveAttribute('data-run-id', source.id);
  await expect(rerunButton).toHaveAttribute('data-from', 'report');
  await rerunButton.click();
  const dialog = page.getByTestId('rerun-dialog');
  await expect(dialog).toHaveAttribute('data-run-id', source.id);
  await expect(dialog.getByTestId('rerun-test')).toHaveAttribute('data-case-id', failedCase.id);
  await expect(dialog.getByTestId('rerun-plan')).toHaveAttribute('data-selected', '1');
  await dialog.getByTestId('rerun-start').click();

  // The new run: its own id, its source, the one test, traced back to the source test.
  // The loading frame carries no run id: wait until the page shows a real id that is not the source's.
  let rerunId = '';
  await expect
    .poll(async () => {
      const id = await page.getByTestId('run-page').getAttribute('data-run-id');
      rerunId = id !== null && id !== source.id && /^[0-9a-f-]{36}$/.test(id) ? id : '';
      return rerunId;
    })
    .not.toBe('');
  expect(rerunId).not.toBe(source.id);
  await waitForRunState(studio.url, rerunId, isTerminal);
  const rerun = await serverRun(studio.url, rerunId);
  expect(rerun.run.rerunOf).toBe(source.id);
  expect(rerun.cases).toHaveLength(1);
  expect((await serverReport(studio.url, rerunId)).cases[0]!.sourceCaseId).toBe(failedCase.id);
  await expect(page.getByTestId('run-source')).toHaveAttribute('href', `/runs/${source.id}`);
  await expect(page.getByTestId('run-source')).toHaveText(source.id);
  // The history has both, and the new one names its source.
  const all = await serverRuns(studio.url);
  expect(all.filter((item) => item.rerunOf === source.id).map((item) => item.id)).toEqual([
    rerunId,
  ]);
  await page.getByTestId('run-back').click();
  await expect(
    page.getByTestId(`run-row-${rerunId}`).getByTestId('run-source-link'),
  ).toHaveAttribute('href', `/runs/${source.id}/report`);
});

for (const size of [
  { name: '1024', width: 1024, height: 768 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`${size.width}x${size.height}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`F6 ${size.name}: the rerun plan and the comparison fit without sideways scroll`, async ({
      page,
      studio,
    }) => {
      await createEnvironment(studio.url);
      const source = await finishedRun(studio.url, 'run-api');
      const rerun = await rerunAndWait(studio.url, source.id);
      const comparison = await serverComparison(studio.url, source.id, rerun.id);
      await gotoConnected(page, `/runs/${source.id}/compare/${rerun.id}`);
      await expectComparisonShown(page, comparison);
      await expectNoSidewaysScroll(page);
      if (size.width < 500)
        expect(blocking(await scan(page, `faz6-compare-${size.name}`))).toEqual([]);

      await page
        .getByTestId('compare-group-unchanged_fail')
        .getByTestId('rerun-open')
        .first()
        .click();
      const dialog = page.getByTestId('rerun-dialog');
      await expect(dialog.getByTestId('rerun-plan')).toBeVisible();
      await overlaySettled(page);
      await expect
        .poll(async () => {
          const box = (await dialog.boundingBox())!;
          return box.x >= 0 && box.x + box.width <= size.width + 1;
        })
        .toBe(true);
      await expectNoSidewaysScroll(page);
    });
  });
}
