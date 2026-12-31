import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import { createEnvironment, finishedRun, TARGET_URL } from './helpers/faz4.ts';
import { reportPage, serverExport, serverReport } from './helpers/faz6.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * K-399: the registered test site does not answer (nothing listens on its port here). The run is
 * REAL: the engine's own probe fails, the run ends `failed` before any test, and the report says
 * why once at its top, with the address and the cause. Nothing here starts the target application.
 */
const LINE = `Studio sunucusu test sitesine ulaşamadı: ${TARGET_URL}, bağlantı reddedildi. Ortam sorunu (ağ izni, VPN ya da adres); hiçbir senaryo koşulmadı.`;
const REASON = `Koşu teknik nedenle bitti: Ortam yanıt vermiyor: ${TARGET_URL} · bağlantı reddedildi.`;
const SIZES = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
] as const;
const shot = (name: string) => path.join(SCREENSHOT_DIR, `environment-unreachable-${name}.png`);

test.describe.configure({ timeout: 150_000 });
test.beforeAll(() => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

test('the report screen and the exported file say once why nothing ran, at 1280 and 390', async ({
  page,
  browser,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-login');
  expect(run.state).toBe('failed');
  const report = await serverReport(studio.url, run.id);
  expect(report.environmentIssue).toEqual({
    code: 'environment_unreachable',
    caseIds: [],
    text: LINE,
  });
  expect(report.verdict.reasons.map((reason) => reason.message)).toEqual([REASON]);

  for (const size of SIZES) {
    await page.setViewportSize(size);
    await gotoConnected(page, `/runs/${run.id}/report`);
    await expect(reportPage(page)).toHaveAttribute('data-final', 'true');
    const line = page.getByTestId('report-environment-issue');
    await expect(line).toHaveCount(1);
    await expect(line).toHaveText(LINE);
    const overview = page.getByTestId('report-overview');
    await expect(overview).toContainText(REASON);
    await expect(overview).not.toContainText('sağlayıcı, tavan ya da altyapı');
    const [top, box] = await Promise.all([line.boundingBox(), overview.boundingBox()]);
    expect(top!.y + top!.height).toBeLessThanOrEqual(box!.y + 1);
    await expectNoSidewaysScroll(page);
    await page.screenshot({ path: shot(`web-${size.width}`), fullPage: true });
  }

  const { text: html } = await serverExport(studio.url, run.id, 'html');
  expect(html.split(LINE).length - 1).toBe(1);
  expect(html).not.toMatch(/<script/i);
  const file = path.join(SCREENSHOT_DIR, 'environment-unreachable.html');
  await writeFile(file, html);
  for (const size of SIZES) {
    const context = await browser.newContext({ viewport: size, colorScheme: 'dark' });
    const offline = await context.newPage();
    await offline.goto(`file://${file}`);
    const line = offline.locator('[data-environment-issue="environment_unreachable"]');
    await expect(line).toHaveCount(1);
    await expect(line).toHaveText(LINE);
    await expect(offline.locator('#verdict')).toBeVisible();
    await expectNoSidewaysScroll(offline);
    await offline.screenshot({ path: shot(`file-${size.width}`), fullPage: true });
    await context.close();
  }
});
