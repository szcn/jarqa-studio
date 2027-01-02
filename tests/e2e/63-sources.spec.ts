import { randomBytes } from 'node:crypto';
import type { Browser } from '@playwright/test';
import { SourcesOverview } from '../../packages/contracts/src/index.ts';
import {
  MOCK_FIGMA_TOKEN,
  MOCK_ZEPLIN_TOKEN,
  startDesignMock,
  type DesignMock,
} from '../fixtures/design-mock/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import { wiretap } from './helpers/faz7.ts';
import { expect, test as base, waitConnected } from './helpers/fixtures.ts';

/**
 * K-444: the Figma and Zeplin cards of the Connections page, on a shared installation with roles.
 * The administrator enters a token, tries it and removes it; the page is closed to a Test
 * mühendisi, and the server refuses the write when asked directly (`role_forbidden`).
 *
 * Real: the server, its secret store (in memory: `STUDIO_E2E_MEMORY_SECRETS`, the OS keychain is
 * never touched), the page. Made up: Figma and Zeplin (one local server of this test on a port
 * the system gives; `STUDIO_SOURCES_TEST_MODE`). No request leaves this machine.
 *
 * Not here: the report's "Kaynaklar" section. It needs a skill-mode run that calls
 * `bin/kaynaklar`; it is covered by the server's `sources-service` and `sources-skill-mode` tests
 * and the web's `ReportSources` test.
 */

const ADMIN = 'sahip@example.test';
const TESTER = 'ayse@example.test';
/** Refused by the mock services, as an expired token is. */
const WRONG_TOKEN = ['uydurma', 'suresi', 'dolmus', 'belirtec'].join('_');
const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 390, height: 844 };
const PROVIDERS = [
  { id: 'figma', name: 'Figma', token: MOCK_FIGMA_TOKEN, probe: '/v1/me' },
  { id: 'zeplin', name: 'Zeplin', token: MOCK_ZEPLIN_TOKEN, probe: '/v1/users/me' },
] as const;

const test = base.extend<{ design: DesignMock }>({
  // eslint-disable-next-line no-empty-pattern
  design: async ({}, use) => {
    const design = await startDesignMock();
    await use(design);
    await design.close();
  },
  studioEnv: async ({ design }, use) => {
    await use({
      STUDIO_DEPLOYMENT: 'pod',
      STUDIO_ADMINS: ADMIN,
      STUDIO_DEFAULT_ROLE: 'tester',
      STUDIO_ALLOWED_HOSTS: '127.0.0.1',
      STUDIO_SECRET_KEY: randomBytes(32).toString('base64'),
      STUDIO_E2E_MEMORY_SECRETS: '1',
      STUDIO_SOURCES_TEST_MODE: '1',
      STUDIO_FIGMA_API_BASE: design.url,
      STUDIO_ZEPLIN_API_BASE: design.url,
      STUDIO_ZEPLIN_SHORT_BASE: design.url,
    });
  },
});

/** A request of that person, as the sign-in proxy would forward it. */
async function call(baseUrl: string, who: string, method: string, url: string, body?: unknown) {
  const response = await fetch(baseUrl + url, {
    method,
    headers: {
      'x-forwarded-email': who,
      origin: baseUrl,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as unknown };
}

const overview = async (baseUrl: string, who: string) =>
  SourcesOverview.parse((await call(baseUrl, who, 'GET', '/api/sources')).body);

/** A browser of that person at that width, on the Connections page. */
async function connectionsOf(
  browser: Browser,
  baseUrl: string,
  who: string,
  viewport: { width: number; height: number },
) {
  const context = await browser.newContext({
    baseURL: baseUrl,
    viewport,
    locale: 'tr-TR',
    extraHTTPHeaders: { 'x-forwarded-email': who },
  });
  const page = await context.newPage();
  await page.goto('/connections');
  await waitConnected(page);
  return { context, page };
}

test('K-444 the administrator enters, tries and removes the Figma and Zeplin tokens; no token comes back', async ({
  browser,
  studio,
  design,
}) => {
  test.setTimeout(180_000);
  const { context, page } = await connectionsOf(browser, studio.url, ADMIN, WIDE);
  const wire = wiretap(page);
  // After the tap: the first read of the page is on it too.
  await page.reload();
  await waitConnected(page);

  for (const { id, name, token, probe } of PROVIDERS) {
    const panel = page.getByTestId(`${id}-panel`);
    const status = panel.getByTestId(`${id}-token-status`);
    const field = panel.getByTestId(`${id}-token`);
    const access = panel.getByTestId(`${id}-access`);
    await expect(panel).toContainText(name);
    await expect(status).toContainText('Belirteç yok');
    await expect(panel.getByTestId(`${id}-token-body`)).toContainText(`${name} bağlı değil`);
    await expect(panel.getByTestId(`${id}-test`)).toBeDisabled();
    await expect(panel.getByTestId(`${id}-save`)).toBeDisabled();

    // A token the service does not take is stored all the same; trying it is what tells.
    await field.fill(WRONG_TOKEN);
    await panel.getByTestId(`${id}-save`).click();
    await expect(status).toContainText('Belirteç kayıtlı');
    await expect(field).toHaveCount(0);
    await panel.getByTestId(`${id}-test`).click();
    await expect(access).toHaveAttribute('data-code', 'belirtec_gecersiz');

    // Another one: the old result goes with the old token. By keyboard this time.
    await panel.getByTestId(`${id}-replace`).click();
    await expect(field).toBeFocused();
    await page.keyboard.type(token);
    await page.keyboard.press('Enter');
    await expect(panel.getByTestId(`${id}-notice`)).toContainText('Belirteç kaydedildi');
    await expect(access).toHaveCount(0);
    await expect(panel.getByTestId(`${id}-test`)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(access).toHaveAttribute('data-code', 'tamam');
    await expect(panel.getByTestId(`${id}-tested-at`)).toBeVisible();
    expect(design.requests.at(-1)).toEqual({
      service: id,
      method: 'GET',
      path: probe,
      credential: true,
    });
    await panel.screenshot({ path: test.info().outputPath(`${id}-erisim-var.png`) });
  }

  // Each card keeps its own token: both are stored, and the server says only that.
  expect((await overview(studio.url, ADMIN)).providers).toEqual([
    { provider: 'figma', tokenStored: true },
    { provider: 'zeplin', tokenStored: true },
  ]);
  expect(blocking(await scan(page, 'kaynak-kartlari-yonetici'))).toEqual([]);

  for (const { id } of PROVIDERS) {
    const panel = page.getByTestId(`${id}-panel`);
    await panel.getByTestId(`${id}-remove`).click();
    await panel.getByTestId(`${id}-remove-confirm-accept`).click();
    await expect(panel.getByTestId(`${id}-token-status`)).toContainText('Belirteç yok');
    await expect(panel.getByTestId(`${id}-access`)).toHaveCount(0);
    await expect(panel.getByTestId(`${id}-token`)).toHaveValue('');
  }
  expect((await overview(studio.url, ADMIN)).providers.map((p) => p.tokenStored)).toEqual([
    false,
    false,
  ]);

  // Each token was sent in the body of its own write, and nothing gave it back.
  await wire.settled();
  expect(wire.carrying(MOCK_FIGMA_TOKEN)).toEqual(['PUT /api/sources/figma/token']);
  expect(wire.carrying(MOCK_ZEPLIN_TOKEN)).toEqual(['PUT /api/sources/zeplin/token']);
  const tokens = [WRONG_TOKEN, MOCK_FIGMA_TOKEN, MOCK_ZEPLIN_TOKEN];
  expect(wire.requests.filter(({ url }) => tokens.some((token) => url.includes(token)))).toEqual(
    [],
  );
  for (const token of tokens) {
    expect(wire.responses.join('\n')).not.toContain(token);
    expect(wire.frames.join('\n')).not.toContain(token);
    expect(await page.content()).not.toContain(token);
    expect(studio.output()).not.toContain(token);
  }
  // Only the "who am I" of each service was asked, and only with GET.
  expect(design.requests.every(({ method }) => method === 'GET')).toBe(true);
  expect(new Set(design.requests.map(({ path }) => path))).toEqual(
    new Set(PROVIDERS.map(({ probe }) => probe)),
  );
  await context.close();
});

test('K-429 a Test mühendisi neither opens the cards nor changes a token', async ({
  browser,
  studio,
  design,
}) => {
  const saved = await call(studio.url, ADMIN, 'PUT', '/api/sources/figma/token', {
    token: MOCK_FIGMA_TOKEN,
  });
  expect(saved.status).toBe(200);

  // Asked directly, the server refuses every write and the try.
  for (const [method, url, body] of [
    ['PUT', '/api/sources/zeplin/token', { token: MOCK_ZEPLIN_TOKEN }],
    ['DELETE', '/api/sources/figma/token', undefined],
    ['POST', '/api/sources/figma/test', undefined],
  ] as const) {
    const refused = await call(studio.url, TESTER, method, url, body);
    expect(refused.status, `${method} ${url}`).toBe(403);
    expect(refused.body).toMatchObject({ error: { code: 'role_forbidden' } });
  }
  expect((await overview(studio.url, TESTER)).providers).toEqual([
    { provider: 'figma', tokenStored: true },
    { provider: 'zeplin', tokenStored: false },
  ]);
  expect(design.requests).toEqual([]);

  const tester = await connectionsOf(browser, studio.url, TESTER, WIDE);
  await expect(tester.page.getByText('Bu sayfa yalnız yöneticiye açık.')).toBeVisible();
  for (const { id } of PROVIDERS)
    await expect(tester.page.getByTestId(`${id}-panel`)).toHaveCount(0);
  await tester.context.close();

  // The administrator on a phone: one card with a token, one without.
  const { context, page } = await connectionsOf(browser, studio.url, ADMIN, NARROW);
  await expect(page.getByTestId('figma-token-status')).toContainText('Belirteç kayıtlı');
  await expect(page.getByTestId('zeplin-token-status')).toContainText('Belirteç yok');
  await expectNoSidewaysScroll(page);
  expect(blocking(await scan(page, 'kaynak-kartlari-390'))).toEqual([]);
  await page.screenshot({
    path: test.info().outputPath('kaynak-kartlari-390.png'),
    fullPage: true,
  });
  await context.close();
});
