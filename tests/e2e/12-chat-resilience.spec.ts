import { test as base, expect, type Page } from '@playwright/test';
import {
  assistantMessages,
  conversationId,
  exchange,
  expectReply,
  isModelCall,
  send,
  serverConversation,
  serverConversations,
  textOf,
  trackWrites,
  userMessages,
} from './helpers/chat.ts';
import {
  BACKEND_PORT,
  BACKEND_URL,
  PROXY_ORIGINS,
  PROXY_PORT,
  PROXY_URL,
} from './helpers/ports.ts';
import {
  makeDataDir,
  removeDataDir,
  startBackend,
  startStaticProxy,
  type Backend,
  type StaticProxy,
} from './helpers/server.ts';

/**
 * FAZ 2 acceptance 5 and 11: a controlled server restart and a network cut, during and
 * between replies. Same arrangement as 05-resilience: the page comes from a static+proxy
 * server; the real backend runs behind it with one data dir for the whole test.
 *  - restart: the backend process is stopped and started again (the proxy stays);
 *  - network cut: the proxy is taken away and put back (the backend keeps running), which
 *    drops the page's event channel and every request, exactly like a lost network.
 */
interface Stack {
  stopBackend(): Promise<void>;
  startBackend(): Promise<void>;
  cutNetwork(): Promise<void>;
  restoreNetwork(): Promise<void>;
}

const BACKEND_ENV = { STUDIO_ALLOWED_ORIGINS: PROXY_ORIGINS.join(',') };

const test = base.extend<{ stack: Stack }>({
  baseURL: PROXY_URL,
  // Playwright requires the destructuring pattern even when no fixture is used.
  // eslint-disable-next-line no-empty-pattern
  stack: async ({}, use, testInfo) => {
    const dataDir = await makeDataDir();
    let proxy: StaticProxy | undefined;
    let backend: Backend | undefined;
    let output = '';
    const start = async () => {
      backend = await startBackend({ port: BACKEND_PORT, dataDir, env: BACKEND_ENV });
    };
    try {
      await start();
      proxy = await startStaticProxy({ port: PROXY_PORT, backendPort: BACKEND_PORT });
      await use({
        async stopBackend() {
          output += backend?.output() ?? '';
          await backend?.stop();
          backend = undefined;
        },
        startBackend: start,
        async cutNetwork() {
          await proxy?.stop();
          proxy = undefined;
        },
        async restoreNetwork() {
          proxy = await startStaticProxy({ port: PROXY_PORT, backendPort: BACKEND_PORT });
        },
      });
    } finally {
      output += backend?.output() ?? '';
      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach('server-output', { body: output, contentType: 'text/plain' });
      }
      await backend?.stop();
      await proxy?.stop();
      await removeDataDir(dataDir);
    }
  },
});

/** Healthy poll is 5s; back-off is 2s, 4s, 8s, 10s (apps/web/src/connection/machine.ts). */
const DETECT_TIMEOUT = 15_000;
const RECOVER_TIMEOUT = 25_000;

const status = (page: Page) => page.getByTestId('connection-status');
const connected = (page: Page, timeout = RECOVER_TIMEOUT) =>
  expect(status(page)).toHaveAttribute('data-state', 'connected', { timeout });
const unreachable = (page: Page) =>
  expect(status(page)).toHaveAttribute('data-state', 'unreachable', { timeout: DETECT_TIMEOUT });

test.describe.configure({ timeout: 120_000 });

test('F2-5 controlled restart between replies: the conversation is still there and continues with its context', async ({
  page,
  stack,
}) => {
  await page.goto('/');
  await connected(page);
  await exchange(page, 'F2-5 parola: KIRAZ-58', 1);
  const id = await conversationId(page);
  const before = await serverConversation(BACKEND_URL, id);

  await stack.stopBackend();
  await unreachable(page);
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  // What was read stays on screen while the server is away.
  await expect(userMessages(page)).toHaveText(['Sen: F2-5 parola: KIRAZ-58']);
  await expect(assistantMessages(page).first()).toContainText('yanıt: F2-5 parola: KIRAZ-58');

  await stack.startBackend();
  await connected(page);
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);
  await expect(page.getByTestId('message')).toHaveCount(2);
  // Stored, not replayed: same ids, same text, nothing sent to the model by the restart.
  const after = await serverConversation(BACKEND_URL, id);
  expect(after.messages).toEqual(before.messages);
  expect(after.conversation.activeMessageId).toBeNull();

  // The new process has no provider session; the context comes from the stored history.
  const reply = await exchange(page, '[[context]] parola neydi?', 2);
  await expect(reply.locator('.markdown')).toHaveText('bildiklerim: F2-5 parola: KIRAZ-58');
  await expect(reply.getByTestId('context-rebuilt')).toHaveText(
    'Bağlam saklı geçmişten yeniden kuruldu',
  );
  // From here on it is an ordinary session again.
  const next = await exchange(page, '[[context]] ve şimdi?', 3);
  await expect(next.locator('.markdown')).toHaveText(
    'bildiklerim: F2-5 parola: KIRAZ-58 | [[context]] parola neydi?',
  );
  await expect(page.getByTestId('context-rebuilt')).toHaveCount(1);
  expect((await serverConversation(BACKEND_URL, id)).conversation.messageCount).toBe(6);

  // A reload after all that shows the same six messages.
  await page.reload();
  await connected(page);
  await expect(page.getByTestId('message')).toHaveCount(6);
});

test('F2-5b restart in the middle of a reply: it is shown as interrupted, not as finished, and can be asked for again without a duplicate', async ({
  page,
  stack,
}) => {
  await page.goto('/');
  await connected(page);
  await send(page, '[[hang]] F2-5b yarıda kalacak');
  const id = await conversationId(page);
  const reply = await expectReply(page, 1, 'streaming');
  await expect(reply).toContainText('bekliyor…');

  await stack.stopBackend();
  await unreachable(page);
  // The reply may or may not go on: the page does not know, and says exactly that.
  await expect(reply.getByTestId('message-disconnected')).toContainText(
    'Bağlantı koptu; yanıt sunucuda sürüyor olabilir.',
  );
  await stack.startBackend();
  await connected(page);

  // The server came back without that process: the reply ended, and the page learns how.
  await expectReply(page, 1, 'interrupted', RECOVER_TIMEOUT);
  const ended = reply.getByTestId('message-ended');
  await expect(ended).toHaveAttribute('data-status', 'interrupted');
  await expect(ended).toContainText('Sunucu kapandığı için yanıt yarıda kaldı');
  await expect(reply).toContainText('bekliyor…');
  await expect(reply.getByTestId('message-disconnected')).toHaveCount(0);
  await expect(page.getByTestId('composer-stop')).toHaveCount(0);
  await expect(page.getByTestId('composer-send')).toBeVisible();
  const stored = await serverConversation(BACKEND_URL, id);
  expect(stored.conversation.activeMessageId).toBeNull();
  expect(stored.messages.map((m) => [m.role, m.status])).toEqual([
    ['user', 'completed'],
    ['assistant', 'interrupted'],
  ]);

  // The conversation is not stuck: the next message is answered, with the history as context.
  const next = await exchange(page, '[[context]] devam', 2);
  await expect(next.locator('.markdown')).toHaveText('bildiklerim: [[hang]] F2-5b yarıda kalacak');
  await expect(userMessages(page)).toHaveCount(2);
  expect((await serverConversation(BACKEND_URL, id)).conversation.messageCount).toBe(4);
});

test('F2-11 network cut during a reply: a warning on the reply, then the page catches up with what it missed; nothing is sent twice', async ({
  page,
  stack,
}) => {
  await page.goto('/');
  await connected(page);
  await send(page, '[[slow]] F2-11 kesinti');
  const id = await conversationId(page);
  const reply = await expectReply(page, 1, 'streaming');
  await expect(reply).toContainText('satır 4');
  const writes = trackWrites(page);

  await stack.cutNetwork();
  await unreachable(page);
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  await expect(reply.getByTestId('message-disconnected')).toBeVisible();
  await expect(reply.getByTestId('message-disconnected')).toContainText(
    'Bağlantı koptu; yanıt sunucuda sürüyor olabilir.',
  );
  // Nothing is claimed that the page cannot know: the reply is neither finished nor failed.
  await expect(reply).toHaveAttribute('data-status', 'streaming');
  await expect(reply.getByTestId('message-ended')).toHaveCount(0);
  const seen = await reply.locator('.markdown').innerText();
  expect(seen).not.toContain('satır 120');

  // Meanwhile the server finished the reply; the page was not there to see it.
  await expect
    .poll(async () => (await serverConversation(BACKEND_URL, id)).messages.at(-1)!.status, {
      timeout: 15_000,
    })
    .toBe('completed');
  await expect(reply).toHaveAttribute('data-status', 'streaming');

  await stack.restoreNetwork();
  await connected(page);
  await expectReply(page, 1, 'completed', RECOVER_TIMEOUT);
  await expect(reply).toContainText('satır 120');
  await expect(reply.getByTestId('message-disconnected')).toHaveCount(0);
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);
  await expect(page.getByTestId('composer-send')).toBeVisible();
  await expect(page.getByTestId('conversation-replying')).toHaveCount(0);
  // The whole text, once: what was shown before the cut is not repeated after it.
  const stored = await serverConversation(BACKEND_URL, id);
  const full = textOf(stored.messages[1]!);
  expect((await reply.locator('.markdown').innerText()).replace(/\s+/g, ' ')).toBe(
    full.replace(/\s+/g, ' '),
  );
  expect(stored.messages).toHaveLength(2);
  expect(writes.filter(isModelCall)).toEqual([]);

  const next = await exchange(page, 'F2-11 kesintiden sonra', 2);
  await expect(next).toContainText('yanıt: F2-11 kesintiden sonra');
});

test('F2-11b sending while the network is down: the message waits as "not sent", and sending it again after reconnecting delivers it once', async ({
  page,
  stack,
}) => {
  await page.goto('/');
  await connected(page);
  await exchange(page, 'F2-11b ilk ileti', 1);
  const id = await conversationId(page);

  await stack.cutNetwork();
  await unreachable(page);
  await send(page, 'F2-11b kesintide yazıldı');
  const pending = page.getByTestId('pending-send');
  await expect(pending).toHaveAttribute('data-status', 'failed');
  await expect(pending).toContainText('F2-11b kesintide yazıldı');
  await expect(pending).toContainText('Gönderilemedi');
  await expect(pending).toContainText('Sunucuya ulaşılamadı.');
  // It is not shown as a sent message and nothing pretends to answer it.
  await expect(userMessages(page)).toHaveCount(1);
  await expect(assistantMessages(page)).toHaveCount(1);
  expect((await serverConversation(BACKEND_URL, id)).conversation.messageCount).toBe(2);

  await stack.restoreNetwork();
  await connected(page);
  // Reconnecting alone sends nothing: the user decides.
  await expect(pending).toHaveAttribute('data-status', 'failed');
  await page.getByTestId('pending-retry').click();
  const reply = await expectReply(page, 2);
  await expect(reply).toContainText('yanıt: F2-11b kesintide yazıldı');
  await expect(pending).toHaveCount(0);
  await expect(userMessages(page)).toHaveText([
    'Sen: F2-11b ilk ileti',
    'Sen: F2-11b kesintide yazıldı',
  ]);
  expect((await serverConversation(BACKEND_URL, id)).conversation.messageCount).toBe(4);
});

test('F2-11c the answer to a send is lost on the way back: sending again does not create a second message or a second conversation', async ({
  page,
  stack: _stack,
}) => {
  await page.goto('/');
  await connected(page);
  // The server receives and accepts the request; the page never gets the answer.
  let lost = 0;
  const bodies: string[] = [];
  await page.route('**/api/conversations', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    bodies.push(route.request().postData() ?? '');
    if (lost > 0) return route.continue();
    lost += 1;
    await route.fetch();
    await route.abort('connectionreset');
  });

  await send(page, 'F2-11c yanıtı kaybolan ileti');
  const pending = page.getByTestId('pending-send');
  await expect(pending).toHaveAttribute('data-status', 'failed');
  await expect(pending).toContainText('F2-11c yanıtı kaybolan ileti');
  // The server did get it.
  await expect.poll(async () => (await serverConversations(BACKEND_URL)).items.length).toBe(1);

  await page.getByTestId('pending-retry').click();
  const id = await conversationId(page);
  const reply = await expectReply(page, 1);
  await expect(reply).toContainText('yanıt: F2-11c yanıtı kaybolan ileti');
  await expect(pending).toHaveCount(0);
  await expect(userMessages(page)).toHaveCount(1);
  // One conversation, not two: in the sidebar's last ones, in its count and in the table.
  await expect(page.getByTestId('recent-chat')).toHaveCount(1);
  await expect(page.getByTestId('chats-total')).toHaveText('1');
  await page.getByTestId('nav-chats').click();
  await expect(page.getByTestId('conversation-row')).toHaveCount(1);
  await page.getByTestId('conversation-link').click();
  await expect(page).toHaveURL(new RegExp(`/c/${id}$`));
  await expect(userMessages(page)).toHaveCount(1);

  // Both attempts carried the same idempotency key, and the server kept one of everything.
  expect(bodies).toHaveLength(2);
  const keys = bodies.map(
    (body) => (JSON.parse(body) as { clientRequestId: string }).clientRequestId,
  );
  expect(keys[0]).toBe(keys[1]);
  const all = await serverConversations(BACKEND_URL);
  expect(all.items.map((c) => c.id)).toEqual([id]);
  expect((await serverConversation(BACKEND_URL, id)).messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
  ]);
});
