import { randomBytes } from 'node:crypto';
import type { Browser, Page } from '@playwright/test';
import type { DeploymentFacts, Environment } from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import { expect, test, waitConnected } from './helpers/fixtures.ts';

/**
 * K-429: a shared installation with roles (`STUDIO_DEFAULT_ROLE=tester`) and two people: the
 * administrator of `STUDIO_ADMINS` and a Test mühendisi. Both sign in the way the company
 * sign-in does it in front of a pod: the `x-forwarded-email` header. Every name and address is
 * made up; secrets live in memory (`STUDIO_E2E_MEMORY_SECRETS`), the OS keychain is never
 * touched. At 1440 and 390 px: the navigation, /connections by its address, the read-only
 * pages with their one note, Settings, the top bar's role label, and a write refused by the
 * server (`role_forbidden`) when asked directly.
 */
const ADMIN = 'sahip@example.test';
const TESTER = 'ayse@example.test';
const NOTE = 'Değişikliği yönetici yapar.';
const WIDTHS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;

test.use({
  studioEnv: {
    STUDIO_DEPLOYMENT: 'pod',
    STUDIO_ADMINS: ADMIN,
    STUDIO_DEFAULT_ROLE: 'tester',
    STUDIO_ALLOWED_HOSTS: '127.0.0.1',
    STUDIO_SECRET_KEY: randomBytes(32).toString('base64'),
    STUDIO_E2E_MEMORY_SECRETS: '1',
  },
});

/** A request of that person, as the sign-in proxy would forward it. */
async function call(base: string, who: string, method: string, url: string, body?: unknown) {
  const response = await fetch(base + url, {
    method,
    headers: {
      'x-forwarded-email': who,
      origin: base,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as unknown };
}

/** A browser of that person at that width. */
async function pageOf(
  browser: Browser,
  base: string,
  who: string,
  viewport: (typeof WIDTHS)[number],
) {
  const context = await browser.newContext({
    baseURL: base,
    viewport,
    locale: 'tr-TR',
    extraHTTPHeaders: { 'x-forwarded-email': who },
  });
  return { context, page: await context.newPage() };
}

async function open(page: Page, url: string) {
  await page.goto(url);
  await waitConnected(page);
}

/** The navigation's entries; on a narrow screen it is behind the menu button. */
async function navigation(page: Page, narrow: boolean) {
  if (narrow) await page.getByTestId('mobile-menu-button').click();
  const nav = page.getByTestId('sidebar');
  await expect(nav.getByTestId('nav-environments')).toBeVisible();
  return nav;
}

const ENVIRONMENT = {
  name: 'Test sitesi',
  baseUrl: 'https://site.example.test',
  extraOrigins: [],
  kind: 'test',
  allowWrites: false,
};

test('K-429 a Test mühendisi reads what the installation shares and changes none of it; the administrator keeps every control', async ({
  browser,
  studio,
}) => {
  test.setTimeout(180_000);
  const base = studio.url;

  // Who the server says each person is.
  const adminFacts = (await call(base, ADMIN, 'GET', '/api/me')).body as DeploymentFacts;
  const testerFacts = (await call(base, TESTER, 'GET', '/api/me')).body as DeploymentFacts;
  expect(adminFacts.identity.user?.role).toBe('admin');
  expect(adminFacts.capabilities.sharedWrite).toBeUndefined();
  expect(testerFacts.identity.user?.role).toBe('tester');
  expect(testerFacts.capabilities.sharedWrite).toBe(false);

  // The administrator registers an environment and one vault entry.
  const created = await call(base, ADMIN, 'POST', '/api/environments', ENVIRONMENT);
  expect(created.status).toBe(201);
  const environment = created.body as Environment;
  expect(
    (
      await call(base, ADMIN, 'PUT', `/api/environments/${environment.id}/secrets/uye_a_user`, {
        value: 'uydurma-kullanici',
      })
    ).status,
  ).toBe(204);

  // Asked directly, the server refuses the tester's writes with the role's code.
  for (const [method, url, body] of [
    ['POST', '/api/environments', { ...ENVIRONMENT, baseUrl: 'https://baska.example.test' }],
    ['DELETE', `/api/environments/${environment.id}`, undefined],
    ['PUT', `/api/environments/${environment.id}/secrets/uye_a`, { value: 'uydurma' }],
  ] as const) {
    const refused = await call(base, TESTER, method, url, body);
    expect(refused.status, `${method} ${url}`).toBe(403);
    expect(refused.body).toMatchObject({
      error: { code: 'role_forbidden', message: expect.stringContaining('yalnız yöneticiye açık') },
    });
  }
  // Nothing was written.
  const listed = (await call(base, TESTER, 'GET', '/api/environments')).body as {
    items: Environment[];
  };
  expect(listed.items.map((item) => item.baseUrl)).toEqual([ENVIRONMENT.baseUrl]);

  for (const viewport of WIDTHS) {
    const narrow = viewport.width < 640;
    const at = `${viewport.width}`;

    // ---- the Test mühendisi ----
    const tester = await pageOf(browser, base, TESTER, viewport);
    try {
      const page = tester.page;
      await open(page, '/');
      // K-451: the person and the role stand at the foot of the sidebar (narrow: of the drawer).
      const nav = await navigation(page, narrow);
      const role = page.getByTestId('sidebar-role');
      await expect(role).toBeVisible();
      await expect(role).toHaveAttribute('data-role', 'tester');
      await expect(role).toContainText('Test mühendisi');
      await expect(page.locator('[data-testid="sidebar-role"][data-role="admin"]')).toHaveCount(0);
      await expect(nav.getByTestId('nav-connections')).toHaveCount(0);
      await expect(nav.getByTestId('nav-settings')).toBeVisible();

      // Opened by its address: an empty state, not an error and not the page.
      await open(page, '/connections');
      const closed = page.getByTestId('admin-only-page');
      await expect(closed).toContainText('Bu sayfa yalnız yöneticiye açık.');
      await expect(page.getByTestId('server-panel')).toHaveCount(0);
      expect(blocking(await scan(page, `roles-connections-tester-${at}`))).toEqual([]);
      await expectNoSidewaysScroll(page);

      await open(page, '/environments');
      const row = page.getByTestId(`environment-row-${environment.id}`);
      await expect(row).toContainText(ENVIRONMENT.name);
      await expect(row.getByTestId('vault-entry')).toHaveAttribute('data-name', 'uye_a_user');
      await expect(row.getByTestId('vault-read-only')).toBeVisible();
      for (const id of ['environment-add', 'environment-edit', 'environment-remove', 'vault-add'])
        await expect(page.getByTestId(id)).toHaveCount(0);
      await expect(page.getByTestId('shared-read-only')).toHaveCount(1);
      await expect(page.getByTestId('shared-read-only')).toHaveText(NOTE);
      expect(blocking(await scan(page, `roles-environments-tester-${at}`))).toEqual([]);
      await expectNoSidewaysScroll(page);

      await open(page, '/agents');
      await expect(page.locator('[data-testid^="agent-row-"]').first()).toBeVisible();
      await expect(page.getByTestId('agent-create-open')).toHaveCount(0);
      await expect(page.getByTestId('shared-read-only')).toHaveText(NOTE);
      expect(blocking(await scan(page, `roles-agents-tester-${at}`))).toEqual([]);
      await page.locator('[data-testid^="agent-row-"]').first().getByTestId('agent-link').click();
      await expect(page.getByTestId('agent-editor')).toBeVisible();
      for (const id of ['agent-save', 'agent-duplicate-edit', 'agent-actions'])
        await expect(page.getByTestId(id)).toHaveCount(0);
      await expect(page.getByTestId('agent-validate')).toBeVisible();
      await expect(page.getByTestId('shared-read-only')).toHaveText(NOTE);

      await open(page, '/skills');
      await expect(page.locator('[data-testid^="skill-row-"]').first()).toBeVisible();
      for (const id of ['skills-new', 'skills-import'])
        await expect(page.getByTestId(id)).toHaveCount(0);
      await expect(page.getByTestId('shared-read-only')).toHaveText(NOTE);
      expect(blocking(await scan(page, `roles-skills-tester-${at}`))).toEqual([]);
      await expectNoSidewaysScroll(page);

      // The knowledge module may be off on the test server: then the page says so. Either way
      // nothing on it adds or changes a source.
      await open(page, '/knowledge?tab=sources');
      await expect(page.getByTestId('knowledge-page')).not.toHaveAttribute('data-state', 'loading');
      for (const id of ['knowledge-add-source', 'knowledge-source-edit', 'knowledge-source-remove'])
        await expect(page.getByTestId(id)).toHaveCount(0);
      if ((await page.getByTestId('knowledge-tabs').count()) > 0)
        await expect(page.getByTestId('shared-read-only')).toHaveText(NOTE);

      await open(page, '/settings');
      await expect(page.getByTestId('setting-sidebar-select')).toBeVisible();
      for (const id of ['android-device-settings', 'setting-reset-layout', 'admin-key-settings'])
        await expect(page.getByTestId(id)).toHaveCount(0);
      expect(blocking(await scan(page, `roles-settings-tester-${at}`))).toEqual([]);
      await expectNoSidewaysScroll(page);
    } finally {
      await tester.context.close();
    }

    // ---- the administrator ----
    const admin = await pageOf(browser, base, ADMIN, viewport);
    try {
      const page = admin.page;
      await open(page, '/');
      const nav = await navigation(page, narrow);
      const role = page.getByTestId('sidebar-role');
      await expect(role).toBeVisible();
      await expect(role).toHaveAttribute('data-role', 'admin');
      await expect(role).toContainText('Yönetici');
      await expect(nav.getByTestId('nav-connections')).toBeVisible();

      await open(page, '/connections');
      await expect(page.getByTestId('server-panel')).toBeVisible();
      await expect(page.getByTestId('admin-only-page')).toHaveCount(0);

      await open(page, '/environments');
      const row = page.getByTestId(`environment-row-${environment.id}`);
      await expect(page.getByTestId('environment-add')).toBeVisible();
      await expect(row.getByTestId('environment-edit')).toBeVisible();
      await expect(row.getByTestId('environment-remove')).toBeVisible();
      await expect(row.getByTestId('vault-add')).toBeVisible();
      await expect(page.getByTestId('shared-read-only')).toHaveCount(0);
      expect(blocking(await scan(page, `roles-environments-admin-${at}`))).toEqual([]);

      await open(page, '/agents');
      await expect(page.getByTestId('agent-create-open')).toBeVisible();
      await expect(page.getByTestId('shared-read-only')).toHaveCount(0);
      await open(page, '/skills');
      await expect(page.getByTestId('skills-new')).toBeVisible();
      await expect(page.getByTestId('skills-import')).toBeVisible();
      await expect(page.getByTestId('shared-read-only')).toHaveCount(0);

      await open(page, '/settings');
      await expect(page.getByTestId('setting-reset-layout')).toBeVisible();
      await expect(page.getByTestId('admin-key-settings')).toBeVisible();
    } finally {
      await admin.context.close();
    }
  }
});
