import path from 'node:path';
import type { Page } from '@playwright/test';
import type {
  KnowledgeBankStatesResponse,
  KnowledgeGatewayStatus,
  KnowledgeHealth,
  KnowledgePermittedBank,
  KnowledgeSourceListResponse,
} from '../../packages/contracts/src/index.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * /knowledge → "Genel bakış" tells the truth on a shared installation, in a real browser.
 *
 * The test server is not a shared installation (no Hindsight, no banks attached by
 * configuration), so the answers that say so are given here: the health, the source list, the
 * runs, the gateway status and the attached banks' states. What is checked is the screen: the
 * real document count of the attached banks instead of "0 kaynak · 0 belge", "Kullanılabilir"
 * only after the keyed check, the profile that cannot be read there said as "Çalışıyor", the
 * empty source list's text, and that nothing runs off the page at 1280 px and at 390 px.
 * The server's side (the counting, its limits, the key check) is in the server tests.
 */
const shot = (name: string) => path.join(SCREENSHOT_DIR, `knowledge-overview-${name}.png`);
const AT = '2026-12-31T08:00:00.000Z';

const NAMES = [
  'ext-confluence-company',
  'ext-confluence-teknik',
  'ext-jira-company',
  'ext-jira-defects',
  'ext-kb-kartlar',
  'ext-mobil-code-local',
  'ext-mobil-docs',
  'ext-release-notes',
  'ext-test-senaryolari',
  'ext-urun-kurallari',
];

const HEALTH: KnowledgeHealth = {
  enabled: true,
  status: 'degraded',
  reachable: true,
  version: '1.3.3',
  profile: {
    active: 'unknown',
    declared: null,
    observed: 'unknown',
    verified: false,
    mismatch: false,
    checkedAt: AT,
  },
  profileReadable: false,
  codePolicy: { external: true, generator: 'claude', model: 'sonnet' },
  error: null,
  checkedAt: AT,
};

const SOURCES: KnowledgeSourceListResponse = {
  items: [],
  adapters: [
    { kind: 'jira', available: true, locations: ['dump'] },
    { kind: 'confluence', available: true, locations: ['dump'] },
    { kind: 'markdown', available: true, locations: ['directory'] },
    { kind: 'git', available: true, locations: ['directory'] },
  ],
  roots: [],
  dumpRoots: [],
  gitRoots: [],
  bankPrefix: 'jqs',
};

const attached = (bank: string): KnowledgePermittedBank => ({
  bank,
  origin: 'attached',
  contentPolicy: bank.endsWith('-local') ? 'local_only' : 'external_model_allowed',
  sourceIds: [],
  kinds: [],
  active: true,
  agentAccess: bank.endsWith('-local') ? 'code_derived_only' : 'allowed',
  documentCount: null,
});

const STATUS: KnowledgeGatewayStatus = {
  enabled: true,
  available: true,
  health: 'degraded',
  version: '1.3.3',
  profile: 'unknown',
  profileVerifiedLocal: false,
  profileReadable: false,
  codePolicy: { external: true, generator: 'claude', model: 'sonnet' },
  banks: NAMES.map(attached),
  sync: {
    sources: 0,
    enabledSources: 0,
    documents: 0,
    activeRuns: 0,
    failedSources: 0,
    lastSyncAt: null,
  },
  defaults: {
    enabled: true,
    areas: [],
    domains: [],
    sourceIds: [],
    banks: [],
    privacyMode: 'company_and_code_derived',
  },
  limits: {
    recallTimeoutMs: 120_000,
    reflectTimeoutMs: 120_000,
    queryBudget: 8,
    cacheTtlMs: 600_000,
  },
  error: null,
  checkedAt: AT,
};

function states(
  items: KnowledgeBankStatesResponse['items'],
  key: KnowledgeBankStatesResponse['key'] = 'accepted',
): KnowledgeBankStatesResponse {
  return {
    key,
    items,
    documents: items.reduce((sum, item) => sum + (item.documents ?? 0), 0),
    checkedAt: AT,
  };
}

/** Six full banks (1.234 documents together), and one of each other state. */
const MIXED = states([
  { bank: NAMES[0]!, state: 'filled', documents: 600 },
  { bank: NAMES[1]!, state: 'filled', documents: 300 },
  { bank: NAMES[2]!, state: 'filled', documents: 200 },
  { bank: NAMES[3]!, state: 'filled', documents: 100 },
  { bank: NAMES[4]!, state: 'filled', documents: 30 },
  { bank: NAMES[5]!, state: 'filled', documents: 4 },
  { bank: NAMES[6]!, state: 'empty', documents: 0 },
  { bank: NAMES[7]!, state: 'missing', documents: 0 },
  { bank: NAMES[8]!, state: 'auth', documents: null },
  { bank: NAMES[9]!, state: 'unreachable', documents: null },
]);
const KEY_REFUSED = states(
  NAMES.map((bank) => ({ bank, state: 'auth' as const, documents: null })),
  'rejected',
);
const ALL_EMPTY = states(
  NAMES.map((bank, i) => ({
    bank,
    state: i < 7 ? ('empty' as const) : ('missing' as const),
    documents: 0,
  })),
);

const NOTE = 'Dil modeli bilgisi bu kurulumda okunmaz; aramayı etkilemez';
const EMPTY_SOURCES =
  'Bilgi hazır bankalardan geliyor. İstersen buradan ayrıca kaynak ekleyebilirsin.';

/**
 * The answers of a shared installation. `bankStates` is read at each request, and the request
 * waits for `gate` (when given): the page must be drawn before the banks' counts arrive.
 */
async function sharedInstallation(
  page: Page,
  answers: { bankStates: KnowledgeBankStatesResponse; gate?: Promise<void> },
): Promise<void> {
  await page.route('**/api/knowledge/health', (route) => route.fulfill({ json: HEALTH }));
  await page.route('**/api/knowledge/sources', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: SOURCES }) : route.abort(),
  );
  await page.route('**/api/knowledge/runs*', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/knowledge/gateway/status', (route) => route.fulfill({ json: STATUS }));
  await page.route('**/api/knowledge/gateway/bank-states', async (route) => {
    await answers.gate;
    await route.fulfill({ json: answers.bankStates });
  });
}

const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

/** The overview of the shared installation with the mixed banks, as it must read at any width. */
async function expectTruth(page: Page): Promise<void> {
  const overview = page.getByTestId('knowledge-panel-overview');
  // B2: the keyed check succeeded.
  await expect(page.getByTestId('knowledge-gateway')).toHaveAttribute('data-state', 'available');
  await expect(page.getByTestId('knowledge-gateway-availability')).toHaveText('Kullanılabilir');
  // B1: the real count, in the status card and in the banks' own panel.
  await expect(page.getByTestId('knowledge-gateway-attached')).toHaveText(
    '10 banka bağlı · 1.234 belge',
  );
  await expect(page.getByTestId('knowledge-attached-summary')).toHaveText(
    '10 banka bağlı · 1.234 belge',
  );
  await expect(overview).not.toContainText('0 kaynak');
  const banks = page.getByTestId('knowledge-attached-bank');
  await expect(banks).toHaveCount(10);
  await expect(banks.nth(0)).toContainText('Dolu');
  await expect(banks.nth(0)).toContainText('600 belge');
  await expect(banks.nth(6)).toContainText('Boş');
  await expect(banks.nth(7)).toContainText('Yok');
  await expect(banks.nth(8)).toContainText('Anahtar kabul edilmedi');
  await expect(banks.nth(9)).toContainText('Yanıt vermedi');
  await expect(page.getByTestId('knowledge-attached-empty')).toHaveCount(0);
  // B4: the profile is not read here; that is not a warning.
  await expect(page.getByTestId('knowledge-health-state')).toHaveText('Çalışıyor');
  await expect(page.getByTestId('knowledge-profile-unreadable')).toHaveText(NOTE);
  await expect(page.getByTestId('knowledge-hindsight-health')).toHaveText('Hindsight: Çalışıyor');
  await expect(overview).not.toContainText('doğrulanmadı');
  await expect(overview).not.toContainText('Doğrulanmadı');
  // B5: no source of its own is not "no knowledge".
  await expect(overview.getByTestId('knowledge-empty')).toContainText(EMPTY_SOURCES);
}

test('Genel bakış on a shared installation: real bank counts, keyed availability, readable at 1280 and 390', async ({
  page,
  studio: _studio,
}) => {
  let release!: () => void;
  const answers = {
    bankStates: MIXED,
    gate: new Promise<void>((resolve) => (release = resolve)) as Promise<void> | undefined,
  };
  await sharedInstallation(page, answers);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoConnected(page, '/knowledge');
  await expect(page.getByTestId('knowledge-page')).toHaveAttribute('data-state', 'ready');

  // The page is there before the banks answered: the status is drawn, the counts are said to
  // be on their way, and nothing claims "Kullanılabilir" yet (B1, B2).
  await expect(page.getByTestId('knowledge-gateway')).toHaveAttribute('data-state', 'checking');
  await expect(page.getByTestId('knowledge-gateway-availability')).toHaveText(
    'Anahtar denetleniyor',
  );
  await expect(page.getByTestId('knowledge-gateway-attached')).toHaveText(
    '10 banka bağlı · belge sayısı okunuyor',
  );
  await expect(page.getByTestId('knowledge-attached')).toHaveAttribute('data-state', 'loading');
  await expect(page.getByTestId('knowledge-gateway-mode')).toBeVisible();

  release();
  answers.gate = undefined;
  await expectTruth(page);
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: shot('1280'), fullPage: true });
  await page.getByTestId('knowledge-attached').scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('1280-banks') });

  // The sources section says the same about the empty list (B5).
  await page.getByTestId('knowledge-tab-sources').click();
  // Scoped to its section: while the tab changes both sections are in the page for a moment.
  await expect(
    page.getByTestId('knowledge-panel-sources').getByTestId('knowledge-empty'),
  ).toContainText(EMPTY_SOURCES);
  await page.getByTestId('knowledge-tab-overview').click();

  await page.setViewportSize({ width: 390, height: 844 });
  await expectTruth(page);
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: shot('390'), fullPage: true });
  await page.getByTestId('knowledge-attached').scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('390-banks') });
});

test('Genel bakış: a refused key and empty banks are said as that, at 1280 and 390', async ({
  page,
  studio: _studio,
}) => {
  const answers = { bankStates: KEY_REFUSED };
  await sharedInstallation(page, answers);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoConnected(page, '/knowledge');

  const refused = async () => {
    // B2: /health answers, the key does not pass: never "Kullanılabilir".
    await expect(page.getByTestId('knowledge-gateway')).toHaveAttribute(
      'data-state',
      'key-rejected',
    );
    await expect(page.getByTestId('knowledge-gateway-availability')).toHaveText(
      'Anahtar kabul edilmedi',
    );
    await expect(page.getByTestId('knowledge-gateway-attached')).toHaveText(
      '10 banka bağlı · belge sayısı okunamadı',
    );
    await expect(page.getByTestId('knowledge-attached-bank').first()).toContainText(
      'Anahtar kabul edilmedi',
    );
    await expect(page.getByTestId('knowledge-panel-overview')).not.toContainText('Kullanılabilir');
  };
  await refused();
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: shot('key-refused-1280'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await refused();
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: shot('key-refused-390'), fullPage: true });

  // B3: the key passes, every bank is empty or missing. "Yeniden denetle" reads both again.
  answers.bankStates = ALL_EMPTY;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByTestId('knowledge-gateway-recheck').click();
  const empty = async () => {
    await expect(page.getByTestId('knowledge-attached-empty')).toHaveText(
      'Bankalar boş: bilgi yedeği yüklenmemiş.',
    );
    await expect(page.getByTestId('knowledge-attached')).toHaveAttribute('data-state', 'empty');
    await expect(page.getByTestId('knowledge-gateway-attached')).toHaveText(
      '10 banka bağlı · 0 belge',
    );
    await expect(page.getByTestId('knowledge-gateway-availability')).toHaveText('Kullanılabilir');
  };
  await empty();
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: shot('banks-empty-1280'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await empty();
  expect(await noOverflow(page)).toBe(true);
  await page.screenshot({ path: shot('banks-empty-390'), fullPage: true });
});
