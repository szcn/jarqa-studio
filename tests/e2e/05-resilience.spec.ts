import { test as base, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { getJson, SCREENSHOT_DIR, trackIssues } from './helpers/fixtures.ts';
import {
  BACKEND_PORT,
  BACKEND_URL,
  PROXY_ORIGINS,
  PROXY_PORT,
  PROXY_URL,
} from './helpers/ports.ts';
import {
  makeDataDir,
  removeDataDir,
  startBackend,
  startStaticProxy,
  type Backend,
  type StaticProxy,
} from './helpers/server.ts';

/**
 * The page is served by a static+proxy server (8912) that stays up; the real backend (8913)
 * is stopped and restarted underneath it with the SAME data dir, like a server restart.
 */
interface Stack {
  backend: Backend;
  stopBackend(): Promise<void>;
  restartBackend(): Promise<Backend>;
}

/**
 * The browser's Origin is the proxy's (8912), not the backend's (8913). The server accepts only
 * exact origins, so the backend is told about it the same way a dev setup is.
 */
const BACKEND_ENV = { STUDIO_ALLOWED_ORIGINS: PROXY_ORIGINS.join(',') };

const test = base.extend<{ stack: Stack }>({
  baseURL: PROXY_URL,
  // Playwright requires the destructuring pattern even when no fixture is used.
  // eslint-disable-next-line no-empty-pattern
  stack: async ({}, use) => {
    const dataDir = await makeDataDir();
    let proxy: StaticProxy | undefined;
    let backend: Backend | undefined;
    try {
      backend = await startBackend({ port: BACKEND_PORT, dataDir, env: BACKEND_ENV });
      proxy = await startStaticProxy({ port: PROXY_PORT, backendPort: BACKEND_PORT });
      const stack: Stack = {
        backend,
        async stopBackend() {
          await backend?.stop();
          backend = undefined;
        },
        async restartBackend() {
          backend = await startBackend({ port: BACKEND_PORT, dataDir, env: BACKEND_ENV });
          stack.backend = backend;
          return backend;
        },
      };
      await use(stack);
    } finally {
      await backend?.stop();
      await proxy?.stop();
      await removeDataDir(dataDir);
    }
  },
});

const DRAFT_URL = `${BACKEND_URL}/api/drafts/new-conversation`;
const DRAFT_STORAGE_KEY = 'jarqa-studio:draft:new-conversation';
/** Healthy poll is 5s; back-off is 2s, 4s, 8s, 10s (apps/web/src/connection/machine.ts). */
const DETECT_TIMEOUT = 15_000;
const RECOVER_TIMEOUT = 25_000;

const status = (page: Page) => page.getByTestId('connection-status');
const localDraft = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null'), DRAFT_STORAGE_KEY);

test.describe.configure({ timeout: 90_000 });

test('13 backend down: status shows unreachable and the app stays usable (draft stored locally)', async ({
  page,
  stack,
}) => {
  await page.goto('/');
  await expect(status(page)).toHaveAttribute('data-state', 'connected');
  const input = page.getByTestId('composer-input');
  await input.fill('çevrimiçi yazıldı');
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');

  await stack.stopBackend();

  await expect(status(page)).toHaveAttribute('data-state', 'unreachable', {
    timeout: DETECT_TIMEOUT,
  });
  await expect(status(page)).toHaveText('Sunucuya ulaşılamıyor');
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  await expect(page.getByTestId('offline-banner')).toContainText('Studio sunucusuna ulaşılamıyor.');

  // Still usable: typing works and is stored locally, flagged as not yet on the server.
  const offlineText = 'çevrimiçi yazıldı\nçevrimdışı eklendi (13)';
  await input.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('çevrimdışı eklendi (13)');
  await expect(input).toHaveValue(offlineText);
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'local');
  await expect(page.getByTestId('draft-status')).toHaveText('Yalnızca bu tarayıcıda saklandı');
  expect(await localDraft(page)).toEqual({ value: offlineText, dirty: true });

  // Quick actions, navigation, sidebar and workspace keep working without the server.
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true');
  await page.getByTestId('workspace-toggle').click();
  await expect(page.getByTestId('workspace')).toBeVisible();
  await page.getByTestId('workspace-toggle').click();
  await page.getByTestId('nav-connections').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bağlantılar');
  await expect(page.getByTestId('server-status')).toHaveAttribute('data-state', 'unreachable');
  await expect(page.getByTestId('server-panel')).toContainText('Sunucuya ulaşılamıyor');
  await page.getByTestId('nav-skill-mode').click();
  await expect(input).toHaveValue(offlineText);

  await page.mouse.move(700, 800); // no hover state, and let the nav indicator settle
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'state-offline-1440x900.png') });

  // Even a reload while the server is down keeps the draft and the preference (local storage).
  await page.reload();
  await expect(page.getByTestId('composer-input')).toHaveValue(offlineText);
  await expect(page.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true');
  await expect(status(page)).toHaveAttribute('data-state', 'unreachable', {
    timeout: DETECT_TIMEOUT,
  });
});

test('14 backend back: status recovers without reload and the offline draft is pushed to the server', async ({
  page,
  stack,
}) => {
  const issues = trackIssues(page);
  let documentLoads = 0;
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) documentLoads += 1;
  });
  page.on('load', () => (documentLoads += 1000));

  await page.goto('/');
  await expect(status(page)).toHaveAttribute('data-state', 'connected');
  const firstBoot = (await getJson<{ bootId: string }>(`${BACKEND_URL}/api/health`)).body.bootId;
  await page.evaluate(
    () => ((window as unknown as { e2eMarker: string }).e2eMarker = 'same-document'),
  );
  const loadsBefore = documentLoads;

  await stack.stopBackend();
  await expect(status(page)).toHaveAttribute('data-state', 'unreachable', {
    timeout: DETECT_TIMEOUT,
  });

  const offlineText = 'çevrimdışı taslak (14): sunucu dönünce gönderilmeli';
  await page.getByTestId('composer-input').fill(offlineText);
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'local');
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true');
  expect((await localDraft(page)).dirty).toBe(true);

  // Server comes back (same data dir, new process). Nothing in the page is touched.
  await stack.restartBackend();
  const secondBoot = (await getJson<{ bootId: string }>(`${BACKEND_URL}/api/health`)).body.bootId;
  expect(secondBoot).not.toBe(firstBoot);

  await expect(status(page)).toHaveAttribute('data-state', 'connected', {
    timeout: RECOVER_TIMEOUT,
  });
  await expect(status(page)).toHaveText('Bağlı');
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);

  // Offline changes are pushed automatically: draft and sidebar preference.
  await expect
    .poll(async () => (await getJson<{ text?: string }>(DRAFT_URL)).body?.text, { timeout: 10_000 })
    .toBe(offlineText);
  await expect
    .poll(
      async () =>
        (await getJson<{ values: Record<string, unknown> }>(`${BACKEND_URL}/api/preferences/app`))
          .body.values['sidebar.collapsed'],
    )
    .toBe(true);
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
  await expect(page.getByTestId('composer-input')).toHaveValue(offlineText);
  expect(await localDraft(page)).toEqual({ value: offlineText, dirty: false });
  await expect(page.getByText('Sunucuya yeniden bağlanıldı')).toBeVisible();
  await expect(
    page.getByText('Çevrimdışıyken yaptığın değişiklikler sunucuya gönderildi.'),
  ).toBeVisible();

  // No reload happened: same document, same JS context.
  expect(await page.evaluate(() => (window as unknown as { e2eMarker: string }).e2eMarker)).toBe(
    'same-document',
  );
  expect(documentLoads).toBe(loadsBefore);
  expect(issues.pageErrors).toEqual([]);

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'state-recovered-1440x900.png') });

  // The live event channel is really back: a change made elsewhere reaches this page.
  const pushed = await fetch(DRAFT_URL, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'başka istemciden geldi' }),
  });
  expect(pushed.status).toBe(200);
  await expect(page.getByTestId('composer-input')).toHaveValue('başka istemciden geldi');
});
