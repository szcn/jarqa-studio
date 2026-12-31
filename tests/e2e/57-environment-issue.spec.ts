import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import { createEnvironment, finishedRun, stopTarget } from './helpers/faz4.ts';
import { reportPage, serverExport, serverReport, startFaultTarget } from './helpers/faz6.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * K-396: the test browser could not be started and the agent closed every test `blocked` for
 * that reason. The report says it ONCE at its top; the tests stay below, closed. The run is REAL
 * (`[[run-no-browser]]` against "Pazar"): the sentence and the count are the server's.
 */
const LINE = 'Test tarayıcısı açılmadı. Ortam sorunu; 3 senaryo koşulmadı.';
const SIZES = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
] as const;
const shot = (name: string) => path.join(SCREENSHOT_DIR, `environment-issue-${name}.png`);

let target: TargetApp | undefined;

test.describe.configure({ timeout: 150_000 });
test.beforeAll(async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  target = await startFaultTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});

test('the report screen: one line at the top, the three tests closed below it, at 1280 and 390', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-no-browser');
  const report = await serverReport(studio.url, run.id);
  expect(report.environmentIssue).toMatchObject({ code: 'browser_unavailable', text: LINE });
  expect(report.environmentIssue!.caseIds).toHaveLength(3);
  // The expected result is the task's, not a pointer to it.
  expect(report.cases.map((item) => item.expected)).toEqual([
    'İlan listesi 20 ilanla açılır.',
    'İlana basınca ayrıntı sayfası açılır, fiyat görünür.',
    'Doğru bilgilerle girişten sonra kullanıcının adı görünür.',
  ]);

  for (const size of SIZES) {
    await page.setViewportSize(size);
    await gotoConnected(page, `/runs/${run.id}/report`);
    await expect(reportPage(page)).toHaveAttribute('data-final', 'true');
    const line = page.getByTestId('report-environment-issue');
    await expect(line).toHaveCount(1);
    await expect(line).toHaveText(LINE);
    // Above the report's own first box.
    const [top, overview] = await Promise.all([
      line.boundingBox(),
      page.getByTestId('report-overview').boundingBox(),
    ]);
    expect(top!.y + top!.height).toBeLessThanOrEqual(overview!.y + 1);
    // The tests are there, closed: the group opens by hand, nothing is hidden.
    const tests = page.getByTestId('report-tests');
    const group = tests.locator('button[aria-expanded]').first();
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect(tests.getByText('T1 İlan listesi açılır')).toHaveCount(0);
    await expectNoSidewaysScroll(page);
    await page.screenshot({ path: shot(`web-${size.width}`), fullPage: true });
    await group.click();
    await expect(tests.getByText('T1 İlan listesi açılır').first()).toBeVisible();
    await page.screenshot({ path: shot(`web-${size.width}-acik`), fullPage: true });
  }
});

test('the exported file: the same line once, in light and dark, at 1280 and 390', async ({
  browser,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-no-browser');
  const { text: html } = await serverExport(studio.url, run.id, 'html');
  expect(html.split(LINE).length - 1).toBe(1);
  expect(html).not.toMatch(/<script/i);
  const file = path.join(SCREENSHOT_DIR, 'environment-issue.html');
  await writeFile(file, html);
  for (const size of SIZES)
    for (const scheme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: size, colorScheme: scheme });
      const page = await context.newPage();
      const outside: string[] = [];
      page.on('request', (request) => {
        if (!request.url().startsWith('file:') && !request.url().startsWith('data:'))
          outside.push(request.url());
      });
      await page.goto(`file://${file}`);
      const line = page.locator('[data-environment-issue="browser_unavailable"]');
      await expect(line).toHaveCount(1);
      await expect(line).toHaveText(LINE);
      await expect(line).toBeVisible();
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: shot(`file-${size.width}-${scheme}`), fullPage: true });
      expect(outside).toEqual([]);
      await context.close();
    }
});
