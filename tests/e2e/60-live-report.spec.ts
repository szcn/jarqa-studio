import type { TargetApp } from '../fixtures/target-app/server.ts';
import { activePanel, expectNoSidewaysScroll } from './helpers/faz3.ts';
import {
  createEnvironment,
  isTerminal,
  startRun,
  startTarget,
  stopTarget,
  waitForRunState,
} from './helpers/faz4.ts';
import { reportPage } from './helpers/faz6.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * K-430 — watching a run that was started somewhere else (from Claude, over MCP): the start page
 * names it, its conversation opens with the live screen beside it, and its report fills while
 * the run goes and becomes the final report without a reload. The run is real: the scripted
 * model drives the real engine against "Pazar". The conversation is started over the API, the
 * way the MCP server starts it; no page is open at that moment.
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

test('K-430: the start page leads to the live screen of a run started elsewhere', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await gotoConnected(page, '/');
  await expect(page.getByTestId('working-now')).toHaveCount(0);

  // The page is open when the run starts elsewhere: the row comes by itself.
  const run = await startRun(studio.url, 'run-slow', (item) => item.state === 'running');
  const row = page.getByTestId('working-now-link');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('href', `/c/${run.conversationId}`);
  await expect(row).toContainText('Canlı izle');
  await expectNoSidewaysScroll(page);
  await row.click();
  await expect(page).toHaveURL(`/c/${run.conversationId}`);
  const live = activePanel(page).getByTestId('live-browser');
  await expect(live).toHaveAttribute('data-live', 'true');
  await expect(live.getByTestId('live-frame')).toBeVisible();

  // The run ends: nothing is left to watch on the start page.
  await waitForRunState(studio.url, run.id, isTerminal);
  await gotoConnected(page, '/');
  await expect(page.locator('#quick-start-heading')).toBeVisible();
  await expect(page.getByTestId('working-now')).toHaveCount(0);
});

test('K-430: the report of a running run shows what is known, follows the run and becomes final without a reload', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await startRun(studio.url, 'run-slow', (item) => item.state === 'running');
  await gotoConnected(page, `/runs/${run.id}/report`);
  await expect(reportPage(page)).toHaveAttribute('data-final', 'false');
  await expect(page.getByTestId('report-live')).toContainText('Koşu sürüyor');
  await expect(page.getByTestId('report-live-open')).toHaveAttribute('href', `/runs/${run.id}`);
  const tests = page.getByTestId('report-tests');
  await expect(tests.getByText('Henüz bitmedi').first()).toBeVisible();
  await expect(page.getByTestId('report-live-progress')).toContainText('0 / 1 test bitti.');
  await expect(page.getByTestId('report-download')).toHaveCount(0);
  await expect(page.getByTestId('report-record-toggle')).toHaveCount(0);
  await expectNoSidewaysScroll(page);

  await page.evaluate(() => ((window as unknown as { mark: number }).mark = 1));
  await expect(reportPage(page)).toHaveAttribute('data-final', 'true', { timeout: 40_000 });
  expect(await page.evaluate(() => (window as unknown as { mark?: number }).mark)).toBe(1);
  await expect(page.getByTestId('report-live')).toHaveCount(0);
  await expect(tests.getByText('Henüz bitmedi')).toHaveCount(0);
  await expect(page.getByTestId('report-download')).toBeVisible();
  await expect(page.getByTestId('report-record-toggle')).toBeVisible();
});
