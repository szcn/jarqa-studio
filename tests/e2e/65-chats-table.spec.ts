import { randomBytes } from 'node:crypto';
import type { Browser, Page } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import {
  ConversationListResponse,
  type DeploymentFacts,
} from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { chatRow, chatRowMenu, openChats, recentChat, serverConversation } from './helpers/chat.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  isTerminal,
  startConversation,
  startRun,
  startTarget,
  stopRun,
  stopTarget,
  waitForRunState,
} from './helpers/faz4.ts';
import { addConnection, linkedRun, replySettled } from './helpers/faz7.ts';
import { expect, getJson, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';

/**
 * K-450: the full-page conversation table (/chats) and the sidebar's last conversations. The
 * conversations are real: their runs are driven by the scripted model through the real engine
 * against the fixture application "Pazar", the Jira issue is read from the mock Jira. What the
 * table shows (rows of a chip, counts, the state's word, platforms, the Jira key) is compared
 * with what the server answers for the same question, and with what the test itself made.
 * Every name and address is made up.
 */
const VIEWS = ['waiting', 'running', 'failed', 'passed', 'blocked'] as const;
type View = (typeof VIEWS)[number];

let target: TargetApp | undefined;

test.describe.configure({ timeout: 240_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

async function patch(base: string, id: string, body: unknown): Promise<void> {
  const response = await fetch(base + '/api/conversations/' + id, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  await response.arrayBuffer();
  expect(response.status, 'PATCH ' + id).toBe(200);
}

/** The server's own answer for a list question (the table asks the same one). */
async function listed(base: string, query: string): Promise<ConversationListResponse> {
  const answer = await getJson(
    base + '/api/conversations?include=summary&includeTotal=1&includeCounts=1&limit=50' + query,
  );
  expect(answer.status).toBe(200);
  return ConversationListResponse.parse(answer.body);
}

const rowIds = (page: Page) =>
  page
    .getByTestId('conversation-row')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-conversation-id')));

/** The table shows exactly these conversations (in any order: a live row may move). */
async function expectRows(page: Page, ids: readonly string[], label: string): Promise<void> {
  await expect
    .poll(async () => (await rowIds(page)).sort(), { message: label })
    .toEqual([...ids].sort());
}

const display = (page: Page, id: string) =>
  chatRow(page, id).evaluate((row) => getComputedStyle(row).display);

test.describe('one person, local', () => {
  test.use({ studioJira: true });

  test('K-450 the table: columns, state, Jira and platform cells, every chip with its count, search with Turkish letters, the address keeps the filter, rows follow the server live', async ({
    page,
    studio,
    issues,
  }) => {
    const base = studio.url;
    await addConnection(studio);
    await createEnvironment(base);

    // What each conversation is, made the way a person makes it.
    const failed = (await linkedRun(studio, { key: 'DEMO-1', name: 'run-public-fail' }))
      .conversationId;
    await patch(base, failed, { title: 'İstanbul ilan başlığı' });
    const passed = (await finishedRun(base, 'run-login')).conversationId;
    await patch(base, passed, { title: 'Işık teması girişi' });
    const blocked = (await finishedRun(base, 'run-no-browser')).conversationId;
    await patch(base, blocked, { title: 'Tarayıcı açılmadı' });
    const surfaces = (await finishedRun(base, 'run-reader')).conversationId;
    await patch(base, surfaces, { title: 'Üç yüzeyde ilan' });
    const plain = await startConversation(base, 'Koşusuz sohbet');
    await replySettled(base, plain);
    const archived = await startConversation(base, 'Arşivlik sohbet');
    await replySettled(base, archived);
    await patch(base, archived, { archived: true });
    const asking = await startRun(base, 'run-ask', (run) => run.state === 'waiting_for_input');
    await patch(base, asking.conversationId, { title: 'Parola sorusu' });
    const holding = await startRun(base, 'run-hold', (run) => run.state === 'running');
    await patch(base, holding.conversationId, { title: 'Süren gözlem' });
    const waiting = asking.conversationId;
    const running = holding.conversationId;
    const active = [failed, passed, blocked, surfaces, plain, waiting, running];

    try {
      await gotoConnected(page, '/');
      // The sidebar: the last three of the person's own, newest first, and the count of all.
      const server = await listed(base, '');
      expect(server.total).toBe(7);
      await expect(page.getByTestId('recent-chat')).toHaveCount(3);
      expect(
        await page
          .getByTestId('recent-chat')
          .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-conversation-id'))),
      ).toEqual(server.items.slice(0, 3).map((item) => item.id));
      await expect(page.getByTestId('chats-total')).toHaveText('7');
      await expect(recentChat(page, waiting).getByTestId('chat-status')).toHaveAttribute(
        'data-status',
        'waiting',
      );

      await openChats(page);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sohbetler');
      await expect(page.getByTestId('chats-count')).toHaveText('7 sohbet');
      await expect(page.getByTestId('nav-chats')).toHaveAttribute('aria-current', 'page');
      // A real table: the header cells are the columns, and one person has no "Sahip".
      const table = page.getByRole('table', { name: 'Sohbet listesi' });
      await expect(table.getByRole('columnheader')).toHaveText([
        'Sohbet',
        'Jira',
        'Platform',
        'Son test',
        'Güncelleme',
        'İşlemler',
      ]);
      await expect(page.getByTestId('chats-scope')).toHaveCount(0);
      await expect(page.getByTestId('conversation-owner')).toHaveCount(0);
      await expectRows(page, active, 'all active conversations');
      expect(await display(page, failed)).toBe('table-row');

      // Cells: the state's word is the server's, a waiting question comes first, no run is said
      // quietly; Jira key and platforms are the recorded ones, an empty cell is a dash.
      const byId = new Map(server.items.map((item) => [item.id, item.summary!]));
      for (const id of [failed, passed, blocked, surfaces]) {
        const status = chatRow(page, id).getByTestId('chat-status');
        await expect(status).toHaveText(byId.get(id)!.result!.verdictLabel);
        await expect(status).toHaveAttribute('data-status', byId.get(id)!.result!.verdict);
      }
      expect(byId.get(failed)!.result!.verdict).toBe('failed');
      expect(byId.get(passed)!.result!.verdict).toBe('passed');
      expect(byId.get(blocked)!.result!.verdict).toBe('blocked');
      await expect(chatRow(page, waiting).getByTestId('chat-status')).toHaveText(
        'Yanıtını bekliyor',
      );
      await expect(chatRow(page, running).getByTestId('chat-status')).toHaveAttribute(
        'data-status',
        'running',
      );
      await expect(chatRow(page, plain).getByTestId('chat-status')).toHaveText('Koşu yok');
      await expect(chatRow(page, failed).getByTestId('conversation-jira')).toHaveText('DEMO-1');
      await expect(chatRow(page, failed).getByTestId('conversation-jira').locator('a')).toHaveCount(
        0,
      );
      await expect(chatRow(page, plain).getByTestId('conversation-jira')).toContainText('—');
      await expect(chatRow(page, plain).getByTestId('conversation-platforms')).toContainText('—');
      expect(byId.get(surfaces)!.platforms.length).toBeGreaterThanOrEqual(2);
      await expect(chatRow(page, surfaces).getByTestId('conversation-platforms')).not.toContainText(
        '—',
      );
      expect(blocking(await scan(page, 'chat-table-1440'))).toEqual([]);

      // K-463: at 1280 px two platforms are read whole, not cut with an ellipsis. Measured on
      // the real cell: what the server recorded for this row, then the pair that was cut
      // ("Web, Mobil web") and the longest pair there is, written into the same cell.
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(await display(page, surfaces)).toBe('table-row');
      const platforms = chatRow(page, surfaces).getByTestId('conversation-platforms');
      const cut = (text?: string) =>
        platforms.evaluate((span, written) => {
          const cell = span.closest('[role="cell"]') as HTMLElement;
          const inner = span.firstElementChild as HTMLElement;
          const before = inner.textContent;
          if (written !== undefined) inner.textContent = written;
          const over = Math.max(
            span.scrollWidth - span.clientWidth,
            cell.scrollWidth - cell.clientWidth,
          );
          inner.textContent = before;
          return over;
        }, text);
      if (byId.get(surfaces)!.platforms.length === 2) expect(await cut()).toBeLessThanOrEqual(0);
      expect(await cut('Web, Mobil web')).toBeLessThanOrEqual(0);
      expect(await cut('Mobil web, Android')).toBeLessThanOrEqual(0);
      // Nothing else gave up its room: the title, the Jira key, the state and the time of the
      // row with the longest of each are whole as well.
      for (const testId of ['conversation-jira', 'chat-status']) {
        const part = chatRow(page, failed).getByTestId(testId);
        expect(
          await part.evaluate((node) => node.scrollWidth - node.clientWidth),
          testId,
        ).toBeLessThanOrEqual(0);
      }
      const title = chatRow(page, failed).getByTestId('conversation-link');
      expect(
        await title.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBeLessThanOrEqual(0);
      await expectNoSidewaysScroll(page);
      await page.setViewportSize({ width: 1440, height: 900 });

      // Chips: a labelled group of toggles; each shows the server's rows and the server's count.
      const chips = page.getByRole('group', { name: 'Durum' });
      await expect(chips.getByRole('button')).toHaveCount(7);
      await expect(page.getByTestId('chats-view-all')).toHaveAttribute('aria-pressed', 'true');
      const made: Record<View, string> = { waiting, running, failed, passed, blocked };
      for (const view of VIEWS) {
        const answer = await listed(base, '&status=' + view);
        expect(
          answer.items.map((item) => item.id),
          view + ' holds the conversation made for it',
        ).toContain(made[view]);
        await page.getByTestId('chats-view-' + view).click();
        await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', view);
        await expect(page).toHaveURL(base + '/chats?status=' + view);
        await expect(page.getByTestId('chats-view-' + view)).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await expect(page.getByTestId('chats-view-all')).toHaveAttribute('aria-pressed', 'false');
        await expectRows(
          page,
          answer.items.map((item) => item.id),
          'rows of ' + view,
        );
        await expect(page.getByTestId('chats-view-count-' + view)).toHaveText(
          String(answer.counts![view]),
        );
        await expect(page.getByTestId('chats-count')).toHaveText(answer.total + ' sohbet');
      }
      // The counts do not follow the chosen chip: "Tümü" still says seven.
      await expect(page.getByTestId('chats-view-count-all')).toHaveText('7');
      await page.getByTestId('chats-view-archived').click();
      await expect(page).toHaveURL(base + '/chats?archived=1');
      await expectRows(page, [archived], 'the archive');
      await expect(page.getByTestId('chats-view-count-archived')).toHaveText('1');
      await expect(page.getByTestId('chats-count')).toHaveText('1 sohbet');

      // Back and forward step through the chips; a reload keeps the one in the address.
      await page.goBack();
      await expect(page).toHaveURL(base + '/chats?status=blocked');
      await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', 'blocked');
      await page.goBack();
      await expect(page).toHaveURL(base + '/chats?status=passed');
      await page.reload();
      await waitConnected(page);
      await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', 'passed');
      await expect(page.getByTestId('chats-view-passed')).toHaveAttribute('aria-pressed', 'true');
      await expectRows(
        page,
        (await listed(base, '&status=passed')).items.map((item) => item.id),
        'passed after reload',
      );
      await page.getByTestId('chats-view-all').click();
      await expect(page).toHaveURL(base + '/chats');

      // Search: title and Jira key, with the Turkish letters folded the Turkish way.
      const search = page.getByTestId('chats-search');
      for (const [typed, found] of [
        ['istanbul', failed],
        ['İSTANBUL', failed],
        ['ışık', passed],
        ['IŞIK', passed],
        ['demo-1', failed],
      ] as const) {
        await search.fill(typed);
        await expect(page).toHaveURL(base + '/chats?q=' + encodeURIComponent(typed));
        await expectRows(page, [found], 'search ' + typed);
        await expect(page.getByTestId('chats-count')).toHaveText('1 sohbet');
      }
      // Search and chip together, kept over a reload; one that matches nothing says so.
      await search.fill('ilan');
      await expectRows(page, [failed, surfaces], 'search ilan');
      await page.getByTestId('chats-view-failed').click();
      await expect(page).toHaveURL(base + '/chats?q=ilan&status=failed');
      const both = (await listed(base, '&status=failed&q=ilan')).items.map((item) => item.id);
      expect(both).toContain(failed);
      await expectRows(page, both, 'ilan + failed');
      await page.reload();
      await waitConnected(page);
      await expect(search).toHaveValue('ilan');
      await expect(page.getByTestId('chats-view-failed')).toHaveAttribute('aria-pressed', 'true');
      await expectRows(page, both, 'ilan + failed after reload');
      await search.fill('böyle bir sohbet yok');
      await expect(page.getByTestId('chats-no-match')).toContainText(
        'Bu süzgeçle eşleşen sohbet yok',
      );
      await expect(page.getByTestId('conversation-list-empty')).toHaveCount(0);
      await page.getByTestId('chats-clear-filter').click();
      await expect(page).toHaveURL(base + '/chats');
      await expect(search).toHaveValue('');
      await expectRows(page, active, 'filter cleared');

      // A row opens its conversation: by a click anywhere on it, and by Enter on its title.
      const oldest = (await listed(base, '')).items.at(-1)!.id;
      await chatRow(page, oldest).getByTestId('chat-status').click();
      await expect(page).toHaveURL(base + '/c/' + oldest);
      // Not one of the last three: "Tüm sohbetler" is where it is.
      await expect(page.getByTestId('recent-chat')).toHaveCount(3);
      await expect(recentChat(page, oldest)).toHaveCount(0);
      await expect(page.locator('[data-testid="sidebar"] [aria-current="page"]')).toHaveCount(0);
      // The conversation finishes reading its run before it is left (a read cut short by
      // leaving would be reported as a failed request).
      await expect(page.getByTestId('message').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expect(page.getByTestId('nav-chats')).toHaveAttribute('data-active', 'true');
      await page.goBack();
      await expect(page).toHaveURL(base + '/chats');
      const link = chatRow(page, passed).getByTestId('conversation-link');
      await expect(link).toHaveAttribute('href', '/c/' + passed);
      await link.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(base + '/c/' + passed);
      await expect(page.getByTestId('message').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      await page.goBack();

      // Live, without a reload: a conversation started elsewhere appears with its pulse while
      // the reply is written, in the table and in the sidebar; the count follows.
      const fresh = await startConversation(base, '[[slow]] Yeni başlayan sohbet');
      await expect(chatRow(page, fresh)).toBeVisible();
      await expect(chatRow(page, fresh).getByTestId('conversation-replying')).toBeVisible();
      await expect(recentChat(page, fresh).getByTestId('conversation-replying')).toBeVisible();
      await expect(page.getByTestId('chats-total')).toHaveText('8');
      await expect(page.getByTestId('chats-count')).toHaveText('8 sohbet');
      await expect(chatRow(page, fresh).getByTestId('conversation-replying')).toHaveCount(0, {
        timeout: 20_000,
      });
      await expect(recentChat(page, fresh).getByTestId('conversation-replying')).toHaveCount(0);
      // A run that ends elsewhere: its row leaves "Sürüyor" for what the server decided.
      expect(await stopRun(base, holding.id)).toBeLessThan(300);
      await waitForRunState(base, holding.id, isTerminal);
      const ended = (await listed(base, '')).items.find((item) => item.id === running)!.summary!
        .result!;
      expect(ended.verdict).not.toBe('in_progress');
      await expect(chatRow(page, running).getByTestId('chat-status')).toHaveAttribute(
        'data-status',
        ended.verdict,
        { timeout: 15_000 },
      );
      await expect(chatRow(page, running).getByTestId('chat-status')).toHaveText(
        ended.verdictLabel,
      );
      // The test reloads and leaves pages while runs are live, which cuts reads short
      // (`net::ERR_ABORTED`): those are the browser's, not a fault. Everything else counts.
      expect(issues.consoleErrors).toEqual([]);
      expect(issues.pageErrors).toEqual([]);
      expect(issues.badResponses).toEqual([]);
      expect(issues.failedRequests.filter((line) => !line.endsWith('net::ERR_ABORTED'))).toEqual(
        [],
      );
    } finally {
      await stopRun(base, holding.id);
      await stopRun(base, asking.id);
    }
  });

  test('K-450 the row menu renames, archives, restores and deletes in the table and in the cards; at 390 px the rows are cards and nothing scrolls sideways', async ({
    page,
    studio,
    issues,
  }) => {
    const base = studio.url;
    const ids: string[] = [];
    for (const text of ['Birinci konu', 'İkinci konu', 'Üçüncü konu']) {
      const id = await startConversation(base, text);
      await replySettled(base, id);
      ids.push(id);
    }
    const [first, second, third] = ids as [string, string, string];

    await gotoConnected(page, '/chats');
    await expectRows(page, ids, 'three conversations');
    await expect(page.getByTestId('conversation-link')).toHaveText([
      'Üçüncü konu',
      'İkinci konu',
      'Birinci konu',
    ]);

    // Rename: Esc gives up, Enter saves; the sidebar's row follows.
    await chatRowMenu(page, first, 'Yeniden adlandır');
    const rename = page.getByTestId('conversation-rename-input');
    await expect(rename).toBeFocused();
    await rename.fill('vazgeçilen ad');
    await rename.press('Escape');
    await expect(chatRow(page, first).getByTestId('conversation-link')).toHaveText('Birinci konu');
    await expect(page).toHaveURL(base + '/chats');
    await chatRowMenu(page, first, 'Yeniden adlandır');
    await rename.fill('Ödeme akışı');
    await rename.press('Enter');
    await expect(chatRow(page, first).getByTestId('conversation-link')).toHaveText('Ödeme akışı');
    await expect(recentChat(page, first).getByTestId('recent-chat-title')).toHaveText(
      'Ödeme akışı',
    );
    await expect
      .poll(async () => (await serverConversation(base, first)).conversation.title)
      .toBe('Ödeme akışı');

    // Archive: out of the table and the sidebar, into the archive chip; and back.
    await chatRowMenu(page, second, 'Arşivle');
    await expect(chatRow(page, second)).toHaveCount(0);
    await expect(recentChat(page, second)).toHaveCount(0);
    await expect(page.getByTestId('chats-total')).toHaveText('2');
    await expect(page.getByTestId('chats-view-count-archived')).toHaveText('1');
    // K-469: the focus does not fall to the document with the row; it goes to the row after it.
    await expect(chatRow(page, first).getByTestId('conversation-link')).toBeFocused();
    expect((await serverConversation(base, second)).conversation.archivedAt).not.toBeNull();
    await page.getByTestId('chats-view-archived').click();
    await expectRows(page, [second], 'the archive');
    await chatRowMenu(page, second, 'Arşivden çıkar');
    await expect(page.getByTestId('chats-no-match')).toContainText('Arşivde sohbet yok');
    expect((await serverConversation(base, second)).conversation.archivedAt).toBeNull();
    await page.getByTestId('chats-view-all').click();
    await expectRows(page, ids, 'restored');
    await expect(page.getByTestId('chats-total')).toHaveText('3');

    // Delete asks first; "Vazgeç" keeps it, the confirmation removes it on the server.
    await chatRowMenu(page, third, 'Sil');
    const confirm = chatRow(page, third).getByTestId('conversation-delete-confirm');
    await expect(confirm).toContainText('Sohbet silinsin mi? Geri alınamaz.');
    await expect(confirm.getByRole('button', { name: 'Vazgeç' })).toBeFocused();
    expect(blocking(await scan(page, 'chats-delete-confirm'))).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expectRows(page, ids, 'nothing deleted');
    await chatRowMenu(page, third, 'Sil');
    await chatRow(page, third).getByTestId('conversation-delete-confirm-action').click();
    await expectRows(page, [first, second], 'one deleted');
    // K-469: the deleted row was the first one; the focus is on the row that took its place.
    await expect(chatRow(page, second).getByTestId('conversation-link')).toBeFocused();
    await expect(recentChat(page, third)).toHaveCount(0);
    expect((await getJson(base + '/api/conversations/' + third)).status).toBe(404);
    await expect(page.getByTestId('chats-count')).toHaveText('2 sohbet');

    // 390 px: the same rows as cards. The page's container decides, so the rows change shape
    // without a reload; the header row is only read out; nothing is wider than the screen.
    expect(await display(page, first)).toBe('table-row');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => display(page, first)).toBe('grid');
    await expectNoSidewaysScroll(page);
    await expect(page.getByRole('table', { name: 'Sohbet listesi' })).toBeVisible();
    await expect(page.getByRole('columnheader')).toHaveCount(6);
    for (const id of [first, second]) {
      const box = (await chatRow(page, id).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      await expect(chatRow(page, id).getByTestId('chat-status')).toBeVisible();
      await expect(chatRow(page, id).getByTestId('conversation-menu')).toBeVisible();
    }
    for (const chip of await page.getByTestId('chats-views').getByRole('button').all()) {
      const box = (await chip.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    expect(blocking(await scan(page, 'chat-table-390'))).toEqual([]);
    // The card's menu does the same things.
    await chatRow(page, first).getByTestId('conversation-menu').click();
    await expect(page.getByRole('menu')).toBeVisible();
    expect(blocking(await scan(page, 'chat-table-390-menu'))).toEqual([]);
    await page.getByRole('menuitem', { name: 'Yeniden adlandır', exact: true }).click();
    await expect(rename).toBeFocused();
    await rename.fill('Telefonda ad');
    await rename.press('Enter');
    await expect(chatRow(page, first).getByTestId('conversation-link')).toHaveText('Telefonda ad');
    await expectNoSidewaysScroll(page);
    await chatRowMenu(page, first, 'Arşivle');
    await expectRows(page, [second], 'archived from a card');
    await page.getByTestId('chats-view-archived').click();
    await expectRows(page, [first], 'the archive in cards');
    await expectNoSidewaysScroll(page);
    await chatRowMenu(page, first, 'Sil');
    await chatRow(page, first).getByTestId('conversation-delete-confirm-action').click();
    await expect(page.getByTestId('chats-no-match')).toBeVisible();
    expect((await getJson(base + '/api/conversations/' + first)).status).toBe(404);
    // A card opens its conversation.
    await page.getByTestId('chats-view-all').click();
    await chatRow(page, second).getByTestId('conversation-link').click();
    await expect(page).toHaveURL(base + '/c/' + second);
    expect(issues.all()).toEqual([]);
  });

  test('K-450 no conversation at all is said differently from no result', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/chats');
    await expect(page.getByTestId('conversation-list-empty')).toContainText('Henüz sohbet yok');
    await expect(page.getByTestId('chats-no-match')).toHaveCount(0);
    await expect(page.getByTestId('chats-count')).toHaveText('0 sohbet');
    await expect(page.getByTestId('chats-total')).toHaveText('0');
    expect(blocking(await scan(page, 'chats-empty'))).toEqual([]);
    await page.getByTestId('chats-view-failed').click();
    await expect(page.getByTestId('chats-no-match')).toContainText(
      'Bu süzgeçle eşleşen sohbet yok',
    );
    await expect(page.getByTestId('conversation-list-empty')).toHaveCount(0);
    await page.getByTestId('chats-view-archived').click();
    await expect(page.getByTestId('chats-no-match')).toContainText('Arşivde sohbet yok');
    expect((await listed(studio.url, '')).total).toBe(0);
  });
});

test.describe('a shared installation with roles', () => {
  const ADMIN = 'sahip@example.test';
  const TESTER = 'ayse@example.test';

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

  /** A conversation of that person with a finished reply. */
  async function conversationOf(base: string, who: string, text: string): Promise<string> {
    const made = await call(base, who, 'POST', '/api/conversations', {
      text,
      clientRequestId: crypto.randomUUID(),
    });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    const id = (made.body as { conversation: { id: string } }).conversation.id;
    await expect
      .poll(
        async () => {
          const detail = (await call(base, who, 'GET', '/api/conversations/' + id)).body as {
            messages: { role: string; status: string }[];
          };
          const last = detail.messages.at(-1);
          return last?.role === 'assistant' ? last.status : 'waiting';
        },
        { timeout: 20_000 },
      )
      .toBe('completed');
    return id;
  }

  async function pageOf(browser: Browser, base: string, who: string, width = 1440) {
    const context = await browser.newContext({
      baseURL: base,
      viewport: width === 1440 ? { width: 1440, height: 900 } : { width: 390, height: 844 },
      locale: 'tr-TR',
      extraHTTPHeaders: { 'x-forwarded-email': who },
    });
    return { context, page: await context.newPage() };
  }

  async function open(page: Page, url: string) {
    await page.goto(url);
    await waitConnected(page);
    await expect(page.getByTestId('chats-loading')).toHaveCount(0);
  }

  test('K-450 the administrator has the Sahip column and the Benim | Herkes switch (Benim first); a Test mühendisi has neither and sees only their own', async ({
    browser,
    studio,
  }) => {
    const base = studio.url;
    const adminFacts = (await call(base, ADMIN, 'GET', '/api/me')).body as DeploymentFacts;
    const testerFacts = (await call(base, TESTER, 'GET', '/api/me')).body as DeploymentFacts;
    expect(adminFacts.identity.user?.role).toBe('admin');
    expect(testerFacts.identity.user?.role).toBe('tester');
    const adminName = adminFacts.identity.user!.name;
    const testerName = testerFacts.identity.user!.name;
    expect(testerName).not.toBe(adminName);

    const mine = await conversationOf(base, ADMIN, 'Yöneticinin sohbeti');
    const theirs = await conversationOf(base, TESTER, 'Test mühendisinin sohbeti');
    const theirsToo = await conversationOf(base, TESTER, 'İkinci deneme');

    // ---- the administrator ----
    const admin = await pageOf(browser, base, ADMIN);
    try {
      const page = admin.page;
      await open(page, '/chats');
      await expect(page.getByRole('table').getByRole('columnheader')).toHaveText([
        'Sohbet',
        'Jira',
        'Platform',
        'Sahip',
        'Son test',
        'Güncelleme',
        'İşlemler',
      ]);
      // "Benim" first: only the administrator's own, in the table and in the sidebar.
      const scope = page.getByRole('radiogroup', { name: 'Kimin sohbetleri' });
      await expect(scope.getByRole('radio', { name: 'Benim' })).toBeChecked();
      await expect(scope.getByRole('radio', { name: 'Herkes' })).not.toBeChecked();
      await expect(page.getByTestId('chats-page')).toHaveAttribute('data-scope', 'mine');
      await expectRows(page, [mine], 'Benim');
      await expect(page.getByTestId('chats-count')).toHaveText('1 sohbet');
      await expect(page.getByTestId('recent-chat')).toHaveCount(1);
      await expect(recentChat(page, mine)).toBeVisible();
      await expect(page.getByTestId('chats-total')).toHaveText('1');
      // Their own row carries their own name, though the server sends no owner for it.
      await expect(chatRow(page, mine).getByTestId('conversation-owner')).toHaveText(adminName);
      await expect(chatRow(page, mine).getByTestId('conversation-menu')).toBeVisible();

      // "Herkes": by the keyboard; everybody's rows with their owners; the address says so.
      await scope.getByRole('radio', { name: 'Benim' }).focus();
      await page.keyboard.press('ArrowRight');
      await expect(scope.getByRole('radio', { name: 'Herkes' })).toBeChecked();
      await expect(page).toHaveURL(base + '/chats?scope=all');
      await expectRows(page, [mine, theirs, theirsToo], 'Herkes');
      await expect(page.getByTestId('chats-count')).toHaveText('3 sohbet');
      await expect(chatRow(page, theirs).getByTestId('conversation-owner')).toHaveText(testerName);
      // Somebody else's conversation is read, not changed: no menu on its row.
      await expect(chatRow(page, theirs).getByTestId('conversation-menu')).toHaveCount(0);
      // The sidebar stays the administrator's own.
      await expect(page.getByTestId('recent-chat')).toHaveCount(1);
      await expect(page.getByTestId('chats-total')).toHaveText('1');
      expect(blocking(await scan(page, 'chats-admin-1440'))).toEqual([]);

      // The search reads the owner's name as well (the server does it).
      await page.getByTestId('chats-search').fill(testerName);
      await expectRows(page, [theirs, theirsToo], 'search by owner');
      await page.reload();
      await waitConnected(page);
      await expect(scope.getByRole('radio', { name: 'Herkes' })).toBeChecked();
      await expect(page.getByTestId('chats-search')).toHaveValue(testerName);
      await expectRows(page, [theirs, theirsToo], 'search by owner after reload');
      await page.getByTestId('chats-search-clear').click();
      await expectRows(page, [mine, theirs, theirsToo], 'search cleared');

      // Opened, the other person's conversation is read-only; "Tüm sohbetler" is its place.
      await chatRow(page, theirs).getByTestId('conversation-link').click();
      await expect(page).toHaveURL(base + '/c/' + theirs);
      await expect(page.getByTestId('nav-chats')).toHaveAttribute('data-active', 'true');
      await expect(page.getByTestId('composer-input')).toHaveCount(0);
      await page.goBack();
      await expect(page).toHaveURL(base + '/chats?scope=all');
      await scope.getByRole('radio', { name: 'Benim' }).click();
      await expect(page).toHaveURL(base + '/chats');
      await expectRows(page, [mine], 'Benim again');
    } finally {
      await admin.context.close();
    }

    // The administrator's cards name the owner too.
    const adminPhone = await pageOf(browser, base, ADMIN, 390);
    try {
      const page = adminPhone.page;
      await open(page, '/chats?scope=all');
      await expectRows(page, [mine, theirs, theirsToo], 'Herkes in cards');
      expect(await display(page, theirs)).toBe('grid');
      await expect(chatRow(page, theirs).getByTestId('conversation-owner')).toHaveText(testerName);
      await expect(chatRow(page, theirs).getByTestId('conversation-owner')).toBeVisible();
      await expect(page.getByRole('radiogroup', { name: 'Kimin sohbetleri' })).toBeVisible();
      await expectNoSidewaysScroll(page);
      // A card's cells have their places, with a menu (one's own) and without one (somebody
      // else's): the title on the first line; on the second the state under the title's left
      // edge and the time at the card's right edge; the labelled lines below.
      await expect(chatRow(page, theirs).getByTestId('conversation-menu')).toHaveCount(0);
      await expect(chatRow(page, mine).getByTestId('conversation-menu')).toBeVisible();
      for (const id of [theirs, mine]) {
        const place = await chatRow(page, id).evaluate((row) => {
          const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
          const style = getComputedStyle(row);
          const title = box('[data-testid="conversation-link"]');
          const status = box('[data-testid="chat-status"]');
          const time = box('time');
          const inner =
            row.getBoundingClientRect().right -
            parseFloat(style.paddingRight) -
            parseFloat(style.borderRightWidth);
          return {
            statusUnderTitle: status.top >= title.bottom - 1,
            statusAtTitleLeft: Math.abs(status.left - title.left) <= 1,
            timeAtRight: Math.abs(time.right - inner) <= 1,
            timeOnStatusLine: time.top < status.bottom && time.bottom > status.top,
            aboveOwner: status.bottom <= box('[data-testid="conversation-owner"]').top + 1,
          };
        });
        expect(place, id === theirs ? 'a card without a menu' : 'a card with a menu').toEqual({
          statusUnderTitle: true,
          statusAtTitleLeft: true,
          timeAtRight: true,
          timeOnStatusLine: true,
          aboveOwner: true,
        });
      }
      // The search box has the whole line: its placeholder is read in full.
      const searchField = await page.getByTestId('chats-search').evaluate((input) => ({
        field: input.parentElement!.getBoundingClientRect().width,
        page: input.closest('[data-testid="chats-page"]')!.clientWidth,
        placeholder: (() => {
          const context = document.createElement('canvas').getContext('2d')!;
          context.font = getComputedStyle(input).font;
          return context.measureText((input as HTMLInputElement).placeholder).width;
        })(),
        room: input.clientWidth,
      }));
      expect(searchField.field).toBeGreaterThanOrEqual(searchField.page - 32 - 1);
      expect(searchField.placeholder).toBeLessThanOrEqual(searchField.room);
      expect(blocking(await scan(page, 'chats-admin-390'))).toEqual([]);
    } finally {
      await adminPhone.context.close();
    }

    // ---- the Test mühendisi ----
    const tester = await pageOf(browser, base, TESTER);
    try {
      const page = tester.page;
      await open(page, '/chats');
      await expect(page.getByRole('table').getByRole('columnheader')).toHaveText([
        'Sohbet',
        'Jira',
        'Platform',
        'Son test',
        'Güncelleme',
        'İşlemler',
      ]);
      await expect(page.getByTestId('chats-scope')).toHaveCount(0);
      await expect(page.getByTestId('conversation-owner')).toHaveCount(0);
      await expectRows(page, [theirs, theirsToo], 'the tester’s own');
      await expect(page.getByTestId('chats-count')).toHaveText('2 sohbet');
      await expect(page.getByTestId('chats-total')).toHaveText('2');
      await expect(chatRow(page, theirs).getByTestId('conversation-menu')).toBeVisible();
      // An address that asks for everybody's gives a tester nothing more.
      await open(page, '/chats?scope=all');
      await expect(page.getByTestId('chats-scope')).toHaveCount(0);
      await expectRows(page, [theirs, theirsToo], 'scope=all for a tester');
      await page.getByTestId('chats-search').fill('Yöneticinin');
      await expect(page.getByTestId('chats-no-match')).toBeVisible();
      expect(blocking(await scan(page, 'chats-tester-1440'))).toEqual([]);
    } finally {
      await tester.context.close();
    }
  });
});
