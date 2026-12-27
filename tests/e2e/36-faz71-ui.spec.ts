import type { Locator, Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { ConversationJiraContext } from '../../packages/contracts/src/index.ts';
import { startJiraMock, type JiraMock } from '../fixtures/jira-mock/server.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { conversationId, exchange, serverConversation } from './helpers/chat.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  openRunPanel,
  serverRuns,
  startTarget,
  stopTarget,
} from './helpers/faz4.ts';
import {
  addConnection,
  connectionRow,
  MOCK_TOKEN,
  readIssue,
  replySettled,
  sendMessage,
  typeInComposer,
} from './helpers/faz7.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';
import { JIRA_MOCK_PORT_2, REPO_ROOT } from './helpers/server.ts';

/**
 * FAZ 7.1, the interface side, against the mock Jira and the scripted model (no real Jira, no
 * real Claude):
 *  - E-02 (K-150): the open questions an agent stored with `jira.criteria.propose` are answered
 *    by the user in the conversation and in the Jira panel; the answer reaches the model as the
 *    user's message; "answered" comes from the server's record and survives a reload (#147:
 *    the read cards of the conversation are back too);
 *  - #148 the site choice is a radio group for the keyboard;
 *  - #149 the focus after a connection is deleted; #150 a token is replaced without the e-mail;
 *  - #155 the text the reader looks at stays in place when the Jira panel opens;
 *  - #160 a rerun request whose answer was lost is sent again under the same key: one run.
 * Pictures go to docs/screenshots/phase-07-1 with STUDIO_UPDATE_SCREENSHOTS=1, otherwise to
 * test-results/screenshots.
 */
test.use({ studioJira: true });
test.describe.configure({ timeout: 150_000 });

const SHOT_DIR =
  process.env.STUDIO_UPDATE_SCREENSHOTS === '1'
    ? path.join(REPO_ROOT, 'docs/screenshots/phase-07-1')
    : path.join(REPO_ROOT, 'test-results/screenshots');
mkdirSync(SHOT_DIR, { recursive: true });
const shot = (name: string, size: string) => path.join(SHOT_DIR, `${name}-${size}.png`);

const SIZES = [
  { name: '1440x900', width: 1440, height: 900, narrow: false },
  { name: '390x844', width: 390, height: 844, narrow: true },
] as const;

const card = (page: Page, key: string): Locator =>
  page.locator(`[data-testid="jira-card"][data-key="${key}"]`);

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

async function context(baseUrl: string, id: string): Promise<ConversationJiraContext> {
  const { status, body } = await getJson(`${baseUrl}/api/conversations/${id}/jira`);
  expect(status).toBe(200);
  return ConversationJiraContext.parse(body);
}

/** A conversation whose focus is DEMO-1 and whose agent stored two open questions about it. */
async function conversationWithQuestions(page: Page, baseUrl: string): Promise<string> {
  await gotoConnected(page, '/');
  await exchange(page, 'Jira kaydına bakacağım', 1);
  const id = await conversationId(page);
  await readIssue(baseUrl, 'DEMO-1', { conversationId: id });
  await sendMessage(baseUrl, id, 'Kriterleri çıkar [[jira-propose:DEMO-1]]');
  await replySettled(baseUrl, id);
  return id;
}

for (const size of SIZES) {
  test.describe(`at ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`E-02 the open questions of the agent are answered in the conversation and the panel; the model gets the answer as the user's message (${size.name})`, async ({
      page,
      studio,
    }) => {
      await addConnection(studio);
      const id = await conversationWithQuestions(page, studio.url);
      const stored = await context(studio.url, id);
      const questions = stored.questions.filter((question) => question.origin === 'agent');
      expect(questions).toHaveLength(2);
      expect(stored.answers).toEqual([]);

      // Storing is not asking: the conversation says so where it happened.
      const notice = page.getByTestId('jira-chat-questions');
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('data-open', '2');
      await expect(notice.getByTestId('jira-chat-question')).toHaveCount(2);
      await expect(notice).toContainText('Hangi ortamda sınanacak');
      await notice.scrollIntoViewIfNeeded();
      await settle(page);
      await page.screenshot({ path: shot('e02-chat-questions', size.name) });
      expect(blocking(await scan(page, `e02-chat-${size.name}`))).toEqual([]);

      // The first one is answered in the conversation.
      const first = notice.locator(`[data-question-id="${questions[0]!.id}"]`).first();
      await first.getByTestId('jira-chat-answer-input').fill('Hazırlık ortamında');
      await first.getByTestId('jira-chat-answer-submit').click();
      const lastUser = async () =>
        JSON.stringify(
          (await serverConversation(studio.url, id)).messages
            .filter((message) => message.role === 'user')
            .at(-1)?.parts ?? [],
        );
      await expect.poll(lastUser, { timeout: 15_000 }).toContain('Hazırlık ortamında');
      await replySettled(studio.url, id);
      const said = await lastUser();
      expect(said).toContain('Jira açık sorusuna yanıtım');
      expect(said).toContain(questions[0]!.id);
      // The scripted model echoes its prompt: the answer reached it as the user's message.
      const reply = (await serverConversation(studio.url, id)).messages.at(-1)!;
      expect(reply.role).toBe('assistant');
      expect(JSON.stringify(reply.parts)).toContain('Hazırlık ortamında');
      await expect(notice).toHaveAttribute('data-open', '1');
      const answered = notice.getByTestId('jira-chat-answered');
      await expect(answered).toHaveCount(1);
      await expect(answered).toContainText('Yanıtlandı');
      await expect(answered).toContainText('Sen yanıtladın');

      // The second one in the Jira panel of the issue.
      await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
      if (size.narrow) await expect(page.getByTestId('workspace-layer')).toBeVisible();
      const panel = page.getByTestId('jira-panel');
      await expect(panel).toBeVisible();
      const open = panel.locator(
        `[data-testid="jira-question"][data-question-id="${questions[1]!.id}"]`,
      );
      await expect(open).toHaveAttribute('data-answered', 'false');
      await expect(
        panel.locator(`[data-testid="jira-question"][data-question-id="${questions[0]!.id}"]`),
      ).toHaveAttribute('data-answered', 'true');
      await open
        .getByTestId('jira-question-answer-input')
        .fill('Deneme hesabıyla: ayse@example.test');
      await open.getByTestId('jira-question-answer-submit').click();
      await expect(open).toHaveAttribute('data-answered', 'true');
      await expect(open.getByTestId('jira-question-answered')).toContainText('Deneme hesabıyla');
      await replySettled(studio.url, id);
      await open.scrollIntoViewIfNeeded();
      await settle(page);
      await page.screenshot({ path: shot('e02-panel-answered', size.name) });
      expect(blocking(await scan(page, `e02-panel-${size.name}`))).toEqual([]);
      await expectNoSidewaysScroll(page);

      // The server's record: two answers, by the user, each with the message that carried it.
      const after = await context(studio.url, id);
      expect(after.answers.map((answer) => answer.questionId).sort()).toEqual(
        questions.map((question) => question.id).sort(),
      );
      const userIds = new Set(
        (await serverConversation(studio.url, id)).messages
          .filter((message) => message.role === 'user')
          .map((message) => message.id),
      );
      for (const answer of after.answers) expect(userIds.has(answer.userMessageId)).toBe(true);

      // After a reload: answered, and the read card of the conversation is still there (#147).
      await page.reload();
      await expect(page.getByTestId('connection-status')).toHaveAttribute(
        'data-state',
        'connected',
      );
      if (size.narrow && (await page.getByTestId('view-chat').isVisible()))
        await page.getByTestId('view-chat').click();
      await expect(card(page, 'DEMO-1')).toHaveCount(1);
      await expect(page.getByTestId('jira-chat-questions')).toHaveAttribute('data-open', '0');
      await expect(
        page.getByTestId('jira-chat-questions').getByTestId('jira-chat-answered'),
      ).toHaveCount(2);
    });
  });
}

test('#147 every read card of a conversation comes back after a reload, not only the focus', async ({
  page,
  studio,
}) => {
  await addConnection(studio);
  await gotoConnected(page, '/');
  await exchange(page, 'İki kayda bakacağım', 1);
  const id = await conversationId(page);
  await readIssue(studio.url, 'DEMO-1', { conversationId: id });
  await readIssue(studio.url, 'DEMO-2', { conversationId: id });
  await expect(card(page, 'DEMO-2')).toHaveCount(1);
  await page.reload();
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
  // The focus moved to DEMO-2; the DEMO-1 card was lost on reload before FAZ 7.1.
  await expect(card(page, 'DEMO-1')).toHaveCount(1);
  await expect(card(page, 'DEMO-2')).toHaveCount(1);
});

test.describe('two sites', () => {
  let second: JiraMock | undefined;
  test.beforeEach(async () => {
    second = await startJiraMock({ port: JIRA_MOCK_PORT_2 });
  });
  test.afterEach(async () => {
    await second?.close();
    second = undefined;
  });

  test('#148 the site choice is one tab stop; the arrows move the choice', async ({
    page,
    studio,
  }) => {
    await addConnection(studio, 'cloud', { accountLabel: 'Birinci site' });
    await addConnection(studio, 'cloud', { accountLabel: 'İkinci site', baseUrl: second!.url });
    await gotoConnected(page, '/');
    await exchange(page, 'Jira kaydına bakacağım', 1);
    await typeInComposer(page, 'DEMO-1 kaydını oku');
    const item = page.getByTestId('jira-mention').filter({ hasText: 'DEMO-1' });
    await expect(item).toHaveAttribute('data-status', 'ambiguous');
    const radios = item.getByRole('radio');
    await expect(radios).toHaveCount(2);
    await expect(radios.nth(0)).toHaveAttribute('tabindex', '0');
    await expect(radios.nth(1)).toHaveAttribute('tabindex', '-1');
    await radios.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(radios.nth(1)).toBeFocused();
    await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true');
    await expect(item.getByTestId('jira-mention-read')).toBeEnabled();
    await page.keyboard.press('ArrowRight');
    await expect(radios.nth(0)).toBeFocused();
    await expect(radios.nth(0)).toHaveAttribute('aria-checked', 'true');
    // Tab leaves the group in one step.
    await page.keyboard.press('Tab');
    await expect(radios.nth(1)).not.toBeFocused();
  });
});

test('#149 #150 the focus after a delete, and a token replaced without the e-mail', async ({
  page,
  studio,
}) => {
  const connection = await addConnection(studio);
  await gotoConnected(page, '/connections');
  const row = connectionRow(page, connection.id);
  await expect(row).toBeVisible();

  // #150: the e-mail can be left empty; the stored one stays and the check says connected.
  await row.getByTestId(`jira-connection-${connection.id}-credential-open`).click();
  await expect(row).toContainText('Boş bırakırsan');
  await row.getByTestId(`jira-connection-${connection.id}-credential-token`).fill(MOCK_TOKEN);
  await row.getByTestId(`jira-connection-${connection.id}-credential-submit`).click();
  await expect(row.getByTestId(`jira-connection-${connection.id}-notice`)).toContainText(
    'Belirteç kaydedildi',
  );
  await expect(row).toHaveAttribute('data-state', 'connected');

  // #149: deleting puts the focus on "Bağlantı ekle", not on the page body.
  await row.getByTestId(`jira-connection-${connection.id}-remove`).click();
  await row.getByTestId(`jira-connection-${connection.id}-remove-confirm-accept`).click();
  await expect(page.getByTestId('jira-notice')).toBeVisible();
  await expect(page.getByTestId('jira-add-open')).toBeFocused();
});

test('#155 opening the Jira panel does not move the text the reader is looking at', async ({
  page,
  studio,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await addConnection(studio);
  await gotoConnected(page, '/');
  await exchange(page, 'Jira kaydına bakacağım', 1);
  const id = await conversationId(page);
  await readIssue(studio.url, 'DEMO-1', { conversationId: id });
  await expect(card(page, 'DEMO-1')).toHaveCount(1);
  for (let n = 2; n <= 7; n += 1)
    await exchange(page, `Uzun bir ileti ${n}: ${'kelime '.repeat(60)}`, n);
  // The reader scrolls back to the card, so that it stands in the middle of the view.
  const scroller = page.getByTestId('message-scroller');
  await card(page, 'DEMO-1').evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await scroller.evaluate((element) => element.scrollBy(0, -1));
  await page.waitForTimeout(300);
  const top = () =>
    card(page, 'DEMO-1').evaluate(
      (element) =>
        element.getBoundingClientRect().top -
        document.querySelector('[data-testid="message-scroller"]')!.getBoundingClientRect().top,
    );
  const before = await top();
  await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
  await expect(page.getByTestId('jira-panel')).toBeVisible();
  await page.waitForTimeout(500);
  expect(Math.abs((await top()) - before)).toBeLessThan(24);
  await settle(page);
  await page.screenshot({ path: shot('155-panel-open-anchor', '1440x900') });
});

test.describe('rerun', () => {
  let target: TargetApp | undefined;
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });

  test('#160 a rerun whose answer was lost is asked again under the same key: one rerun, not two', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const source = await finishedRun(studio.url, 'run-api');
    await gotoConnected(page, `/runs/${source.id}`);
    const section = page.getByTestId('run-rerun');
    await expect(section.getByTestId('run-rerun-start')).toBeEnabled();

    // The server gets the first request and starts the run; its answer never arrives.
    const keys: string[] = [];
    let lose = true;
    await page.route(`**/api/test-runs/${source.id}/rerun`, async (route) => {
      const body = route.request().postDataJSON() as { clientRequestId?: string };
      keys.push(body.clientRequestId ?? '');
      if (!lose) return route.continue();
      lose = false;
      await route.fetch();
      await route.abort('connectionreset');
    });
    await section.getByTestId('run-rerun-start').click();
    await expect(page.getByTestId('run-rerun-error')).toBeVisible();
    await section.getByTestId('run-rerun-start').click();
    await expect(page.getByTestId('run-rerun-started')).toBeVisible();

    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^[0-9a-f-]{8,}$/);
    expect(keys[1]).toBe(keys[0]);
    const reruns = (await serverRuns(studio.url)).filter((run) => run.rerunOf === source.id);
    expect(reruns).toHaveLength(1);
    await expect(page.getByTestId('run-rerun-started')).toContainText(reruns[0]!.id);
  });
});

test.describe('#100 moderate axe findings on the main screens', () => {
  let target: TargetApp | undefined;
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });

  /** The moderate rules #100 counted: none of them is left on a main screen. */
  const MODERATE = ['heading-order', 'page-has-heading-one', 'region', 'landmark-unique'];

  test('no heading-order, page-has-heading-one or region finding on the main screens', async ({
    page,
    studio,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await addConnection(studio);
    await createEnvironment(studio.url);
    const run = await finishedRun(studio.url, 'run-login-fail');
    const found: { screen: string; id: string; nodes: string[] }[] = [];
    const check = async (screen: string) => {
      await settle(page);
      for (const violation of await scan(page, `100-${screen}`))
        if (MODERATE.includes(violation.id))
          found.push({ screen, id: violation.id, nodes: violation.html });
    };

    await gotoConnected(page, '/');
    await check('new-conversation');
    await exchange(page, 'Jira kaydına bakacağım', 1);
    const id = await conversationId(page);
    await readIssue(studio.url, 'DEMO-1', { conversationId: id });
    await expect(card(page, 'DEMO-1')).toHaveCount(1);
    await check('conversation');
    await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
    await expect(page.getByTestId('jira-panel')).toBeVisible();
    await check('conversation-jira-panel');

    for (const [screen, url] of [
      ['connections', '/connections'],
      ['runs', '/runs'],
      ['run', `/runs/${run.id}`],
      ['report', `/runs/${run.id}/report`],
      ['skills', '/skills'],
      ['agents', '/agents'],
      ['environments', '/environments'],
      ['reports', '/reports'],
    ] as const) {
      await gotoConnected(page, url);
      await page.waitForTimeout(500);
      await check(screen);
    }
    // The run matrix of a failed run (#100's example: a heading that skips a level).
    await gotoConnected(page, `/runs/${run.id}`);
    for (const kind of ['test_matrix', 'execution_timeline', 'evidence_viewer'] as const) {
      await openRunPanel(page, kind);
      await page.waitForTimeout(400);
      await check(`run-${kind}`);
    }
    console.log(`[#100] ${JSON.stringify(found, null, 2)}`);
    expect(found).toEqual([]);
  });
});
