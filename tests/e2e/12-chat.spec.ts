import {
  assistantMessages,
  chatRow,
  conversationId,
  exchange,
  expectReply,
  isModelCall,
  openChats,
  recentChat,
  send,
  serverConversation,
  serverConversations,
  textOf,
  trackWrites,
  userMessages,
} from './helpers/chat.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * FAZ 2 acceptance (faz2.md §11), the parts a browser can prove against the scripted model
 * runtime (tests/e2e/helpers/test-server.ts). Test names start with the acceptance number.
 * The same scenarios against the real Claude are a separate suite (tests/real).
 */

test('F2-2 new conversation: the reply streams in piece by piece, completes, and the address becomes /c/<id>', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  // No conversation yet (K-450): the sidebar lists none and counts none, the table says so.
  await expect(page.getByTestId('chats-total')).toHaveText('0');
  await expect(page.getByTestId('recent-chat')).toHaveCount(0);
  await openChats(page);
  await expect(page.getByTestId('conversation-list-empty')).toBeVisible();
  await page.getByTestId('new-chat').click();
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  const send_ = page.getByTestId('composer-send');
  await expect(send_).toHaveAttribute('data-reason', 'empty');

  await send(page, '[[slow]] F2-2 uzun yanıt');
  const id = await conversationId(page);
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'conversation');
  await expect(userMessages(page)).toHaveText(['Sen: [[slow]] F2-2 uzun yanıt']);
  // The composer is empty again and still has the focus; the send control became "stop".
  await expect(page.getByTestId('composer-input')).toHaveValue('');
  await expect(page.getByTestId('composer-input')).toBeFocused();
  await expect(page.getByTestId('composer-stop')).toBeVisible();

  // Streaming: the same reply is seen at several, strictly growing lengths before it is done.
  const reply = await expectReply(page, 1, 'streaming');
  const lengths: number[] = [];
  await expect
    .poll(
      async () => {
        const text = await reply.locator('.markdown').innerText();
        if ((await reply.getAttribute('data-status')) !== 'streaming') return lengths.length;
        if (text.length > (lengths.at(-1) ?? 0)) lengths.push(text.length);
        return lengths.length;
      },
      { intervals: [100], timeout: 10_000 },
    )
    .toBeGreaterThanOrEqual(4);
  await expect(reply).toContainText('satır 1');
  await expect(reply).not.toContainText('satır 120');
  // While it streams the sidebar marks the conversation as replying (its row among the last
  // conversations, K-450; the table's row is checked in 65-chats-table).
  const row = recentChat(page, id);
  await expect(row.getByTestId('conversation-replying')).toBeVisible();

  await expectReply(page, 1, 'completed');
  await expect(reply).toContainText('satır 120');
  await expect(page.getByTestId('chat-announcer')).toHaveText('Yanıt tamamlandı.');
  await expect(page.getByTestId('composer-stop')).toHaveCount(0);
  await expect(send_).toBeVisible();
  await expect(row.getByTestId('conversation-replying')).toHaveCount(0);
  await expect(row).toHaveAttribute('data-status', 'active');
  await expect(row).toHaveAttribute('data-active', 'true');
  await expect(row).toHaveAttribute('href', `/c/${id}`);

  // What is on screen is what the server stored: one prompt, one finished reply, model alpha.
  const stored = await serverConversation(studio.url, id);
  expect(stored.messages.map((m) => [m.role, m.status])).toEqual([
    ['user', 'completed'],
    ['assistant', 'completed'],
  ]);
  expect(textOf(stored.messages[1]!)).toBe(
    Array.from({ length: 120 }, (_, i) => `satır ${i + 1}`).join('\n'),
  );
  expect(stored.conversation.activeMessageId).toBeNull();
  expect(stored.messages[1]!.model).toBe('alpha');
  await expect(reply.getByTestId('message-actions')).toContainText('alpha');
  expect(issues.all()).toEqual([]);
});

test('F2-3 context: the second and third message are answered by the same provider session, which has seen exactly the earlier prompts', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  const first = await exchange(page, 'Gizli kod: MAVI-7341', 1);
  await expect(first).toContainText('yanıt: Gizli kod: MAVI-7341');

  const second = await exchange(page, '[[context]] kod neydi?', 2);
  // One prompt seen before this one.
  await expect(second.locator('.markdown')).toHaveText('bildiklerim: Gizli kod: MAVI-7341');

  const third = await exchange(page, '[[context]] bir daha', 3);
  // Two prompts seen, in order, none twice.
  await expect(third.locator('.markdown')).toHaveText(
    'bildiklerim: Gizli kod: MAVI-7341 | [[context]] kod neydi?',
  );
  // The session was continued, not rebuilt from the stored history.
  await expect(page.getByTestId('context-rebuilt')).toHaveCount(0);
  await expect(userMessages(page)).toHaveCount(3);
});

test('F2-4 reload: the conversation is kept and no message goes to the model a second time', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'F2-4 ilk ileti', 1);
  await exchange(page, 'F2-4 ikinci ileti', 2);
  const id = await conversationId(page);
  const ids = () =>
    page
      .getByTestId('message')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-message-id')));
  const before = await ids();
  expect(before).toHaveLength(4);

  const writes = trackWrites(page);
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/c/${id}$`));
  await expect(page.getByTestId('message')).toHaveCount(4);
  expect(await ids()).toEqual(before);
  await expect(userMessages(page)).toHaveText(['Sen: F2-4 ilk ileti', 'Sen: F2-4 ikinci ileti']);
  await expect(assistantMessages(page).nth(1)).toContainText('yanıt: F2-4 ikinci ileti');
  await expect(assistantMessages(page).nth(1)).toHaveAttribute('data-status', 'completed');
  await expect(page.getByTestId('pending-send')).toHaveCount(0);
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');

  // The reload started no model call, and the server still holds the same four messages.
  expect(writes.filter(isModelCall)).toEqual([]);
  let stored = await serverConversation(studio.url, id);
  expect(stored.messages.map((m) => m.id)).toEqual(before);
  expect(stored.conversation.messageCount).toBe(4);

  // The provider session saw each of the two prompts once, and the conversation goes on.
  const third = await exchange(page, '[[context]] F2-4 üçüncü', 3);
  await expect(third.locator('.markdown')).toHaveText(
    'bildiklerim: F2-4 ilk ileti | F2-4 ikinci ileti',
  );
  await expect(page.getByTestId('context-rebuilt')).toHaveCount(0);
  stored = await serverConversation(studio.url, id);
  expect(stored.conversation.messageCount).toBe(6);
});

test('F2-4b reload in the middle of a reply: the stream is picked up again and finishes once', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await send(page, '[[slow]] F2-4b yenileme');
  const id = await conversationId(page);
  const reply = await expectReply(page, 1, 'streaming');
  await expect(reply).toContainText('satır 5');

  const writes = trackWrites(page);
  await page.reload();
  // Still the same single reply, still being written, then complete.
  await expect(assistantMessages(page)).toHaveCount(1);
  await expect(page.getByTestId('composer-stop')).toBeVisible();
  await expectReply(page, 1, 'completed');
  await expect(assistantMessages(page).first()).toContainText('satır 120');
  await expect(userMessages(page)).toHaveCount(1);
  await expect(page.getByTestId('composer-send')).toBeVisible();

  expect(writes.filter(isModelCall)).toEqual([]);
  const stored = await serverConversation(studio.url, id);
  expect(stored.messages.map((m) => [m.role, m.status])).toEqual([
    ['user', 'completed'],
    ['assistant', 'completed'],
  ]);
  expect((await serverConversations(studio.url)).items).toHaveLength(1);
});

test('F2-6 stop: "stopping" is shown until the server confirms, then the reply is stopped and nothing keeps running', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  // The scripted runtime stops at once; hold the request so the waiting state can be seen.
  await page.route('**/api/conversations/*/cancel', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });
  await send(page, '[[slow]] F2-6 durdurulacak');
  const id = await conversationId(page);
  const reply = await expectReply(page, 1, 'streaming');
  await expect(reply).toContainText('satır 3');

  const stop = page.getByTestId('composer-stop');
  await expect(stop).toHaveAttribute('data-state', 'idle');
  await expect(stop).toHaveAccessibleName('Durdur');
  await stop.click();
  await expect(stop).toHaveAttribute('data-state', 'stopping');
  await expect(stop).toHaveAttribute('aria-disabled', 'true');
  await expect(stop).toHaveAccessibleName('İptal ediliyor…');
  // Nothing claims "stopped" before the server said so.
  await expect(reply).toHaveAttribute('data-status', 'streaming');
  await expect(reply.getByTestId('message-ended')).toHaveCount(0);

  await expectReply(page, 1, 'cancelled');
  const ended = reply.getByTestId('message-ended');
  await expect(ended).toHaveAttribute('data-status', 'cancelled');
  await expect(ended).toContainText('Durduruldu');
  await expect(page.getByTestId('chat-announcer')).toHaveText('Yanıt durduruldu.');
  await expect(stop).toHaveCount(0);
  await expect(page.getByTestId('composer-send')).toBeVisible();
  await expect(page.getByTestId('conversation-replying')).toHaveCount(0);

  // The partial text is kept and does not grow any more: the stream really ended.
  await expect(reply).toContainText('satır 1');
  await expect(reply).not.toContainText('satır 120');
  const frozen = await reply.locator('.markdown').innerText();
  await page.waitForTimeout(700);
  expect(await reply.locator('.markdown').innerText()).toBe(frozen);

  // Server side: no active reply, the stored text is the partial one.
  const stored = await serverConversation(studio.url, id);
  expect(stored.conversation.activeMessageId).toBeNull();
  expect(stored.messages.at(-1)!.status).toBe('cancelled');
  expect(textOf(stored.messages.at(-1)!)).not.toContain('satır 120');

  // The conversation is free again: the next message is accepted and answered.
  const next = await exchange(page, 'F2-6 sonraki ileti', 2);
  await expect(next).toContainText('yanıt: F2-6 sonraki ileti');
  expect((await serverConversation(studio.url, id)).conversation.activeMessageId).toBeNull();
});

test('F2-7 retry of a half-written reply replaces it: no duplicate message on screen or on the server', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await send(page, '[[once-fail]] F2-7 yeniden dene');
  const id = await conversationId(page);
  const failed = await expectReply(page, 1, 'failed');
  await expect(failed).toContainText('yarım');
  const ended = failed.getByTestId('message-ended');
  await expect(ended).toHaveAttribute('data-status', 'failed');
  await expect(ended).toContainText('Yanıt tamamlanamadı: Ağ hatası oluştu.');
  await expect(page.getByTestId('chat-announcer')).toHaveText('Yanıt tamamlanamadı.');
  // A failed reply does not block the conversation.
  await expect(page.getByTestId('composer-send')).toBeVisible();

  const writes = trackWrites(page);
  await ended.getByTestId('message-retry').click();
  const reply = await expectReply(page, 1, 'completed');
  await expect(reply).toContainText('yanıt: [[once-fail]] F2-7 yeniden dene');
  await expect(reply).not.toContainText('yarım');
  await expect(page.getByTestId('message-ended')).toHaveCount(0);
  await expect(userMessages(page)).toHaveText(['Sen: [[once-fail]] F2-7 yeniden dene']);
  await expect(assistantMessages(page)).toHaveCount(1);
  expect(writes.filter(isModelCall)).toHaveLength(1);
  expect(writes.filter(isModelCall)[0]).toMatch(/\/retry$/);

  const stored = await serverConversation(studio.url, id);
  expect(stored.conversation.messageCount).toBe(2);
  const current = stored.messages.filter((m) => m.status === 'completed');
  expect(current.map((m) => m.role)).toEqual(['user', 'assistant']);
  expect(stored.messages.filter((m) => m.role === 'user')).toHaveLength(1);

  // Still one of each after a reload.
  await page.reload();
  await expect(userMessages(page)).toHaveCount(1);
  await expect(assistantMessages(page)).toHaveCount(1);
  await expect(assistantMessages(page).first()).toHaveAttribute('data-status', 'completed');
});

test('F2-8 two conversations are isolated: neither sees the other one’s prompts, messages or draft', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'A sırrı: ELMA-11', 1);
  const a = await conversationId(page);

  await page.getByTestId('new-chat').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  await expect(page.getByTestId('message')).toHaveCount(0);
  await exchange(page, 'B sırrı: ARMUT-22', 1);
  const b = await conversationId(page);
  expect(b).not.toBe(a);
  // Two conversations: two rows in the table (K-450), and B is opened again from there.
  await expect(page.getByTestId('recent-chat')).toHaveCount(2);
  await openChats(page);
  await expect(page.getByTestId('conversation-row')).toHaveCount(2);
  await chatRow(page, b).getByTestId('conversation-link').click();
  await expect(page).toHaveURL(new RegExp(`/c/${b}$`));
  await expect(userMessages(page)).toHaveText(['Sen: B sırrı: ARMUT-22']);

  const inB = await exchange(page, '[[context]] ne biliyorsun?', 2);
  await expect(inB.locator('.markdown')).toHaveText('bildiklerim: B sırrı: ARMUT-22');
  await expect(page.getByTestId('message-list')).not.toContainText('ELMA-11');
  // A draft typed in B stays in B.
  await page.getByTestId('composer-input').fill('B taslağı');
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');

  // To A from the sidebar's last conversations.
  await recentChat(page, a).click();
  await expect(page).toHaveURL(new RegExp(`/c/${a}$`));
  await expect(userMessages(page)).toHaveText(['Sen: A sırrı: ELMA-11']);
  await expect(page.getByTestId('message-list')).not.toContainText('ARMUT-22');
  await expect(page.getByTestId('composer-input')).toHaveValue('');
  const inA = await exchange(page, '[[context]] ne biliyorsun?', 2);
  await expect(inA.locator('.markdown')).toHaveText('bildiklerim: A sırrı: ELMA-11');

  // The server keeps them apart as well.
  const storedA = (await serverConversation(studio.url, a)).messages.map(textOf).join('\n');
  const storedB = (await serverConversation(studio.url, b)).messages.map(textOf).join('\n');
  expect(storedA).toContain('ELMA-11');
  expect(storedA).not.toContain('ARMUT-22');
  expect(storedB).toContain('ARMUT-22');
  expect(storedB).not.toContain('ELMA-11');

  // Back in B (through the table this time) its draft is still there.
  await openChats(page);
  await chatRow(page, b).getByTestId('conversation-link').click();
  await expect(page).toHaveURL(new RegExp(`/c/${b}$`));
  await expect(page.getByTestId('composer-input')).toHaveValue('B taslağı');
});

test('F2-8b a reply that streams in one conversation does not leak into the one on screen', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'sakin sohbet', 1);
  const quiet = await conversationId(page);
  await page.getByTestId('new-chat').click();
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  await send(page, '[[slow]] gürültülü sohbet');
  const busy = await conversationId(page);
  await expectReply(page, 1, 'streaming');

  await recentChat(page, quiet).click();
  await expect(userMessages(page)).toHaveText(['Sen: sakin sohbet']);
  // The other conversation is still replying (its row says so), this one is idle and usable.
  const busyRow = recentChat(page, busy);
  await expect(busyRow.getByTestId('conversation-replying')).toBeVisible();
  await expect(page.getByTestId('composer-send')).toBeVisible();
  await expect(page.getByTestId('composer-stop')).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(page.getByTestId('message')).toHaveCount(2);
  await expect(page.getByTestId('message-list')).not.toContainText('satır');
  const reply = await exchange(page, 'sakin sohbette ikinci', 2);
  await expect(reply).toContainText('yanıt: sakin sohbette ikinci');

  // The busy one finished meanwhile and shows its whole reply when opened.
  await expect(busyRow.getByTestId('conversation-replying')).toHaveCount(0, { timeout: 15_000 });
  await busyRow.click();
  await expect(assistantMessages(page)).toHaveCount(1);
  await expect(assistantMessages(page).first()).toContainText('satır 120');
  await expect(page.getByTestId('message-list')).not.toContainText('sakin');
});

test('F2-9 Markdown: heading, lists, table, code block and link are drawn; raw HTML is text and never runs; no style attribute', async ({
  page,
  issues,
}) => {
  // If the reply's <script> ever ran, it would call alert(): record that instead of blocking.
  await page.addInitScript(() => {
    const flags = window as unknown as { __rawHtmlRan: boolean };
    flags.__rawHtmlRan = false;
    window.alert = () => {
      flags.__rawHtmlRan = true;
    };
  });
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });

  await gotoConnected(page, '/');
  const reply = await exchange(page, '[[markdown]] F2-9', 1);
  const markdown = reply.locator('.markdown');

  await expect(markdown.getByRole('heading', { level: 2 })).toHaveText('Test planı');
  await expect(markdown.locator('strong')).toHaveText('özet');
  await expect(markdown.locator('p > code')).toHaveText('satır içi kod');
  await expect(markdown.locator(':scope > ul > li')).toHaveCount(2);
  await expect(markdown.locator(':scope > ul > li').first()).toHaveText('Birinci madde');
  await expect(markdown.locator('ul > li > ol > li')).toHaveText('Alt adım');

  const table = markdown.getByRole('table');
  await expect(table.getByRole('columnheader')).toHaveText(['Adım', 'Beklenen']);
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(table.getByRole('cell')).toHaveText([
    'Giriş',
    'Başarılı',
    'Çıkış',
    'Oturum kapanır',
  ]);
  // A wide table scrolls inside its own focusable region.
  await expect(markdown.getByRole('region', { name: 'Tablo' })).toHaveAttribute('tabindex', '0');

  const code = markdown.locator('pre');
  await expect(code).toHaveCount(1);
  await expect(code).toHaveText("const sonuc: string = 'tamam';\nconsole.log(sonuc);");
  // The fence's language is shown, and the code got syntax colours (classes, not styles).
  await expect(markdown.getByText('ts', { exact: true })).toBeVisible();
  expect(await code.locator('span[class]').count()).toBeGreaterThan(0);

  const link = markdown.getByRole('link', { name: 'Belge' });
  await expect(link).toHaveAttribute('href', 'https://example.com/belge');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');

  // Raw HTML: shown as the text it is, no element made from it, nothing executed.
  await expect(markdown).toContainText('<script>alert(1)</script> ham HTML.');
  await expect(page.locator('main script')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { __rawHtmlRan: boolean }).__rawHtmlRan),
  ).toBe(false);
  expect(dialogs).toEqual([]);
  await expect(reply.locator('[style]')).toHaveCount(0);

  // The same after a reload (rendered from the stored message, not from the stream).
  await page.reload();
  const again = assistantMessages(page).first().locator('.markdown');
  await expect(again.getByRole('heading', { level: 2 })).toHaveText('Test planı');
  await expect(again.getByRole('table')).toBeVisible();
  await expect(again).toContainText('<script>alert(1)</script>');
  await expect(assistantMessages(page).first().locator('[style]')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { __rawHtmlRan: boolean }).__rawHtmlRan),
  ).toBe(false);
  expect(dialogs).toEqual([]);
  expect(issues.all()).toEqual([]);
});

test('K-463 answer tables: at 390 px a two-column table fits with its cells wrapped and a long address broken; a ten-column table scrolls inside its own box, by keyboard too, and the page does not; at 1280 px short cells stay on one line', async ({
  page,
  issues,
}) => {
  const numbers = Array.from({ length: 10 }, (_, index) => index + 1);
  // Anything without a marker is echoed: the reply is this text after "yanıt: ".
  const prompt = [
    'Tablolar',
    '',
    '| Test | Sonuç |',
    '| --- | --- |',
    '| Giriş | Başarılı |',
    '| giris_formu_bos_parola_ile_gonderilemez_ve_uyari_gosterir | https://ornek.example/raporlar/2026/12/cok-uzun-bir-adres-parcasi/ayrinti?sira=1 |',
    '',
    `| ${numbers.map((n) => `Sütun ${n}`).join(' | ')} |`,
    `| ${numbers.map(() => '---').join(' | ')} |`,
    `| ${numbers.map((n) => `değer ${n}`).join(' | ')} |`,
  ].join('\n');

  await page.setViewportSize({ width: 390, height: 844 });
  await gotoConnected(page, '/');
  const reply = await exchange(page, prompt, 1);
  const regions = reply.locator('.markdown').getByRole('region', { name: 'Tablo' });
  await expect(regions).toHaveCount(2);
  const [small, wide] = [regions.nth(0), regions.nth(1)];
  await expect(small.getByRole('columnheader')).toHaveText(['Test', 'Sonuç']);
  await expect(wide.getByRole('columnheader')).toHaveCount(10);

  /** Where a table's box and its last header cell are, and how much the box can scroll. */
  const measure = (region: typeof small) =>
    region.evaluate((box) => {
      const last = box.querySelector('thead th:last-child')!.getBoundingClientRect();
      const rect = box.getBoundingClientRect();
      return {
        window: window.innerWidth,
        boxRight: Math.round(rect.right),
        lastHeaderRight: Math.round(last.right),
        scrolls: box.scrollWidth - box.clientWidth,
        narrowestColumn: Math.min(
          ...[...box.querySelectorAll('thead th')].map((cell) =>
            Math.round(cell.getBoundingClientRect().width),
          ),
        ),
      };
    });

  // Two columns: the whole table is on screen, nothing to scroll, no column crushed.
  const fits = await measure(small);
  expect(fits.lastHeaderRight, JSON.stringify(fits)).toBeLessThanOrEqual(fits.window);
  expect(fits.boxRight).toBeLessThanOrEqual(fits.window);
  expect(fits.scrolls).toBeLessThanOrEqual(1);
  expect(fits.narrowestColumn).toBeGreaterThanOrEqual(96);
  // The long address and the long name are there in full, broken inside their cells.
  await expect(small).toContainText(
    'https://ornek.example/raporlar/2026/12/cok-uzun-bir-adres-parcasi/ayrinti?sira=1',
  );
  await expect(small).toContainText('giris_formu_bos_parola_ile_gonderilemez_ve_uyari_gosterir');

  // Ten columns: wider than its box, which stays inside the page and scrolls by itself.
  const scrolls = await measure(wide);
  expect(scrolls.scrolls, JSON.stringify(scrolls)).toBeGreaterThan(100);
  expect(scrolls.boxRight).toBeLessThanOrEqual(scrolls.window);
  expect(scrolls.narrowestColumn).toBeGreaterThanOrEqual(96);
  expect(
    await page.evaluate(() => {
      const root = document.scrollingElement!;
      return root.scrollWidth - root.clientWidth;
    }),
    'no sideways page scroll',
  ).toBeLessThanOrEqual(0);
  // Reachable by keyboard: the box is a stop, and the arrow keys scroll it.
  await expect(wide).toHaveAttribute('tabindex', '0');
  await wide.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => wide.evaluate((box) => box.scrollLeft)).toBeGreaterThan(0);

  // A wide window: nothing wraps that does not have to. The short row is one line high.
  await page.setViewportSize({ width: 1280, height: 800 });
  const shortRow = small.locator('tbody tr').first();
  await expect(shortRow.getByRole('cell')).toHaveText(['Giriş', 'Başarılı']);
  const lines = await shortRow.evaluate((row) => {
    const cell = row.querySelector('td')!;
    const style = getComputedStyle(cell);
    const text = cell.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return text / parseFloat(style.lineHeight);
  });
  expect(lines).toBeLessThan(1.5);
  const header = await small.evaluate((box) =>
    [...box.querySelectorAll('thead th')].map((cell) => {
      const style = getComputedStyle(cell);
      return (
        (cell.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) /
        parseFloat(style.lineHeight)
      );
    }),
  );
  for (const height of header) expect(height).toBeLessThan(1.5);
  expect(issues.all()).toEqual([]);
});

test('F2-10b a failed reply says why: a refusal offers no retry, a rate limit is named and shown above the composer', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await expect(page.getByTestId('provider-notice')).toHaveCount(0);
  await send(page, '[[fail:refusal]] F2-10b');
  let failed = await expectReply(page, 1, 'failed');
  let ended = failed.getByTestId('message-ended');
  await expect(ended).toContainText('Yanıt tamamlanamadı: Model bu isteği yanıtlamadı.');
  await expect(page.getByTestId('message-retry')).toHaveCount(0);
  // No failure text is dressed up as a reply.
  await expect(failed.locator('.markdown')).toHaveCount(0);

  await send(page, '[[fail:rate_limited]] F2-10b');
  failed = await expectReply(page, 2, 'failed');
  ended = failed.getByTestId('message-ended');
  await expect(ended).toContainText('Yanıt tamamlanamadı: Kullanım sınırına ulaşıldı.');
  await expect(ended).toContainText('Betikli hata: rate_limited');
  // Only the last reply can be asked for again.
  await expect(page.getByTestId('message-retry')).toHaveCount(1);
  await expect(ended.getByTestId('message-retry')).toBeVisible();
  // The provider is now known to be at its limit; that is temporary, so sending stays possible.
  const notice = page.getByTestId('provider-notice');
  await expect(notice).toHaveAttribute('data-state', 'rate_limited');
  await expect(notice).toContainText('Kullanım sınırında');
  await expect(notice).toContainText('Kullanım sınırına ulaşıldı; yeni yanıtlar reddedilebilir.');
  const reply = await exchange(page, 'F2-10b sınırdan sonra', 3);
  await expect(reply).toContainText('yanıt: F2-10b sınırdan sonra');
});

test('F2-10c the provider becomes unreachable during a conversation: the reply says so, sending is blocked, and a recheck on Connections unblocks it', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await send(page, '[[fail:provider_unavailable]] F2-10c');
  const id = await conversationId(page);
  const failed = await expectReply(page, 1, 'failed');
  await expect(failed.getByTestId('message-ended')).toContainText(
    'Yanıt tamamlanamadı: Sağlayıcıya ulaşılamadı.',
  );

  // The provider's state is real again only after a new check: until then nothing is sent.
  const notice = page.getByTestId('provider-notice');
  await expect(notice).toHaveAttribute('data-state', 'disconnected');
  await expect(notice).toContainText('Bağlı değil');
  const sendButton = page.getByTestId('composer-send');
  const input = page.getByTestId('composer-input');
  await input.fill('F2-10c gönderilemeyen ileti');
  await expect(sendButton).toHaveAttribute('aria-disabled', 'true');
  await expect(sendButton).toHaveAttribute('data-reason', 'provider');
  const writes = trackWrites(page);
  await input.press('Enter');
  const blocked = page.getByTestId('composer-notice');
  await expect(blocked).toHaveAttribute('data-kind', 'blocked');
  await expect(blocked).toHaveAttribute('data-reason', 'provider');
  await expect(blocked).toContainText(
    'Gönderilmedi: model sağlayıcısı kullanılamıyor (Bağlı değil). Metnin taslak olarak saklanıyor.',
  );
  await expect(input).toHaveValue('F2-10c gönderilemeyen ileti');
  // Nothing was sent and nothing waits to be sent: no model call left the page.
  await expect(failed.getByTestId('message-retry')).toBeVisible();
  await expect(page.getByTestId('pending-send')).toHaveCount(0);
  expect(writes.filter(isModelCall)).toEqual([]);
  expect((await serverConversation(studio.url, id)).conversation.messageCount).toBe(2);

  // The way out is the one the notice names.
  await blocked.getByRole('link', { name: 'Bağlantıları aç' }).click();
  await expect(page).toHaveURL(/\/connections$/);
  const card = page.getByTestId('provider-claude-local');
  await expect(card).toHaveAttribute('data-state', 'disconnected');
  await card.getByTestId('provider-claude-local-check').click();
  await expect(card).toHaveAttribute('data-state', 'connected');

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/c/${id}$`));
  await expect(page.getByTestId('provider-notice')).toHaveCount(0);
  await expect(input).toHaveValue('F2-10c gönderilemeyen ileti');
  await expect(sendButton).not.toHaveAttribute('aria-disabled', 'true');
  await input.press('Enter');
  const reply = await expectReply(page, 2);
  await expect(reply).toContainText('yanıt: F2-10c gönderilemeyen ileti');
});
