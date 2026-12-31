import type { Page } from '@playwright/test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { blocking, scan } from './helpers/axe.ts';
import { exchange } from './helpers/chat.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import {
  addConnection,
  addInPage,
  connectionRow,
  jiraCard,
  KIND,
  MOCK_CLOUD_ID,
  MOCK_EXPIRED_TOKEN,
  MOCK_FORBIDDEN_TOKEN,
  MOCK_PAT,
  MOCK_SCOPED_NOSCOPE_TOKEN,
  MOCK_SCOPED_TOKEN,
  MOCK_TOKEN,
  mockOf,
  pageKeeps,
  pickKind,
  serverJiraConnections,
  wiretap,
} from './helpers/faz7.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * FAZ 7 acceptance, interface leg, against the mock Jira (`tests/fixtures/jira-mock`): the Jira
 * card of the Connections page. Three credential kinds (Cloud API token, Cloud scoped API token
 * through the gateway, Data Center PAT), every state told apart, "Bağlı" only for a checked
 * connection, and a token that is nowhere after it was typed. Real Jira is never reached: the
 * acceptance against a real site is BLOCKED (no access) and is not claimed here.
 */
test.use({ studioJira: true });

/** Replaces the stored token of a connection from the page. */
async function replaceToken(page: Page, id: string, token: string, email?: string): Promise<void> {
  const row = connectionRow(page, id);
  await row.getByTestId(`jira-connection-${id}-credential-open`).click();
  if (email !== undefined)
    await row.getByTestId(`jira-connection-${id}-credential-email`).fill(email);
  await row.getByTestId(`jira-connection-${id}-credential-token`).fill(token);
  await row.getByTestId(`jira-connection-${id}-credential-submit`).click();
  await expect(row.getByTestId(`jira-connection-${id}-credential`)).toHaveCount(0);
}

test('F7-C1 Cloud API token: added from the page, checked on the site itself, and the token is nowhere afterwards (page, storage, responses, events, log, data files)', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const tap = wiretap(page);
  await gotoConnected(page, '/connections');
  const card = jiraCard(page);
  await expect(card.getByTestId('jira-empty')).toHaveText('Kayıtlı Jira bağlantısı yok.');
  // The server runs in test mode and the card says so; nothing is "connected" yet.
  await expect(card.getByTestId('jira-test-mode')).toHaveText('Sınama kipi');
  expect(mock.requests).toEqual([]);

  await card.getByTestId('jira-add-open').click();
  const token = card.getByTestId('jira-add-token');
  await expect(token).toHaveAttribute('type', 'password');
  await expect(token).toHaveAttribute('autocomplete', 'off');
  // Three kinds are offered, and only these.
  await card.getByTestId('jira-add-kind').click();
  await expect(page.getByRole('option')).toHaveText([
    'Jira Cloud: e-posta + API belirteci',
    'Jira Cloud: e-posta + kapsamlı API belirteci (ağ geçidi)',
    'Jira Data Center: kişisel erişim belirteci (PAT)',
  ]);
  await page.keyboard.press('Escape');

  // A wrong field sends nothing.
  await card.getByTestId('jira-add-url').fill('jira');
  await card.getByTestId('jira-add-label').fill('Şirket Jira');
  await card.getByTestId('jira-add-email').fill('qa-bot@example.test');
  await token.fill(MOCK_TOKEN);
  await card.getByTestId('jira-add-submit').click();
  await expect(card.getByTestId('jira-add-form')).toContainText(
    'Site adresini http(s):// ile başlayan tam adres olarak yaz.',
  );
  expect(tap.carrying(MOCK_TOKEN)).toEqual([]);

  await card.getByTestId('jira-add-url').fill(mock.url);
  await card.getByTestId('jira-add-submit').click();
  await expect(card.getByTestId('jira-notice')).toHaveText(
    'Bağlantı eklendi. Denetim sonucu: Bağlı.',
  );
  const [connection] = await serverJiraConnections(studio.url);
  expect(connection).toMatchObject({
    deployment: 'cloud',
    authMethod: 'api_token',
    apiRoute: 'site',
    cloudId: null,
    credentialStored: true,
    writes: 'disabled',
    status: { state: 'connected' },
  });
  const id = connection!.id;
  const row = connectionRow(page, id);
  await expect(row).toHaveAttribute('data-state', 'connected');
  await expect(row).toHaveAttribute('data-connected', 'true');
  await expect(row).toHaveAttribute('data-writes', 'disabled');
  await expect(row.getByTestId(`jira-connection-${id}-status`)).toHaveText('Bağlı');
  await expect(row.getByTestId(`jira-connection-${id}-fact-account`)).toContainText('QA Bot');
  // "Bağlantıyı sına": the route the check used.
  const route = row.getByTestId(`jira-connection-${id}-route`);
  await expect(route).toHaveAttribute('data-route', 'site');
  await expect(route).toHaveText(`Bağlantı şu yoldan sınandı: Sitenin kendi adresi · ${mock.url}`);
  await expect(row.getByTestId(`jira-connection-${id}-fact-cloud-id`)).toHaveCount(0);
  // The token travelled exactly once, in the body of the request that stores it.
  expect(tap.carrying(MOCK_TOKEN)).toEqual(['POST /api/jira/connections']);
  expect(await pageKeeps(page, [MOCK_TOKEN])).toEqual([]);
  // The mock saw a valid identity on the site route and nothing on the gateway.
  expect(mock.requests.every((request) => request.route === 'site')).toBe(true);
  expect(mock.requests.some((request) => request.auth === 'valid')).toBe(true);

  // Check again, use the app, reload: still nowhere.
  await row.getByTestId(`jira-connection-${id}-check`).click();
  await expect(row).toHaveAttribute('data-state', 'connected');
  await page.getByTestId('nav-skill-mode').click();
  await exchange(page, 'belirteç kayıtlıyken bir ileti', 1);
  await page.reload();
  await page.getByTestId('nav-connections').click();
  await expect(connectionRow(page, id)).toHaveAttribute('data-state', 'connected');
  expect(await pageKeeps(page, [MOCK_TOKEN])).toEqual([]);

  // Writes are off until the in-page warning is accepted; the mock is never written to here.
  const writes = row.getByTestId(`jira-connection-${id}-writes`);
  await expect(writes).toHaveAttribute('aria-checked', 'false');
  await writes.click();
  await expect(row.getByTestId(`jira-connection-${id}-writes-confirm`)).toContainText(
    'Bu siteye dış yazma açılsın mı?',
  );
  expect((await serverJiraConnections(studio.url))[0]!.writes).toBe('disabled');
  await row.getByTestId(`jira-connection-${id}-writes-confirm-accept`).click();
  await expect(row).toHaveAttribute('data-writes', 'enabled');
  expect(mock.writes).toEqual([]);

  // Nothing the server said or kept carries the token.
  await tap.settled();
  expect(tap.responses.length).toBeGreaterThan(5);
  expect(tap.frames.length).toBeGreaterThan(0);
  expect(tap.received([MOCK_TOKEN])).toEqual([]);
  const list = await getJson(`${studio.url}/api/jira/connections`);
  expect(JSON.stringify(list.body)).not.toContain(MOCK_TOKEN);
  expect(studio.output()).not.toContain(MOCK_TOKEN);
  const files = await readdir(studio.dataDir, { recursive: true, withFileTypes: true });
  let scanned = 0;
  for (const file of files) {
    if (!file.isFile()) continue;
    const content = await readFile(path.join(file.parentPath, file.name));
    scanned += 1;
    expect(content.includes(MOCK_TOKEN), `${file.name} holds the token`).toBe(false);
  }
  expect(scanned).toBeGreaterThan(0);
});

test('F7-C2 scoped Cloud API token: help text, cloudId resolved by the server, requests through the gateway; a token without the scopes is "Belirtecin kapsamı yetersiz", not connected', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const tap = wiretap(page);
  await gotoConnected(page, '/connections');
  const card = jiraCard(page);
  await card.getByTestId('jira-add-open').click();
  await pickKind(page, KIND.scoped);
  const help = card.getByTestId('jira-add-help');
  for (const piece of [
    'id.atlassian.com',
    'API tokens',
    'Create API token with scopes',
    'read:jira-work',
    'read:jira-user',
  ])
    await expect(help).toContainText(piece);
  // Site, label, e-mail, token: there is no cloudId field.
  await expect(card.getByTestId('jira-add-form').locator('input[data-testid]')).toHaveCount(4);
  // A site with a path is refused in the page.
  await card.getByTestId('jira-add-url').fill('https://ornek.atlassian.net/jira');
  await card.getByTestId('jira-add-label').fill('Kapsamlı');
  await card.getByTestId('jira-add-email').fill('qa-bot@example.test');
  await card.getByTestId('jira-add-token').fill(MOCK_SCOPED_NOSCOPE_TOKEN);
  await card.getByTestId('jira-add-submit').click();
  await expect(card.getByTestId('jira-add-form')).toContainText(
    'Kapsamlı belirteçte site adresi yalnız https://<ad>.atlassian.net olabilir',
  );
  expect(tap.carrying(MOCK_SCOPED_NOSCOPE_TOKEN)).toEqual([]);
  expect(mock.requests).toEqual([]);

  // Without the scopes: stored, checked through the gateway, and NOT connected.
  await card.getByTestId('jira-add-url').fill(mock.url);
  await card.getByTestId('jira-add-submit').click();
  await expect(card.getByTestId('jira-notice')).toHaveText(
    'Bağlantı eklendi. Denetim sonucu: Belirtecin kapsamı yetersiz.',
  );
  const [added] = await serverJiraConnections(studio.url);
  expect(added).toMatchObject({
    authMethod: 'scoped_api_token',
    apiRoute: 'cloud_gateway',
    cloudId: MOCK_CLOUD_ID,
    status: { state: 'scope_missing' },
  });
  const id = added!.id;
  const row = connectionRow(page, id);
  await expect(row).toHaveAttribute('data-state', 'scope_missing');
  await expect(row).toHaveAttribute('data-connected', 'false');
  await expect(row.getByTestId(`jira-connection-${id}-status`)).toHaveText(
    'Belirtecin kapsamı yetersiz',
  );
  await expect(row.getByTestId(`jira-connection-${id}-action`)).toContainText('read:jira-work');
  await expect(row.getByTestId(`jira-connection-${id}-fact-account`)).not.toContainText('QA Bot');
  // The cloudId was asked of the site WITHOUT a credential; the token went only to the gateway.
  const tenant = mock.requests.filter((request) => request.route === 'tenant_info');
  expect(tenant.length).toBeGreaterThan(0);
  expect(tenant.every((request) => request.auth === 'none')).toBe(true);
  expect(
    mock.requests.filter((request) => request.auth !== 'none').map((request) => request.route),
  ).toEqual(expect.arrayContaining(['gateway']));
  expect(
    mock.requests.filter((request) => request.auth !== 'none' && request.route !== 'gateway'),
  ).toEqual([]);

  // The same token again with the scopes: connected, and the result names the gateway.
  await replaceToken(page, id, MOCK_SCOPED_TOKEN, 'qa-bot@example.test');
  await expect(row).toHaveAttribute('data-state', 'connected');
  await expect(row.getByTestId(`jira-connection-${id}-status`)).toHaveText('Bağlı');
  const route = row.getByTestId(`jira-connection-${id}-route`);
  await expect(route).toHaveAttribute('data-route', 'cloud_gateway');
  await expect(route).toContainText('Atlassian ağ geçidi (cloud gateway)');
  await expect(route).toContainText(`/ex/jira/${MOCK_CLOUD_ID}`);
  await expect(row.getByTestId(`jira-connection-${id}-fact-cloud-id`)).toContainText(MOCK_CLOUD_ID);
  await expect(row.getByTestId(`jira-connection-${id}-fact-method`)).toContainText(
    'kapsamlı API belirteci',
  );

  expect(tap.carrying(MOCK_SCOPED_TOKEN)).toEqual([`PUT /api/jira/connections/${id}/credential`]);
  expect(await pageKeeps(page, [MOCK_SCOPED_TOKEN, MOCK_SCOPED_NOSCOPE_TOKEN])).toEqual([]);
  await tap.settled();
  expect(tap.received([MOCK_SCOPED_TOKEN, MOCK_SCOPED_NOSCOPE_TOKEN])).toEqual([]);
  expect(studio.output()).not.toContain(MOCK_SCOPED_TOKEN);
});

test('F7-C2b K-426 "Belirteci değiştir" finds the credential kind: a scoped token in a classic connection switches it to the gateway, a classic token switches it back; same connection, one hint sentence', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  await gotoConnected(page, '/connections');
  const card = jiraCard(page);
  await card.getByTestId('jira-add-open').click();
  await expect(card.getByTestId('jira-add-form')).toContainText('Studio doğrusunu kendisi bulur');
  await card.getByTestId('jira-add-url').fill(mock.url);
  await card.getByTestId('jira-add-label').fill('Tür değişimi');
  await card.getByTestId('jira-add-email').fill('qa-bot@example.test');
  await card.getByTestId('jira-add-token').fill(MOCK_TOKEN);
  await card.getByTestId('jira-add-submit').click();
  await expect(card.getByTestId('jira-notice')).toContainText('Bağlantı eklendi');
  const [added] = await serverJiraConnections(studio.url);
  expect(added).toMatchObject({ authMethod: 'api_token', status: { state: 'connected' } });
  const id = added!.id;
  const row = connectionRow(page, id);
  const route = row.getByTestId(`jira-connection-${id}-route`);
  await expect(route).toHaveAttribute('data-route', 'site');

  // A scoped token typed into the classic connection: the server tries the site, then the gateway.
  mock.requests.length = 0;
  await replaceToken(page, id, MOCK_SCOPED_TOKEN);
  await expect(row).toHaveAttribute('data-state', 'connected');
  await expect(route).toHaveAttribute('data-route', 'cloud_gateway');
  await expect(row.getByTestId(`jira-connection-${id}-fact-cloud-id`)).toContainText(MOCK_CLOUD_ID);
  await expect(row.getByTestId(`jira-connection-${id}-fact-method`)).toContainText(
    'kapsamlı API belirteci',
  );
  const [switched] = await serverJiraConnections(studio.url);
  expect(switched).toMatchObject({
    id,
    accountLabel: 'Tür değişimi',
    authMethod: 'scoped_api_token',
    apiRoute: 'cloud_gateway',
    cloudId: MOCK_CLOUD_ID,
    status: { state: 'connected' },
  });
  // cloudId without a credential; the token only to the site and to the gateway path.
  const tenant = mock.requests.filter((request) => request.route === 'tenant_info');
  expect(tenant.length).toBeGreaterThan(0);
  expect(tenant.every((request) => request.auth === 'none')).toBe(true);
  expect(
    mock.requests.filter(
      (request) => request.auth !== 'none' && !['site', 'gateway'].includes(request.route),
    ),
  ).toEqual([]);

  // A classic token again: back to the site itself, cloudId gone, still one connection.
  await replaceToken(page, id, MOCK_TOKEN);
  await expect(row).toHaveAttribute('data-state', 'connected');
  await expect(route).toHaveAttribute('data-route', 'site');
  const after = await serverJiraConnections(studio.url);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ id, authMethod: 'api_token', cloudId: null });
  expect(studio.output()).not.toContain(MOCK_SCOPED_TOKEN);
  expect(studio.output()).not.toContain(MOCK_TOKEN);
});

test('F7-C3 Data Center PAT: an expired token, a token without permission and a valid one are three different states; only the last is "Bağlı"; deleting asks first', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const tap = wiretap(page);
  await gotoConnected(page, '/connections');
  await addInPage(page, {
    kind: 'data_center',
    baseUrl: mock.url,
    label: 'DC Jira',
    token: MOCK_EXPIRED_TOKEN,
  });
  const card = jiraCard(page);
  await expect(card.getByTestId('jira-notice')).toHaveText(
    'Bağlantı eklendi. Denetim sonucu: Belirteç geçersiz.',
  );
  const [added] = await serverJiraConnections(studio.url);
  expect(added).toMatchObject({
    deployment: 'data_center',
    authMethod: 'pat',
    apiVersion: '2',
    status: { state: 'invalid_credentials' },
  });
  const id = added!.id;
  const row = connectionRow(page, id);
  const status = row.getByTestId(`jira-connection-${id}-status`);
  await expect(row).toHaveAttribute('data-connected', 'false');
  await expect(status).toHaveText('Belirteç geçersiz');
  await expect(row.getByTestId(`jira-connection-${id}-deployment`)).toHaveText('Data Center');
  await expect(row.getByTestId(`jira-connection-${id}-action`)).toContainText('Belirteci değiştir');
  // No e-mail is asked for a PAT.
  await row.getByTestId(`jira-connection-${id}-credential-open`).click();
  await expect(row.getByTestId(`jira-connection-${id}-credential-email`)).toHaveCount(0);
  await row.getByTestId(`jira-connection-${id}-credential-cancel`).click();

  await replaceToken(page, id, MOCK_FORBIDDEN_TOKEN);
  await expect(row).toHaveAttribute('data-state', 'forbidden');
  await expect(status).toHaveText('Yetki yok');
  await expect(row).toHaveAttribute('data-connected', 'false');
  await expect(row.getByTestId(`jira-connection-${id}-state`)).toContainText(
    "Kimlik doğru, ama bu hesabın Jira'da gereken izni yok.",
  );

  await replaceToken(page, id, MOCK_PAT);
  await expect(row).toHaveAttribute('data-state', 'connected');
  await expect(status).toHaveText('Bağlı');
  await expect(row).toHaveAttribute('data-connected', 'true');
  expect((await serverJiraConnections(studio.url))[0]!.status.state).toBe('connected');

  const tokens = [MOCK_EXPIRED_TOKEN, MOCK_FORBIDDEN_TOKEN, MOCK_PAT];
  expect(await pageKeeps(page, tokens)).toEqual([]);
  await tap.settled();
  expect(tap.received(tokens)).toEqual([]);
  for (const token of tokens) expect(studio.output()).not.toContain(token);

  // Delete: asks first, then the list is empty again.
  await row.getByTestId(`jira-connection-${id}-remove`).click();
  expect(await serverJiraConnections(studio.url)).toHaveLength(1);
  await row.getByTestId(`jira-connection-${id}-remove-confirm-accept`).click();
  await expect(card.getByTestId('jira-empty')).toBeVisible();
  expect(await serverJiraConnections(studio.url)).toEqual([]);
  expect(mock.writes).toEqual([]);
});

test('F7-C4 the Jira card passes axe with a connected, a failed and an open add form, and fits 390 px', async ({
  page,
  studio,
}) => {
  await addConnection(studio, 'data_center', { token: MOCK_FORBIDDEN_TOKEN });
  await gotoConnected(page, '/connections');
  const card = jiraCard(page);
  await expect(card.locator('li[data-state="forbidden"]')).toBeVisible();
  await card.getByTestId('jira-add-open').click();
  await pickKind(page, KIND.scoped);
  await expect(card.getByTestId('jira-add-help')).toBeVisible();
  expect(blocking(await scan(page, 'jira-card'))).toEqual([]);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card.getByTestId('jira-add-help')).toBeVisible();
  await expectNoSidewaysScroll(page);
  expect(blocking(await scan(page, 'jira-card-390'))).toEqual([]);
});
