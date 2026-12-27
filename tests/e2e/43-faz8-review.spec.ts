import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import { ReviewListResponse } from '../../packages/contracts/src/index.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { unexpectedIssues } from './helpers/faz8.ts';
import {
  createEnvironment,
  isTerminal,
  marker,
  runPage,
  serverRun,
  startConversation,
  startTarget,
  stopTarget,
  waitForRun,
} from './helpers/faz4.ts';
import {
  expect,
  getJson,
  gotoConnected,
  SCREENSHOT_DIR,
  test,
  type PageIssues,
} from './helpers/fixtures.ts';

/**
 * FAZ 8 §12 (paket F, real review service): an ended run is reviewed independently. The run is
 * REAL (`[[run-login-fail]]` against the fixture app: one test passes, one fails); the reviewer
 * `qa-reviewer` is scripted (helpers/test-server.ts, STUDIO_E2E_FAZ8=1: `run.read`, then ONE
 * `review.submit` that disputes the passed test). The verdict, the coverage and each test's
 * reviewed result are the server's; the engine's result is shown beside them, never replaced.
 * Screenshots: `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=08`.
 */

let target: TargetApp | undefined;
test.use({ studioEnv: { STUDIO_E2E_FAZ8: '1' } });
test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

const shot = (name: string) => path.join(SCREENSHOT_DIR, `faz8-${name}-1440x900.png`);

async function picture(page: Page, name: string, target: Locator): Promise<void> {
  await target.evaluate((node) => node.scrollIntoView({ block: 'nearest' }));
  await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: shot(name) });
}

/** Reads an event drops on its way (cancel, then invalidate). */
const EXPECTED = [/^requestfailed: GET \/api\/.* net::ERR_ABORTED$/];
const unexpected = (issues: PageIssues) => unexpectedIssues(issues, EXPECTED);

async function serverReviews(baseUrl: string, runId: string) {
  const { status, body } = await getJson(`${baseUrl}/api/test-runs/${runId}/reviews`);
  expect(status).toBe(200);
  return ReviewListResponse.parse(body).items;
}

test('review: started from the run, the reviewed result beside the engine result, a second round, then the round limit (409 review_round_limit)', async ({
  page,
  studio,
  issues,
}) => {
  await createEnvironment(studio.url);
  const conversation = await startConversation(studio.url, marker('run-login-fail'));
  const run = await waitForRun(studio.url, conversation, isTerminal, 60_000);
  const { cases } = await serverRun(studio.url, run.id);
  const passed = cases.find((item) => item.result === 'passed')!;
  const failed = cases.find((item) => item.result === 'failed')!;
  expect(passed).toBeDefined();
  expect(failed).toBeDefined();

  // The run screen opens the review panel; there is no review yet, so it offers the start.
  await gotoConnected(page, `/runs/${run.id}`);
  await expect(runPage(page)).toHaveAttribute('data-state', 'completed');
  await page.getByTestId('run-summary-open-review').click();
  const start = page.getByTestId('review-start');
  await expect(start).toHaveText('İncelemeyi başlat');
  await start.click();

  // 202 running → the reviewer submits → the panel shows the server's report.
  const panel = page.getByTestId('review-findings-panel');
  await expect(panel.getByTestId('review-status')).toHaveAttribute('data-status', 'submitted', {
    timeout: 30_000,
  });
  const caseRow = (id: string) => panel.locator(`[data-testid="review-case"][data-case="${id}"]`);
  // The engine said passed; the reviewer disputed it: shown as inconclusive, the engine kept.
  await expect(caseRow(passed.id)).toHaveAttribute('data-engine', 'passed');
  await expect(caseRow(passed.id)).toHaveAttribute('data-verdict', 'disputed');
  await expect(caseRow(passed.id)).toHaveAttribute('data-reviewed', 'inconclusive');
  // A failed test stays failed.
  await expect(caseRow(failed.id)).toHaveAttribute('data-engine', 'failed');
  await expect(caseRow(failed.id)).toHaveAttribute('data-reviewed', 'failed');
  await expect(panel.locator('[data-testid="review-finding"][data-finding="F1"]')).toHaveAttribute(
    'data-severity',
    'high',
  );
  await expect(panel.getByTestId('review-engine-note')).toBeVisible();
  const [first] = await serverReviews(studio.url, run.id);
  expect(first).toMatchObject({ round: 1, status: 'submitted', reviewerAgentId: 'qa-reviewer' });
  await expect(
    panel.getByTestId('review-verdict').locator(`[data-verdict="${first!.verdict}"]`),
  ).toHaveCount(1);
  // The engine's own result is untouched by the review (K-052).
  expect((await serverRun(studio.url, run.id)).run.result).toBe(run.result);
  await picture(page, 'review-findings', panel);

  // A second round from the panel.
  await page.getByTestId('review-start').click();
  await expect(panel).not.toHaveAttribute('data-review-id', first!.id, { timeout: 30_000 });
  await expect(panel.getByTestId('review-status')).toHaveAttribute('data-status', 'submitted', {
    timeout: 30_000,
  });
  const reviews = await serverReviews(studio.url, run.id);
  expect(reviews.map((review) => [review.round, review.status])).toEqual([
    [2, 'submitted'],
    [1, 'submitted'],
  ]);
  // The rounds are used up: no new round is offered, and the server refuses one.
  await expect(page.getByTestId('review-start')).toHaveCount(0);
  const third = await fetch(`${studio.url}/api/test-runs/${run.id}/reviews`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(third.status).toBe(409);
  expect(((await third.json()) as { error: { details?: unknown[] } }).error.details).toContainEqual(
    { path: 'kind', message: 'review_round_limit' },
  );

  expect(unexpected(issues)).toEqual([]);
});
