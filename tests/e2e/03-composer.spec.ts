import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

const DRAFT_PATH = '/api/drafts/new-conversation';
type DraftBody = { id: string; text: string; updatedAt: string | null };

/**
 * Each quick-start template carries one angle-bracket placeholder token (i18n/tr.ts). The token,
 * brackets included, is selected after insertion so that typing replaces it.
 */
const QUICK_ACTIONS = [
  // K-452: the first three are the described cards ("Skill ile başla"); the five that were here
  // before are the quieter row under them. All eight write their template the same way.
  { id: 'jira', label: 'Jira kaydından test', placeholder: '<JIRA-KAYDI>' },
  { id: 'scenario', label: 'Senaryoyu koştur', placeholder: '<senaryonun adımlarını yaz>' },
  { id: 'knowledge', label: 'Bilgi bankasında ara', placeholder: '<aranacak konuyu yaz>' },
  { id: 'app', label: 'Uygulamayı test et', placeholder: '<uygulama adresi>' },
  { id: 'api', label: "API'yi test et", placeholder: '<API adresi>' },
  { id: 'skill', label: 'Skill oluştur', placeholder: "<skill'in ne yapacağını yaz>" },
  { id: 'agent', label: 'Ajan oluştur', placeholder: '<uzmanlık alanını yaz>' },
  { id: 'run-skill', label: "Mevcut skill'i çalıştır", placeholder: '<skill adı>' },
] as const;

/**
 * FAZ 1 had no model at all; since FAZ 2 "no model" is a provider the server reports as
 * unusable (here: Claude Code installed, nobody signed in). The promise is the same: the
 * composer takes the text, never invents a reply, and says why nothing was sent.
 */
test.describe('no usable model', () => {
  test.use({ studioEnv: { STUDIO_TEST_PROVIDER_STATE: 'authentication_required' } });

  test('8 composer accepts text; Enter never produces an AI reply; send explains why no model can be used', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/');
    const input = page.getByTestId('composer-input');
    const send = page.getByTestId('composer-send');
    const notice = page.getByTestId('composer-notice');
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET')
        writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });

    await expect(input).toHaveValue('');
    await expect(send).toHaveAttribute('aria-disabled', 'true');
    await expect(send).toHaveAttribute('data-reason', 'provider');
    await expect(page.getByTestId('provider-notice')).toHaveAttribute(
      'data-state',
      'authentication_required',
    );
    await expect(page.getByTestId('provider-notice')).toContainText('Kimlik doğrulama gerekli');
    // No model can be picked either, and the picker says so instead of listing invented ones.
    await expect(page.getByTestId('model-picker')).toBeDisabled();

    // Enter on an empty composer does nothing at all.
    await input.click();
    await page.keyboard.press('Enter');
    await expect(notice).toHaveAttribute('data-kind', 'none');

    // Multi-line input with Shift+Enter.
    await page.keyboard.type('E2E-8 giriş akışını test et');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('ikinci satır: ödeme adımı ğüşiöç');
    const text = 'E2E-8 giriş akışını test et\nikinci satır: ödeme adımı ğüşiöç';
    await expect(input).toHaveValue(text);
    await expect(notice).toHaveAttribute('data-kind', 'none');

    // Enter = send attempt: text stays, the notice explains, nothing is "sent".
    await page.keyboard.press('Enter');
    await expect(input).toHaveValue(text);
    await expect(notice).toHaveAttribute('data-kind', 'blocked');
    await expect(notice).toHaveAttribute('data-reason', 'provider');
    await expect(notice).toContainText(
      'Gönderilmedi: model sağlayıcısı kullanılamıyor (Kimlik doğrulama gerekli). Metnin taslak olarak saklanıyor.',
    );
    await expect(notice.getByRole('link', { name: 'Bağlantıları aç' })).toHaveAttribute(
      'href',
      '/connections',
    );

    // Typing clears the notice; clicking the (aria-disabled) send control shows it again.
    await page.keyboard.type('!');
    await expect(notice).toHaveAttribute('data-kind', 'none');
    // `force`: Playwright treats aria-disabled as non-actionable, a real pointer does not.
    await send.click({ force: true });
    await expect(notice).toHaveAttribute('data-kind', 'blocked');
    await expect(input).toHaveValue(text + '!');

    // No transcript, no reply: the typed text exists nowhere outside the textarea, and there is
    // no message, pending message or log region of any kind.
    await page.waitForTimeout(1500);
    const outside = await page.evaluate(() => {
      const clone = document.body.cloneNode(true) as HTMLElement;
      for (const area of clone.querySelectorAll('textarea')) area.remove();
      return clone.textContent ?? '';
    });
    expect(outside).not.toContain('E2E-8');
    await expect(
      page.locator(
        '[role="log"], [role="feed"], [role="article"], article, [data-testid="message"], [data-testid="message-list"], [data-testid="pending-send"], [data-testid*="transcript"]',
      ),
    ).toHaveCount(0);
    await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
    await expect(page).toHaveURL(studio.url + '/');
    // The only writes the page ever made are draft saves; no conversation was created.
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter((w) => w !== `PUT ${DRAFT_PATH}`)).toEqual([]);
    expect(
      (await getJson<{ items: unknown[] }>(`${studio.url}/api/conversations`)).body.items,
    ).toEqual([]);
  });
});

test('8b composer clear (button and Esc) can be undone', async ({ page }) => {
  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  await expect(page.getByTestId('composer-clear')).toHaveCount(0);
  await input.fill('silinecek metin');
  await page.getByTestId('composer-clear').click();
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await page.getByTestId('composer-undo').click();
  await expect(input).toHaveValue('silinecek metin');
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await expect(page.getByTestId('composer-notice')).toHaveAttribute('data-kind', 'cleared');
});

test('9 prompt draft persists across reload and is stored on the server', async ({
  page,
  studio,
}) => {
  const text = 'E2E-9 taslak: sepet akışı\nikinci satır';
  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  const status = page.getByTestId('draft-status');

  await input.click();
  await page.keyboard.type('E2E-9 taslak: sepet akışı');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('ikinci satır');
  await expect(status).toHaveAttribute('data-state', 'synced');
  await expect(status).toHaveText('Taslak kaydedildi');

  const saved = await getJson<DraftBody>(studio.url + DRAFT_PATH);
  expect(saved.status).toBe(200);
  expect(saved.body.text).toBe(text);

  await page.reload();
  await expect(input).toHaveValue(text);

  // Another browser profile (empty local storage) receives the draft from the server.
  const other = await page.context().browser()!.newContext();
  const otherPage = await other.newPage();
  await otherPage.goto(studio.url + '/');
  await expect(otherPage.getByTestId('composer-input')).toHaveValue(text);
  await other.close();

  // The draft also survives leaving the page and coming back through the sidebar.
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('new-chat').click();
  await expect(input).toHaveValue(text);
});

test('10 quick actions: each of the 8 inserts a Turkish template, focuses the composer and selects the placeholder', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  const selection = () =>
    input.evaluate((el: HTMLTextAreaElement) => ({
      text: el.value.slice(el.selectionStart, el.selectionEnd),
      start: el.selectionStart,
    }));
  await expect(page.locator('[data-testid^="quick-action-"]')).toHaveCount(QUICK_ACTIONS.length);

  for (const action of QUICK_ACTIONS) {
    await input.fill('');
    await expect(input).toHaveValue('');
    const button = page.getByTestId(`quick-action-${action.id}`);
    // A described card also carries its sentence; the label is its own element in both rows.
    await expect(button.getByTestId('quick-start-label')).toHaveText(action.label);
    await button.click();

    await expect(input).toBeFocused();
    const value = await input.inputValue();
    expect(value.length, `${action.id} template length`).toBeGreaterThan(40);
    expect(value, `${action.id} template is Turkish prose`).toMatch(/[ğüşıöçİĞÜŞÖÇ]/);
    expect(value, `${action.id} markers are stripped`).not.toMatch(/\[\[|\]\]/);
    expect(value).toContain(action.placeholder);
    // Selection behaviour: the placeholder is selected, so typing replaces it.
    expect((await selection()).text, `${action.id} selection`).toBe(action.placeholder);
    await page.keyboard.type('XYZ-E2E');
    const after = await input.inputValue();
    expect(after).toBe(value.replace(action.placeholder, 'XYZ-E2E'));
  }

  // Keyboard activation works too.
  await input.fill('');
  await page.getByTestId('quick-action-skill').focus();
  await page.keyboard.press('Enter');
  await expect(input).toBeFocused();
  expect((await selection()).text).toBe("<skill'in ne yapacağını yaz>");

  // A template is a draft, not a sent task.
  await expect(page.getByTestId('composer-notice')).toHaveAttribute('data-kind', 'none');

  // Trying to send a template whose placeholder is still there names the placeholder.
  await page.keyboard.press('ArrowRight'); // collapse the selection, keep the token
  await page.keyboard.press('Enter');
  const notice = page.getByTestId('composer-notice');
  await expect(notice).toHaveAttribute('data-kind', 'placeholder');
  await expect(notice).toContainText("<skill'in ne yapacağını yaz>");
  // The token is selected again for the user to replace, and nothing was sent with it.
  expect((await selection()).text).toBe("<skill'in ne yapacağını yaz>");
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('data-mode', 'welcome');
  await expect(page.getByTestId('pending-send')).toHaveCount(0);
  await expect(page.getByTestId('message')).toHaveCount(0);
  expect(
    (await getJson<{ items: unknown[] }>(`${studio.url}/api/conversations`)).body.items,
  ).toEqual([]);
});

test('10b quick actions: an untouched template is REPLACED by the next one; user-typed text is kept and appended to', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  const selected = () =>
    input.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd));

  // Browsing the starters: each click replaces the previous, untouched template.
  await page.getByTestId('quick-action-jira').click();
  const jira = await input.inputValue();
  expect(jira.startsWith('<JIRA-KAYDI> kaydını test et.')).toBe(true);

  await page.getByTestId('quick-action-app').click();
  const app = await input.inputValue();
  expect(app.startsWith('<uygulama adresi> adresindeki uygulamayı test et.')).toBe(true);
  expect(app).not.toContain('JIRA-KAYDI');
  expect(app).not.toContain('\n');
  expect(await selected()).toBe('<uygulama adresi>');

  // The same starter twice changes nothing and selects the placeholder again.
  await page.keyboard.press('ArrowRight');
  await page.getByTestId('quick-action-app').click();
  await expect(input).toHaveValue(app);
  expect(await selected()).toBe('<uygulama adresi>');
  await expect(input).toBeFocused();

  // Once the user has filled the placeholder the text is theirs: the next starter is appended.
  await page.keyboard.type('https://ornek.test');
  const mine = app.replace('<uygulama adresi>', 'https://ornek.test');
  await expect(input).toHaveValue(mine);
  await page.getByTestId('quick-action-api').click();
  const combined = await input.inputValue();
  expect(combined.startsWith(mine + '\n\n<API adresi> adresindeki API')).toBe(true);
  expect(await selected()).toBe('<API adresi>');
  // The selection is the placeholder of the APPENDED template, not something in the user's text.
  expect(
    await input.evaluate(
      (el: HTMLTextAreaElement, offset) => el.selectionStart === offset,
      mine.length + 2,
    ),
  ).toBe(true);

  // Free text that never was a template is kept as well.
  await input.fill('kendi notum');
  await page.getByTestId('quick-action-jira').click();
  await expect(input).toHaveValue('kendi notum\n\n' + jira);
  expect(await selected()).toBe('<JIRA-KAYDI>');
  await expect(input).toBeFocused();

  // Whitespace-only text counts as empty: replaced, nothing prepended.
  await input.fill('  \n ');
  await page.getByTestId('quick-action-run-skill').click();
  expect((await input.inputValue()).startsWith('<skill adı> skill')).toBe(true);

  // What the server stores is what the composer shows.
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
  const saved = await getJson<DraftBody>(studio.url + DRAFT_PATH);
  expect(saved.body.text).toBe(await input.inputValue());
});

test('9b an absent draft reads as empty (200, updatedAt null) and clearing the composer deletes the stored draft', async ({
  page,
  studio,
}) => {
  const fresh = await getJson<DraftBody>(studio.url + DRAFT_PATH);
  expect(fresh.status).toBe(200);
  expect(fresh.body).toEqual({ id: 'new-conversation', text: '', updatedAt: null });

  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  await input.fill('silinecek');
  await expect
    .poll(async () => (await getJson<DraftBody>(studio.url + DRAFT_PATH)).body.text)
    .toBe('silinecek');
  expect((await getJson<DraftBody>(studio.url + DRAFT_PATH)).body.updatedAt).not.toBeNull();

  await page.getByTestId('composer-clear').click();
  await expect
    .poll(async () => (await getJson<DraftBody>(studio.url + DRAFT_PATH)).body)
    .toEqual({ id: 'new-conversation', text: '', updatedAt: null });
  await page.reload();
  await expect(page.getByTestId('composer-input')).toHaveValue('');
});

test('typing without a pause loses no letter (#633)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await gotoConnected(page, '/');
  const input = page.getByTestId('composer-input');
  await input.click();
  // Far more keys than React allows updates in a row (50): dictation and text expanders type so.
  const text = 'hesap ayarlarında bildirim tercihi kaydedilmeli '.repeat(5).trim();
  await page.keyboard.type(text);
  await expect(input).toHaveValue(text);
  expect(errors).toEqual([]);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
]) {
  test.describe(`landing ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test(`8c landing does not jump at ${viewport.width}x${viewport.height}: heading stays put while the draft grows; composer scrolls inside`, async ({
      page,
    }) => {
      await gotoConnected(page, '/');
      const input = page.getByTestId('composer-input');
      const heading = page.getByRole('heading', { level: 1 });
      const scroller = page.getByTestId('page-scroll');
      await expect(input).toHaveValue('');
      await page.evaluate(() => document.fonts.ready);
      const emptyBox = (await heading.boundingBox())!;
      const emptyHeight = (await input.boundingBox())!.height;

      // Twelve real lines, typed.
      await input.click();
      for (let line = 1; line <= 12; line += 1) {
        await page.keyboard.type(`satır ${line}`);
        if (line < 12) await page.keyboard.press('Shift+Enter');
        expect((await heading.boundingBox())!.y, `h1 y after line ${line}`).toBe(emptyBox.y);
      }
      await expect(input).toHaveValue(/^satır 1\n(.*\n){10}satır 12$/);
      const grown = (await input.boundingBox())!.height;
      expect(grown).toBeGreaterThan(emptyHeight + 100); // it really grew with the text
      expect((await heading.boundingBox())!.y).toBe(emptyBox.y);
      expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);

      // Same after a reload with the stored 12-line draft (no jump between loads either).
      await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
      await page.reload();
      await expect(input).toHaveValue(/satır 12$/);
      await page.evaluate(() => document.fonts.ready);
      expect((await heading.boundingBox())!.y).toBe(emptyBox.y);

      // Far more text: the text area stops growing at its max height and scrolls internally.
      await input.fill(Array.from({ length: 80 }, (_, i) => `uzun satır ${i + 1}`).join('\n'));
      const metrics = await input.evaluate((el: HTMLTextAreaElement) => ({
        client: el.clientHeight,
        scroll: el.scrollHeight,
        box: el.getBoundingClientRect().height,
        overflowY: getComputedStyle(el).overflowY,
      }));
      expect(metrics.box).toBeLessThanOrEqual(320);
      expect(metrics.box).toBeGreaterThanOrEqual(grown);
      expect(metrics.scroll).toBeGreaterThan(metrics.client + 500);
      expect(['auto', 'scroll']).toContain(metrics.overflowY);
      await input.evaluate((el) => (el.scrollTop = 200));
      expect(await input.evaluate((el) => el.scrollTop)).toBe(200);
      // The page itself did not scroll and the heading is where it was.
      expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);
      expect((await heading.boundingBox())!.y).toBe(emptyBox.y);
      // The composer controls are still reachable.
      await expect(page.getByTestId('composer-send')).toBeVisible();

      // Clearing brings the composer back to its empty size; the heading still has not moved.
      await input.fill('');
      await expect.poll(async () => (await input.boundingBox())!.height).toBe(emptyHeight);
      expect((await heading.boundingBox())!.y).toBe(emptyBox.y);
    });
  });
}
