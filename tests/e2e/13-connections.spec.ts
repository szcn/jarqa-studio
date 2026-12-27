import type { Page } from '@playwright/test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ProvidersResponse } from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { conversationId, exchange, isModelCall, trackWrites } from './helpers/chat.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * FAZ 2 acceptance 1, 10 and 12 on the Connections page and in the composer. The provider's
 * discovered state is set per server with STUDIO_TEST_PROVIDER_STATE (helpers/test-server.ts);
 * the page must show exactly what `GET /api/providers` reports, never more.
 */

const card = (page: Page) => page.getByTestId('provider-claude-local');
const fact = (page: Page, label: string) =>
  card(page)
    .locator('dl > div')
    .filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) })
    .locator('dd');

test('F2-1 connected: Connections shows the provider the server discovered: state, version, sign-in, models and default', async ({
  page,
  studio,
  issues,
}) => {
  const api = ProvidersResponse.parse((await getJson(`${studio.url}/api/providers`)).body);
  const local = api.providers.find((entry) => entry.kind === 'claude-local')!;
  expect(local.state).toBe('connected');

  await gotoConnected(page, '/connections');
  await expect(card(page)).toHaveAttribute('data-state', 'connected');
  await expect(page.getByTestId('provider-claude-local-status')).toHaveText('Bağlı');
  await expect(page.getByTestId('provider-claude-local-state')).toContainText(
    'Kurulu, oturum açık ve çalışma zamanı yanıt veriyor. Bu denetim model çağrısı yapmaz.',
  );
  await expect(card(page)).toContainText('Varsayılan');
  // A healthy provider needs no next step and shows no terminal command.
  await expect(page.getByTestId('provider-claude-local-action')).toHaveCount(0);
  await expect(page.getByTestId('provider-claude-local-command')).toHaveCount(0);
  await expect(fact(page, 'Sürüm')).toHaveText(local.version!);
  await expect(fact(page, 'Kurulu mu')).toHaveText('Kurulu');

  // Models are the ones the provider reported, the default marked; nothing else is listed.
  const models = page.getByTestId('provider-claude-local-models');
  await expect(models).toHaveAttribute('data-count', String(local.models.length));
  await expect(models.locator('li')).toHaveText(['Alphaalpha' + 'Varsayılan', 'Betabeta']);
  // Only providers the server has: this server has one, so no API-key card is invented.
  await expect(page.getByTestId('providers-panel').locator('li[data-state]')).toHaveCount(
    api.providers.length,
  );
  await expect(page.getByTestId('provider-anthropic-api')).toHaveCount(0);
  await expect(page.getByTestId('credential')).toHaveCount(0);
  await expect(page.getByTestId('provider-claude-local-test')).toBeEnabled();

  // "Check again" asks the server again and shows the newer check time.
  const before = local.checkedAt!;
  const checked = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/providers/claude-local/check') &&
      response.request().method() === 'POST',
  );
  await page.getByTestId('provider-claude-local-check').click();
  expect((await checked).status()).toBe(200);
  await expect(card(page)).toHaveAttribute('data-state', 'connected');
  const after = ProvidersResponse.parse((await getJson(`${studio.url}/api/providers`)).body);
  expect(Date.parse(after.providers[0]!.checkedAt!)).toBeGreaterThanOrEqual(Date.parse(before));

  // The composer agrees: the model picker offers the same two models, sending is possible.
  await page.getByTestId('nav-skill-mode').click();
  await expect(page.getByTestId('provider-notice')).toHaveCount(0);
  await page.getByTestId('model-picker').click();
  await expect(page.getByTestId('model-picker-option')).toHaveCount(2);
  await expect(page.getByTestId('model-picker-option')).toContainText(['Alpha', 'Beta']);
  await page.keyboard.press('Escape');
  expect(issues.all()).toEqual([]);
});

const BLOCKED_STATES = [
  {
    state: 'authentication_required',
    label: 'Kimlik doğrulama gerekli',
    body: 'Sağlayıcı bulundu ama oturum açık değil ya da kimlik bilgisi geçersiz.',
    remedy: 'login',
    detail: 'Claude Code kurulu ama giriş yapılmamış.',
    installed: 'Kurulu',
    testable: true,
  },
  {
    state: 'not_installed',
    label: 'Kurulu değil',
    body: 'Sağlayıcının gerektirdiği araç bu bilgisayarda bulunamadı.',
    remedy: 'install',
    detail: 'Claude Code bu makinede bulunamadı (`claude` komutu PATH üzerinde yok).',
    installed: 'Kurulu değil',
    testable: false,
  },
  {
    state: 'disconnected',
    label: 'Bağlı değil',
    body: 'Sağlayıcı kurulu ama şu an ona ulaşılamıyor.',
    remedy: 'retry',
    detail: 'Claude Code çalışma zamanına ulaşılamadı.',
    installed: 'Kurulu',
    testable: true,
  },
] as const;

for (const expected of BLOCKED_STATES) {
  test.describe(`provider ${expected.state}`, () => {
    test.use({ studioEnv: { STUDIO_TEST_PROVIDER_STATE: expected.state } });

    test(`F2-1/F2-10 ${expected.state}: Connections names the state and the next step; the composer refuses to send and says why`, async ({
      page,
      studio,
    }) => {
      const api = ProvidersResponse.parse((await getJson(`${studio.url}/api/providers`)).body);
      expect(api.providers.map((entry) => entry.state)).toEqual([expected.state]);

      await gotoConnected(page, '/connections');
      await expect(card(page)).toHaveAttribute('data-state', expected.state);
      await expect(page.getByTestId('provider-claude-local-status')).toHaveText(expected.label);
      const state = page.getByTestId('provider-claude-local-state');
      await expect(state).toContainText(expected.body);
      await expect(page.getByTestId('provider-claude-local-action')).toHaveAttribute(
        'data-remedy',
        expected.remedy,
      );
      // The server's own explanation is available, as plain text.
      await page.getByTestId('provider-claude-local-detail').locator('summary').click();
      await expect(page.getByTestId('provider-claude-local-detail')).toContainText(expected.detail);
      await expect(fact(page, 'Kurulu mu')).toHaveText(expected.installed);
      // Nothing claims to be connected.
      await expect(card(page).getByText('Bağlı', { exact: true })).toHaveCount(0);
      if (expected.remedy === 'retry') {
        await expect(page.getByTestId('provider-claude-local-command')).toHaveCount(0);
      } else {
        // The vendor's command is shown for the user to run; Studio does not run it.
        await expect(page.getByTestId('provider-claude-local-command')).toContainText('claude');
      }
      if (expected.testable) {
        await expect(page.getByTestId('provider-claude-local-test')).toBeEnabled();
      } else {
        await expect(page.getByTestId('provider-claude-local-test')).toBeDisabled();
        await expect(page.getByTestId('provider-claude-local-models')).toHaveAttribute(
          'data-count',
          '0',
        );
      }
      // Checking again does not talk the state away.
      await page.getByTestId('provider-claude-local-check').click();
      await expect(page.getByTestId('provider-claude-local-check')).toBeEnabled();
      await expect(card(page)).toHaveAttribute('data-state', expected.state);
      expect(blocking(await scan(page, `connections-${expected.state}`))).toEqual([]);

      // The composer: the state is named above it, send is refused, the text is kept.
      await page.getByTestId('nav-skill-mode').click();
      const notice = page.getByTestId('provider-notice');
      await expect(notice).toHaveAttribute('data-state', expected.state);
      await expect(notice).toContainText(expected.label);
      await expect(notice).toContainText(expected.body);
      const input = page.getByTestId('composer-input');
      const sendButton = page.getByTestId('composer-send');
      await input.fill('gönderilemeyecek ileti');
      await expect(sendButton).toHaveAttribute('aria-disabled', 'true');
      await expect(sendButton).toHaveAttribute('data-reason', 'provider');
      const writes = trackWrites(page);
      await input.press('Enter');
      const blocked = page.getByTestId('composer-notice');
      await expect(blocked).toHaveAttribute('data-kind', 'blocked');
      await expect(blocked).toContainText(
        `Gönderilmedi: model sağlayıcısı kullanılamıyor (${expected.label}). Metnin taslak olarak saklanıyor.`,
      );
      // `force`: Playwright treats aria-disabled as non-actionable, a real pointer does not.
      await sendButton.click({ force: true });
      await expect(blocked).toHaveAttribute('data-kind', 'blocked');
      await expect(input).toHaveValue('gönderilemeyecek ileti');
      await expect(page).toHaveURL(studio.url + '/');
      await expect(page.getByTestId('message')).toHaveCount(0);
      await expect(page.getByTestId('pending-send')).toHaveCount(0);
      await page.waitForTimeout(500);
      expect(writes.filter(isModelCall)).toEqual([]);
      expect(
        (await getJson<{ items: unknown[] }>(`${studio.url}/api/conversations`)).body.items,
      ).toEqual([]);
      await expect(blocked.getByRole('link', { name: 'Bağlantıları aç' })).toHaveAttribute(
        'href',
        '/connections',
      );
      expect(blocking(await scan(page, `composer-${expected.state}`))).toEqual([]);
    });
  });
}

test.describe('provider rate_limited', () => {
  test.use({ studioEnv: { STUDIO_TEST_PROVIDER_STATE: 'rate_limited' } });

  test('F2-1 rate_limited: shown as a temporary limit on Connections and above the composer; sending stays possible', async ({
    page,
  }) => {
    await gotoConnected(page, '/connections');
    await expect(card(page)).toHaveAttribute('data-state', 'rate_limited');
    await expect(page.getByTestId('provider-claude-local-status')).toHaveText('Kullanım sınırında');
    await expect(page.getByTestId('provider-claude-local-state')).toContainText(
      'Sağlayıcı bağlı ama kullanım sınırına ulaşıldı; yeni istekler reddedilebilir.',
    );
    await expect(page.getByTestId('provider-claude-local-models')).toHaveAttribute(
      'data-count',
      '2',
    );
    await expect(page.getByTestId('provider-claude-local-test')).toBeEnabled();

    await page.getByTestId('nav-skill-mode').click();
    const notice = page.getByTestId('provider-notice');
    await expect(notice).toHaveAttribute('data-state', 'rate_limited');
    await expect(notice).toContainText('Kullanım sınırına ulaşıldı; yeni yanıtlar reddedilebilir.');
    await expect(page.getByTestId('composer-send')).toHaveAttribute('data-reason', 'empty');
    const reply = await exchange(page, 'sınırdayken gönder', 1);
    await expect(reply).toContainText('yanıt: sınırdayken gönder');
    await conversationId(page);
  });
});

/** Shaped like an Anthropic key, made up for this test. Never a real secret. */
const FAKE_KEY = 'sk-ant-api03-E2E_sahte_anahtar_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ-zz';
/** Anything that looks like such a key, whatever its value. */
const KEY_SHAPE = /sk-ant-[A-Za-z0-9_-]{8,}/;

test.describe('secrets', () => {
  // Everything the server can log is logged, so the check below has something to look at.
  test.use({ studioEnv: { STUDIO_TEST_API_PROVIDER: '1', STUDIO_LOG_LEVEL: 'trace' } });

  test('F2-12 an API key saved on Connections is nowhere afterwards: not in the page, browser storage, any response, the event channel, the server log or the database', async ({
    page,
    studio,
  }) => {
    const responses: string[] = [];
    page.on('response', (response) => {
      if (!new URL(response.url()).pathname.startsWith('/api/')) return;
      void response.text().then(
        (text) => responses.push(`${response.url()} ${text}`),
        () => undefined,
      );
    });
    const frames: string[] = [];
    const sentFrames: string[] = [];
    page.on('websocket', (socket) => {
      socket.on('framereceived', (frame) => frames.push(String(frame.payload)));
      socket.on('framesent', (frame) => sentFrames.push(String(frame.payload)));
    });
    const consoleText: string[] = [];
    page.on('console', (message) => consoleText.push(message.text()));
    const keyRequests: string[] = [];
    page.on('request', (request) => {
      if ((request.postData() ?? '').includes(FAKE_KEY) || request.url().includes(FAKE_KEY)) {
        keyRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
      }
    });

    await gotoConnected(page, '/connections');
    const api = page.getByTestId('provider-anthropic-api');
    await expect(api).toHaveAttribute('data-state', 'not_configured');
    const credential = page.getByTestId('credential');
    await expect(credential).toHaveAttribute('data-stored', 'false');
    await expect(page.getByTestId('credential-state')).toHaveText('Kayıtlı bir anahtar yok.');
    const input = page.getByTestId('credential-input');
    await expect(input).toHaveAttribute('type', 'password');
    await expect(input).toHaveAttribute('autocomplete', 'off');

    // Something that is not a key is refused in the page and never sent.
    await input.fill('kısa');
    await page.getByTestId('credential-save').click();
    await expect(credential).toContainText('Bu bir API anahtarına benzemiyor');
    await expect(credential).toHaveAttribute('data-stored', 'false');

    await input.fill(FAKE_KEY);
    await page.getByTestId('credential-save').click();
    await expect(page.getByTestId('credential-notice')).toHaveText('Anahtar kaydedildi');
    await expect(credential).toHaveAttribute('data-stored', 'true');
    await expect(page.getByTestId('credential-state')).toContainText('Bir anahtar kayıtlı.');
    await expect(api).toHaveAttribute('data-state', 'connected');
    // The field was emptied; the key is not shown back, masked or otherwise.
    await expect(input).toHaveValue('');
    // The key travelled exactly once, in the body of the one request that stores it.
    expect(keyRequests).toEqual(['PUT /api/providers/anthropic-api/credential']);

    const pageHolds = () =>
      page.evaluate((key) => {
        const dump = (storage: Storage) =>
          Object.entries({ ...storage })
            .map(([name, value]) => `${name}=${String(value)}`)
            .join('\n');
        const fields = [...document.querySelectorAll('input, textarea')]
          .map((el) => (el as HTMLInputElement).value)
          .join('\n');
        return {
          dom: document.documentElement.outerHTML.includes(key),
          fields: fields.includes(key),
          local: dump(localStorage).includes(key) || /sk-ant-/.test(dump(localStorage)),
          session: dump(sessionStorage).includes(key),
          cookie: document.cookie.includes(key),
          history: JSON.stringify(history.state ?? null).includes(key),
        };
      }, FAKE_KEY);
    const clean = {
      dom: false,
      fields: false,
      local: false,
      session: false,
      cookie: false,
      history: false,
    };
    expect(await pageHolds()).toEqual(clean);

    // Use the app with the key stored: a conversation, a recheck, a reload, other pages.
    await page.getByTestId('provider-anthropic-api-check').click();
    await expect(api).toHaveAttribute('data-state', 'connected');
    await page.getByTestId('nav-skill-mode').click();
    await exchange(page, 'anahtar kayıtlıyken bir ileti', 1);
    await page.reload();
    await expect(page.getByTestId('message')).toHaveCount(2);
    await page.getByTestId('nav-connections').click();
    await expect(credential).toHaveAttribute('data-stored', 'true');
    await expect(input).toHaveValue('');
    expect(await pageHolds()).toEqual(clean);
    await page.getByTestId('nav-settings').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ayarlar');
    expect(await pageHolds()).toEqual(clean);

    // Nothing the server said carried it: no response body, no event, and the status only
    // says THAT a key is stored.
    const status = await getJson(`${studio.url}/api/providers`);
    expect(JSON.stringify(status.body)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(status.body)).not.toMatch(KEY_SHAPE);
    expect(responses.length).toBeGreaterThan(5);
    expect(responses.filter((text) => text.includes(FAKE_KEY) || KEY_SHAPE.test(text))).toEqual([]);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.filter((text) => text.includes(FAKE_KEY) || KEY_SHAPE.test(text))).toEqual([]);
    expect(sentFrames.filter((text) => text.includes(FAKE_KEY))).toEqual([]);
    expect(consoleText.filter((text) => text.includes(FAKE_KEY))).toEqual([]);

    // Removing it asks first and leaves no trace either.
    await page.getByTestId('nav-connections').click();
    await page.getByTestId('credential-remove').click();
    await page.getByTestId('credential-remove-confirm-accept').click();
    await expect(page.getByTestId('credential-notice')).toHaveText('Anahtar silindi');
    await expect(credential).toHaveAttribute('data-stored', 'false');
    await expect(api).toHaveAttribute('data-state', 'not_configured');

    // The server's side, after it has shut down and flushed: its output, its log files and
    // every other file in its data directory (database, write-ahead log, event journal).
    await studio.stop();
    const output = studio.output();
    expect(output.length, 'trace logging produced output to inspect').toBeGreaterThan(1000);
    expect(output).toContain('/api/providers/anthropic-api/credential');
    expect(output).not.toContain(FAKE_KEY);
    expect(output).not.toMatch(KEY_SHAPE);
    const files = (await readdir(studio.dataDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    expect(files.some((file) => file.endsWith('server.log'))).toBe(true);
    expect(files.some((file) => /\.(db|sqlite3?)$/.test(file))).toBe(true);
    for (const file of files) {
      const content = (await readFile(file)).toString('latin1');
      expect(content.includes(FAKE_KEY), `${path.basename(file)} holds the key`).toBe(false);
      expect(KEY_SHAPE.test(content), `${path.basename(file)} holds a key-shaped string`).toBe(
        false,
      );
    }
    // The conversation of this test is in that database, so the scan read the real thing.
    const everything = (await Promise.all(files.map((file) => readFile(file))))
      .map((buffer) => buffer.toString('utf8'))
      .join('\n');
    expect(everything).toContain('anahtar kayıtlıyken bir ileti');
  });
});
