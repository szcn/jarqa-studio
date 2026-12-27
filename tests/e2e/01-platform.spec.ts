import {
  HealthResponse,
  MetaResponse,
  ReadinessResponse,
} from '../../packages/contracts/src/index.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, getJson, test, waitConnected } from './helpers/fixtures.ts';
import { REPO_ROOT } from './helpers/server.ts';

test('2 frontend starts: production build is served on the single port and renders', async ({
  page,
  studio,
  issues,
}) => {
  const response = await page.goto('/');
  expect(response?.status()).toBe(200);
  expect(response?.headers()['content-type']).toContain('text/html');
  // What ships: hashed production assets, no Vite dev client.
  const html = await response!.text();
  expect(html).toMatch(/\/assets\/index-[\w-]+\.js/);
  expect(html).not.toContain('/@vite/client');

  await expect(page).toHaveTitle(/JARQA Studio/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Bugün neyi test etmek istiyorsun?',
  );
  await expect(page.getByTestId('sidebar')).toBeVisible();
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await waitConnected(page);
  expect(issues.pageErrors).toEqual([]);
  expect(studio.url).toBe(new URL(page.url()).origin);
});

test('2b production build has no /dev routes: /dev/design-system and /dev/workspace are 404 pages', async ({
  page,
}) => {
  for (const route of ['/dev/design-system', '/dev/workspace']) {
    await page.goto(route);
    await expect(page.getByTestId('not-found')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sayfa bulunamadı');
    await expect(page.getByTestId('not-found').locator('code')).toHaveText(route);
  }
  await expect(page.locator('[data-testid^="nav-dev"]')).toHaveCount(0);
});

test('3 backend starts: real server process answers on its port', async ({ studio }) => {
  const health = await getJson<{ status: string }>(`${studio.url}/api/health`);
  expect(health.status).toBe(200);
  expect(health.body.status).toBe('ok');

  // Unknown API routes are JSON 404s, never the SPA shell.
  const missing = await fetch(`${studio.url}/api/does-not-exist`);
  expect(missing.status).toBe(404);
  expect(missing.headers.get('content-type')).toContain('application/json');
  expect((await missing.json()).error.code).toBe('not_found');
});

test('4 DB migration runs on a fresh data dir: /api/ready and /api/meta report the schema', async ({
  studio,
}) => {
  const ready = await getJson(`${studio.url}/api/ready`);
  expect(ready.status).toBe(200);
  const readiness = ReadinessResponse.parse(ready.body);
  expect(readiness.status).toBe('ready');
  expect(readiness.checks.database.ok).toBe(true);
  expect(readiness.checks.database.schemaVersion).toBeGreaterThanOrEqual(1);

  const meta = await getJson(`${studio.url}/api/meta`);
  expect(meta.status).toBe(200);
  const parsed = MetaResponse.parse(meta.body);
  expect(parsed.schemaVersion).toBe(readiness.checks.database.schemaVersion);
  expect(parsed.installId.length).toBeGreaterThan(0);
  expect(Date.now() - Date.parse(parsed.installedAt)).toBeLessThan(60_000);
});

test('5 health endpoint is correct per the contracts schema', async ({ studio }) => {
  const first = await getJson(`${studio.url}/api/health`);
  expect(first.status).toBe(200);
  const health = HealthResponse.parse(first.body);
  expect(Object.keys(first.body as object).sort()).toEqual(
    // K-330: the execution policy (guards on/off) is part of health.
    ['bootId', 'name', 'policy', 'status', 'time', 'uptimeMs', 'version'].sort(),
  );
  expect(health.policy?.guards).toBe('on');

  const serverPackage = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'apps/server/package.json'), 'utf8'),
  ) as { version: string };
  expect(health.version).toBe(serverPackage.version);
  expect(Math.abs(Date.now() - Date.parse(health.time))).toBeLessThan(5000);

  const response = await fetch(`${studio.url}/api/health`);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const second = HealthResponse.parse(await response.json());
  expect(second.bootId).toBe(health.bootId);
  expect(second.uptimeMs).toBeGreaterThanOrEqual(health.uptimeMs);
});
