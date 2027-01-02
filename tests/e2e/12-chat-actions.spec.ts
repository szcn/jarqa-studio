import type { Page } from '@playwright/test';
import { blocking, scan } from './helpers/axe.ts';
import {
  assistantMessages,
  chatRow as row,
  chatRowMenu as rowMenu,
  conversationId,
  exchange,
  expectReply,
  openChats,
  recentChat,
  send,
  serverConversation,
  serverConversations,
  textOf,
  userMessages,
} from './helpers/chat.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * What a reader does with a conversation besides sending: edit, copy, scroll, the keyboard,
 * the conversation table and the sidebar's last conversations (K-450), a phone-sized window. Scripted model runtime, like 12-chat.spec.ts.
 */

/** Waits until no message's actions are in the middle of their opacity transition. */
async function fadesDone(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page
        .getByTestId('message-actions')
        .evaluateAll((nodes) =>
          nodes.every((node) => ['0', '1'].includes(getComputedStyle(node).opacity)),
        ),
    )
    .toBe(true);
}

const scrollState = (page: Page) =>
  page.getByTestId('message-scroller').evaluate((el) => ({
    top: el.scrollTop,
    fromBottom: el.scrollHeight - el.clientHeight - el.scrollTop,
    height: el.scrollHeight,
  }));

test('edit and resend: the edited message replaces itself and everything after it, for the model too', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'ilk soru', 1);
  await exchange(page, 'ikinci soru', 2);
  const id = await conversationId(page);

  const first = userMessages(page).first();
  await first.hover();
  await first.getByTestId('message-edit').click();
  const editor = first.getByTestId('message-editor-input');
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('ilk soru');
  await expect(first).toContainText('Bu iletiden sonraki yanıtlar yenisiyle değiştirilir.');

  // Esc leaves everything as it was and gives the focus back to the edit control.
  await editor.fill('vazgeçilecek metin');
  await editor.press('Escape');
  await expect(page.getByTestId('message-editor')).toHaveCount(0);
  await expect(first.getByTestId('message-edit')).toBeFocused();
  await expect(userMessages(page)).toHaveText(['Sen: ilk soru', 'Sen: ikinci soru']);

  await first.getByTestId('message-edit').click();
  await first.getByTestId('message-editor-input').fill('düzeltilmiş soru');
  await first.getByTestId('message-editor-send').click();
  const reply = await expectReply(page, 1);
  await expect(reply).toContainText('yanıt: düzeltilmiş soru');
  await expect(userMessages(page)).toHaveText(['Sen: düzeltilmiş soru']);
  await expect(page.getByTestId('message')).toHaveCount(2);
  await expect(page.getByTestId('message-list')).not.toContainText('ikinci soru');

  // The model's context was rewound with it: it knows the edited prompt, not the replaced ones.
  const context = await exchange(page, '[[context]] ne biliyorsun?', 2);
  await expect(context.locator('.markdown')).toHaveText('bildiklerim: düzeltilmiş soru');

  const stored = await serverConversation(studio.url, id);
  expect(stored.conversation.messageCount).toBe(4);
  expect(stored.messages.filter((m) => m.role === 'user').map(textOf)).toEqual([
    'düzeltilmiş soru',
    '[[context]] ne biliyorsun?',
  ]);
  await page.reload();
  await expect(userMessages(page)).toHaveText([
    'Sen: düzeltilmiş soru',
    'Sen: [[context]] ne biliyorsun?',
  ]);
});

test('copy: a reply is copied as its Markdown source, a prompt as typed, and the copy is announced', async ({
  page,
  context,
  studio,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: studio.url });
  await gotoConnected(page, '/');
  const reply = await exchange(page, '[[markdown]] kopyalanacak', 1);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

  await reply.hover();
  await expect(reply.getByTestId('message-actions')).toHaveCSS('opacity', '1');
  await reply.getByTestId('message-copy').click();
  await expect(reply.getByRole('status')).toHaveText('Kopyalandı');
  const copied = await clipboard();
  expect(copied.startsWith('# Test planı\n\nKısa bir **özet** ve `satır içi kod`.')).toBe(true);
  expect(copied).toContain('| Adım | Beklenen |');
  expect(copied).toContain('<script>alert(1)</script>');
  // The announcement goes away again.
  await expect(reply.getByRole('status')).toHaveText('', { timeout: 5000 });

  const prompt = userMessages(page).first();
  await prompt.hover();
  await prompt.getByTestId('message-copy').click();
  await expect(prompt.getByRole('status')).toHaveText('Kopyalandı');
  expect(await clipboard()).toBe('[[markdown]] kopyalanacak');

  // A code block has its own copy control, for the code alone.
  await reply.locator('pre').hover();
  await reply.getByRole('button', { name: 'Kopyala' }).first().click();
  expect(await clipboard()).toBe("const sonuc: string = 'tamam';\nconsole.log(sonuc);");
});

test.describe('scroll lock', () => {
  test.use({ viewport: { width: 1280, height: 620 } });

  test('scroll lock: scrolling up during a stream holds the place and offers "back to the latest"; the pill and End return and follow again', async ({
    page,
  }) => {
    await gotoConnected(page, '/');
    // Enough text to scroll: a 40-line prompt, then a reply that keeps growing.
    await exchange(page, Array.from({ length: 40 }, (_, i) => `uzun satır ${i + 1}`).join('\n'), 1);
    const scroller = page.getByTestId('message-scroller');
    await expect(scroller).toHaveAttribute('data-pinned', 'true');
    expect((await scrollState(page)).fromBottom).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('jump-to-latest')).toHaveCount(0);

    await send(page, '[[slow]] kaydırma');
    const reply = await expectReply(page, 2, 'streaming');
    await expect(reply).toContainText('satır 2');
    // While pinned the view follows the growing reply.
    expect((await scrollState(page)).fromBottom).toBeLessThanOrEqual(2);

    await scroller.hover();
    await page.mouse.wheel(0, -500);
    await expect(scroller).toHaveAttribute('data-pinned', 'false');
    const pill = page.getByTestId('jump-to-latest');
    await expect(pill).toBeVisible();
    await expect(pill).toHaveText('En son mesaja dön');
    const held = await scrollState(page);
    // The reply keeps growing below; the reader's place does not move.
    await expect.poll(async () => (await scrollState(page)).height).toBeGreaterThan(held.height);
    expect((await scrollState(page)).top).toBe(held.top);
    await expect(reply).toHaveAttribute('data-status', 'streaming');

    await pill.click();
    await expect(scroller).toHaveAttribute('data-pinned', 'true');
    await expect(pill).toHaveCount(0);
    expect((await scrollState(page)).fromBottom).toBeLessThanOrEqual(2);
    // ...and it follows again until the reply is complete.
    await expectReply(page, 2, 'completed');
    await expect(reply).toContainText('satır 120');
    await expect.poll(async () => (await scrollState(page)).fromBottom).toBeLessThanOrEqual(2);

    // End does the same from the keyboard (the composer is empty, so End is not a caret key).
    await scroller.hover();
    await page.mouse.wheel(0, -600);
    await expect(pill).toBeVisible();
    await page.getByTestId('composer-input').focus();
    await page.keyboard.press('End');
    await expect(pill).toHaveCount(0);
    await expect(scroller).toHaveAttribute('data-pinned', 'true');
    expect((await scrollState(page)).fromBottom).toBeLessThanOrEqual(2);

    // The reader's own message always brings the view down, even when scrolled away.
    await scroller.hover();
    await page.mouse.wheel(0, -600);
    await expect(pill).toBeVisible();
    await exchange(page, 'aşağı getir', 3);
    await expect(pill).toHaveCount(0);
    await expect.poll(async () => (await scrollState(page)).fromBottom).toBeLessThanOrEqual(2);
  });
});

test('keyboard: Enter sends, Shift+Enter breaks the line, Esc stops a reply, and focus never leaves the composer', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  await expect(input).toBeFocused();

  await page.keyboard.type('satır bir');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('satır iki');
  await expect(input).toHaveValue('satır bir\nsatır iki');
  await expect(page.getByTestId('message')).toHaveCount(0);
  await page.keyboard.press('Enter');
  const id = await conversationId(page);
  await expectReply(page, 1);
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  expect(textOf((await serverConversation(studio.url, id)).messages[0]!)).toBe(
    'satır bir\nsatır iki',
  );
  // The line break is kept on screen.
  // (K-451: the bubble also carries its "Sen" kicker; the text is its own element.)
  expect(await userMessages(page).first().getByTestId('message-text').innerText()).toBe(
    'satır bir\nsatır iki',
  );

  // Enter on an empty composer sends nothing.
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('message')).toHaveCount(2);
  await expect(page.getByTestId('pending-send')).toHaveCount(0);

  // A reply that never ends by itself: Esc in the composer stops it.
  await page.keyboard.type('[[hang]] bekle');
  await page.keyboard.press('Enter');
  const hanging = await expectReply(page, 2, 'streaming');
  await expect(hanging).toContainText('bekliyor…');
  await expect(page.getByTestId('composer-stop')).toBeVisible();
  // Text typed while the reply runs is not thrown away by that Esc.
  await page.keyboard.type('sıradaki');
  // Enter during a reply does not send; it says why.
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('composer-notice')).toHaveAttribute('data-reason', 'busy');
  await expect(page.getByTestId('composer-notice')).toContainText('Bu sohbette yanıt sürüyor.');
  await expect(userMessages(page)).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expectReply(page, 2, 'cancelled');
  await expect(input).toHaveValue('sıradaki');
  await expect(input).toBeFocused();
  expect((await serverConversation(studio.url, id)).conversation.activeMessageId).toBeNull();

  // With no reply running Esc clears the text (and offers undo), as before.
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('');
  await expect(page.getByTestId('composer-notice')).toHaveAttribute('data-kind', 'cleared');
  // The stopped reply can be asked for again with the keyboard alone.
  await page.keyboard.press('Shift+Tab');
  await expect
    .poll(async () => {
      for (let i = 0; i < 12; i += 1) {
        if (
          await page.evaluate(
            () => document.activeElement?.getAttribute('data-testid') === 'message-retry',
          )
        ) {
          return true;
        }
        await page.keyboard.press('Shift+Tab');
      }
      return false;
    })
    .toBe(true);
});

test('conversation table: a conversation is renamed, archived, restored and deleted; each change is the server’s and the sidebar follows', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Birinci sohbet konusu', 1);
  const first = await conversationId(page);
  await page.getByTestId('new-chat').click();
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  await exchange(page, 'İkinci sohbet konusu', 1);
  const second = await conversationId(page);

  // Newest first; the title comes from the first message; the open one is marked. In the
  // sidebar's last conversations (K-450) ...
  const recentTitles = page.getByTestId('recent-chat-title');
  await expect(page.getByTestId('recent-chat')).toHaveCount(2);
  await expect(recentTitles).toHaveText(['İkinci sohbet konusu', 'Birinci sohbet konusu']);
  await expect(recentChat(page, second)).toHaveAttribute('aria-current', 'page');
  await expect(recentChat(page, first)).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('chats-total')).toHaveText('2');
  // ... and in the table, where a row's menu is.
  await openChats(page);
  await expect(page.getByTestId('conversation-row')).toHaveCount(2);
  await expect(page.getByTestId('conversation-link')).toHaveText([
    'İkinci sohbet konusu',
    'Birinci sohbet konusu',
  ]);

  // Rename: Esc cancels, Enter saves.
  await rowMenu(page, first, 'Yeniden adlandır');
  const rename = page.getByTestId('conversation-rename-input');
  await expect(rename).toBeFocused();
  await expect(rename).toHaveValue('Birinci sohbet konusu');
  await rename.fill('vazgeçilen ad');
  await rename.press('Escape');
  await expect(rename).toHaveCount(0);
  await expect(row(page, first).getByTestId('conversation-link')).toHaveText(
    'Birinci sohbet konusu',
  );
  await rowMenu(page, first, 'Yeniden adlandır');
  await rename.fill('Ödeme akışı testleri');
  await rename.press('Enter');
  await expect(row(page, first).getByTestId('conversation-link')).toHaveText(
    'Ödeme akışı testleri',
  );
  // The sidebar's row has the new title without a reload.
  await expect(recentChat(page, first).getByTestId('recent-chat-title')).toHaveText(
    'Ödeme akışı testleri',
  );
  await expect
    .poll(async () => (await serverConversation(studio.url, first)).conversation.title)
    .toBe('Ödeme akışı testleri');
  expect((await serverConversation(studio.url, first)).conversation.titleSource).toBe('user');

  // Archive: leaves the list, shows up under the archive, comes back.
  await rowMenu(page, first, 'Arşivle');
  await expect(row(page, first)).toHaveCount(0);
  await expect(page.getByTestId('conversation-row')).toHaveCount(1);
  expect((await serverConversation(studio.url, first)).conversation.archivedAt).not.toBeNull();
  // Archived is not one of the last conversations, and not counted among them.
  await expect(recentChat(page, first)).toHaveCount(0);
  await expect(page.getByTestId('chats-total')).toHaveText('1');
  await page.getByTestId('chats-view-archived').click();
  await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', 'archived');
  await expect(page).toHaveURL(/\/chats\?archived=1$/);
  await expect(page.getByTestId('conversation-link')).toHaveText(['Ödeme akışı testleri']);
  // An archived conversation can still be read; its place in the sidebar is "Tüm sohbetler".
  await row(page, first).getByTestId('conversation-link').click();
  await expect(userMessages(page)).toHaveText(['Sen: Birinci sohbet konusu']);
  await expect(page.getByTestId('nav-chats')).toHaveAttribute('data-active', 'true');
  await page.goBack();
  await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', 'archived');
  await rowMenu(page, first, 'Arşivden çıkar');
  await expect(page.getByTestId('chats-no-match')).toContainText('Arşivde sohbet yok');
  await page.getByTestId('chats-view-all').click();
  await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', 'all');
  await expect(page.getByTestId('conversation-row')).toHaveCount(2);
  await expect(page.getByTestId('recent-chat')).toHaveCount(2);
  expect((await serverConversation(studio.url, first)).conversation.archivedAt).toBeNull();

  // Delete asks first; cancelling keeps it.
  await rowMenu(page, first, 'Sil');
  const confirm = row(page, first).getByTestId('conversation-delete-confirm');
  await expect(confirm).toContainText('Sohbet silinsin mi? Geri alınamaz.');
  await expect(confirm.getByRole('button', { name: 'Vazgeç' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(page.getByTestId('conversation-row')).toHaveCount(2);

  // Deleting: the row is gone from the table and from the sidebar; the table stays on screen
  // (K-450: the conversation being deleted is never the open one any more, so there is no
  // conversation screen to leave).
  await rowMenu(page, first, 'Sil');
  await row(page, first).getByTestId('conversation-delete-confirm-action').click();
  await expect(row(page, first)).toHaveCount(0);
  await expect(page.getByTestId('conversation-row')).toHaveCount(1);
  await expect(recentChat(page, first)).toHaveCount(0);
  await expect(page.getByTestId('chats-total')).toHaveText('1');
  await expect(page).toHaveURL(studio.url + '/chats');
  expect((await getJson(`${studio.url}/api/conversations/${first}`)).status).toBe(404);
  expect((await serverConversations(studio.url)).items.map((c) => c.id)).toEqual([second]);

  // Its address now says so, and offers a way on; the other conversation is untouched.
  await page.goto(`/c/${first}`);
  await expect(page.getByTestId('chat-unavailable')).toContainText('Sohbet bulunamadı');
  await page.getByTestId('chat-not-found-new').click();
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  await page.reload();
  await expect(page.getByTestId('recent-chat-title')).toHaveText(['İkinci sohbet konusu']);
  await openChats(page);
  await expect(page.getByTestId('conversation-link')).toHaveText(['İkinci sohbet konusu']);
});

test('agent activity panel: lists what really happened in the open conversation (replies, their state, model and token counts), nothing else', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await page.getByTestId('workspace-toggle').click();
  await expect(page.getByTestId('workspace-empty')).toBeVisible();
  await page.getByTestId('workspace-open-activity').click();
  const panel = page.locator('[role="tabpanel"]:not([inert])');
  // No conversation, so nothing to list: said in words, with no sample rows.
  await expect(panel).toContainText('Açık bir sohbet yok');
  await expect(page.getByTestId('agent-activity')).toHaveCount(0);

  await exchange(page, 'etkinlik', 1);
  const entries = page.getByTestId('agent-activity').locator('li');
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText('Yanıt');
  await expect(entries.first()).toContainText('tamamlandı');
  await expect(entries.first()).toContainText('Model: alpha');
  // The scripted runtime reports the lengths of prompt and reply as usage: 8 and 15.
  await expect(entries.first()).toContainText('8 girdi · 15 çıktı belirteci');

  await send(page, '[[hang]] etkinlik');
  await expectReply(page, 2, 'streaming');
  await expect(entries).toHaveCount(2);
  await expect(entries.filter({ hasText: 'sürüyor' })).toHaveCount(1);
  await expect(entries.filter({ hasText: 'tamamlandı' })).toHaveCount(1);
  await page.getByTestId('composer-stop').click();
  await expectReply(page, 2, 'cancelled');
  await expect(entries.filter({ hasText: 'sürüyor' })).toHaveCount(0);
  const stopped = entries.filter({ hasText: 'durduruldu' });
  await expect(stopped).toHaveCount(1);
  // A stopped reply has no usage to report, and none is made up.
  await expect(stopped).not.toContainText('belirteci');

  // The panel follows the conversation on screen: a new one starts empty again.
  await page.getByTestId('new-chat').click();
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  await expect(page.getByTestId('agent-activity')).toHaveCount(0);
  // The layout is the conversation's own (FAZ 5): the new one has no panel open at all.
  await expect(panel.filter({ hasText: 'Model: alpha' })).toHaveCount(0);
  await expect(page.getByText('Model: alpha')).toHaveCount(0);
});

test('a11y (axe) conversation: Markdown reply, failed reply, edit field, streaming reply, blocked send and the list menu', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, '[[markdown]] erişilebilirlik', 1);
  const id = await conversationId(page);
  /**
   * Message actions fade in under the pointer and out behind it. Every scan is taken with the
   * first reply's actions fully shown (copy, retry, model name) and no fade under way.
   */
  const showActions = async () => {
    const reply = assistantMessages(page).first();
    await reply.hover();
    await expect(reply.getByTestId('message-actions')).toHaveCSS('opacity', '1');
    await fadesDone(page);
  };
  await send(page, '[[fail:timeout]] erişilebilirlik');
  await expectReply(page, 2, 'failed');
  await showActions();
  expect(blocking(await scan(page, 'chat-markdown-and-failed'))).toEqual([]);

  const prompt = userMessages(page).first();
  await prompt.hover();
  await prompt.getByTestId('message-edit').click();
  await expect(prompt.getByTestId('message-editor-input')).toBeFocused();
  await fadesDone(page);
  expect(blocking(await scan(page, 'chat-editing'))).toEqual([]);
  await page.keyboard.press('Escape');

  await send(page, '[[hang]] erişilebilirlik');
  await expectReply(page, 3, 'streaming');
  await expect(page.getByTestId('composer-stop')).toBeVisible();
  await showActions();
  expect(blocking(await scan(page, 'chat-streaming'))).toEqual([]);
  await page.getByTestId('composer-stop').click();
  await expectReply(page, 3, 'cancelled');
  await showActions();
  expect(blocking(await scan(page, 'chat-cancelled'))).toEqual([]);

  // A failure that takes the provider away: notice above the composer, send refused.
  await send(page, '[[fail:network]] erişilebilirlik');
  await expectReply(page, 4, 'failed');
  await expect(page.getByTestId('provider-notice')).toHaveAttribute('data-state', 'disconnected');
  await page.getByTestId('composer-input').fill('gönderilemez');
  await page.getByTestId('composer-input').press('Enter');
  await expect(page.getByTestId('composer-notice')).toHaveAttribute('data-kind', 'blocked');
  await showActions();
  expect(blocking(await scan(page, 'chat-provider-blocked'))).toEqual([]);

  // The row menu and the delete confirmation are the table's (K-450). The sidebar with its
  // last conversation is on the page in every scan above and below.
  await expect(recentChat(page, id)).toBeVisible();
  await openChats(page);
  expect(blocking(await scan(page, 'chats-table'))).toEqual([]);
  await row(page, id).hover();
  await row(page, id).getByTestId('conversation-menu').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.waitForTimeout(300);
  expect(blocking(await scan(page, 'chat-row-menu'))).toEqual([]);
  await page.getByRole('menuitem', { name: 'Sil', exact: true }).click();
  await expect(row(page, id).getByTestId('conversation-delete-confirm')).toBeVisible();
  expect(blocking(await scan(page, 'chat-delete-confirm'))).toEqual([]);
});

test.describe('mobile 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('390x844: a conversation fits the phone: no sideways scroll, wide content scrolls in itself, the drawer lists and opens conversations', async ({
    page,
    issues,
  }) => {
    const noOverflow = async (label: string) => {
      const size = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(size.scroll, `${label}: no horizontal page scroll`).toBeLessThanOrEqual(size.client);
    };
    const inViewport = async (testId: string) => {
      const box = (await page.getByTestId(testId).boundingBox())!;
      expect(box.x, `${testId} left`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${testId} right`).toBeLessThanOrEqual(390.5);
      expect(box.y + box.height, `${testId} bottom`).toBeLessThanOrEqual(844.5);
    };

    await gotoConnected(page, '/');
    await page.getByTestId('composer-input').fill('[[markdown]] telefonda');
    await page.getByTestId('composer-send').tap();
    const first = await conversationId(page);
    const reply = await expectReply(page, 1);
    await noOverflow('markdown reply');
    await inViewport('composer-input');
    await inViewport('composer-send');
    // Table and code are wider than the phone: they scroll inside their own box.
    for (const selector of ['[role="region"]', 'pre']) {
      const box = (await reply.locator(selector).first().boundingBox())!;
      expect(box.x + box.width, `${selector} stays inside the column`).toBeLessThanOrEqual(390);
    }
    // No hover on a touch screen: the message actions are simply there, at touch size.
    await expect(reply.getByTestId('message-actions')).toHaveCSS('opacity', '1');
    const copy = (await reply.getByTestId('message-copy').boundingBox())!;
    expect(Math.min(copy.width, copy.height)).toBeGreaterThanOrEqual(40);

    // A long unbroken token wraps instead of widening the page.
    await page.getByTestId('composer-input').fill(`uzun-${'x'.repeat(180)}`);
    await page.getByTestId('composer-send').tap();
    await expectReply(page, 2);
    await noOverflow('long token');

    // Stop is reachable while a reply is written.
    await page.getByTestId('composer-input').fill('[[hang]] telefonda');
    await page.getByTestId('composer-send').tap();
    await expectReply(page, 3, 'streaming');
    await inViewport('composer-stop');
    await page.getByTestId('composer-stop').tap();
    await expectReply(page, 3, 'cancelled');
    await noOverflow('cancelled reply');

    // The drawer holds the conversations: start a new one, come back to the first.
    await page.getByTestId('mobile-menu-button').tap();
    const drawer = page.getByRole('dialog', { name: 'Gezinme menüsü' });
    await expect(drawer.getByTestId('recent-chat')).toHaveCount(1);
    await drawer.getByTestId('new-chat').tap();
    await expect(drawer).toHaveCount(0);
    await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
    await page.getByTestId('composer-input').fill('telefonda ikinci sohbet');
    await page.getByTestId('composer-send').tap();
    await expectReply(page, 1);
    await page.getByTestId('mobile-menu-button').tap();
    await expect(drawer.getByTestId('recent-chat')).toHaveCount(2);
    await recentChat(drawer, first).tap();
    await expect(drawer).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/c/${first}$`));
    await expect(assistantMessages(page)).toHaveCount(3);
    await noOverflow('reopened conversation');

    // The drawer as a whole is scanned with its last conversations in it.
    await page.getByTestId('mobile-menu-button').tap();
    await expect(drawer.getByTestId('recent-chat')).toHaveCount(2);
    await fadesDone(page);
    expect(blocking(await scan(page, 'mobile-chat-drawer'))).toEqual([]);
    // Rename (K-450): from the drawer to the table, which is cards at this width; the field
    // keeps the focus when the menu closes.
    await drawer.getByTestId('nav-chats').tap();
    await expect(drawer).toHaveCount(0);
    await expect(page.getByTestId('conversation-row')).toHaveCount(2);
    await noOverflow('conversation cards');
    await row(page, first).getByTestId('conversation-menu').tap();
    await page.getByRole('menuitem', { name: 'Yeniden adlandır', exact: true }).tap();
    const rename = page.getByTestId('conversation-rename-input');
    await expect(rename).toBeFocused();
    await page.waitForTimeout(600);
    await expect(rename).toBeFocused();
    await rename.fill('Telefon sohbeti');
    await rename.press('Enter');
    await expect(row(page, first).getByTestId('conversation-link')).toHaveText('Telefon sohbeti');
    await noOverflow('renamed card');
    expect(blocking(await scan(page, 'mobile-chats-cards'))).toEqual([]);
    // Back in the conversation from its card; the drawer shows the new title.
    await row(page, first).getByTestId('conversation-link').tap();
    await expect(page).toHaveURL(new RegExp(`/c/${first}$`));
    await expect(assistantMessages(page)).toHaveCount(3);
    await page.getByTestId('mobile-menu-button').tap();
    await expect(recentChat(drawer, first).getByTestId('recent-chat-title')).toHaveText(
      'Telefon sohbeti',
    );
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await fadesDone(page);
    expect(blocking(await scan(page, 'mobile-chat'))).toEqual([]);
    expect(issues.all()).toEqual([]);
  });
});
