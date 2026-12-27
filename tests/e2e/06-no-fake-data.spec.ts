import type { Locator } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MetaResponse, ProvidersResponse } from '../../packages/contracts/src/index.ts';
import { serverAgents, serverSkills } from './helpers/faz3.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

/*
 * FAZ 4 delivered /runs and /environments the same way: on a fresh install they say that there
 * is nothing yet and draw no entity (the describe "a fresh install" below); what they list once
 * something exists is compared with the server value for value in 19-runs and
 * 22-environments-questions.
 *
 * FAZ 3 delivered /agents and /skills: they are no longer "not yet" pages. What is asserted
 * for them now is the same promise from the other side: every row is one the server reports,
 * value for value, and an empty library is shown as empty (see the two describes below).
 */
/** Things a list of real (or fake) entities would be built from. */
const ENTITY_MARKUP = [
  'table',
  'tr',
  '[role="row"]',
  '[role="grid"]',
  '[role="table"]',
  '[role="listitem"]:not(li)',
  '[data-status]',
  'time',
  'progress',
  'img',
  'canvas',
].join(', ');

/*
 * FAZ 7.1 (B71-01): /reports is no longer a "not yet" page. It lists the reports of ended runs
 * as the server returns them (37-faz71-ux checks it with runs). On a fresh install it says
 * there is no report, and draws no entity, no phase label and nothing in the future tense.
 */
test('no fake data: /reports on a fresh install says there is no report and shows no entities', async ({
  page,
}) => {
  await gotoConnected(page, '/reports');
  const main = page.locator('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Raporlar');
  await expect(page.getByTestId('reports-empty')).toBeVisible();
  await expect(page.getByTestId('reports-empty')).toContainText('Henüz rapor yok');
  await expect(main.locator(ENTITY_MARKUP)).toHaveCount(0);
  await expect(page.getByTestId('page-phase')).toHaveCount(0);
  await expect(main).not.toContainText(/FAZ \d|Henüz hazır değil|edebileceksin|göreceksin/);
  await expect(main.locator('input, select, textarea, [role="combobox"]')).toHaveCount(0);
});

test.describe('an empty library', () => {
  // The server reads the library from this directory: no built-in agent, no built-in skill.
  test.use({
    studioEnv: { STUDIO_LIBRARY_DIR: mkdtempSync(path.join(tmpdir(), 'studio-e2e-empty-')) },
  });

  for (const pageDef of [
    {
      path: '/agents',
      title: 'Ajanlar',
      list: 'agent-list',
      endpoint: '/api/agents',
      empty: 'Henüz ajan yok',
    },
    {
      path: '/skills',
      title: "Skill'ler",
      list: 'skills-list',
      endpoint: '/api/skills',
      empty: 'Henüz skill yok',
    },
  ] as const) {
    test(`no fake data: ${pageDef.path} with nothing in the library says so and lists no entities`, async ({
      page,
      studio,
    }) => {
      const reported = (await getJson<{ items: unknown[] }>(`${studio.url}${pageDef.endpoint}`))
        .body;
      expect(reported.items).toEqual([]);
      await gotoConnected(page, pageDef.path);
      const main = page.locator('main');
      await expect(main.getByRole('heading', { level: 1 })).toHaveText(pageDef.title);
      await expect(main).toContainText(pageDef.empty);
      // Nothing is listed, and nothing that a row would be built from is drawn.
      await expect(page.getByTestId(pageDef.list)).toHaveCount(0);
      await expect(main.locator(ENTITY_MARKUP)).toHaveCount(0);
      await expect(main.locator('li')).toHaveCount(0);
      // The page is not a "not yet" page any more: no phase promise is shown for it.
      await expect(page.getByTestId('page-phase')).toHaveCount(0);
      await expect(main).not.toContainText(/FAZ \d/);
    });
  }
});

test.describe('a fresh install', () => {
  for (const pageDef of [
    {
      path: '/runs',
      title: 'Koşular',
      list: 'run-list',
      endpoint: '/api/test-runs',
      empty: 'Henüz koşu yok',
      // Nothing to filter and nothing to start from here: a run starts in Skill Mode.
      controls: 0,
    },
    {
      path: '/environments',
      title: 'Ortamlar',
      list: 'environments-list',
      endpoint: '/api/environments',
      empty: 'Henüz ortam yok',
      // The one control adds a real environment.
      controls: 1,
    },
  ] as const) {
    test(`no fake data: ${pageDef.path} with nothing on the server says so and lists no entities`, async ({
      page,
      studio,
    }) => {
      const reported = (await getJson<{ items: unknown[] }>(`${studio.url}${pageDef.endpoint}`))
        .body;
      expect(reported.items).toEqual([]);
      const apiCalls = new Set<string>();
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith('/api/')) apiCalls.add(pathname);
      });
      await gotoConnected(page, pageDef.path);
      const main = page.locator('main');
      await expect(main.getByRole('heading', { level: 1 })).toHaveText(pageDef.title);
      await expect(main).toContainText(pageDef.empty);
      // The page really asked the server; the emptiness is the server's answer.
      expect([...apiCalls]).toContain(pageDef.endpoint);
      // Nothing is listed, and nothing that a row would be built from is drawn.
      await expect(page.getByTestId(pageDef.list)).toHaveCount(0);
      await expect(main.locator(ENTITY_MARKUP)).toHaveCount(0);
      await expect(main.locator('li')).toHaveCount(0);
      // No counts, ids, dates or durations posing as data.
      expect(await main.innerText()).not.toMatch(/\d/);
      // No search/filter controls for things that do not exist.
      await expect(main.locator('input, select, textarea, [role="combobox"]')).toHaveCount(0);
      await expect(main.getByRole('button')).toHaveCount(pageDef.controls);
      // The page is not a "not yet" page any more: no phase promise is shown for it.
      await expect(page.getByTestId('page-phase')).toHaveCount(0);
      await expect(main).not.toContainText(/FAZ \d/);
    });
  }
});

test('no fake data: /agents lists exactly the agents the server reports, value for value', async ({
  page,
  studio,
}) => {
  const reported = await serverAgents(studio.url);
  expect(reported.items.length).toBeGreaterThan(0);
  await gotoConnected(page, '/agents');
  const rows = page.getByTestId('agent-list').locator('> li');
  await expect(rows).toHaveCount(reported.items.length);
  for (const agent of reported.items) {
    const row = page.getByTestId(`agent-row-${agent.id}`);
    await expect(row.getByTestId('agent-link')).toHaveText(agent.name);
    await expect(row.getByTestId('agent-link')).toHaveAttribute('href', `/agents/${agent.id}`);
    await expect(row).toContainText(agent.id);
    await expect(row).toContainText(agent.role);
    await expect(row).toContainText(agent.description);
    await expect(row.getByTestId('agent-skill-count')).toContainText(String(agent.skills.length));
    // The agent a new conversation gets is the one the server names, and only that one.
    await expect(row.getByTestId('agent-default')).toHaveCount(
      agent.id === reported.defaultAgentId ? 1 : 0,
    );
    // Nothing has run on a fresh install: no run, no time, no result is invented.
    await expect(row).toContainText(/Son çalıştırma:\s*hiç çalıştırılmadı/);
    await expect(row.getByTestId('agent-last-run')).toHaveCount(0);
    await expect(row.locator('time')).toHaveCount(0);
  }
  // No name the server did not report (the fixture library has these three and no other).
  await expect(page.locator('main')).not.toContainText(
    /Requirement Analyst|Security QA|QA Reviewer/,
  );
});

test('no fake data: /skills lists exactly the skills the server reports, value for value', async ({
  page,
  studio,
}) => {
  const reported = await serverSkills(studio.url);
  expect(reported.items.length).toBeGreaterThan(0);
  await gotoConnected(page, '/skills');
  const rows = page.getByTestId('skills-list').locator('> li');
  await expect(rows).toHaveCount(reported.items.length);
  await expect(page.getByTestId('skills-count')).toHaveText(
    `${reported.items.length} / ${reported.items.length} skill gösteriliyor`,
  );
  for (const skill of reported.items) {
    const row = page.getByTestId(`skill-row-${skill.name}`);
    await expect(row.getByRole('link')).toHaveText(skill.title);
    await expect(row.getByRole('link')).toHaveAttribute('href', `/skills/${skill.name}`);
    await expect(row).toContainText(skill.description);
    await expect(row).toContainText(`v${skill.version}`);
    await expect(row).toContainText(`${skill.workflowStepCount} adım`);
    await expect(row).toContainText(skill.valid ? 'Geçerli' : 'Geçersiz');
  }
  // Searching for something that does not exist finds nothing; no row is made up for it.
  await page.getByTestId('skills-search').fill('boyle-bir-skill-yok');
  await expect(page.getByTestId('skills-list')).toHaveCount(0);
  await expect(page.locator('main')).toContainText('Aramaya uyan skill yok');
});

test('no fake data: Connections shows the real server facts and exactly the providers, states and models the server reports', async ({
  page,
  studio,
}) => {
  const meta = MetaResponse.parse((await getJson(`${studio.url}/api/meta`)).body);
  const reported = ProvidersResponse.parse((await getJson(`${studio.url}/api/providers`)).body);
  await gotoConnected(page, '/connections');

  const server = page.getByTestId('server-panel');
  await expect(server.getByTestId('server-status')).toHaveAttribute('data-state', 'connected');
  const fact = (scope: Locator, label: string) =>
    scope
      .locator('dl > div')
      .filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) })
      .locator('dd');
  await expect(fact(server, 'Sürüm')).toHaveText(meta.version);
  await expect(fact(server, 'Şema sürümü')).toHaveText(String(meta.schemaVersion));
  await expect(fact(server, 'Kurulum kimliği')).toHaveText(meta.installId);
  await expect(fact(server, 'Veritabanı')).toHaveText('Hazır');
  await expect(fact(server, 'Canlı olay kanalı')).toHaveText('Açık');

  // Recheck really asks the server again.
  const healthRequest = page.waitForRequest((request) => request.url().endsWith('/api/health'));
  await page.getByTestId('server-recheck').click();
  await healthRequest;
  await expect(fact(server, 'Sürüm')).toHaveText(meta.version);

  // Providers: one card per provider the server has, none invented, none left out.
  const providers = page.getByTestId('providers-panel');
  expect(reported.providers.length).toBeGreaterThan(0);
  await expect(providers.locator('li[data-state]')).toHaveCount(reported.providers.length);
  // The roadmap is not sold as a feature here any more: nothing is promised for a later phase.
  await expect(providers).not.toContainText(/FAZ \d/);
  for (const provider of reported.providers) {
    const row = page.getByTestId(`provider-${provider.kind}`);
    // State, version and models are the server's, value for value.
    await expect(row).toHaveAttribute('data-state', provider.state);
    await expect(fact(row, 'Sürüm')).toHaveText(provider.version ?? 'Bilinmiyor');
    const models = page.getByTestId(`provider-${provider.kind}-models`);
    await expect(models).toHaveAttribute('data-count', String(provider.models.length));
    await expect(models.locator('li')).toHaveCount(provider.models.length);
    for (const model of provider.models) await expect(models).toContainText(model.displayName);
    // "Bağlı" is shown exactly when the server says connected.
    await expect(row.getByText('Bağlı', { exact: true })).toHaveCount(
      provider.state === 'connected' ? 1 : 0,
    );
    // Every control does something real: "check again" asks the server...
    const check = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/providers/${provider.kind}/check`) &&
        response.request().method() === 'POST',
    );
    await page.getByTestId(`provider-${provider.kind}-check`).click();
    expect((await check).status()).toBe(200);
    await expect(row).toHaveAttribute('data-state', provider.state);
    // ...and "test" spends real usage, so it asks first and does nothing when declined.
    const calls: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/test')) calls.push(request.url());
    });
    await page.getByTestId(`provider-${provider.kind}-test`).click();
    const confirm = page.getByTestId(`provider-${provider.kind}-test-confirm`);
    await expect(confirm).toContainText('Gerçek bir model çağrısı yapılacak');
    await page.getByTestId(`provider-${provider.kind}-test-confirm-cancel`).click();
    await expect(confirm).toHaveCount(0);
    await expect(page.getByTestId(`provider-${provider.kind}-test-result`)).toHaveCount(0);
    expect(calls).toEqual([]);
    // Exactly those two controls (plus the disclosure of technical detail, when there is one).
    await expect(row.getByRole('button')).toHaveCount(2);
    await expect(row.locator('input, a')).toHaveCount(0);
  }
  // No model names, keys or accounts the server did not report (the test server's models are
  // "Alpha" and "Beta"; a real Claude model name here would be made up).
  await expect(providers).not.toContainText(/claude-(opus|sonnet|haiku|\d)|sk-ant|@/i);
});

test('no fake data: Settings shows real versions and real stored state', async ({
  page,
  studio,
}) => {
  const meta = MetaResponse.parse((await getJson(`${studio.url}/api/meta`)).body);
  await gotoConnected(page, '/settings');
  const main = page.locator('main');
  const fact = (label: string) =>
    main
      .locator('dl > div')
      .filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) })
      .locator('dd');
  await expect(fact('Sunucu sürümü')).toHaveText(meta.version);
  await expect(fact('Dil')).toHaveText('Türkçe');
  // Fresh install: nothing to reset, no draft to clear.
  await expect(page.getByTestId('setting-reset-layout')).toBeDisabled();
  await expect(page.getByTestId('setting-clear-draft')).toBeDisabled();
  await expect(main).toContainText('Kayıtlı bir taslak yok.');
});
