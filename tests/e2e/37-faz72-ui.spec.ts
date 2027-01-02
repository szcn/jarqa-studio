import type { Locator, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  AgentQuestion,
  ConversationDetail,
  ConversationJiraContext,
  messageText,
  SendAccepted,
} from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { assistantMessages, userMessages } from './helpers/chat.ts';
import {
  expectNoSidewaysScroll,
  postJson,
  serverAgent,
  serverSkill,
  statusOf,
} from './helpers/faz3.ts';
import { addConnection, readIssue, replySettled } from './helpers/faz7.ts';
import { DRAFT_AGENT_NAME, DRAFT_SKILL_NAME } from './helpers/fixture-library.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';
import { REPO_ROOT } from './helpers/server.ts';

/**
 * FAZ 7.2, the interface side of the three contract additions, in a real browser against the
 * real server with the scripted model (no real Claude, no real Jira, no mocked route):
 *  - K-179 (#175) the save approval card: name, kind, "old → new" revision, tool and skill
 *    names from the question; "Kaydet" / "Kaydetme" through the card's endpoint; the decision
 *    read back from `approval.decision`; the save done (or not) by the real gate;
 *  - K-178 (#174) the usage line of a reply that delegated: one row per agent, the numbers of
 *    `usage.delegated.byAgent` as the server holds them;
 *  - K-180 (#190) a Jira rule question whose answer message is edited and sent again: "Yanıt
 *    geçersiz kaldı", the history, and a new answer the server accepts.
 * Pictures go to docs/screenshots/phase-07 with STUDIO_UPDATE_SCREENSHOTS=1 (new names only),
 * otherwise to test-results/screenshots.
 */
test.describe.configure({ timeout: 120_000 });

const SHOT_DIR =
  process.env.STUDIO_UPDATE_SCREENSHOTS === '1'
    ? path.join(REPO_ROOT, 'docs/screenshots/phase-07')
    : path.join(REPO_ROOT, 'test-results/screenshots');
mkdirSync(SHOT_DIR, { recursive: true });
const shot = (name: string, size: string) => path.join(SHOT_DIR, `faz72-${name}-${size}.png`);

const SIZES = [
  { name: '1440x900', width: 1440, height: 900, narrow: false },
  { name: '390x844', width: 390, height: 844, narrow: true },
] as const;

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

async function idle(baseUrl: string, conversationId: string): Promise<ConversationDetail> {
  let detail: ConversationDetail | undefined;
  await expect
    .poll(
      async () => {
        const { status, body } = await getJson(`${baseUrl}/api/conversations/${conversationId}`);
        if (status !== 200) return false;
        detail = ConversationDetail.parse(body);
        return (
          detail.conversation.activeMessageId === null &&
          detail.messages.at(-1)?.role === 'assistant'
        );
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  return detail!;
}

/** A new conversation with that agent, started over the API; resolves when the reply ended. */
async function start(baseUrl: string, text: string, agentId: string): Promise<SendAccepted> {
  const { status, body } = await postJson(`${baseUrl}/api/conversations`, {
    text,
    clientRequestId: randomUUID(),
    agentId,
  });
  expect(status).toBe(202);
  const accepted = SendAccepted.parse(body);
  await idle(baseUrl, accepted.conversation.id);
  return accepted;
}

/** Opens the conversation; on the phone the chat view, whatever the workspace opened. */
async function openConversation(page: Page, id: string, narrow: boolean): Promise<void> {
  await gotoConnected(page, `/c/${id}`);
  if (narrow && (await page.getByTestId('view-chat').isVisible()))
    await page.getByTestId('view-chat').click();
}

/** The conversation's one save approval question, as the server holds it now. */
async function serverApproval(baseUrl: string, conversationId: string) {
  const detail = ConversationDetail.parse(
    (await getJson(`${baseUrl}/api/conversations/${conversationId}`)).body,
  );
  const part = detail.messages
    .flatMap((message) => message.parts)
    .find((entry) => entry.type === 'question');
  expect(part?.type).toBe('question');
  const question = AgentQuestion.parse(
    (await getJson(`${baseUrl}/api/questions/${part!.type === 'question' ? part!.questionId : ''}`))
      .body,
  );
  const approval = question.questions[0]!.approval!;
  expect(approval).toBeDefined();
  return { question, approval };
}

const lastReplyText = async (baseUrl: string, conversationId: string) =>
  messageText((await idle(baseUrl, conversationId)).messages.at(-1)!);

/**
 * The approval card in the conversation. On a wide screen the same question is also open as a
 * workspace panel (the same component); the tests act on the one in the conversation.
 */
const chatCard = (page: Page): Locator => page.getByTestId('question').getByTestId('save-approval');

/** The names a card list shows (`data-name` of each item), in order. */
const names = (list: Locator) =>
  list.locator('li').evaluateAll((items) => items.map((item) => item.getAttribute('data-name')));

/** The card says what the server put on the question; nothing else is asked for it. */
async function expectCardMatches(
  card: Locator,
  approval: Awaited<ReturnType<typeof serverApproval>>['approval'],
): Promise<void> {
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-kind', approval.kind);
  await expect(card.getByTestId('save-approval-name')).toHaveText(approval.name);
  await expect(card.getByTestId('save-approval-kind')).toHaveText(
    approval.kind === 'agent' ? 'Ajan' : 'Skill',
  );
  expect(approval.targetRevision).toBeDefined();
  await expect(card.getByTestId('save-approval-version')).toHaveText(
    (approval.currentRevision ?? null) === null
      ? `yeni · r${approval.targetRevision}`
      : `r${approval.currentRevision} → r${approval.targetRevision}`,
  );
  const tools = card.getByTestId('save-approval-tool-list');
  await expect(tools).toHaveAttribute('data-count', String(approval.tools!.length));
  if (approval.tools!.length === 0) await expect(tools).toHaveText('yok');
  else expect(await names(tools)).toEqual(approval.tools);
  const skills = card.getByTestId('save-approval-skill-list');
  if (approval.kind === 'skill' && approval.skills!.length === 0)
    await expect(skills).toHaveCount(0);
  else if (approval.skills!.length === 0) await expect(skills).toHaveText('yok');
  else expect(await names(skills)).toEqual(approval.skills);
}

/** Every answer the page sends to a question endpoint: the values of the request body. */
function trackAnswers(page: Page): string[] {
  const values: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !/\/api\/questions\/[^/]+\/answer$/.test(request.url()))
      return;
    const body = request.postDataJSON() as { answers?: Array<{ value?: string }> };
    for (const answer of body.answers ?? []) values.push(answer.value ?? '');
  });
  return values;
}

for (const size of SIZES) {
  test.describe(`at ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`K-179 the save approval card of a skill draft: name, kind, "yeni · r1", tools; "Kaydet" saves through the real gate, and the next draft says "r1 → r2" (${size.name})`, async ({
      page,
      studio,
    }) => {
      const sent = trackAnswers(page);
      const accepted = await start(
        studio.url,
        '[[skill-draft]] [[save-approval]]',
        'skill-architect',
      );
      const id = accepted.conversation.id;
      const asked = await serverApproval(studio.url, id);
      expect(asked.approval).toMatchObject({
        kind: 'skill',
        name: DRAFT_SKILL_NAME,
        targetRevision: 1,
        currentRevision: null,
      });
      expect(await statusOf(`${studio.url}/api/skills/${DRAFT_SKILL_NAME}`)).toBe(404);

      await openConversation(page, id, size.narrow);
      const card = chatCard(page);
      await expectCardMatches(card, asked.approval);
      await expect(card.getByTestId('save-approval-version')).toHaveText('yeni · r1');
      await expect(card.getByTestId('save-approval-approve')).toHaveText('Kaydet');
      await expect(card.getByTestId('save-approval-decline')).toHaveText('Kaydetme');
      await card.scrollIntoViewIfNeeded();
      await settle(page);
      await page.screenshot({ path: shot('save-approval-skill', size.name) });
      expect(blocking(await scan(page, `save-approval-${size.name}`))).toEqual([]);
      await expectNoSidewaysScroll(page);

      // "Kaydet" asks once more; the confirmed answer is the server's option, word for word.
      await card.getByTestId('save-approval-approve').click();
      expect(sent).toEqual([]);
      const confirm = card.getByTestId('save-approval-confirm');
      await expect(confirm).toBeVisible();
      expect(blocking(await scan(page, `save-approval-confirm-${size.name}`))).toEqual([]);
      await confirm.getByTestId('save-approval-confirm-accept').click();

      const said = `Kaydedildi: "${DRAFT_SKILL_NAME}" revizyon 1.`;
      await expect.poll(() => lastReplyText(studio.url, id), { timeout: 20_000 }).toBe(said);
      await expect(assistantMessages(page).last()).toContainText(said);
      expect(sent).toEqual(['Kaydet']);
      // The skill is really there, and the decision is the server's field.
      expect((await serverSkill(studio.url, DRAFT_SKILL_NAME)).skill.revision).toBe(1);
      const decided = await serverApproval(studio.url, id);
      expect(decided.question.status).toBe('answered');
      expect(decided.approval.decision).toBe('approve');
      const outcome = card.getByTestId('save-approval-outcome');
      await expect(outcome).toHaveAttribute('data-decision', 'approved');
      await expect(outcome).toContainText('Kaydedildi: revizyon 1');
      await expect(card.getByTestId('save-approval-approve')).toHaveCount(0);
      await card.scrollIntoViewIfNeeded();
      await settle(page);
      await page.screenshot({ path: shot('save-approval-saved', size.name) });
      expect(blocking(await scan(page, `save-approval-saved-${size.name}`))).toEqual([]);

      // After a reload the card still reads the decision from the server.
      await page.reload();
      await expect(page.getByTestId('connection-status')).toHaveAttribute(
        'data-state',
        'connected',
      );
      if (size.narrow && (await page.getByTestId('view-chat').isVisible()))
        await page.getByTestId('view-chat').click();
      await expect(chatCard(page).getByTestId('save-approval-outcome')).toHaveAttribute(
        'data-decision',
        'approved',
      );

      // A draft over the saved skill: the card says which revision it replaces.
      const again = await start(
        studio.url,
        '[[skill-draft-v2]] [[save-approval]]',
        'skill-architect',
      );
      const update = await serverApproval(studio.url, again.conversation.id);
      expect(update.approval).toMatchObject({ targetRevision: 2, currentRevision: 1 });
      await openConversation(page, again.conversation.id, size.narrow);
      const second = chatCard(page);
      await expectCardMatches(second, update.approval);
      await expect(second.getByTestId('save-approval-version')).toHaveText('r1 → r2');
      await second.scrollIntoViewIfNeeded();
      await settle(page);
      await page.screenshot({ path: shot('save-approval-update', size.name) });
    });

    test(`K-178 the usage line of a reply that delegated lists the server's byAgent rows (${size.name})`, async ({
      page,
      studio,
    }) => {
      const accepted = await start(studio.url, '[[agent-run:ui-test-expert]]', 'qa-orchestrator');
      const id = accepted.conversation.id;
      const detail = await idle(studio.url, id);
      const answer = detail.messages.find(
        (message) => message.id === accepted.assistantMessage.id,
      )!;
      const delegated = answer.usage!.delegated!;
      const rows = delegated.byAgent!;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0]).toMatchObject({ agentId: 'ui-test-expert', runs: 1, unreportedRuns: 0 });

      await openConversation(page, id, size.narrow);
      const usage = page
        .locator(`[data-testid="message"][data-message-id="${answer.id}"]`)
        .getByTestId('message-usage');
      await expect(usage).toBeVisible();
      await usage.locator('summary').click();
      const shown = usage.getByTestId('message-usage-agent');
      await expect(shown).toHaveCount(rows.length);
      const number = (value: number) => new Intl.NumberFormat('tr-TR').format(value);
      for (const [index, row] of rows.entries()) {
        const line = shown.nth(index);
        // The server's order, and every number of the row as the server holds it.
        await expect(line).toHaveAttribute('data-agent-id', row.agentId);
        await expect(line).toHaveAttribute('data-runs', String(row.runs));
        await expect(line).toHaveAttribute('data-unreported-runs', String(row.unreportedRuns));
        await expect(line).toHaveAttribute('data-input-tokens', String(row.inputTokens));
        await expect(line).toHaveAttribute('data-output-tokens', String(row.outputTokens));
        await expect(line).toHaveAttribute(
          'data-cache-read-tokens',
          row.cacheReadTokens === undefined ? '' : String(row.cacheReadTokens),
        );
        await expect(line).toHaveAttribute('data-duration-ms', String(row.durationMs));
        // And what a reader sees: the name, the version only if the server gave one, the numbers.
        await expect(line.getByTestId('message-usage-agent-name')).toHaveText(row.agentName);
        if (row.agentVersion === undefined)
          await expect(line.getByTestId('message-usage-agent-version')).toHaveCount(0);
        else
          await expect(line.getByTestId('message-usage-agent-version')).toHaveText(
            `v${row.agentVersion}`,
          );
        await expect(line.getByTestId('message-usage-agent-runs')).toHaveText(
          `${row.runs + row.unreportedRuns} çalıştırma`,
        );
        await expect(line).toContainText(
          `${number(row.inputTokens)} girdi · ${number(row.outputTokens)} çıktı belirteci`,
        );
        if (row.unreportedRuns === 0)
          await expect(line.getByTestId('message-usage-agent-unreported')).toHaveCount(0);
      }
      // The rows add up to the delegated sum the same line shows.
      expect(rows.reduce((sum, row) => sum + row.inputTokens, 0)).toBe(delegated.inputTokens);
      expect(rows.reduce((sum, row) => sum + row.outputTokens, 0)).toBe(delegated.outputTokens);
      await expect(usage.getByTestId('message-usage-delegated')).toContainText(
        number(delegated.inputTokens),
      );
      await expect(usage.getByTestId('message-usage-duration-hint')).toContainText(
        'paralel çalıştırmalarda toplam süre duvar saatini aşabilir',
      );
      await expect(usage).not.toContainText(/USD|\$|₺/);
      await usage.scrollIntoViewIfNeeded();
      await settle(page);
      await page.screenshot({ path: shot('usage-by-agent', size.name) });
      expect(blocking(await scan(page, `usage-by-agent-${size.name}`))).toEqual([]);
      await expectNoSidewaysScroll(page);
    });
  });
}

test.describe('at 1440x900', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('K-179 "Kaydetme" on the card: the agent says "Kaydetmedim." and nothing is saved', async ({
    page,
    studio,
  }) => {
    const sent = trackAnswers(page);
    const accepted = await start(
      studio.url,
      '[[skill-draft]] [[save-approval]]',
      'skill-architect',
    );
    const id = accepted.conversation.id;
    await openConversation(page, id, false);
    const card = chatCard(page);
    await expectCardMatches(card, (await serverApproval(studio.url, id)).approval);
    await card.getByTestId('save-approval-decline').click();

    await expect
      .poll(() => lastReplyText(studio.url, id), { timeout: 20_000 })
      .toBe('Kaydetmedim.');
    await expect(assistantMessages(page).last()).toContainText('Kaydetmedim.');
    expect(sent).toEqual(['Kaydetme']);
    const decided = await serverApproval(studio.url, id);
    expect(decided.question.status).toBe('answered');
    expect(decided.approval.decision).toBe('reject');
    const outcome = card.getByTestId('save-approval-outcome');
    await expect(outcome).toHaveAttribute('data-decision', 'declined');
    await expect(outcome).toContainText('Hiçbir şey kaydedilmedi');
    expect(await statusOf(`${studio.url}/api/skills/${DRAFT_SKILL_NAME}`)).toBe(404);
    expect(blocking(await scan(page, 'save-approval-declined'))).toEqual([]);
  });

  test('K-179 the save approval card of an agent draft lists its tools and skills; "Kaydet" saves the agent', async ({
    page,
    studio,
  }) => {
    const sent = trackAnswers(page);
    const accepted = await start(
      studio.url,
      '[[agent-draft]] [[save-approval:agent]]',
      'qa-orchestrator',
    );
    const id = accepted.conversation.id;
    const asked = await serverApproval(studio.url, id);
    expect(asked.approval).toMatchObject({
      kind: 'agent',
      name: DRAFT_AGENT_NAME,
      targetRevision: 1,
      currentRevision: null,
    });
    expect(await statusOf(`${studio.url}/api/agents/${DRAFT_AGENT_NAME}`)).toBe(404);

    await openConversation(page, id, false);
    const card = chatCard(page);
    await expectCardMatches(card, asked.approval);
    // An agent definition makes its tool list permanent: the card says so beside the list.
    await expect(card.getByTestId('save-approval-tool-list')).toBeVisible();
    await expect(card.getByTestId('save-approval-skill-list')).toBeVisible();
    await expect(card.getByTestId('save-approval-tools')).toContainText('kalıcı kılar');
    await card.scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('save-approval-agent', '1440x900') });
    expect(blocking(await scan(page, 'save-approval-agent'))).toEqual([]);

    await card.getByTestId('save-approval-approve').click();
    await card.getByTestId('save-approval-confirm-accept').click();
    await expect
      .poll(() => lastReplyText(studio.url, id), { timeout: 20_000 })
      .toContain(`Kaydedildi: "${DRAFT_AGENT_NAME}"`);
    expect(sent).toEqual(['Kaydet']);
    expect((await serverApproval(studio.url, id)).approval.decision).toBe('approve');
    expect((await serverAgent(studio.url, DRAFT_AGENT_NAME)).agent.id).toBe(DRAFT_AGENT_NAME);
    await expect(card.getByTestId('save-approval-outcome')).toHaveAttribute(
      'data-decision',
      'approved',
    );
  });
});

test.describe('Jira', () => {
  test.use({ studioJira: true });

  const context = async (baseUrl: string, id: string): Promise<ConversationJiraContext> => {
    const { status, body } = await getJson(`${baseUrl}/api/conversations/${id}/jira`);
    expect(status).toBe(200);
    return ConversationJiraContext.parse(body);
  };
  const ISSUE = 'DEMO-1';

  for (const size of SIZES) {
    test.describe(`at ${size.name}`, () => {
      test.use({ viewport: { width: size.width, height: size.height } });

      test(`K-180 a rule question whose answer message is edited and sent again: "Yanıt geçersiz kaldı", the history, and a new answer the server accepts (${size.name})`, async ({
        page,
        studio,
      }) => {
        await addConnection(studio);
        const accepted = await start(studio.url, 'Jira kaydına bakacağım', 'qa-orchestrator');
        const id = accepted.conversation.id;
        await readIssue(studio.url, ISSUE, { conversationId: id });
        // A possible conflict is listed too, but waits for nobody (K-428).
        const rule = (await context(studio.url, id)).questions.filter(
          (question) => question.origin === 'server' && question.kind !== 'conflict',
        );
        expect(rule.length, `${ISSUE} has a question the rule found`).toBeGreaterThan(0);
        const question = rule[0]!;

        // The page must learn the history from the context alone: the message that carried an
        // answer is never read to find out whether it was superseded.
        const messageReads: string[] = [];
        page.on('request', (request) => {
          const match = /\/api\/conversations\/[^/]+\/messages\/([^/]+)$/.exec(
            new URL(request.url()).pathname,
          );
          if (request.method() === 'GET' && match) messageReads.push(match[1]!);
        });

        await openConversation(page, id, size.narrow);
        const block = page.getByTestId('jira-rule-questions');
        await expect(block).toHaveAttribute('data-open', String(rule.length));
        await block.locator('summary').first().click();
        const row = block.locator(
          `[data-testid="jira-rule-question"][data-question-id="${question.id}"]`,
        );

        // 1. Answered in the conversation's card.
        await row.getByTestId('jira-rule-answer-input').fill('Hazırlık ortamında');
        await row.getByTestId('jira-rule-answer-submit').click();
        await expect(row.getByTestId('jira-rule-answered')).toContainText('Hazırlık ortamında', {
          timeout: 15_000,
        });
        await replySettled(studio.url, id);
        const first = (await context(studio.url, id)).answers;
        expect(first).toHaveLength(1);
        expect(first[0]).toMatchObject({
          questionId: question.id,
          answer: 'Hazırlık ortamında',
          supersededAt: null,
        });
        await expect(block).toHaveAttribute('data-open', String(rule.length - 1));

        // 2. The message that carried the answer is edited and sent again.
        const carrier = userMessages(page).last();
        await expect(carrier).toContainText('Hazırlık ortamında');
        await carrier.hover();
        await carrier.getByTestId('message-edit').click();
        await carrier
          .getByTestId('message-editor-input')
          .fill('Vazgeçtim, başka bir şey soracağım');
        await carrier.getByTestId('message-editor-send').click();
        await expect
          .poll(async () => (await context(studio.url, id)).answers[0]?.supersededAt ?? null, {
            timeout: 15_000,
          })
          .not.toBeNull();
        await replySettled(studio.url, id);
        const stale = (await context(studio.url, id)).answers;
        expect(stale).toHaveLength(1);

        // 3. The card stops saying "answered": superseded, the history, and the form again.
        const superseded = row.getByTestId('jira-rule-answer-superseded');
        await expect(superseded).toContainText('Yanıt geçersiz kaldı');
        await expect(row.getByTestId('jira-rule-answered')).toHaveCount(0);
        await expect(block).toHaveAttribute('data-open', String(rule.length));
        await expect(block).toHaveAttribute('data-superseded', '1');
        const history = superseded.getByTestId('jira-rule-answer-history-item');
        await expect(history).toHaveCount(1);
        await expect(history.locator('s')).toHaveText('Hazırlık ortamında');
        await expect(history).toContainText('geçersiz kaldı:');
        await expect(row.getByTestId('jira-rule-answer-input')).toBeVisible();
        await row.scrollIntoViewIfNeeded();
        await settle(page);
        await page.screenshot({ path: shot('jira-answer-superseded', size.name) });
        expect(blocking(await scan(page, `jira-superseded-${size.name}`))).toEqual([]);
        await expectNoSidewaysScroll(page);

        // The Jira panel draws the same thing for the same question.
        await page
          .locator(`[data-testid="jira-card"][data-key="${ISSUE}"]`)
          .getByTestId('jira-card-open')
          .click();
        if (size.narrow) await expect(page.getByTestId('workspace-layer')).toBeVisible();
        const panel = page.getByTestId('jira-panel');
        const inPanel = panel.locator(
          `[data-testid="jira-question"][data-question-id="${question.id}"]`,
        );
        await expect(inPanel).toHaveAttribute('data-answered', 'false');
        await expect(inPanel).toHaveAttribute('data-superseded', '1');
        await expect(inPanel.getByTestId('jira-question-answer-superseded')).toContainText(
          'Yanıt geçersiz kaldı',
        );
        await expect(
          inPanel.getByTestId('jira-question-answer-history-item').locator('s'),
        ).toHaveText('Hazırlık ortamında');
        await inPanel.scrollIntoViewIfNeeded();
        await settle(page);
        await page.screenshot({ path: shot('jira-panel-answer-superseded', size.name) });
        expect(blocking(await scan(page, `jira-panel-superseded-${size.name}`))).toEqual([]);

        // 4. Answered again, in the panel: the server takes it; the old one stays as history.
        await inPanel.getByTestId('jira-question-answer-input').fill('Test ortamında');
        await inPanel.getByTestId('jira-question-answer-submit').click();
        await expect(inPanel).toHaveAttribute('data-answered', 'true', { timeout: 15_000 });
        await expect(inPanel.getByTestId('jira-question-answered')).toContainText('Test ortamında');
        await replySettled(studio.url, id);
        const after = (await context(studio.url, id)).answers;
        expect(after.map((answer) => [answer.answer, answer.supersededAt === null])).toEqual([
          ['Hazırlık ortamında', false],
          ['Test ortamında', true],
        ]);
        expect(after[1]!.questionId).toBe(question.id);
        await inPanel.getByTestId('jira-question-answer-earlier').locator('summary').click();
        await expect(
          inPanel.getByTestId('jira-question-answer-history-item').locator('s'),
        ).toHaveText('Hazırlık ortamında');

        // The conversation's card says the same after a reload.
        await page.reload();
        await expect(page.getByTestId('connection-status')).toHaveAttribute(
          'data-state',
          'connected',
        );
        if (size.narrow && (await page.getByTestId('view-chat').isVisible()))
          await page.getByTestId('view-chat').click();
        const reloaded = page.getByTestId('jira-rule-questions');
        await expect(reloaded).toHaveAttribute('data-open', String(rule.length - 1));
        await expect(reloaded).toHaveAttribute('data-superseded', '0');
        await reloaded.locator('summary').first().click();
        await expect(
          reloaded
            .locator(`[data-testid="jira-rule-question"][data-question-id="${question.id}"]`)
            .getByTestId('jira-rule-answered'),
        ).toContainText('Test ortamında');
        for (const answer of after) expect(messageReads).not.toContain(answer.userMessageId);
      });
    });
  }
});
