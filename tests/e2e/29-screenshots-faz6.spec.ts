import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { overlaySettled } from './helpers/faz3.ts';
import { createEnvironment, finishedRun, stopTarget } from './helpers/faz4.ts';
import {
  clearFaults,
  fault,
  openReport,
  rerunAndWait,
  serverNarrative,
  serverReport,
  startFaultTarget,
} from './helpers/faz6.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * FAZ 6 screenshots: run history, the report of a run, its evidence, the export bar, the rerun
 * plan and the comparison of two runs. Written to SCREENSHOT_DIR (test-results/screenshots;
 * docs/screenshots/phase-06 with `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=06`).
 * Every picture is of a real state: the scripted model drives the real execution engine
 * against "Pazar", whose listing endpoint is really broken and really repaired between runs.
 */
const shot = (name: string, size = '1440x900') => path.join(SCREENSHOT_DIR, `${name}-${size}.png`);

let target: TargetApp | undefined;

test.describe.configure({ timeout: 180_000 });
test.beforeAll(async () => {
  target = await startFaultTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

/** Fonts are in, no hover state, fades have finished. */
async function settle(page: Page, wait = 300): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(wait);
}

/** The part of the page named, at the top of the picture. */
async function showing(page: Page, part: Locator): Promise<void> {
  await expect(part).toBeVisible();
  await part.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await settle(page);
}

/** A failed UI run, an API run broken then repaired (with its rerun), and a planned run. */
async function history(baseUrl: string) {
  await createEnvironment(baseUrl);
  const planned = await finishedRun(baseUrl, 'run-planned');
  const failed = await finishedRun(baseUrl, 'run-login-fail');
  await fault('api_500', '/api/listings');
  const api = await finishedRun(baseUrl, 'run-api');
  await clearFaults();
  const rerun = await rerunAndWait(baseUrl, api.id);
  return { planned, failed, api, rerun };
}

async function generateNarrative(page: Page, baseUrl: string, runId: string): Promise<void> {
  const box = page.getByTestId('report-narrative');
  await box.getByTestId('report-narrative-generate').click();
  await box.getByTestId('report-narrative-confirm-accept').click();
  await expect(box).toHaveAttribute('data-status', 'ready', { timeout: 20_000 });
  expect((await serverNarrative(baseUrl, runId)).status).toBe('ready');
}

test.describe('1440x900', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('screenshot: run history with a filter, the report (verdict, metrics, traceability, failure, narrative), export bar and evidence', async ({
    page,
    studio,
  }) => {
    const runs = await history(studio.url);

    await gotoConnected(page, '/runs');
    await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(4);
    await settle(page);
    await page.screenshot({ path: shot('runs-list') });
    await page.goto('/runs?result=failed');
    await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(3);
    await settle(page);
    await page.screenshot({ path: shot('runs-list-filter-failed') });

    // The failed run's report.
    await openReport(page, runs.failed.id);
    await settle(page);
    await page.screenshot({ path: shot('report-verdict') });
    await showing(page, page.getByTestId('report-metrics'));
    await page.screenshot({ path: shot('report-metrics') });
    const report = await serverReport(studio.url, runs.failed.id);
    const failure = page.getByTestId(`report-failure-${report.failures[0]!.caseId}`);
    await showing(page, failure);
    await page.screenshot({ path: shot('report-failure-detail') });
    await showing(page, page.getByTestId('report-export'));
    await page.screenshot({ path: shot('report-export-bar') });
    await generateNarrative(page, studio.url, runs.failed.id);
    await showing(page, page.getByTestId('report-narrative'));
    await page.screenshot({ path: shot('report-narrative') });

    const picture = report.evidence.find(
      (item) => report.failures[0]!.evidenceIds.includes(item.id) && item.type === 'screenshot',
    )!;
    // The failure's screenshot in the evidence drawer, with the rerun of that test beside it.
    await failure.evaluate((node) => node.scrollIntoView({ block: 'start' }));
    await failure
      .getByTestId('report-failure-evidence')
      .locator(`[data-testid="report-evidence-link"][data-evidence-id="${picture.id}"]`)
      .click();
    const preview = page.getByTestId('report-evidence-preview');
    await expect(preview).toBeVisible();
    const gate = preview.getByTestId('evidence-sensitive-show');
    await expect(preview.getByTestId('evidence-image').or(gate)).toBeVisible();
    if (await gate.isVisible()) await gate.click();
    const image = preview.getByTestId('evidence-image');
    await expect
      .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(300);
    await overlaySettled(page);
    await settle(page);
    await page.screenshot({ path: shot('report-evidence-drawer') });
    await page.keyboard.press('Escape');

    // Traceability of the planned run: verified, planned but not run, not covered.
    await openReport(page, runs.planned.id);
    await showing(page, page.getByTestId('report-trace'));
    await page.screenshot({ path: shot('report-traceability') });

    // The API run: exchanges and where the contract differed.
    await openReport(page, runs.api.id);
    await showing(page, page.getByTestId('report-section-api'));
    await page.screenshot({ path: shot('report-api-section') });
  });

  test('screenshot: the rerun plan with the server’s prediction per test, and the comparison of the two runs', async ({
    page,
    studio,
  }) => {
    const runs = await history(studio.url);

    await gotoConnected(page, `/runs/${runs.api.id}`);
    await page.getByTestId('run-rerun').getByTestId('rerun-open').click();
    const dialog = page.getByTestId('rerun-dialog');
    await expect(dialog.getByTestId('rerun-plan')).toBeVisible();
    await expect(dialog.getByTestId('rerun-prediction')).toHaveCount(2);
    await overlaySettled(page);
    await settle(page);
    await page.screenshot({ path: shot('rerun-plan') });
    await page.keyboard.press('Escape');

    // A test that cannot be replayed: the plan says so before anything is started.
    await page.goto(`/runs/${runs.failed.id}`);
    await page.getByTestId('run-rerun').getByTestId('rerun-open').click();
    await expect(
      dialog.locator('[data-testid="rerun-prediction"][data-outcome="will_be_blocked"]').first(),
    ).toBeVisible();
    await overlaySettled(page);
    await settle(page);
    await page.screenshot({ path: shot('rerun-plan-blocked') });
    await page.keyboard.press('Escape');

    await page.goto(`/runs/${runs.api.id}/compare/${runs.rerun.id}`);
    await expect(page.getByTestId('compare-count-fixed')).toHaveAttribute('data-count', '1');
    await settle(page);
    await page.screenshot({ path: shot('compare') });
    await showing(page, page.getByTestId('compare-group-fixed'));
    await page.screenshot({ path: shot('compare-items') });
  });
});

test.describe('390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('screenshot: history, report, evidence and comparison on a phone', async ({
    page,
    studio,
  }) => {
    const runs = await history(studio.url);
    const size = '390x844';

    await gotoConnected(page, '/runs?result=failed');
    await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(3);
    await settle(page);
    await page.screenshot({ path: shot('runs-list-filter-failed', size) });

    await openReport(page, runs.failed.id);
    await settle(page);
    await page.screenshot({ path: shot('report-verdict', size) });
    const report = await serverReport(studio.url, runs.failed.id);
    const failure = page.getByTestId(`report-failure-${report.failures[0]!.caseId}`);
    await showing(page, failure);
    await page.screenshot({ path: shot('report-failure-detail', size) });
    await failure
      .getByTestId('report-failure-evidence')
      .getByTestId('report-evidence-link')
      .first()
      .click();
    await expect(page.getByTestId('report-evidence-preview')).toBeVisible();
    await overlaySettled(page);
    await settle(page);
    await page.screenshot({ path: shot('report-evidence-drawer', size) });
    await page.keyboard.press('Escape');

    await page.goto(`/runs/${runs.api.id}/compare/${runs.rerun.id}`);
    await expect(page.getByTestId('compare-count-fixed')).toHaveAttribute('data-count', '1');
    await settle(page);
    await page.screenshot({ path: shot('compare', size) });
  });
});
