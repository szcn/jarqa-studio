import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

/** `nav`: the test hook of the route's entry in the sidebar. */
const ROUTES = [
  // K-468: the start page's entry is "Yeni sohbet"; it and "Skill Mode" are one entry.
  { nav: 'new-chat', path: '/', heading: 'Bugün neyi test etmek istiyorsun?' },
  // K-450: "Tüm sohbetler" opens the full-page conversation table, whose name is "Sohbetler".
  { nav: 'nav-chats', path: '/chats', heading: 'Sohbetler' },
  { nav: 'nav-agents', path: '/agents', heading: 'Ajanlar' },
  { nav: 'nav-skills', path: '/skills', heading: "Skill'ler" },
  { nav: 'nav-runs', path: '/runs', heading: 'Koşular' },
  { nav: 'nav-environments', path: '/environments', heading: 'Ortamlar' },
  { nav: 'nav-reports', path: '/reports', heading: 'Raporlar' },
  { nav: 'nav-knowledge', path: '/knowledge', heading: 'Bilgi kaynakları' },
  { nav: 'nav-connections', path: '/connections', heading: 'Bağlantılar' },
  { nav: 'nav-settings', path: '/settings', heading: 'Ayarlar' },
] as const;

/** The entries of the sidebar that say "you are here": the start page's entry is one of them. */
const CURRENT_ENTRY = '[data-testid="sidebar"] [aria-current="page"]';

type PrefValues = { values: Record<string, unknown> };

test('6 sidebar navigation: all 10 routes set URL, aria-current and heading', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  // Visit in an order that starts away from "/" so the first click is a real navigation.
  for (const route of [...ROUTES.slice(1), ROUTES[0]]) {
    await page.getByTestId(route.nav).click();
    await expect(page).toHaveURL(studio.url + route.path);
    await expect(page.getByTestId(route.nav)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator(CURRENT_ENTRY)).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(route.heading);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  }
  // Client-side navigation only: the document was loaded once.
  expect(issues.pageErrors).toEqual([]);

  // Browser history works.
  await page.goBack();
  await expect(page).toHaveURL(studio.url + '/settings');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ayarlar');
});

test('6b deep link and reload keep the route', async ({ page, studio }) => {
  for (const route of ROUTES) {
    const response = await page.goto(route.path);
    expect(response?.status(), `GET ${route.path}`).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(route.heading);
    await page.reload();
    await expect(page).toHaveURL(studio.url + route.path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(route.heading);
    await expect(page.getByTestId(route.nav)).toHaveAttribute('aria-current', 'page');
  }
});

test('6c unknown route shows the 404 page inside the shell', async ({ page, studio }) => {
  await page.goto('/boyle-bir-sayfa-yok');
  await expect(page.getByTestId('not-found')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sayfa bulunamadı');
  await expect(page.getByTestId('not-found')).toContainText('/boyle-bir-sayfa-yok');
  await expect(page.locator(CURRENT_ENTRY)).toHaveCount(0);
  // The shell still works: the way back is a real link.
  await page.getByTestId('not-found').getByRole('link').click();
  await expect(page).toHaveURL(studio.url + '/');
  await expect(page.getByTestId('composer-input')).toBeVisible();
});

test('6d a conversation has its own address: deep link, reload and browser history open the right one; an unknown id says so', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  const replies = page.locator('[data-testid="message"][data-role="assistant"]');
  const open = async (text: string) => {
    await input.fill(text);
    await input.press('Enter');
    await expect(page).toHaveURL(/\/c\/[^/]+$/);
    await expect(replies).toHaveCount(1);
    await expect(replies).toHaveAttribute('data-status', 'completed');
    await expect(replies).toContainText(`yanıt: ${text}`);
    return page.url();
  };
  const first = await open('birinci adres');
  await page.getByTestId('new-chat').click();
  await expect(page).toHaveURL(studio.url + '/');
  const second = await open('ikinci adres');
  expect(second).not.toBe(first);

  // Exactly one thing in the sidebar is the current page: the open conversation, which is one
  // of the last conversations (K-450). "Tüm sohbetler" is not marked while its row is there.
  const currentRow = page.locator('[data-testid="sidebar"] [aria-current="page"]');
  await expect(currentRow).toHaveCount(1);
  await expect(currentRow).toHaveAttribute('data-testid', 'recent-chat');
  const current = currentRow.getByTestId('recent-chat-title');
  await expect(current).toHaveText('ikinci adres');
  await expect(page.getByTestId('nav-chats')).toHaveAttribute('data-active', 'false');
  await expect(page.locator('[data-testid="sidebar"] [aria-current]')).toHaveCount(1);
  // K-451: no top bar; the conversation's title is the page's visible heading.
  await expect(page.getByTestId('chat-heading')).toHaveText('ikinci adres');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('ikinci adres');

  // History: the first message turns "/" into the conversation's address in place (no extra
  // entry to step through), so Back from the second conversation is the first one.
  await page.goBack();
  await expect(page).toHaveURL(first);
  await expect(replies).toContainText('yanıt: birinci adres');
  await expect(current).toHaveText('birinci adres');
  // The start page's entry ("Yeni sohbet"; it and "Skill Mode" are one entry since K-468).
  await expect(page.getByTestId('new-chat')).not.toHaveAttribute('aria-current', 'page');
  await page.goForward();
  await expect(page).toHaveURL(second);
  await expect(replies).toContainText('yanıt: ikinci adres');
  await expect(current).toHaveText('ikinci adres');

  // Deep link and reload: the server serves the app for the address, the conversation opens.
  const response = await page.goto(first);
  expect(response?.status()).toBe(200);
  await expect(replies).toContainText('yanıt: birinci adres');
  await expect(current).toHaveText('birinci adres');
  await page.reload();
  await expect(page).toHaveURL(first);
  await expect(replies).toContainText('yanıt: birinci adres');
  await expect(page.locator('[data-testid="message"]')).toHaveCount(2);

  // An address that names no conversation is an honest "not found", inside the shell.
  await page.goto('/c/boyle-bir-sohbet-yok');
  await expect(page.getByTestId('chat-unavailable')).toContainText('Sohbet bulunamadı');
  await expect(page.getByTestId('message')).toHaveCount(0);
  // The two real conversations are still there: in the sidebar's last ones and in the table's
  // count. An address that is no conversation of the last ones marks "Tüm sohbetler".
  await expect(page.getByTestId('recent-chat')).toHaveCount(2);
  await expect(page.getByTestId('chats-total')).toHaveText('2');
  await expect(page.getByTestId('nav-chats')).toHaveAttribute('data-active', 'true');
  await expect(page.locator('[data-testid="sidebar"] [aria-current="page"]')).toHaveCount(0);
  await page.getByTestId('nav-chats').click();
  await expect(page.getByTestId('conversation-row')).toHaveCount(2);
  await page.goBack();
  await expect(page.getByTestId('chat-unavailable')).toContainText('Sohbet bulunamadı');
  await page.getByTestId('chat-not-found-new').click();
  await expect(page).toHaveURL(studio.url + '/');
  await expect(page.getByTestId('composer-input')).toBeVisible();
});

test('7 sidebar preference persists across reload and is stored server-side', async ({
  page,
  studio,
}) => {
  const serverValue = async () =>
    (await getJson<PrefValues>(`${studio.url}/api/preferences/app`)).body.values[
      'sidebar.collapsed'
    ];
  const sidebar = page.getByTestId('sidebar');
  const toggle = page.getByTestId('sidebar-toggle');

  await gotoConnected(page, '/');
  await expect(sidebar).toHaveAttribute('data-collapsed', 'false');
  expect(await serverValue()).toBeUndefined();
  const expandedWidth = (await sidebar.boundingBox())!.width;

  await toggle.click();
  await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(serverValue).toBe(true);
  await expect
    .poll(async () => (await sidebar.boundingBox())!.width)
    .toBeLessThan(expandedWidth / 2);

  await page.reload();
  await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
  // Collapsed rail keeps every destination reachable by name.
  await expect(page.getByTestId('nav-runs')).toHaveAccessibleName('Koşular');

  // A different browser profile (no local storage) gets the preference from the server.
  const other = await page.context().browser()!.newContext();
  const otherPage = await other.newPage();
  await otherPage.goto(studio.url + '/');
  await expect(otherPage.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true');
  await other.close();

  // Keyboard shortcut (Ctrl/⌘+B) toggles back, also while the composer has focus.
  await page.getByTestId('composer-input').focus();
  await page.keyboard.press('Control+b');
  await expect(sidebar).toHaveAttribute('data-collapsed', 'false');
  await expect.poll(serverValue).toBe(false);
  await page.reload();
  await expect(sidebar).toHaveAttribute('data-collapsed', 'false');
});

test('6d document title follows the route: "<Sayfa> · JARQA Studio", plain product name on Skill Mode', async ({
  page,
}) => {
  const titleFor = (route: (typeof ROUTES)[number]) =>
    route.path === '/' ? 'JARQA Studio' : `${route.heading} · JARQA Studio`;

  // Deep links.
  for (const route of ROUTES) {
    await page.goto(route.path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(route.heading);
    await expect(page, `title of ${route.path}`).toHaveTitle(titleFor(route));
  }
  // Client-side navigation updates it too, in both directions.
  await gotoConnected(page, '/');
  await expect(page).toHaveTitle('JARQA Studio');
  for (const route of [...ROUTES.slice(1), ROUTES[0]]) {
    await page.getByTestId(route.nav).click();
    await expect(page, `title after navigating to ${route.path}`).toHaveTitle(titleFor(route));
    if (route.path !== '/') {
      // K-451: the title the top bar used to carry is the page's visible heading.
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(route.heading);
    }
  }
  await page.goBack();
  await expect(page).toHaveTitle('Ayarlar · JARQA Studio');

  await page.goto('/boyle-bir-sayfa-yok');
  await expect(page.getByTestId('not-found')).toBeVisible();
  await expect(page).toHaveTitle('Sayfa bulunamadı · JARQA Studio');
});
