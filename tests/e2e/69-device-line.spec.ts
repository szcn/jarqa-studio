import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser, Page } from '@playwright/test';
import type { ConversationDetail } from '../../packages/contracts/src/index.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import {
  createEnvironment,
  marker,
  startConversation,
  startRun,
  startTarget,
  stopRun,
  stopTarget,
} from './helpers/faz4.ts';
import { BRIDGE_AGENT_ID } from './helpers/fixture-library.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test, waitConnected } from './helpers/fixtures.ts';

/**
 * K-466: a test that has to wait says so in its conversation, in the server's words, and starts
 * by itself. First the line for a run slot (K-415), then the line for a device: a shared
 * installation, two people with a Mac each. Ayşe's bridge is played by this file over the real
 * routes, as the two parts a `mac/4` opens; the model is scripted. Every name is made up.
 */
const ROOM_KEYS = path.join(tmpdir(), `jarqa-studio-e2e-keys-${process.pid}.json`);

test.describe('a run slot', () => {
  let target: TargetApp | undefined;
  test.use({ studioEnv: { STUDIO_MAX_TEST_RUNS: '1' } });
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });

  test('a test that waits for a run slot says so and starts when the other one ends', async ({
    page,
    studio,
  }) => {
    test.setTimeout(120_000);
    const base = studio.url;
    await createEnvironment(base);
    const holder = await startRun(base, 'run-hold');
    const waiting = await startConversation(base, marker('run-reader'));
    await gotoConnected(page, `/c/${waiting}`);
    const line = page.getByTestId('message-queued');
    await expect(line).toHaveText(
      'Test sırada: aynı anda en çok 1 koşu yürür ve hepsi dolu. Sıradaki ilk test bu. Süren koşulardan biri bitince kendiliğinden başlar.',
    );
    await expect(page.getByTestId('message-queued-holder')).toHaveCount(0);

    // A page that is opened later reads the same.
    await page.reload();
    await expect(line).toContainText('Test sırada');

    await stopRun(base, holder.id);
    await expect(page.getByTestId('test-run')).toHaveCount(1, { timeout: 30_000 });
    await expect(line).toHaveCount(0);
  });
});

test.describe("the person's own device", () => {
  const AYSE = 'ayse@example.test';
  const BORA = 'bora@example.test';
  const ADMIN = 'yonetici@example.test';
  test.use({
    studioEnv: {
      STUDIO_DEPLOYMENT: 'pod',
      STUDIO_GUARDS: 'off',
      STUDIO_ADMINS: ADMIN,
      STUDIO_ALLOWED_HOSTS: '127.0.0.1',
      STUDIO_SECRET_KEY: randomBytes(32).toString('base64'),
      STUDIO_MCP_KEYS_FILE: ROOM_KEYS,
      STUDIO_MCP_IDENTITY_SECRET: randomBytes(16).toString('hex'),
      STUDIO_MCP_PUBLIC_URL: 'https://studio.example.test/mcp',
      STUDIO_E2E_MEMORY_SECRETS: '1',
      STUDIO_E2E_BRIDGE_AGENT: '1',
    },
  });
  test.afterAll(() => rmSync(ROOM_KEYS, { force: true }));

  /** A request of that person, as the sign-in proxy would forward it. */
  async function call<T>(base: string, who: string, method: string, url: string, body?: unknown) {
    const response = await fetch(base + url, {
      method,
      headers: {
        'x-forwarded-email': who,
        origin: base,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    expect(response.status, `${method} ${url}: ${text}`).toBeLessThan(300);
    return (text === '' ? undefined : JSON.parse(text)) as T;
  }

  /** A Mac of that person: the two sessions of its bridge, answering what Studio asks. */
  async function mac(base: string, who: string, computer: string, of: string) {
    const { key } = await call<{ key: string }>(base, who, 'POST', '/api/me/mcp-key');
    let open = true;
    const parts = (['android', 'ios'] as const).map(async (platform) => {
      const as = (token: string, more = {}) => ({ authorization: 'Bearer ' + token, ...more });
      const json = { 'content-type': 'application/json' };
      const answer = await fetch(base + '/api/device-bridge/sessions', {
        method: 'POST',
        headers: as(key, json),
        body: JSON.stringify({
          protocol: 1,
          bridge: 'mac/4',
          computerId: platform === 'android' ? of : of.replace(/^./, 'f'),
          computer,
          os: 'macos',
          part: { of, platform },
        }),
      });
      expect(answer.status, 'POST /sessions').toBe(201);
      const { session } = (await answer.json()) as { session: string };
      const device =
        platform === 'android'
          ? { id: 'emulator-5554', platform, kind: 'emulator', name: 'Pixel 8', osVersion: '15' }
          : { id: 'SIM-1', platform, kind: 'simulator', name: 'iPhone 17', osVersion: '27.0' };
      const state = {
        android: platform === 'android' ? 'ready' : 'no_device',
        ios: platform === 'ios' ? 'ready' : 'no_simulator',
        devices: [{ ...device, online: true }],
      };
      await fetch(base + '/api/device-bridge/state', {
        method: 'PUT',
        headers: as(session, json),
        body: JSON.stringify(state),
      });
      const loop = (async () => {
        while (open) {
          const next = await fetch(base + '/api/device-bridge/next?lane=action', {
            headers: as(session),
          }).catch(() => null);
          if (next === null || next.status === 401) return;
          const [id, kind] = (await next.text()).split(' ');
          if (next.status !== 200) continue;
          await fetch(base + '/api/device-bridge/results/' + id, {
            method: 'POST',
            headers: as(session, { 'content-type': 'application/octet-stream', 'x-exit': '0' }),
            body: kind === 'prepare' ? JSON.stringify({ status: 'ready', device }) : '',
          }).catch(() => null);
        }
      })();
      return { loop };
    });
    const loops = await Promise.all(parts);
    return async () => {
      open = false;
      await Promise.race([
        Promise.all(loops.map((one) => one.loop)),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    };
  }

  const ask = async (base: string, who: string, text: string) =>
    (
      await call<{ conversation: { id: string } }>(base, who, 'POST', '/api/conversations', {
        text,
        clientRequestId: crypto.randomUUID(),
        agentId: BRIDGE_AGENT_ID,
      })
    ).conversation.id;
  const queueOf = async (base: string, who: string, id: string) =>
    (await call<ConversationDetail>(base, who, 'GET', '/api/conversations/' + id)).queue ?? null;

  /** A browser of that person; `told`: every `run.queue` event that reached it. */
  async function pageOf(browser: Browser, base: string, who: string) {
    const context = await browser.newContext({
      baseURL: base,
      viewport: { width: 1280, height: 844 },
      locale: 'tr-TR',
      extraHTTPHeaders: { 'x-forwarded-email': who },
    });
    const page = await context.newPage();
    const told: string[] = [];
    page.on('websocket', (socket) =>
      socket.on('framereceived', ({ payload }) => {
        if (String(payload).includes('run.queue')) told.push(String(payload));
      }),
    );
    return { context, page, told };
  }
  const open = async (page: Page, url: string) => {
    await page.goto(url);
    await waitConnected(page);
  };

  test('an iPhone and an Android test run together; a second Android test waits its turn', async ({
    browser,
    studio,
  }) => {
    test.setTimeout(120_000);
    const base = studio.url;
    const leave = [
      await mac(base, AYSE, 'Ayşe Mac', 'a0000000-0001'),
      await mac(base, BORA, 'Bora Mac', 'b0000000-0001'),
    ];
    const ayse = await pageOf(browser, base, AYSE);
    const bora = await pageOf(browser, base, BORA);
    const admin = await pageOf(browser, base, ADMIN);
    try {
      const android = await ask(base, AYSE, 'Android emülatöründe sepeti test et [[hang]]');
      const ios = await ask(base, AYSE, 'iPhone simülatöründe sepeti test et [[hang]]');
      const bordersOn = await ask(base, BORA, 'Android emülatöründe sepeti test et [[hang]]');
      for (const [who, id, title] of [
        [AYSE, android, 'Android sepet testi'],
        [AYSE, ios, 'iPhone sepet testi'],
        [BORA, bordersOn, 'Bora’nın sepet testi'],
      ] as const) {
        expect(await queueOf(base, who, id)).toBeNull();
        await call(base, who, 'PATCH', `/api/conversations/${id}`, { title });
      }

      // Both of hers run on one computer, and the settings say so.
      await open(ayse.page, '/settings');
      const computer = ayse.page.getByTestId('device-bridge-computer-a0000000-0001');
      await expect(computer).toContainText('Android testi sürüyor');
      await expect(computer).toContainText('iPhone testi sürüyor');
      await expect(ayse.page.getByTestId('device-bridge-settings')).not.toContainText('Bora Mac');
      await computer.screenshot({ path: path.join(SCREENSHOT_DIR, 'k466-settings.png') });

      await open(bora.page, `/c/${bordersOn}`);
      const second = await ask(base, AYSE, 'Android emülatöründe favorileri test et');
      await open(ayse.page, `/c/${second}`);
      const line = ayse.page.getByTestId('message-queued');
      const sentence =
        "Test sırada: bilgisayarında Android'de başka bir testin sürüyor. O bitince kendiliğinden başlar.";
      await expect(line.getByRole('status')).toHaveText(sentence);
      const way = line.getByTestId('message-queued-holder');
      await expect(way).toHaveText('Süren test: Android sepet testi');
      await expect(way).toHaveAttribute('href', `/c/${android}`);
      await expect(line.getByTestId('message-queued-computer')).toHaveText('Bilgisayar: Ayşe Mac');
      // An administrator reads the same conversation: the sentence, and nothing of her own work.
      await open(admin.page, `/c/${second}`);
      await expect(admin.page.getByTestId('message-queued')).toHaveText(sentence);
      for (const width of [1280, 390]) {
        await ayse.page.setViewportSize({ width, height: 844 });
        await expect(line).toBeVisible();
        await expectNoSidewaysScroll(ayse.page);
        expect(blocking(await scan(ayse.page, `waiting ${width}`))).toEqual([]);
        await ayse.page.screenshot({
          path: path.join(SCREENSHOT_DIR, `k466-waiting-${width}.png`),
        });
      }
      await ayse.page.setViewportSize({ width: 1280, height: 844 });

      // Another one behind it; the open page follows its own place and nobody else's.
      const third = await ask(base, AYSE, 'Android emülatöründe aramayı test et');
      expect((await queueOf(base, AYSE, third))?.message).toContain('Önünde 1 test daha var');
      await expect(line.getByRole('status')).toContainText('O bitince kendiliğinden başlar.');

      // To the test that has the device, and back; stopping it there lets the next one start.
      await way.click();
      await expect(ayse.page).toHaveURL(`/c/${android}`);
      await expect(ayse.page.getByTestId('message-queued')).toHaveCount(0);
      await open(ayse.page, `/c/${second}`);
      await expect(line).toBeVisible();
      await call(base, AYSE, 'POST', `/api/conversations/${android}/cancel`);
      await expect(line).toHaveCount(0);
      await expect(
        ayse.page.locator('[data-testid="message"][data-role="assistant"]'),
      ).toHaveAttribute('data-status', 'completed', { timeout: 15_000 });
      await expect.poll(() => queueOf(base, AYSE, third)).toBeNull();

      // Bora's page was open all the while: it heard of nobody else's line.
      expect(ayse.told.length).toBeGreaterThan(0);
      expect(bora.told).toEqual([]);
      // The administrator's did hear of this one, without the names.
      expect(admin.told.length).toBeGreaterThan(0);
      for (const text of admin.told)
        for (const name of ['Ayşe Mac', 'Android sepet testi', android])
          expect(text).not.toContain(name);
      for (const [who, id] of [
        [AYSE, ios],
        [BORA, bordersOn],
      ] as const)
        await call(base, who, 'POST', `/api/conversations/${id}/cancel`);
    } finally {
      for (const stop of leave) await stop();
      for (const { context } of [ayse, bora, admin]) await context.close();
    }
  });
});
