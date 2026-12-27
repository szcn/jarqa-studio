import { test as base, expect } from '@playwright/test';
import { getJson, trackIssues } from './helpers/fixtures.ts';
import { BACKEND_PORT, BACKEND_URL, FOREIGN_URL, PROXY_PORT, PROXY_URL } from './helpers/ports.ts';
import {
  makeDataDir,
  removeDataDir,
  startBackend,
  startViteDev,
  type Backend,
  type DevServer,
} from './helpers/server.ts';

/**
 * The REAL development setup, once: the server on 8913 told that the web dev server lives on
 * 8912 (`STUDIO_WEB_PORT`, from which it derives its allowed origins), and the Vite dev server
 * on 8912 proxying `/api` (HTTP and WebSocket) to 8913. Nothing here uses the production
 * build. Same ports as the resilience spec; the suite runs with one worker, and both are
 * stopped (process group) in the fixture teardown.
 */
interface DevStack {
  backend: Backend;
  vite: DevServer;
}

const test = base.extend<object, { dev: DevStack }>({
  dev: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const dataDir = await makeDataDir();
      let backend: Backend | undefined;
      let vite: DevServer | undefined;
      try {
        backend = await startBackend({
          port: BACKEND_PORT,
          dataDir,
          // No STUDIO_ALLOWED_ORIGINS: the default must come from STUDIO_WEB_PORT.
          // Log level info: refused origins/hosts are logged at that level and asserted on.
          env: { STUDIO_WEB_PORT: String(PROXY_PORT), STUDIO_LOG_LEVEL: 'info' },
        });
        vite = await startViteDev({ webPort: PROXY_PORT, apiPort: BACKEND_PORT });
        await use({ backend, vite });
      } finally {
        await vite?.stop();
        await backend?.stop();
        await removeDataDir(dataDir);
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
});

test.use({ baseURL: PROXY_URL });
test.describe.configure({ timeout: 90_000 });

const DRAFT_URL = `${BACKEND_URL}/api/drafts/new-conversation`;

test('dev: page loads from Vite, the event stream connects through the proxy and a typed draft reaches the server', async ({
  page,
  dev,
}) => {
  const issues = trackIssues(page);
  const logStart = dev.backend.output().length;
  const sockets: { url: string; frames: string[]; closed: boolean }[] = [];
  page.on('websocket', (socket) => {
    const entry = { url: socket.url(), frames: [] as string[], closed: false };
    sockets.push(entry);
    socket.on('framereceived', (frame) => entry.frames.push(String(frame.payload).slice(0, 200)));
    socket.on('close', () => (entry.closed = true));
  });

  const response = await page.goto('/');
  expect(response?.status()).toBe(200);
  // This is the dev server, not the production build.
  const html = await response!.text();
  expect(html).toContain('/@vite/client');
  expect(html).toContain('/src/main.tsx');

  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Bugün neyi test etmek istiyorsun?',
  );
  // Connected = health over the HTTP proxy AND the WebSocket upgrade over the WS proxy, with
  // Origin http://127.0.0.1:8912 accepted by the server's exact allow-list.
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', {
    timeout: 20_000,
  });
  const events = sockets.filter((socket) => new URL(socket.url).pathname === '/api/events');
  expect(events.length).toBeGreaterThan(0);
  expect(new URL(events.at(-1)!.url).host).toBe(`127.0.0.1:${PROXY_PORT}`);
  await expect.poll(() => events.at(-1)!.frames.length).toBeGreaterThan(0);
  expect(events.at(-1)!.closed).toBe(false);

  // A draft typed in the composer is stored by the server behind the proxy.
  const text = `geliştirme vekili üzerinden taslak ${Date.now()}`;
  await page.getByTestId('composer-input').click();
  await page.keyboard.type(text);
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
  await expect(page.getByTestId('draft-status')).toHaveText('Taslak kaydedildi');
  const saved = await getJson<{ text: string }>(DRAFT_URL);
  expect(saved.status).toBe(200);
  expect(saved.body.text).toBe(text);

  // The live channel really carries events through the proxy: a change made directly on the
  // backend (another client) shows up in this page without a reload.
  const pushed = await fetch(DRAFT_URL, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'başka istemciden, vekil üzerinden' }),
  });
  expect(pushed.status).toBe(200);
  await expect(page.getByTestId('composer-input')).toHaveValue('başka istemciden, vekil üzerinden');

  // A preference write goes through as well, and survives a reload.
  // The page must have the server's answer before the reload below: the server stores the value
  // a few ms before the response is back through the Vite proxy, and a reload inside that gap
  // aborts the request (net::ERR_ABORTED), which `issues` rightly reports.
  const prefSaved = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === 'PUT' &&
      new URL(candidate.url()).pathname === '/api/preferences/app/sidebar.collapsed',
  );
  await page.getByTestId('sidebar-toggle').click();
  const prefResponse = await prefSaved;
  expect(prefResponse.status()).toBe(200);
  await prefResponse.finished();
  await expect
    .poll(
      async () =>
        (await getJson<{ values: Record<string, unknown> }>(`${BACKEND_URL}/api/preferences/app`))
          .body.values['sidebar.collapsed'],
    )
    .toBe(true);
  await page.reload();
  await expect(page.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true');
  await expect(page.getByTestId('composer-input')).toHaveValue('başka istemciden, vekil üzerinden');
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected', {
    timeout: 20_000,
  });

  // Stays connected (no reconnect loop): one more health cycle later, still the same state and
  // no refused upgrade in the server log.
  await page.waitForTimeout(6000);
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  const log = dev.backend.output().slice(logStart);
  expect(log).toContain('/api/events'); // the log really is at request level
  expect(log).not.toMatch(/Origin not allowed|Host not allowed|"statusCode":(4|5)\d\d/);
  expect(issues.all()).toEqual([]);
});

test('dev: the server behind the proxy still refuses other origins', async ({ dev }) => {
  const put = (origin: string) =>
    fetch(`${dev.vite.url}/api/drafts/new-conversation`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ text: 'x' }),
    }).then((response) => response.status);
  expect(await put(`http://127.0.0.1:${PROXY_PORT}`)).toBe(200);
  expect(await put(`http://localhost:${PROXY_PORT}`)).toBe(200);
  expect(await put(FOREIGN_URL)).toBe(403);
  expect(await put('http://127.0.0.1:8900')).toBe(403); // the default dev origin is replaced
});

test('dev: /dev/design-system and /dev/workspace render in development', async ({ page }) => {
  const issues = trackIssues(page);

  await page.goto('/dev/design-system');
  await expect(page.getByTestId('not-found')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Sayfa bulunamadı');
  // A design-system page shows components: many headings and real controls.
  expect(await page.locator('main h2').count()).toBeGreaterThan(3);
  expect(await page.locator('main button').count()).toBeGreaterThan(5);
  await expect(page.getByTestId('workspace-toggle')).toHaveCount(0);

  await page.goto('/dev/workspace');
  await expect(page.getByTestId('not-found')).toHaveCount(0);
  await expect(page.getByTestId('dev-load-fixtures')).toBeVisible();
  // The fixture page has its own in-memory workspace: the toggle exists here.
  await expect(page.getByTestId('workspace-toggle')).toBeVisible();
  await page.getByTestId('dev-load-fixtures').click();
  const workspace = page.getByTestId('workspace');
  await expect(workspace).toBeVisible();
  expect(Number(await workspace.getAttribute('data-panel-count'))).toBeGreaterThan(1);
  await expect(page.getByRole('tab').first()).toBeVisible();
  await expect(page.locator('[role="tabpanel"]:not([inert])')).toBeVisible();
  // Each fixture panel renders without tripping the error boundary.
  const tabs = page.getByRole('tab');
  for (let i = 0; i < (await tabs.count()); i += 1) {
    await tabs.nth(i).click();
    await expect(tabs.nth(i)).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[role="tabpanel"]:not([inert])')).toBeVisible();
    await expect(page.getByText('Panel görüntülenemedi')).toHaveCount(0);
  }

  // Sample panels never reach the synced product preference.
  await page.waitForTimeout(800);
  const stored = await getJson<{ values: Record<string, unknown> }>(
    `${BACKEND_URL}/api/preferences/workspace`,
  );
  expect(stored.body.values.layout).toBeUndefined();
  await page.getByTestId('nav-skill-mode').click();
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await expect(page.getByTestId('workspace')).toHaveCount(0);

  expect(issues.all()).toEqual([]);
});
