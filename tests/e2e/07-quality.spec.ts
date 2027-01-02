import type { Page } from '@playwright/test';
import path from 'node:path';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

const VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
] as const;

const STATES = [
  {
    name: 'skill-mode',
    path: '/',
    workspace: false,
    conversation: false,
    keys: ['composer-input', 'composer-send', 'quick-action-jira', 'quick-action-run-skill'],
  },
  {
    // A conversation with a Markdown reply (table, code) and a plain one, opened from "/".
    name: 'conversation',
    path: '/',
    workspace: false,
    conversation: true,
    keys: ['composer-input', 'composer-send', 'message-scroller', 'model-picker'],
  },
  {
    name: 'skill-mode-workspace',
    path: '/',
    workspace: true,
    conversation: false,
    keys: ['workspace', 'workspace-collapse'],
  },
  {
    // K-450: the full-page conversation table (empty here; with rows in 65-chats-table).
    name: 'chats',
    path: '/chats',
    workspace: false,
    conversation: false,
    keys: ['chats-search', 'chats-views', 'chats-count', 'conversation-list-empty'],
  },
  {
    name: 'connections',
    path: '/connections',
    workspace: false,
    conversation: false,
    keys: ['server-panel', 'server-recheck', 'providers-panel'],
  },
  {
    name: 'settings',
    path: '/settings',
    workspace: false,
    conversation: false,
    keys: ['setting-sidebar-select', 'setting-reset-layout', 'setting-clear-draft'],
  },
] as const;

async function noHorizontalOverflow(page: Page) {
  const size = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
    bodyScroll: document.body.scrollWidth,
  }));
  expect(size.scroll, 'documentElement.scrollWidth <= clientWidth').toBeLessThanOrEqual(
    size.client,
  );
  expect(size.bodyScroll, 'body.scrollWidth <= clientWidth').toBeLessThanOrEqual(size.client);
}

/** Visible, and its box lies inside the viewport horizontally (and starts inside it vertically). */
async function expectInViewport(page: Page, testId: string) {
  const locator = page.getByTestId(testId);
  await expect(locator, testId).toBeVisible();
  const box = (await locator.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x, `${testId} left edge`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${testId} right edge`).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(box.y, `${testId} top edge`).toBeGreaterThanOrEqual(0);
  expect(box.y, `${testId} starts above the fold`).toBeLessThan(viewport.height);
  expect(box.width).toBeGreaterThan(0);
}

/** Text is not clipped inside interactive controls of the main column. */
async function clippedControls(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('main button, main a, header button, header a')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
      .map(
        (el) =>
          `${el.tagName} "${el.textContent?.trim().slice(0, 40)}" ${el.scrollWidth}>${el.clientWidth}`,
      ),
  );
}

for (const viewport of VIEWPORTS) {
  const size = `${viewport.width}x${viewport.height}`;
  test.describe(`quality sweep ${size}`, () => {
    test.use({ viewport });

    for (const state of STATES) {
      test(`${size} ${state.name}: no overflow, no console/network errors, key elements in viewport`, async ({
        page,
        issues,
      }) => {
        // A truly fresh data dir: nothing is seeded before the first page load.
        await gotoConnected(page, state.path);
        if (state.conversation) {
          const input = page.getByTestId('composer-input');
          const replies = page.locator('[data-testid="message"][data-role="assistant"]');
          await input.fill('[[markdown]] Sepet akışı için test planı yaz');
          await input.press('Enter');
          await expect(replies.first()).toHaveAttribute('data-status', 'completed');
          await expect(replies.first().getByRole('table')).toBeVisible();
          await input.fill('Ödeme adımını da ekle');
          await input.press('Enter');
          await expect(replies.nth(1)).toHaveAttribute('data-status', 'completed');
          await expect(page.getByTestId('chat-screen')).toHaveAttribute(
            'data-mode',
            'conversation',
          );
          await page.mouse.move(0, 0); // no hover state in the picture
        }
        if (state.workspace) {
          await page.getByTestId('workspace-toggle').click();
          await expect(page.getByTestId('workspace')).toBeVisible();
          await expect(page.getByTestId('workspace-empty')).toBeVisible();
          await expect(page.getByTestId('workspace-toggle')).toHaveAttribute(
            'aria-pressed',
            'true',
          );
        }
        await page.evaluate(() => document.fonts.ready);

        await noHorizontalOverflow(page);
        const isDesktop = viewport.width >= 768;
        const shell = [
          'connection-status',
          // The workspace belongs to Skill Mode; other pages have no toggle.
          ...(state.path === '/' ? ['workspace-toggle'] : []),
          ...(isDesktop
            ? ['sidebar', 'sidebar-toggle', 'new-chat', 'nav-settings']
            : ['mobile-menu-button']),
        ];
        for (const id of [...shell, ...state.keys]) await expectInViewport(page, id);
        // K-451: every page has exactly one h1, a conversation too: its title, at every width
        // (the replies' own headings start below it). Narrow, the strip repeats the title.
        await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
        if (state.conversation) {
          await expect(page).toHaveURL(/\/c\/[^/]+$/);
          await expect(page.getByTestId('chat-heading')).toHaveText(
            '[[markdown]] Sepet akışı için test planı yaz',
          );
          await expectInViewport(page, 'chat-heading');
          if (!isDesktop) {
            await expect(page.getByTestId('topbar-title')).toHaveText(
              '[[markdown]] Sepet akışı için test planı yaz',
            );
          }
        }
        // No top bar on a desktop; below 768 px a thin strip.
        await expect(page.getByRole('banner')).toHaveCount(isDesktop ? 0 : 1);
        if (state.path !== '/') await expect(page.getByTestId('workspace-toggle')).toHaveCount(0);
        if (!isDesktop) await expect(page.getByTestId('sidebar')).toHaveCount(0);
        expect(await clippedControls(page)).toEqual([]);

        if (state.workspace && viewport.width >= 1024) {
          // Split layout: both columns keep their 360px floor at every desktop size.
          await expectInViewport(page, 'workspace-resize-handle');
          await expectInViewport(page, 'composer-input');
          expect((await page.getByTestId('chat-pane').boundingBox())!.width).toBeGreaterThanOrEqual(
            359,
          );
          expect(
            (await page.getByTestId('workspace-pane').boundingBox())!.width,
          ).toBeGreaterThanOrEqual(359);
        }
        if (state.workspace && viewport.width < 1024) {
          // Narrow: the workspace is a full-width layer; closing it returns to the composer.
          await expect(page.getByTestId('workspace-layer')).toBeVisible();
          expect((await page.getByTestId('workspace').boundingBox())!.width).toBe(viewport.width);
        }

        // Let a health poll and the debounced layout save happen before judging the network.
        await page.waitForTimeout(700);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${size}-${state.name}.png`) });
        expect(issues.all()).toEqual([]);

        if (state.workspace && viewport.width < 1024) {
          await page.getByTestId('workspace-collapse').click();
          await expect(page.getByTestId('workspace-layer')).toHaveCount(0);
          await expectInViewport(page, 'composer-input');
        }
      });
    }
  });
}

test('fresh install: first-ever page load has no console errors and no failed requests (absent draft is a 200)', async ({
  page,
  issues,
}) => {
  const draftResponses: number[] = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/drafts/new-conversation')
      draftResponses.push(response.status());
  });
  await gotoConnected(page, '/');
  await expect(page.getByTestId('composer-input')).toHaveValue('');
  await page.waitForTimeout(700);
  // The page really asked for the (absent) draft, and the answer was not an error.
  expect(draftResponses.length).toBeGreaterThan(0);
  expect(draftResponses.every((status) => status === 200)).toBe(true);
  expect(issues.all()).toEqual([]);

  // The other routes on a fresh install are just as quiet.
  // K-468: the start page's entry is "Yeni sohbet" (`new-chat`).
  for (const entry of ['nav-connections', 'nav-settings', 'nav-agents', 'new-chat']) {
    await page.getByTestId(entry).click();
    await expect(page.getByTestId(entry)).toHaveAttribute('aria-current', 'page');
    // Leaving cuts a read nobody waits for, and this one asks the keychain: it takes longer.
    if (entry === 'nav-connections')
      await expect(page.getByTestId('bitrise-disabled')).toBeVisible();
    await page.waitForTimeout(200);
  }
  expect(issues.all()).toEqual([]);
});

test('a session of normal use produces no console errors and no failed requests', async ({
  page,
  issues,
}) => {
  await gotoConnected(page, '/');
  await page.getByTestId('quick-action-app').click();
  await page.keyboard.type('https://ornek.test');
  // Normal use since FAZ 2: the task is sent, answered, and a second message follows.
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  const replies = page.locator('[data-testid="message"][data-role="assistant"]');
  await expect(replies.first()).toHaveAttribute('data-status', 'completed');
  await page.getByTestId('composer-input').fill('[[markdown]] planı yaz');
  await page.keyboard.press('Enter');
  await expect(replies.nth(1)).toHaveAttribute('data-status', 'completed');
  await expect(replies.nth(1).getByRole('table')).toBeVisible();
  const conversation = page.url();
  await page.getByTestId('composer-input').fill('yarım kalan taslak');
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
  await page.getByTestId('sidebar-toggle').click();
  await page.getByTestId('workspace-toggle').click();
  await page.getByTestId('workspace-resize-handle').focus();
  await page.keyboard.press('ArrowLeft');
  for (const entry of [
    'nav-agents',
    'nav-skills',
    'nav-runs',
    'nav-environments',
    'nav-reports',
    'nav-connections',
    'nav-settings',
    'new-chat',
  ]) {
    await page.getByTestId(entry).click();
    await expect(page.getByTestId(entry)).toHaveAttribute('aria-current', 'page');
    // Leaving cuts a read nobody waits for, and this one asks the keychain: it takes longer.
    if (entry === 'nav-connections')
      await expect(page.getByTestId('bitrise-disabled')).toBeVisible();
  }
  // Back in the conversation (browser history), its draft is still there; clear it.
  await page.goto(conversation);
  await expect(replies).toHaveCount(2);
  await expect(page.getByTestId('composer-input')).toHaveValue('yarım kalan taslak');
  await page.getByTestId('composer-clear').click();
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', /synced|idle/);
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('setting-reset-layout').click();
  await expect(page.getByTestId('workspace')).toHaveCount(0);
  await page.waitForTimeout(700);
  await page.reload();
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  await page.waitForTimeout(300);
  await page.goto(conversation);
  await expect(replies).toHaveCount(2);
  await page.waitForTimeout(300);
  expect(issues.all()).toEqual([]);
});
