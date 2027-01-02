import type { Page } from '@playwright/test';
import {
  FAKE_APP_TOKEN,
  FAKE_BOT,
  FAKE_BOT_TOKEN,
  FAKE_TEAM,
  startFakeSlack,
  type FakeMessage,
  type FakeSlack,
} from '../../apps/server/test/slack-fake.ts';
import { SlackOverview } from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { userMessages } from './helpers/chat.ts';
import { expect, getJson, gotoConnected, test as base } from './helpers/fixtures.ts';

/**
 * İŞ 48 (K-438, K-439), end to end: the Slack card of the Connections page, and work started from
 * Slack that is seen in Studio.
 *
 * Real: the server, its Socket Mode client, the page. Made up: Slack (a server of this test on a
 * port the system gives, HTTP and WebSocket, `apps/server/test/slack-fake.ts`) and the model (the
 * scripted provider). The tokens are kept in memory, never in the OS keychain; nothing reaches
 * slack.com.
 */

const AYSE = { id: 'U0AYSE', email: 'ayse@example.test' };
const BORA = { id: 'U0BORA', email: 'bora@example.test' };
const CHANNEL = 'C0TEST';
const at = (text: string): string => `<@${FAKE_BOT.userId}> ${text}`;

const test = base.extend<{ slack: FakeSlack }>({
  // eslint-disable-next-line no-empty-pattern
  slack: async ({}, use) => {
    const slack = await startFakeSlack();
    slack.members.set(AYSE.id, { email: AYSE.email });
    slack.members.set(BORA.id, { email: BORA.email });
    await use(slack);
    await slack.close();
  },
  studioEnv: async ({ slack }, use) => {
    await use({
      STUDIO_SLACK_TEST_MODE: '1',
      STUDIO_SLACK_API_BASE: slack.apiBase,
      STUDIO_E2E_MEMORY_SECRETS: '1',
    });
  },
});

const sectionOf = (message: FakeMessage | undefined): string =>
  (message?.blocks ?? [])
    .flatMap((block) => {
      const text = (block.text as { text?: string } | undefined)?.text;
      return text === undefined ? [] : [text];
    })
    .join('\n') ||
  (message?.text ?? '');
const buttonsOf = (message: FakeMessage | undefined) =>
  (message?.blocks ?? []).flatMap((block) =>
    Array.isArray(block.elements)
      ? (block.elements as { action_id?: string; url?: string; text?: { text: string } }[])
      : [],
  );
const thread = (slack: FakeSlack, ts: string): FakeMessage[] =>
  slack.messages.filter((message) => message.threadTs === ts);

/** Enters the list and the two tokens on the card, and waits for the connection. */
async function connect(page: Page): Promise<void> {
  await gotoConnected(page, '/connections');
  const panel = page.getByTestId('slack-panel');
  await panel.getByTestId('slack-allowed-input').fill(AYSE.email);
  await panel.getByTestId('slack-allowed-save').click();
  await expect(panel.getByTestId('slack-notice')).toHaveText('Liste kaydedildi.');
  await panel.getByTestId('slack-bot-token').fill(FAKE_BOT_TOKEN);
  await panel.getByTestId('slack-app-token').fill(FAKE_APP_TOKEN);
  await panel.getByTestId('slack-save').click();
  await expect(panel.getByTestId('slack-state')).toHaveText(`Bağlı · ${FAKE_TEAM.name}`);
}

test('the Slack card: tokens are written and never shown; the state follows the connection', async ({
  page,
  studio,
  slack,
  issues,
}) => {
  const bodies: string[] = [];
  page.on('response', (response) => {
    if (response.url().includes('/api/'))
      void response
        .text()
        .then((text) => bodies.push(text))
        .catch(() => undefined);
  });
  await gotoConnected(page, '/connections');
  const panel = page.getByTestId('slack-panel');
  const state = panel.getByTestId('slack-state');
  await expect(state).toHaveText('Bağlı değil');
  await expect(panel.getByTestId('slack-test')).toBeDisabled();
  await expect(panel.getByTestId('slack-save')).toBeDisabled();
  // The steps and the manifest are there before anything is entered.
  await expect(panel.getByTestId('slack-steps').getByRole('listitem')).toHaveCount(6);
  await expect(panel.getByTestId('slack-steps')).toContainText('"socket_mode_enabled": true');
  expect(blocking(await scan(page, 'slack-card-off'))).toEqual([]);

  // Tokens without anybody on the list: saved, and the card says what the connection waits for.
  await panel.getByTestId('slack-bot-token').fill(FAKE_BOT_TOKEN);
  await panel.getByTestId('slack-app-token').fill(FAKE_APP_TOKEN);
  await panel.getByTestId('slack-save').click();
  await expect(state).toHaveText('Bağlanamıyor');
  await expect(panel.getByTestId('slack-state-body')).toContainText('En az bir e-posta adresi');
  await expect(panel.getByTestId('slack-bot-token')).toHaveCount(0);
  expect(slack.opened()).toBe(0);

  // A bad entry is named and not sent; a good list opens the connection.
  const list = panel.getByTestId('slack-allowed-input');
  await list.fill('ayse');
  await panel.getByTestId('slack-allowed-save').click();
  await expect(panel.getByRole('alert')).toHaveText('“ayse” bir e-posta adresi değil.');
  await list.fill(` ${AYSE.email.toUpperCase()} `);
  await panel.getByTestId('slack-allowed-save').click();
  await expect(state).toHaveText(`Bağlı · ${FAKE_TEAM.name}`);
  await expect(list).toHaveValue(AYSE.email);
  await expect.poll(() => slack.connections()).toBe(1);

  await panel.getByTestId('slack-test').click();
  const result = panel.getByTestId('slack-test-result');
  await expect(result).toHaveAttribute('data-ok', 'true');
  await expect(result).toContainText(FAKE_TEAM.name);
  expect(blocking(await scan(page, 'slack-card-connected'))).toEqual([]);

  // With the keyboard: the removal question opens on the safe choice and Esc gives it up.
  await panel.getByTestId('slack-remove').focus();
  await page.keyboard.press('Enter');
  const confirm = panel.getByTestId('slack-remove-confirm');
  await expect(confirm.getByTestId('slack-remove-confirm-cancel')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(panel.getByTestId('slack-remove')).toBeFocused();

  // A reload reads the same state from the server; the tokens are in no answer and not on the page.
  await page.reload();
  await expect(state).toHaveText(`Bağlı · ${FAKE_TEAM.name}`);
  const overview = await getJson(`${studio.url}/api/slack`);
  expect(SlackOverview.parse(overview.body)).toMatchObject({
    botTokenStored: true,
    appTokenStored: true,
    state: 'connected',
  });
  const seen = [...bodies, JSON.stringify(overview.body), await page.content()].join('\n');
  for (const token of [FAKE_BOT_TOKEN, FAKE_APP_TOKEN]) expect(seen).not.toContain(token);

  // Removing closes the connection.
  await panel.getByTestId('slack-remove').click();
  await confirm.getByRole('button', { name: 'Kaldır' }).click();
  await expect(state).toHaveText('Bağlı değil');
  await expect.poll(() => slack.connections()).toBe(0);
  expect(issues.all()).toEqual([]);
});

test('a mention in Slack is a conversation in Studio: status, question, answer and result', async ({
  page,
  studio,
  slack,
}) => {
  await connect(page);

  // Somebody who is not on the list is told so, alone, and nothing starts.
  slack.mention({ user: BORA.id, channel: CHANNEL, text: at('ben de deneyeyim') });
  await expect.poll(() => slack.ephemerals.length).toBe(1);
  expect(slack.ephemerals[0]).toMatchObject({ user: BORA.id });
  expect(slack.messages).toHaveLength(0);

  // Ayşe's mention: seen (the eyes), one status message with the way to Studio, then the answer.
  const first = slack.mention({
    user: AYSE.id,
    channel: CHANNEL,
    text: at('giriş sayfasını anlat'),
  });
  await expect.poll(() => thread(slack, first.ts).length).toBe(2);
  expect(slack.reactions).toEqual([{ channel: CHANNEL, timestamp: first.ts, name: 'eyes' }]);
  const [status, answer] = thread(slack, first.ts);
  await expect.poll(() => sectionOf(status)).toContain('Bitti');
  expect(sectionOf(answer)).toBe('yanıt: giriş sayfasını anlat');
  const watch = buttonsOf(status).find((button) => button.url !== undefined);
  expect(watch?.url).toMatch(new RegExp(`^${studio.url}/c/[0-9a-f-]{36}$`));
  expect(buttonsOf(status).map((button) => button.action_id)).not.toContain('studio_stop');

  // The link opens that conversation in Studio, as the person's own.
  await gotoConnected(page, new URL(watch!.url!).pathname);
  await expect(userMessages(page)).toHaveText(['Sen: giriş sayfasını anlat']);

  // The agent asks: a separate message in the thread; the opener answers in Slack's window.
  slack.mention({
    user: AYSE.id,
    channel: CHANNEL,
    text: at('[[ask]] hangi hesapla'),
    threadTs: first.ts,
  });
  await expect.poll(() => thread(slack, first.ts).length).toBeGreaterThanOrEqual(3);
  const question = thread(slack, first.ts).find((message) => /soru/i.test(sectionOf(message)))!;
  expect(question, 'the question message').toBeDefined();
  const open = buttonsOf(question).find((button) => button.action_id === 'studio_write');
  expect(open?.text?.text).toBe('Yanıtla');
  await expect.poll(() => sectionOf(status)).toContain('Senden yanıt bekliyor');
  // Seen in Studio too, on the page that is already open.
  await expect(userMessages(page)).toHaveCount(2);

  // Somebody else's press changes nothing.
  slack.click({ user: BORA.id, message: question, actionId: 'studio_write' });
  await expect.poll(() => slack.ephemerals.length).toBe(2);
  expect(slack.views).toHaveLength(0);

  slack.click({ user: AYSE.id, message: question, actionId: 'studio_write' });
  await expect.poll(() => slack.views.length).toBe(1);
  const { view } = slack.views[0]!;
  const blocks = view.blocks as {
    block_id: string;
    element: { type: string; options?: { value: string }[] };
  }[];
  const values = Object.fromEntries(
    blocks.map(({ block_id: id, element }) => [
      id,
      {
        v:
          element.type === 'plain_text_input'
            ? { type: element.type, value: 'Slack’ten gelen yanıt' }
            : element.type === 'multi_static_select'
              ? { type: element.type, selected_options: [element.options![0]] }
              : { type: element.type, selected_option: element.options![0] },
      },
    ]),
  );
  slack.submit({ user: AYSE.id, view, values });
  await expect.poll(() => sectionOf(question)).toMatch(/^\*Yanıtlandı\*/);
  expect(buttonsOf(question)).toEqual([]);
  // The answer went on in the same conversation, and the page shows it without a reload.
  await expect(page.getByText('Slack’ten gelen yanıt').first()).toBeVisible();

  // Only this person's conversation exists; nothing of Slack's tokens is in what Slack was sent.
  const sent = JSON.stringify([slack.messages, slack.calls.map((call) => call.args)]);
  for (const token of [FAKE_BOT_TOKEN, FAKE_APP_TOKEN]) expect(sent).not.toContain(token);
});

test('Slack drops the connection: Studio comes back by itself and goes on', async ({
  page,
  slack,
}) => {
  await connect(page);
  slack.drop();
  await expect.poll(() => slack.opened(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  await expect.poll(() => slack.connections()).toBe(1);
  const { ts } = slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('koptuktan sonra') });
  await expect.poll(() => thread(slack, ts).length).toBe(2);
  // The same event delivered again (Slack's retry) starts nothing new.
  const before = slack.messages.length;
  const again = slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('bir kez') });
  slack.mention({
    user: AYSE.id,
    channel: CHANNEL,
    text: at('bir kez'),
    ts: again.ts,
    eventId: again.eventId,
  });
  await expect.poll(() => thread(slack, again.ts).length).toBe(2);
  await page.waitForTimeout(300);
  expect(slack.messages.length).toBe(before + 2);
  await page.reload();
  await expect(page.getByTestId('slack-panel').getByTestId('slack-state')).toHaveText(
    `Bağlı · ${FAKE_TEAM.name}`,
  );
});
