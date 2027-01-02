import { writeFile } from 'node:fs/promises';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll, overlaySettled } from './helpers/faz3.ts';
import { createEnvironment, finishedRun, stopTarget } from './helpers/faz4.ts';
import { reportPage, serverExport, serverReport, startFaultTarget } from './helpers/faz6.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * K-385 … K-387 — the report as its reader sees it: the results per platform first, then the
 * tests one by one, and the failure summary to hand on. The run is REAL (the scripted model
 * drives the real engine against "Pazar", `[[run-reader]]`); what the page and the file show is
 * compared with the server's report.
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

test('K-386 the screen: bars per platform, filters, an open test, a larger picture, the copied failure summary', async ({
  page,
  studio,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: studio.url });
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-reader');
  const report = await serverReport(studio.url, run.id);
  // The agent named no platform: Studio knows what it drove.
  expect(report.cases.map((item) => [item.title, item.platform, item.testType])).toEqual([
    ['İlan sayfası başlığı', 'web', 'design'],
    ['Telefonda boş sonuç', 'mobile_web', 'functional'],
    ['İlan listesi', 'api', 'functional'],
  ]);
  const [failed, asked, passed] = report.cases;

  await gotoConnected(page, `/runs/${run.id}/report`);
  await expect(reportPage(page)).toHaveAttribute('data-final', 'true');
  await expect(page.getByTestId('report-title')).toHaveText(run.title);
  await expect(page.getByTestId('report-bars').getByRole('img')).toHaveCount(3);
  await expect(page.getByRole('img', { name: 'Web: 1 başarısız', exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Mobil web: 1 ürüne sorulacak' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'API: 1 geçti' })).toBeVisible();
  // Several platforms: the groups start closed, the complete record too.
  const list = page.getByTestId('report-tests');
  await expect(list).toHaveAttribute('data-shown', '3');
  await expect(page.getByTestId(`report-row-${failed!.id}`)).toHaveCount(0);
  await expect(page.getByTestId('report-record')).toHaveCount(0);

  // A filter leaves its tests and opens their group; a second one narrows further.
  await page.getByTestId('report-filter-status-failed').click();
  await expect(list).toHaveAttribute('data-shown', '1');
  const row = page.getByTestId(`report-row-${failed!.id}`);
  await expect(row.getByTestId('report-row-line')).toHaveText(
    'Sayfanın başlığı beklenenden farklı.',
  );
  await page.getByTestId('report-filter-platform-api').click();
  await expect(page.getByTestId('report-tests-no-match')).toBeVisible();
  await page.getByTestId('report-filter-clear').click();
  await page.getByTestId('report-open-all').click();
  await expect(list).toHaveAttribute('data-shown', '3');
  await expect(page.getByTestId(`report-row-${passed!.id}`)).toBeVisible();

  // The failed test, opened: what was done, what happened, what was expected, its picture.
  await row.getByTestId('report-row-line').click();
  await expect(row.getByTestId('report-row-steps').locator('li')).toHaveText([
    /İlan sayfasını giriş yapmadan aç\./,
    /Sayfanın başlığını oku\./,
  ]);
  await expect(row.getByTestId('report-box-actual')).toContainText('Başlıkta İlanlar yazıyor.');
  await expect(row.getByTestId('report-box-expected')).toContainText('"Vitrin" olur.');
  const shot = row.getByTestId('report-shots').getByRole('button').first();
  await shot.click();
  const large = page.getByTestId('report-shot-large');
  await expect(large).toBeVisible();
  await overlaySettled(page);
  expect(blocking(await scan(page, 'k386-large'))).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(large).toHaveCount(0);
  await expect(shot).toBeFocused();

  // The question for the product owner is a result of its own, with the question under it.
  const question = page.getByTestId(`report-row-${asked!.id}`);
  await expect(question).toHaveAttribute('data-status', 'question');
  await question.getByTestId('report-row-line').click();
  await expect(question.getByTestId('report-box-question')).toContainText(
    'Sonuç yokken öneri gösterilsin mi?',
  );
  expect(blocking(await scan(page, 'k386-report'))).toEqual([]);

  // One text everywhere: the server's.
  await page.getByTestId('report-copy-summary').click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(report.failureSummaryText);
  expect(report.failureSummaryText).toContain('1. [Web] İlan sayfası başlığı');
  expect(report.failureSummaryText).toContain('1. [Mobil web] Telefonda boş sonuç');
  expect(report.failureSummaryText).toMatch(
    new RegExp(`\\nRapor: ${studio.url}/runs/${run.id}/report$`),
  );
});

test('K-386 the pictures of an old report, their files gone, do not make the page wider', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-reader');
  const report = await serverReport(studio.url, run.id);
  const failed = report.cases[0]!;
  const picture = report.evidence.find(
    (item) => item.caseId === failed.id && item.type === 'screenshot',
  )!;
  // Six of them: more than the page is wide. The server says `missing` once retention took them.
  await page.route(`**/api/test-runs/${run.id}/report`, (route) =>
    route.fulfill({
      json: {
        ...report,
        evidence: Array.from({ length: 6 }, (_, index) => ({
          ...picture,
          id: `${picture.id}-${index}`,
          missing: true,
        })),
      },
    }),
  );
  await gotoConnected(page, `/runs/${run.id}/report`);
  await page.getByTestId('report-open-all').click();
  const row = page.getByTestId(`report-row-${failed.id}`);
  await row.getByTestId('report-row-line').click();
  const strip = row.getByTestId('report-shots');
  await expect(strip.locator('[data-missing="true"]')).toHaveCount(6);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await strip.evaluate((box) => box.scrollWidth - box.clientWidth),
      `the strip scrolls at ${width}`,
    ).toBeGreaterThan(0);
    await expectNoSidewaysScroll(page);
  }
});

test('K-386 the file: filters, "Hepsini aç" and a larger picture work with no script and no network', async ({
  page,
  studio,
  browser,
}, testInfo) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-reader');
  const report = await serverReport(studio.url, run.id);
  await gotoConnected(page, `/runs/${run.id}/report`);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('report-download').click(),
  ]);
  expect(download.suggestedFilename()).toBe(`jarqa-rapor-${run.id}.html`);
  const { text } = await serverExport(studio.url, run.id, 'html');
  expect(text).not.toMatch(/<script/i);
  expect(text).not.toMatch(/\s(?:src|href)="(?!data:)/);
  const file = testInfo.outputPath('rapor.html');
  await writeFile(file, text);

  const offline = await browser.newContext({ offline: true, javaScriptEnabled: false });
  try {
    const view = await offline.newPage();
    const requests: string[] = [];
    view.on('request', (request) => requests.push(request.url()));
    await view.goto(`file://${file}`);
    const [failed, asked, passed] = report.cases.map((item) =>
      view.locator(`details.case[data-case="${item.id}"]`),
    );
    // Closed groups, one bar each.
    await expect(view.getByRole('img', { name: /^Web: 1 başarısız$/ })).toBeVisible();
    await expect(failed!).toBeHidden();

    await view.locator('label.pil', { hasText: 'Başarısız' }).click();
    await expect(failed!).toBeVisible();
    await expect(asked!).toBeHidden();
    await expect(passed!).toBeHidden();
    await view.locator('label.pil[for="p-api"]').click();
    await expect(view.getByText('Bu seçime uyan test yok.')).toBeVisible();
    await view.locator('label.pil[for="s-hepsi"]').click();
    await expect(passed!).toBeVisible();
    await view.locator('label.pil[for="p-hepsi"]').click();

    await view.locator('label[for="ac"]').click();
    for (const row of [failed!, asked!, passed!]) await expect(row).toBeVisible();
    await failed!.locator('summary').click();
    await expect(failed!).toContainText('Ne yapıldı');
    const picture = failed!.locator('.film img').first();
    const small = (await picture.boundingBox())!;
    await failed!.locator('.film label').first().click();
    expect((await picture.boundingBox())!.width).toBeGreaterThan(small.width);
    await failed!.locator('.film label').first().click();

    // The failure summary is the text the screen copies.
    await view.locator('details.ozet > summary').click();
    await expect(view.locator('#hata-ozeti')).toBeVisible();
    expect(await view.locator('#hata-ozeti').textContent()).toBe(report.failureSummaryText);
    expect(requests.filter((url) => !url.startsWith('data:'))).toEqual([`file://${file}`]);
  } finally {
    await offline.close();
  }
});

test.describe('390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('K-386 390: the report and its open tests fit without sideways scroll', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await finishedRun(studio.url, 'run-reader');
    await gotoConnected(page, `/runs/${run.id}/report`);
    await expect(page.getByTestId('report-bars')).toBeVisible();
    await expectNoSidewaysScroll(page);
    await page.getByTestId('report-open-all').click();
    for (const item of (await serverReport(studio.url, run.id)).cases)
      await page.getByTestId(`report-row-${item.id}`).getByRole('button').first().click();
    await expect(page.getByTestId('report-row-steps')).toBeVisible();
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'k386-report-390'))).toEqual([]);
  });
});
