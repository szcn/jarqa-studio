import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { TestAppListResponse } from '../../packages/contracts/src/index.ts';
import { manifest, zip } from '../../apps/server/test/test-app-fixtures.ts';
import { expect, getJson, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * K-391: Settings → "Test uygulamaları", end to end. The file is a real (synthetic) `.apk`
 * built in code: a ZIP with a binary AndroidManifest, padded so that the upload takes several
 * chunks. The server reads the package and the version from the file itself.
 */
const APP = zip([
  // Not compressible, stored: the file stays over two chunks (900 000 bytes each).
  { name: 'classes.dex', data: randomBytes(2_000_000), method: 0 },
  {
    name: 'AndroidManifest.xml',
    data: manifest({
      pkg: 'com.example.app',
      versionName: '4.2.1',
      versionCode: 902,
      label: 'Ornek',
    }),
    method: 8,
  },
]);
const FILE = {
  name: 'ornek-4.2.1.apk',
  mimeType: 'application/vnd.android.package-archive',
  buffer: APP,
};
const shot = (name: string) => path.join(SCREENSHOT_DIR, `k391-${name}.png`);

test('K-391 a test app is uploaded in chunks, listed with what the file says, and deleted', async ({
  page,
  studio,
}) => {
  test.setTimeout(120_000);
  const apps = async () =>
    (await getJson<TestAppListResponse>(`${studio.url}/api/test-apps`)).body.items;
  // The section is shown only where the installation has a device bridge (a shared installation
  // with personal keys, which this test server is not). That one answer is given here; the list,
  // the upload and the delete below are the real server's.
  await page.route('**/api/device-bridge', (route) =>
    route.fulfill({
      json: {
        available: true,
        code: 'not_connected',
        message: '',
        computers: [],
        installMac: null,
        installWindows: null,
      },
    }),
  );
  await gotoConnected(page, '/settings');
  const section = page.getByTestId('test-app-settings');
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByTestId('test-app-warning')).toHaveText(
    'Yalnız test sürümünü yükle; canlı uygulamayı yükleme.',
  );
  await expect(section.getByTestId('test-app-empty')).toBeVisible();

  // A store bundle is refused before anything is sent.
  await section.getByTestId('test-app-file').setInputFiles({ ...FILE, name: 'ornek.aab' });
  await expect(section.getByTestId('test-app-error')).toBeVisible();
  await expect(section.getByTestId('test-app-upload')).toBeDisabled();
  expect(await apps()).toEqual([]);

  const chunks: string[] = [];
  page.on('request', (request) => {
    const found = /\/api\/test-apps\/uploads\/[^/]+\/(\d+)$/.exec(new URL(request.url()).pathname);
    if (request.method() === 'PUT' && found) chunks.push(found[1]!);
  });
  await section.getByTestId('test-app-file').setInputFiles(FILE);
  await section.getByTestId('test-app-upload').click();
  const row = section.getByTestId('test-app-list').locator('[data-testid^="test-app-"]').first();
  await expect(section.getByTestId('test-app-name')).toHaveText('Ornek', { timeout: 30_000 });
  await expect(section.getByTestId('test-app-version')).toHaveText('4.2.1 (902)');
  await expect(section.getByTestId('test-app-package')).toHaveText('com.example.app');
  await expect(section.getByTestId('test-app-platform')).toHaveText('Android');
  await expect(row).toBeVisible();
  // In order, one at a time.
  expect(chunks).toEqual(['0', '1', '2']);
  const listed = await apps();
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({
    platform: 'android',
    package: 'com.example.app',
    version: '4.2.1',
    build: '902',
    sizeBytes: APP.length,
  });
  await page.screenshot({ path: shot('test-apps-listed'), fullPage: true });

  // The same file again: the record that is there, not a second one.
  await section.getByTestId('test-app-file').setInputFiles(FILE);
  await section.getByTestId('test-app-upload').click();
  await expect(section.getByTestId('test-app-notice')).toBeVisible({ timeout: 30_000 });
  expect(await apps()).toHaveLength(1);

  // The phone's width: nothing scrolls sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await section.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: shot('test-apps-390'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  await section.getByTestId('test-app-remove').click();
  await page.getByTestId('test-app-remove-confirm').click();
  await expect(section.getByTestId('test-app-empty')).toBeVisible();
  expect(await apps()).toEqual([]);
});
