import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import { createEnvironment, finishedRun, stopTarget } from './helpers/faz4.ts';
import { reportPage, serverExport, startFaultTarget } from './helpers/faz6.ts';
import { expect, getJson, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * The thin header at the very top of a test run's report: JARQA on the left, the organisation's
 * logo (`STUDIO_BRAND_LOGO`, `STUDIO_BRAND_NAME`) on the right, on the report screen and in the
 * exported file alike. The run is REAL (`[[run-reader]]` against "Pazar"); the logo is a made-up
 * one this spec writes before the server starts.
 */
const BRAND_DIR = path.join(os.tmpdir(), `jarqa-studio-e2e-56-${process.pid}`);
const LOGO_FILE = path.join(BRAND_DIR, 'ornek-logo.svg');
const NAME = 'Örnek A.Ş.';
/** 240×48 with its own background, so it reads on a light and on a dark page. */
const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 48" width="240" height="48">' +
  '<rect width="240" height="48" rx="6" fill="#1f5f8b"/>' +
  '<circle cx="24" cy="24" r="12" fill="#ffffff"/>' +
  '<rect x="48" y="16" width="168" height="16" rx="3" fill="#ffffff"/></svg>';
const LOGO_URI = `data:image/svg+xml;base64,${Buffer.from(LOGO_SVG).toString('base64')}`;
const REPORT_POLICY = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

const SIZES = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
] as const;
const SCHEMES = ['light', 'dark'] as const;
const shot = (name: string) => path.join(SCREENSHOT_DIR, `report-header-${name}.png`);

let target: TargetApp | undefined;

test.use({ studioEnv: { STUDIO_BRAND_LOGO: LOGO_FILE, STUDIO_BRAND_NAME: NAME } });
test.describe.configure({ timeout: 150_000 });
test.beforeAll(async () => {
  // Before any test's server starts: the logo is read once, at startup.
  mkdirSync(BRAND_DIR, { recursive: true });
  writeFileSync(LOGO_FILE, LOGO_SVG);
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  target = await startFaultTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
  rmSync(BRAND_DIR, { recursive: true, force: true });
});

/** The picture was decoded and takes room on the page. */
async function expectDrawn(picture: Locator): Promise<void> {
  await expect(picture).toBeVisible();
  await expect
    .poll(() => picture.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);
}

/** JARQA starts at the header's left edge, the organisation ends at its right edge, one line. */
async function expectLeftAndRight(header: Locator, left: Locator, right: Locator): Promise<void> {
  const [box, a, b] = await Promise.all([
    header.boundingBox(),
    left.boundingBox(),
    right.boundingBox(),
  ]);
  expect(box && a && b, 'header, JARQA and the organisation logo have a box').toBeTruthy();
  expect(Math.abs(a!.x - box!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(b!.x + b!.width - (box!.x + box!.width))).toBeLessThanOrEqual(1);
  // They do not touch and do not wrap under each other.
  expect(a!.x + a!.width).toBeLessThan(b!.x);
  expect(b!.y).toBeLessThan(a!.y + a!.height);
  expect(a!.y).toBeLessThan(b!.y + b!.height);
  // A thin header.
  expect(box!.height).toBeLessThanOrEqual(64);
  expect(b!.height).toBeLessThanOrEqual(32);
}

async function expectHeaderFirst(page: Page, header: Locator, below: Locator): Promise<void> {
  const [top, next] = await Promise.all([header.boundingBox(), below.boundingBox()]);
  expect(top!.y + top!.height).toBeLessThanOrEqual(next!.y + 1);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
}

test('the server gives the logo as a data: picture, without the file path', async ({ studio }) => {
  const { status, body } = await getJson<{ organisation: unknown }>(`${studio.url}/api/brand`);
  expect(status).toBe(200);
  expect(body).toEqual({ organisation: { name: NAME, logo: LOGO_URI } });
  expect(JSON.stringify(body)).not.toContain(BRAND_DIR);
});

test('the report screen: JARQA on the left, the organisation logo on the right, at 1280 and 390', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-reader');
  for (const size of SIZES) {
    await page.setViewportSize(size);
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      await gotoConnected(page, `/runs/${run.id}/report`);
      await expect(reportPage(page)).toHaveAttribute('data-final', 'true');
      const header = page.getByTestId('report-brand');
      const jarqa = header.getByTestId('report-brand-jarqa');
      const organisation = header.getByRole('img', { name: NAME, exact: true });
      await expect(jarqa).toBeVisible();
      await expect(jarqa).toHaveText('JARQA Studio');
      await expect(jarqa.locator('svg')).toBeVisible();
      await expect(organisation).toHaveAttribute('src', LOGO_URI);
      await expectDrawn(organisation);
      await expectLeftAndRight(header, jarqa, organisation);
      // Above everything else of the report.
      await expectHeaderFirst(page, header, page.getByTestId('report-back-runs'));
      await expect(page.getByTestId('report-title')).toHaveText(run.title);
      await expectNoSidewaysScroll(page);
      await page.screenshot({ path: shot(`web-${size.width}-${scheme}`) });
    }
  }
});

test('the exported file: the same header, both logos inside the file, in light and dark, at 1280 and 390', async ({
  studio,
  browser,
}, testInfo) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-reader');
  const { text, headers } = await serverExport(studio.url, run.id, 'html');
  // The policy the report always had: pictures from inside the file only.
  expect(headers.get('content-security-policy')).toBe(REPORT_POLICY);
  expect(text).not.toMatch(/<script/i);
  expect(text).not.toMatch(/\s(?:src|href)="(?!data:)/);
  const download = await fetch(`${studio.url}/api/test-runs/${run.id}/report.html?download=1`);
  expect(download.headers.get('content-disposition')).toMatch(
    /^attachment; filename="jarqa-rapor-/,
  );
  expect(download.headers.get('content-security-policy')).toBe(REPORT_POLICY);
  const downloaded = await download.text();
  const headerHtml = /<header class="marka">.*?<\/header>/s;
  expect(headerHtml.exec(downloaded)?.[0]).toBe(headerHtml.exec(text)?.[0]);
  expect(text).toContain(`src="${LOGO_URI}"`);
  const file = testInfo.outputPath('rapor.html');
  await writeFile(file, text);

  const backgrounds = new Map<string, string>();
  for (const size of SIZES) {
    for (const scheme of SCHEMES) {
      const offline = await browser.newContext({
        offline: true,
        javaScriptEnabled: false,
        viewport: size,
        colorScheme: scheme,
      });
      try {
        const view = await offline.newPage();
        const requests: string[] = [];
        view.on('request', (request) => requests.push(request.url()));
        await view.goto(`file://${file}`);
        const header = view.locator('main > header.marka');
        await expect(header).toHaveCount(1);
        // The first thing in the report.
        expect(await view.locator('main > :first-child').evaluate((el) => el.className)).toBe(
          'marka',
        );
        const jarqa = header.locator('.jarqa');
        const organisation = header.getByRole('img', { name: NAME, exact: true });
        await expect(jarqa).toHaveText('JARQA Studio');
        await expect(header.locator('img')).toHaveCount(2);
        await expectDrawn(jarqa.locator('img'));
        await expect(jarqa.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
        await expect(organisation).toHaveAttribute('src', LOGO_URI);
        await expectDrawn(organisation);
        await expectLeftAndRight(header, jarqa, organisation);
        await expectHeaderFirst(view, header, view.locator('main > .ust'));
        await expect(view.locator('.hero h1')).toHaveText(run.title);
        await expectNoSidewaysScroll(view);
        backgrounds.set(
          `${size.width}-${scheme}`,
          await view.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor),
        );
        await view.screenshot({ path: shot(`file-${size.width}-${scheme}`) });
        // Nothing was asked of anybody: the logos are in the file.
        expect(requests.filter((url) => !url.startsWith('data:'))).toEqual([`file://${file}`]);
      } finally {
        await offline.close();
      }
    }
  }
  // The two themes really are two.
  for (const size of SIZES)
    expect(backgrounds.get(`${size.width}-light`)).not.toBe(backgrounds.get(`${size.width}-dark`));

  // Print: the header stays, with both logos.
  const print = await browser.newContext({ offline: true, javaScriptEnabled: false });
  try {
    const view = await print.newPage();
    await view.goto(`file://${file}`);
    await view.emulateMedia({ media: 'print' });
    const header = view.locator('main > header.marka');
    await expectDrawn(header.locator('.jarqa img'));
    await expectDrawn(header.getByRole('img', { name: NAME, exact: true }));
    await expectNoSidewaysScroll(view);
    await view.screenshot({ path: shot('file-print') });
  } finally {
    await print.close();
  }
});
