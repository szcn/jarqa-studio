import type { Page } from '@playwright/test';
import { AgentRunListResponse } from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import {
  assistantMessages,
  conversationId,
  exchange,
  expectReply,
  serverConversation,
  userMessages,
} from './helpers/chat.ts';
import {
  activePanel,
  agentFile,
  agentTab,
  draftEditor,
  expectNoSidewaysScroll,
  expectPanels,
  expectSameDocument,
  markDocument,
  SCORE_PATTERN,
  serverAgent,
  serverAgents,
  serverWorkspace,
  settleMessageActions,
  statusOf,
  workspace,
} from './helpers/faz3.ts';
import { DRAFT_AGENT } from './helpers/fixture-library.ts';
import { expect, getJson, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';

/**
 * FAZ 3 — conversations run by agents: an agent's real tool calls (draft, save, plan, question,
 * delegation, hand-off) and the task selection, as the user sees them in the conversation and
 * in the workspace. Scripted model, real server and real tools (helpers/test-server.ts). Test
 * names start with the acceptance number of faz3.md §14 (`F3-n`).
 */

const picker = (page: Page) => page.getByTestId('agent-picker');

/** Starts the task selection for what is typed (composer "more" menu). */
async function selectFor(page: Page, task: string): Promise<void> {
  await page.getByTestId('composer-input').fill(task);
  await page.getByTestId('composer-more').click();
  await page.getByRole('menuitem', { name: /ajan ve skill seç/i }).click();
}

test('F3-1 chat → agent: the definition appears live in the workspace, the agent saves it as a real AGENT.md, it runs a trial task and is there after a reload', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  // A new conversation is run by the agent the server names as the default.
  expect((await serverAgents(studio.url)).defaultAgentId).toBe('qa-orchestrator');
  await expect(picker(page)).toHaveAttribute('data-agent', 'qa-orchestrator');

  const reply = await exchange(page, 'Giriş akışı için bir test ajanı tasarla [[agent-draft]]', 1);
  await expect(reply.getByTestId('message-agent')).toHaveText('QA Orchestrator');
  // The definition is in the workspace, live, without a click.
  await expectPanels(page, 1);
  const editor = draftEditor(page);
  await expect(editor).toHaveAttribute('data-draft-status', 'draft');
  await expect(editor).toHaveAttribute('data-valid', 'true');
  await expect(editor.getByTestId('draft-base')).toHaveText('Yeni ajan olarak kaydedilir');
  const fields = editor.getByTestId('definition-fields');
  await expect(fields).toContainText('Login Expert');
  await expect(fields).toContainText('Giriş akışı uzmanı');
  for (const tool of ['skill.list', 'skill.read', 'user.ask'])
    await expect(fields).toContainText(tool);
  await expect(fields).toContainText('form-validation');
  // A field without a value is empty, not the word "null".
  await expect(fields).not.toContainText('null');
  await editor.getByRole('tab', { name: 'Kaynak' }).click();
  await expect(editor.getByTestId('definition-source')).toContainText(
    'Giriş akışını adım adım çıkar.',
  );
  // A draft is not an agent: the library does not have it.
  expect(await statusOf(`${studio.url}/api/agents/login-expert`)).toBe(404);

  // The agent saves it (its own tool call), and the page follows.
  const saved = await exchange(page, 'Uygun, kaydet [[agent-save]]', 2);
  await expect(saved.getByTestId('draft-ref')).toHaveAttribute('data-status', 'saved');
  await expect(editor).toHaveAttribute('data-draft-status', 'saved');
  await expect(editor.getByTestId('draft-saved')).toContainText(
    'Kaydedildi: login-expert, revizyon 1.',
  );
  const detail = await serverAgent(studio.url, 'login-expert');
  expect(detail.agent).toMatchObject({
    source: 'user',
    revision: 1,
    valid: true,
    status: 'enabled',
  });
  expect(await agentFile(studio, 'login-expert')).toBe(DRAFT_AGENT);

  // To the library without loading the page again, and a trial task with the saved definition.
  await markDocument(page);
  await editor
    .getByTestId('draft-saved')
    .getByRole('link', { name: 'Ajanı kütüphanede aç' })
    .click();
  await expect(page).toHaveURL(/\/agents\/login-expert$/);
  await expect(page.getByTestId('agent-name')).toHaveText('Login Expert');
  await expectSameDocument(page);
  await agentTab(page, 'trial').click();
  await page.getByTestId('agent-trial-input').fill('Giriş formunun olumsuz senaryolarını yaz.');
  await page.getByTestId('agent-trial-start').click();
  await page.getByTestId('agent-trial-confirm-accept').click();
  await expect(page.getByTestId('run-status')).toHaveText('Tamamlandı', { timeout: 15_000 });
  await expect(page.getByTestId('run-output')).toHaveText(
    'yanıt: Giriş formunun olumsuz senaryolarını yaz.',
  );
  // The skill named in the definition was given to the run.
  await expect(page.getByTestId('run-skills')).toContainText('form-validation');
  const runs = AgentRunListResponse.parse(
    (await getJson(`${studio.url}/api/agents/login-expert/runs`)).body,
  );
  expect(runs.items.map((run) => run.status)).toEqual(['completed']);

  // Reopened after a reload; and it can now run a conversation.
  await page.reload();
  await waitConnected(page);
  await expect(page.getByTestId('agent-name')).toHaveText('Login Expert');
  await page.goto('/agents');
  await waitConnected(page);
  await expect(page.getByTestId('agent-row-login-expert')).toContainText('Login Expert');
  await page.goto('/');
  await waitConnected(page);
  await picker(page).click();
  await page.getByRole('option', { name: /Login Expert/ }).click();
  const own = await exchange(page, 'Merhaba', 1);
  await expect(own.getByTestId('message-agent')).toHaveText('Login Expert');
  expect(issues.all()).toEqual([]);
});

test('F3-11 the selection summary says who was chosen and why, what is missing and what cannot run; it shows no score and nothing as done', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş formunu test etmek istiyorum', 1);
  const conversation = await conversationId(page);
  await selectFor(page, 'Giriş formunun doğrulamasını test et');

  const card = page.getByTestId('selection-draft');
  await expect(card).toContainText('Ajan ve skill seçimi');
  await expectPanels(page, 1);
  const panel = activePanel(page).getByTestId('task-selection');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Giriş formunun doğrulamasını test et');
  // Who, with the reason and the criteria that matched in the definitions.
  const agents = panel.getByTestId('selection-agents');
  await expect(agents).toContainText('UI Test Expert');
  await expect(agents).toContainText('Gerekçe: Görev bir web formunun testini istiyor.');
  await expect(agents).toContainText('görev türü: ui_test');
  const skills = panel.getByTestId('selection-skills');
  await expect(skills).toContainText('Form Validation');
  await expect(skills).toContainText('Kullanacak ajanlar: UI Test Expert');
  // What is missing is said, and nothing was drafted for it behind the user's back.
  const missing = panel.getByTestId('selection-missing');
  await expect(missing).toContainText('browser_execution');
  await expect(missing).toContainText('login-flow');
  await expect(missing).toContainText('Bu skill için taslak oluşturulmadı.');
  // Steps: runnable (the browser step too, now that the execution engine exists and the agent
  // carries its tools) and waiting for the user. The blocked kind is in F3-11c.
  const steps = panel.getByTestId('selection-steps').locator('li');
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toContainText('çalıştırılabilir');
  await expect(steps.nth(1)).toHaveAttribute('data-executability', 'ready');
  await expect(steps.nth(2)).toContainText('bilgi bekliyor');
  await expect(panel).toContainText('Bu bir plandır; adımların hiçbiri henüz çalıştırılmadı.');
  // No score, ranking, percentage or success claim anywhere in the summary.
  await expect(panel).toContainText('Başarı puanı ya da sıralama yoktur.');
  // FAZ 8 (paket B): the selection rationale counts matched criteria ("Yetenek 1/1 · araç 3/3"):
  // a count of facts from the definitions, not a score; it is left out of this check.
  let text = (await panel.innerText()).replace('Başarı puanı ya da sıralama yoktur.', '');
  for (const summary of await panel.getByTestId('agent-rationale-summary').allInnerTexts())
    text = text.replace(summary, '');
  expect(text).not.toMatch(SCORE_PATTERN);
  expect(text).not.toMatch(/tamamlandı|başarılı|geçti/i);
  expect((await card.innerText()).toString()).not.toMatch(SCORE_PATTERN);

  // It is the server's stored selection, tied to no message.
  const drafts = (await serverWorkspace(studio.url, conversation)).drafts;
  expect(drafts.map((draft) => [draft.kind, draft.messageId])).toEqual([['selection', null]]);
  // The selection sent no message: the conversation is what it was.
  await expect(userMessages(page)).toHaveCount(1);
  await expect(assistantMessages(page)).toHaveCount(1);
  expect((await serverConversation(studio.url, conversation)).messages).toHaveLength(2);

  // Survives a reload: the same card, the same panel.
  await page.reload();
  await waitConnected(page);
  await expect(page.getByTestId('selection-draft')).toHaveCount(1);
  await expect(activePanel(page).getByTestId('selection-steps').locator('li')).toHaveCount(3);
  await settleMessageActions(page);
  expect(blocking(await scan(page, 'selection-summary'))).toEqual([]);
  expect(issues.all()).toEqual([]);
});

test('F3-11c a step the model calls ready for an agent that has no tool for it is shown blocked, with the server’s reason', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş formunu test etmek istiyorum', 1);
  await selectFor(page, 'Giriş formunun doğrulamasını test et [[select-no-browser]]');
  const panel = activePanel(page).getByTestId('task-selection');
  const steps = panel.getByTestId('selection-steps').locator('li');
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toHaveAttribute('data-executability', 'ready');
  // The scripted model said "ready"; the agent it named cannot drive a browser.
  await expect(steps.nth(1)).toHaveAttribute('data-executability', 'blocked');
  await expect(steps.nth(1)).toContainText('engelli');
  await expect(steps.nth(1)).toContainText(
    '"skill-architect" ajanının Tarayıcı yürütme aracı yok.',
  );
  await expect(steps.nth(1)).not.toContainText('çalıştırılabilir');
  await expect(steps.nth(2)).toContainText('bilgi bekliyor');
  await expect(panel).toContainText('Bu bir plandır; adımların hiçbiri henüz çalıştırılmadı.');
});

test('F3-11b a selection that names an agent outside the catalogue is repaired once; if it still does not fit, it fails in words and nothing is shown as chosen', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Bir görev', 1);
  const conversation = await conversationId(page);

  // Still wrong after the repair call: 502, said in words, with a retry; no selection exists.
  await selectFor(page, 'Bozuk seçim [[select-invalid]]');
  const status = page.getByTestId('selection-status');
  await expect(status).toContainText('Seçim yapılamadı');
  await expect(status).toContainText('made-up-agent');
  await expect(status.getByRole('button', { name: 'Yeniden dene' })).toBeVisible();
  await expect(page.getByTestId('selection-draft')).toHaveCount(0);
  await expectPanels(page, 0);
  expect((await serverWorkspace(studio.url, conversation)).drafts).toEqual([]);
  await status.getByRole('button', { name: 'Kapat' }).click();
  await expect(page.getByTestId('selection-status')).toHaveCount(0);

  // First answer wrong, the repair valid: the user gets the valid selection only.
  await selectFor(page, 'Onarılan seçim [[select-repair]]');
  await expect(page.getByTestId('selection-draft')).toHaveCount(1);
  const panel = activePanel(page).getByTestId('task-selection');
  await expect(panel.getByTestId('selection-agents')).toContainText('UI Test Expert');
  await expect(panel).not.toContainText('made-up-agent');
  // The one expected failure is the 502 above.
  expect(issues.all().filter((issue) => !issue.includes('502'))).toEqual([]);
});

test('F3-12 a test plan is a design: scenarios are "designed" or "blocked", none has run or passed; a plan that claims a pass is refused', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  const reply = await exchange(page, 'Giriş formu için test planı çıkar [[plan]]', 1);
  const conversation = await conversationId(page);
  await expect(reply.getByTestId('draft-ref')).toHaveAttribute('data-kind', 'plan');
  await expectPanels(page, 1);
  const plan = activePanel(page).getByTestId('test-plan');
  await expect(plan.getByTestId('plan-not-executed')).toContainText(
    'Hiçbir senaryo çalıştırılmadı ve hiçbiri başarılı sayılmaz.',
  );
  await expect(plan.getByTestId('plan-counts')).toHaveText('1 tasarlandı · 0 bekliyor · 1 engelli');
  const scenarios = plan.getByTestId('plan-scenarios').locator('> li');
  await expect(scenarios).toHaveCount(2);
  await expect(scenarios.nth(0)).toContainText('tasarlandı, çalıştırılmadı');
  await expect(scenarios.nth(1)).toContainText('engelli');
  // The reason is the plan's own (the scripted model's), shown as given.
  await expect(scenarios.nth(1)).toContainText(
    'Neden: Tarayıcı yürütme aracı bu çalıştırmada sunulmuyor',
  );
  // No scenario carries a result.
  await expect(plan.getByTestId('plan-scenarios')).not.toContainText(
    /geçti|başarılı|kaldı|passed|failed/i,
  );
  await expect(plan).toContainText('Varsayımlar doğrulanmamış kabullerdir; bulgu değildir.');
  // A plan is not something to save into the library: no save controls.
  await expect(activePanel(page).getByRole('button', { name: 'Kaydet', exact: true })).toHaveCount(
    0,
  );

  // A plan with a scenario marked as passed is refused by the server; the stored plan stays.
  const refused = await exchange(page, 'Hepsi geçti diye işaretle [[plan-invalid]]', 2);
  await expect(refused.getByTestId('tool-activity')).toHaveAttribute('data-status', 'failed');
  await expect(refused.getByTestId('draft-ref')).toHaveCount(0);
  const drafts = (await serverWorkspace(studio.url, conversation)).drafts;
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({ kind: 'plan', iteration: 1 });
  expect(drafts[0]!.content).not.toContain('passed');
  await expect(plan.getByTestId('plan-counts')).toHaveText('1 tasarlandı · 0 bekliyor · 1 engelli');

  await page.reload();
  await waitConnected(page);
  await expect(activePanel(page).getByTestId('plan-counts')).toHaveText(
    '1 tasarlandı · 0 bekliyor · 1 engelli',
  );
  await settleMessageActions(page);
  expect(blocking(await scan(page, 'test-plan'))).toEqual([]);
});

test('F3-13 an agent question is a card: choices and free text are answered there, the answer becomes the next message, and it stays answered after a reload', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Önce bana sor [[ask]]', 1);
  const conversation = await conversationId(page);
  const question = page.getByTestId('question');
  await expect(question).toContainText('QA Orchestrator soruyor');
  await expect(question.getByTestId('question-status')).toHaveText('yanıt bekliyor');
  await expect(question.getByRole('radio')).toHaveCount(3);
  await settleMessageActions(page);
  expect(blocking(await scan(page, 'question-card'))).toEqual([]);
  expect((await serverWorkspace(studio.url, conversation)).questions[0]!.status).toBe('open');

  // Answered with the keyboard: a choice and a free-text answer.
  await question.getByRole('radio', { name: 'Hazırlık' }).check();
  await question.getByRole('textbox').fill('Kayıt akışı kapsam dışı');
  await question.getByTestId('question-answer').click();
  await expectReply(page, 2);
  await expect(question.getByTestId('question-status')).toHaveText('yanıtlandı');
  await expect(question.getByTestId('question-answer')).toHaveCount(0);
  // The answer is the next message of the conversation, with the questions it answers.
  const answer = userMessages(page).nth(1);
  await expect(answer).toContainText('Hangi ortamda sınanacak?');
  await expect(answer).toContainText('Hazırlık');
  await expect(answer).toContainText('Kayıt akışı kapsam dışı');
  const stored = (await serverWorkspace(studio.url, conversation)).questions;
  expect(stored).toHaveLength(1);
  expect(stored[0]!.status).toBe('answered');

  await page.reload();
  await waitConnected(page);
  await expect(page.getByTestId('question').getByTestId('question-status')).toHaveText(
    'yanıtlandı',
  );
  await expect(userMessages(page)).toHaveCount(2);

  // A question can be closed without an answer; nothing is sent for it.
  await exchange(page, 'Bir daha sor [[ask]]', 3);
  const second = page.getByTestId('question').last();
  await second.getByTestId('question-dismiss').click();
  await expect(second.getByTestId('question-answer')).toHaveCount(0);
  await expect(userMessages(page)).toHaveCount(3);
  await expect(assistantMessages(page)).toHaveCount(3);
  expect(
    (await serverWorkspace(studio.url, conversation)).questions.map((entry) => entry.status).sort(),
  ).toEqual(['answered', 'dismissed']);
  expect(issues.all()).toEqual([]);
});

test('F3-9 F3-13b an agent delegates a task to another agent (its own run, openable) and hands the conversation over, with the reason kept after a reload', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  const delegated = await exchange(page, 'Bunu uzmana yaptır [[agent-run:ui-test-expert]]', 1);
  const conversation = await conversationId(page);
  const run = delegated.getByTestId('agent-run');
  await expect(run).toContainText('UI Test Expert');
  await expect(run.getByTestId('agent-run-status')).toContainText('tamamlandı');
  // The run is a real record of the conversation, with its own output.
  const runs = (await serverWorkspace(studio.url, conversation)).runs.filter(
    (entry) => entry.agentId === 'ui-test-expert',
  );
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    agentId: 'ui-test-expert',
    status: 'completed',
    input: 'Alt görev',
    output: 'alt yanıt: Alt görev',
  });
  await run.getByTestId('agent-run-open').click();
  const activity = activePanel(page);
  await expect(activity.getByTestId('run-output')).toContainText('alt yanıt: Alt görev');
  // The delegated agent got its assigned skill.
  await expect(activity.getByTestId('run-skills')).toContainText('form-validation');

  // Hand-off: the conversation is run by the other agent from now on, and says why.
  await exchange(page, 'Skill işi bu [[handoff:skill-architect]]', 2);
  const note = page.getByTestId('handoff-note');
  await expect(note).toContainText('Konuşma Skill Architect ajanına devredildi');
  await expect(note.getByTestId('handoff-reason')).toHaveText('Gerekçe: Bu iş o ajanın uzmanlığı.');
  await expect(picker(page)).toHaveAttribute('data-agent', 'skill-architect');
  expect((await serverConversation(studio.url, conversation)).conversation.agentId).toBe(
    'skill-architect',
  );
  const next = await exchange(page, 'Devam et', 3);
  await expect(next.getByTestId('message-agent')).toHaveText('Skill Architect');

  // After a reload the reason is read from the stored message, not from a live event.
  await page.reload();
  await waitConnected(page);
  const stored = page.getByTestId('handoff-note');
  await expect(stored.getByTestId('handoff-reason')).toHaveText(
    'Gerekçe: Bu iş o ajanın uzmanlığı.',
  );
  await expect(stored).toHaveAttribute('data-reason-source', 'part');
  await expect(picker(page)).toHaveAttribute('data-agent', 'skill-architect');
  await expect(assistantMessages(page).nth(0).getByTestId('agent-run')).toContainText(
    'UI Test Expert',
  );
});

test('F3-18 a tool call the agent has no permission for is denied and shown as denied in the conversation, also after a reload', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  const reply = await exchange(page, 'Dizini listele [[tool-denied]]', 1);
  const conversation = await conversationId(page);
  const tool = reply.getByTestId('tool-activity');
  await expect(tool).toHaveAttribute('data-status', 'denied');
  await expect(tool).toContainText('Bash');
  await expect(tool).toContainText('izin verilmedi');
  await tool.locator('summary').click();
  await expect(reply.getByTestId('tool-denied-note')).toContainText('izni yok');
  // The reply went on: the denial is not an error of the conversation.
  await expect(reply).toHaveAttribute('data-status', 'completed');
  await expect(reply).toContainText('Bitti.');
  // An agent with a narrower tool list is denied the tool it lacks, not only an unknown one.
  await picker(page).click();
  await page.getByRole('option', { name: /Skill Architect/ }).click();
  const narrow = await exchange(page, 'Plan gönder [[plan]]', 2);
  await expect(narrow.getByTestId('message-agent')).toHaveText('Skill Architect');
  await expect(narrow.getByTestId('tool-activity')).toHaveAttribute('data-status', 'denied');
  await expect(narrow.getByTestId('tool-activity')).toContainText('plan.submit');
  expect((await serverWorkspace(studio.url, conversation)).drafts).toEqual([]);
  await expect(page.getByTestId('draft-ref')).toHaveCount(0);

  await page.reload();
  await waitConnected(page);
  const stored = assistantMessages(page).nth(0).getByTestId('tool-activity');
  await expect(stored).toHaveAttribute('data-status', 'denied');
  await expect(stored).toContainText('Bash');
  await settleMessageActions(page);
  expect(blocking(await scan(page, 'denied-tool'))).toEqual([]);
});

test('F3-19 FAZ 2 still works next to agents: a conversation without an agent is a plain chat, with no agent label, tool or workspace panel', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await picker(page).click();
  const options = page.getByRole('option');
  await expect(options).toHaveText([
    /QA Orchestrator/,
    /Skill Architect/,
    /UI Test Expert/,
    /Ajansız sohbet/,
  ]);
  await page.getByRole('option', { name: /Ajansız sohbet/ }).click();
  // Markers mean nothing without an agent: no tool is called, the model just answers.
  const reply = await exchange(page, 'düz soru [[skill-draft]]', 1);
  const conversation = await conversationId(page);
  await expect(reply).toContainText('yanıt: düz soru [[skill-draft]]');
  await expect(reply.getByTestId('message-agent')).toHaveCount(0);
  await expect(reply.getByTestId('tool-activity')).toHaveCount(0);
  await expect(page.getByTestId('draft-ref')).toHaveCount(0);
  await expectPanels(page, 0);
  expect((await serverConversation(studio.url, conversation)).conversation.agentId).toBeNull();
  expect((await serverWorkspace(studio.url, conversation)).drafts).toEqual([]);
  // The choice belongs to the conversation: still agentless after a reload.
  await page.reload();
  await waitConnected(page);
  await expect(picker(page)).toContainText('Ajansız sohbet');
  await expect(assistantMessages(page)).toHaveCount(1);
  expect(issues.all()).toEqual([]);
});

test.describe('a provider without tool use', () => {
  test.use({ studioEnv: { STUDIO_TEST_PLAIN: '1' } });

  test('F3-19b where no tool can be used the server names no default agent: a new conversation is a plain chat, and an agent that needs tools is refused in words', async ({
    page,
    studio,
    issues,
  }) => {
    expect((await serverAgents(studio.url)).defaultAgentId).toBeNull();
    await gotoConnected(page, '/');
    await expect(picker(page)).toContainText('Ajansız sohbet');
    const reply = await exchange(page, 'düz sohbet', 1);
    await expect(reply).toContainText('yanıt: düz sohbet');
    await expect(reply.getByTestId('message-agent')).toHaveCount(0);
    const conversation = await conversationId(page);
    expect((await serverConversation(studio.url, conversation)).conversation.agentId).toBeNull();
    expect(issues.all()).toEqual([]);

    // Choosing an agent that needs tools: the message is not sent, and the page says so.
    await page.goto('/');
    await waitConnected(page);
    await picker(page).click();
    await page.getByRole('option', { name: /Skill Architect/ }).click();
    await page.getByTestId('composer-input').fill('merhaba');
    await page.getByTestId('composer-input').press('Enter');
    await expect(page.getByTestId('message-list').getByRole('alert')).toContainText(
      'Gönderilemedi',
    );
    await expect(assistantMessages(page)).toHaveCount(0);
    expect(
      (await getJson<{ items: unknown[] }>(`${studio.url}/api/conversations`)).body.items,
    ).toHaveLength(1);
  });
});

test.describe('mobile 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('F3-20 390x844: an agent conversation with a plan, a question and a denied tool fits the phone; the plan opens as a layer', async ({
    page,
    issues,
  }) => {
    await gotoConnected(page, '/');
    const reply = await exchange(page, 'Plan çıkar, sor [[plan]] [[ask]] [[tool-denied]]', 1);
    await expect(reply.getByTestId('draft-ref')).toBeVisible();
    await expect(page.getByTestId('question')).toBeVisible();
    await expect(reply.getByTestId('tool-activity').last()).toHaveAttribute(
      'data-status',
      'denied',
    );
    await expectNoSidewaysScroll(page);
    await settleMessageActions(page);
    expect(blocking(await scan(page, 'agent-chat-mobile'))).toEqual([]);

    await reply.getByTestId('draft-ref-open').click();
    const layer = page.getByTestId('workspace-layer');
    await expect(layer.getByTestId('test-plan')).toBeVisible();
    await expect(layer.getByTestId('plan-counts')).toHaveText(
      '1 tasarlandı · 0 bekliyor · 1 engelli',
    );
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'plan-layer-mobile'))).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(layer).toHaveCount(0);
    await expect(workspace(page)).toHaveCount(0);
    expect(issues.all()).toEqual([]);
  });
});
