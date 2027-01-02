import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import { AgentQuestion, TaskGraph } from '../../packages/contracts/src/index.ts';
import { conversationId, exchange, trackWrites, userMessages } from './helpers/chat.ts';
import {
  GRAPH_QUESTION,
  GRAPH_SECRET_NAME,
  GRAPH_SECRET_QUESTION,
  HOLD_GRAPH,
  PLAN_GRAPH,
} from './helpers/faz8-fixtures.ts';
import { unexpectedIssues } from './helpers/faz8.ts';
import {
  expect,
  getJson,
  gotoConnected,
  SCREENSHOT_DIR,
  test,
  type PageIssues,
} from './helpers/fixtures.ts';

/**
 * FAZ 8 (paket A, real scheduler): the task graph in the workspace. The orchestrator's
 * `graph.submit` and every graph task's run are scripted (helpers/test-server.ts,
 * STUDIO_E2E_FAZ8=1); validation, the catalogue checks, the agent change, start, cancel, the
 * graph task question and its restart are the REAL server. Paket E's live view
 * (`GET /api/graphs/:id/live`) is not on this branch: the panel says so and shows the graph's
 * own state (the 404 is the one expected bad response).
 * Screenshots: `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=08`.
 */

test.use({ studioEnv: { STUDIO_E2E_FAZ8: '1' } });
test.describe.configure({ timeout: 90_000 });

const shot = (name: string) => path.join(SCREENSHOT_DIR, `faz8-${name}-1440x900.png`);

async function picture(page: Page, name: string, target: Locator): Promise<void> {
  await target.evaluate((node) => node.scrollIntoView({ block: 'nearest' }));
  await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: shot(name) });
}

/** Responses this spec expects to be refused, and the reads a `graph.*` event drops on purpose. */
const EXPECTED = [
  // Paket E is not on this branch.
  /^response: GET \/api\/graphs\/[^/]+\/live -> 404$/,
  // The 409 graph_started the spec provokes on purpose.
  /^response: PUT \/api\/graphs\/[^/]+\/tasks\/[^/]+\/agent -> 409$/,
  // Cancel, then invalidate: a read on its way when an event arrives is dropped.
  /^requestfailed: GET \/api\/(graphs|conversations|questions|workspace-drafts)\/.* net::ERR_ABORTED$/,
];
const unexpected = (issues: PageIssues) => unexpectedIssues(issues, EXPECTED);

async function serverGraphs(baseUrl: string, conversation: string): Promise<TaskGraph[]> {
  const { status, body } = await getJson<{ items: unknown[] }>(
    `${baseUrl}/api/conversations/${conversation}/graphs`,
  );
  expect(status).toBe(200);
  return body.items.map((item) => TaskGraph.parse(item));
}

async function serverGraph(baseUrl: string, id: string): Promise<TaskGraph> {
  const { status, body } = await getJson(`${baseUrl}/api/graphs/${id}`);
  expect(status).toBe(200);
  return TaskGraph.parse(body);
}

const panel = (page: Page) => page.getByTestId('multi-agent-panel');
const taskItem = (page: Page, id: string) =>
  panel(page).locator(`[data-testid="graph-task"][data-task-id="${id}"]`);
const detail = (page: Page) => panel(page).getByTestId('graph-task-detail');
/** The workspace tabs of one panel kind (ids come from the kind: `multi-agent`, `multi-agent-2`). */
const tabsOf = (page: Page, idBase: string) =>
  page.locator(`[role="tab"][data-tab-id="${idBase}"], [role="tab"][data-tab-id^="${idBase}-"]`);

async function selectTask(page: Page, title: string): Promise<void> {
  await panel(page)
    .getByRole('button', { name: `${title} görevinin ayrıntısını göster` })
    .click();
  await expect(detail(page)).toContainText(title);
}

async function chooseAgent(page: Page, name: RegExp): Promise<void> {
  await detail(page).getByRole('combobox').click();
  await page.getByRole('option', { name }).click();
}

/** Sends the marker, opens the graph from the reply's `graph.submit` call. */
async function planGraph(page: Page, marker: string): Promise<{ conversation: string }> {
  await gotoConnected(page, '/');
  const reply = await exchange(page, `Giriş formunu uzmanlara böl ${marker}`, 1);
  await expect(
    reply.getByTestId('tool-activity').filter({ hasText: 'graph.submit' }),
  ).toHaveAttribute('data-status', 'succeeded');
  const conversation = await conversationId(page);
  await reply.getByTestId('open-graph').click();
  await expect(panel(page)).toBeVisible();
  return { conversation };
}

test('multi_agent: planned graph with its issues, agent change before the start, 409 graph_started after it, the task question answered from its card, the workflow drawing', async ({
  page,
  studio,
  issues,
}) => {
  const writes = trackWrites(page);
  const { conversation } = await planGraph(page, '[[graph-plan]]');
  const [graph] = await serverGraphs(studio.url, conversation);
  expect(graph).toBeDefined();
  const graphId = graph!.id;
  expect(graph!.status).toBe('planned');

  // Every task with its agent and state; the unknown agent is the server's finding.
  await expect(panel(page)).toHaveAttribute('data-graph-id', graphId);
  await expect(panel(page).getByTestId('graph-status')).toHaveAttribute('data-status', 'planned');
  await expect(panel(page).getByTestId('graph-task')).toHaveCount(PLAN_GRAPH.tasks.length);
  await expect(taskItem(page, 'req-analysis')).toHaveAttribute('data-status', 'pending');
  await expect(taskItem(page, 'api-plan')).toHaveAttribute('data-status', 'blocked');
  await expect(taskItem(page, 'report')).toHaveAttribute('data-status', 'blocked');
  await expect(taskItem(page, 'api-plan').getByTestId('graph-task-agent')).toHaveText('api-uzmani');
  const issueList = panel(page).getByTestId('graph-issues');
  await expect(issueList.locator('[data-code="agent_missing"]')).toHaveCount(1);
  await expect(issueList.locator('[data-code="agent_missing"]')).toContainText('API test planı');
  // The live view (paket E): where this server has none (404), that is said, not invented;
  // where it has one, the panel says as of when it was read.
  const live = await fetch(`${studio.url}/api/graphs/${graphId}/live`);
  await live.arrayBuffer();
  if (live.status === 404) await expect(panel(page).getByTestId('graph-live-error')).toBeVisible();
  else {
    expect(live.status).toBe(200);
    await expect(panel(page).getByTestId('graph-as-of')).toBeVisible();
    await expect(panel(page).getByTestId('graph-live-error')).toHaveCount(0);
  }
  await expect(panel(page).getByTestId('graph-start')).toBeVisible();
  await picture(page, 'multi-agent', panel(page));

  // The agent of the blocked task is changed before the start: the server re-checks the graph.
  await selectTask(page, 'API test planı');
  await chooseAgent(page, /UI Test Expert/);
  await detail(page).getByTestId('graph-task-agent-submit').click();
  await expect(detail(page).getByTestId('graph-task-agent-done')).toContainText('ui-test-expert');
  await expect(taskItem(page, 'api-plan')).toHaveAttribute('data-status', 'pending');
  await expect(taskItem(page, 'report')).toHaveAttribute('data-status', 'pending');
  await expect(panel(page).getByTestId('graph-issues')).toHaveCount(0);
  const changed = await serverGraph(studio.url, graphId);
  const apiPlan = changed.tasks.find((task) => task.id === 'api-plan')!;
  expect(apiPlan.agentId).toBe('ui-test-expert');
  expect(apiPlan.override?.previousAgentId).toBe('api-uzmani');
  expect(changed.issues).toEqual([]);

  // Someone starts the graph while this page still offers the change: the server says 409
  // graph_started and the page says it in words. (The start goes out first, from the route.)
  await selectTask(page, 'Gereksinim analizi');
  await chooseAgent(page, /UI Test Expert/);
  await page.route('**/api/graphs/*/tasks/req-analysis/agent', async (route) => {
    const started = await fetch(`${studio.url}/api/graphs/${graphId}/start`, { method: 'POST' });
    expect(started.status).toBe(200);
    await route.continue();
  });
  await detail(page).getByTestId('graph-task-agent-submit').click();
  const refused = detail(page).getByTestId('graph-task-agent-error');
  await expect(refused).toHaveAttribute('data-kind', 'graph_started');
  await expect(refused).toContainText('Grafik başladı ya da bitti');
  await page.unroute('**/api/graphs/*/tasks/req-analysis/agent');
  expect((await serverGraph(studio.url, graphId)).tasks[0]!.agentId).toBe('skill-architect');

  // The graph runs; `ui-plan` asks the user and waits.
  await expect(panel(page).getByTestId('graph-status')).toHaveAttribute(
    'data-status',
    'waiting_for_input',
    { timeout: 20_000 },
  );
  await expect(taskItem(page, 'ui-plan')).toHaveAttribute('data-status', 'waiting_for_input');
  const waiting = await serverGraph(studio.url, graphId);
  const questionId = waiting.tasks.find((task) => task.id === 'ui-plan')!.questionId;
  expect(questionId).not.toBeNull();
  const { body: asked } = await getJson(`${studio.url}/api/questions/${questionId}`);
  expect(AgentQuestion.parse(asked)).toMatchObject({
    graphId,
    graphTaskId: 'ui-plan',
    status: 'open',
  });
  // A chat message cannot answer it (the server's rule): the page never offers that.
  const byChat = await fetch(`${studio.url}/api/conversations/${conversation}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Ali', clientRequestId: crypto.randomUUID(), questionId }),
  });
  expect(byChat.status).toBe(409);
  await byChat.arrayBuffer();

  // G1: the graph's tab was opened by hand, so after the grace the question is a call beside
  // it. It has no card on the page (no part in the chat; the detail shows another task), so
  // "Soruya git" opens the question's panel.
  await expect(page.getByTestId('follow-question')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('follow-question-go').click();
  const questionPanel = page.getByTestId('question-panel');
  await expect(questionPanel).toBeVisible();
  await expect(questionPanel).toContainText(GRAPH_QUESTION);
  await tabsOf(page, 'multi-agent').click();
  await expect(panel(page)).toBeVisible();

  // Answered from the task's own card: the answer endpoint, no chat message.
  await selectTask(page, 'Arayüz test planı');
  const card = detail(page).getByTestId('graph-task-question');
  await expect(card).toHaveAttribute('data-question-id', questionId!);
  await expect(card).toContainText(GRAPH_QUESTION);
  // #439: the task by its title; its id stays on the element only.
  await expect(card.getByTestId('question-graph-note')).toContainText('“Arayüz test planı”');
  await expect(card.getByTestId('question-graph-note')).toHaveAttribute('data-task-id', 'ui-plan');
  const answered = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/questions/${questionId}/answer`) &&
      response.request().method() === 'POST',
  );
  await card.getByRole('radio', { name: 'Ali (yönetici)' }).click();
  await card.getByTestId('question-answer').click();
  const answer = (await (await answered).json()) as { userMessageId: unknown };
  expect(answer.userMessageId).toBeNull();

  // Only that task restarted; the graph finishes; nothing was added to the chat.
  await expect(panel(page).getByTestId('graph-status')).toHaveAttribute(
    'data-status',
    'completed',
    {
      timeout: 20_000,
    },
  );
  const done = await serverGraph(studio.url, graphId);
  expect(done.tasks.map((task) => task.status)).toEqual([
    'completed',
    'completed',
    'completed',
    'completed',
  ]);
  const uiPlan = done.tasks.find((task) => task.id === 'ui-plan')!;
  expect(uiPlan.attempts).toBe(2);
  expect(uiPlan.outputSummary).toContain('Ali (yönetici)');
  await expect(userMessages(page)).toHaveCount(1);
  expect(writes.filter((write) => write.includes('/messages'))).toEqual([]);
  expect(writes).toContain(`POST /api/questions/${questionId}/answer`);

  // The workflow drawing of the same graph: one node per task, one edge per dependency.
  await panel(page).getByTestId('graph-open-workflow').click();
  const workflow = page.getByTestId('workflow-graph-panel');
  await expect(workflow).toBeVisible();
  await expect(workflow.getByTestId('workflow-node')).toHaveCount(4);
  await expect(workflow.getByTestId('workflow-edge')).toHaveCount(4);
  await expect(workflow.getByTestId('workflow-item')).toHaveCount(4);
  await picture(page, 'workflow-graph', workflow);

  expect(unexpected(issues)).toEqual([]);
});

test('multi_agent: a task question asked while no reply is being written has no card in the chat; after the grace its panel comes forward and it is answered there (K-451)', async ({
  page,
  studio,
  issues,
}) => {
  const writes = trackWrites(page);
  const { conversation } = await planGraph(page, '[[graph-plan]]');
  const [graph] = await serverGraphs(studio.url, conversation);
  const graphId = graph!.id;
  // The graph's tab was opened by hand, which stops the following; the person turns it on again.
  await page.getByTestId('follow-auto').click();
  await expect(page.getByTestId('follow-bar')).toHaveAttribute('data-mode', 'auto');
  // A narrow screen: one of the conversation and the panel at a time.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('view-panel').click();
  // Started from the panel: the orchestrator's reply is long over, so the scheduler has no
  // message to put the question's part into (`live.sink` is the null sink).
  await panel(page).getByTestId('graph-start').click();
  await page.getByTestId('view-chat').click();
  await expect
    .poll(
      async () =>
        (await serverGraph(studio.url, graphId)).tasks.find((task) => task.id === 'ui-plan')!
          .questionId,
      { timeout: 20_000 },
    )
    .not.toBeNull();
  const questionId = (await serverGraph(studio.url, graphId)).tasks.find(
    (task) => task.id === 'ui-plan',
  )!.questionId!;

  // This is the owner's chat page, with its composer: questions are answered above it. This one
  // has no card there, so after the grace (1.5 s) the workspace brings the question's panel,
  // and the "Panel" dot says so while the conversation is in front.
  await expect(page.getByTestId('view-panel')).toContainText('Ajan yanıtını bekliyor', {
    timeout: 10_000,
  });
  await expect(page.getByTestId('view-panel-news')).toBeVisible();
  await expect(page.getByTestId('question-dock').getByTestId('question')).toHaveCount(0);
  await expect(page.getByTestId('chat-pane').getByTestId('question')).toHaveCount(0);
  await expect(page.getByTestId('chat-pane').getByTestId('question-in-panel')).toHaveCount(0);
  await page.getByTestId('view-panel').click();
  // Nothing else was pressed: the question's panel is the one in front.
  const question = page.getByTestId('question-panel');
  await expect(question).toBeVisible();
  await expect(question).toContainText(GRAPH_QUESTION);
  // One form of the question on the page.
  await expect(page.getByRole('button', { name: 'Yanıtı gönder' })).toHaveCount(1);
  await expect(page.getByTestId('question-answer')).toHaveCount(0);

  // Answered in the panel: the answer endpoint, no chat message; the task goes on.
  const answered = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/questions/${questionId}/answer`) &&
      response.request().method() === 'POST',
  );
  await question.getByRole('radio', { name: 'Ali (yönetici)' }).click();
  await question.getByRole('button', { name: 'Yanıtı gönder' }).click();
  expect(((await (await answered).json()) as { userMessageId: unknown }).userMessageId).toBeNull();
  await expect
    .poll(async () => (await serverGraph(studio.url, graphId)).status, { timeout: 20_000 })
    .toBe('completed');
  expect(writes.filter((write) => write.includes('/messages'))).toEqual([]);
  await expect(userMessages(page)).toHaveCount(1);

  expect(unexpected(issues)).toEqual([]);
});

test('multi_agent: start and cancel from the panel; two tasks run at once; a started graph cannot start again', async ({
  page,
  studio,
  issues,
}) => {
  const { conversation } = await planGraph(page, '[[graph-hold]]');
  const [graph] = await serverGraphs(studio.url, conversation);
  const graphId = graph!.id;
  await expect(panel(page).getByTestId('graph-task')).toHaveCount(HOLD_GRAPH.tasks.length);

  await panel(page).getByTestId('graph-start').click();
  await expect(panel(page).getByTestId('graph-status')).toHaveAttribute('data-status', 'running');
  await expect(taskItem(page, 'hold-ui')).toHaveAttribute('data-status', 'running');
  await expect(taskItem(page, 'hold-api')).toHaveAttribute('data-status', 'running');
  await expect(panel(page).getByTestId('graph-start')).toHaveCount(0);

  // W8 (review screenshot 15): the tab opened by hand from the chat (`{conversationId}`) and the
  // automatic parallel view (`{graphId}` of the same, newest graph) are ONE tab.
  await expect(tabsOf(page, 'multi-agent')).toHaveCount(1);
  const auto = page.getByTestId('follow-auto');
  if (await auto.isVisible()) await auto.click();
  // The parallel view was applied: its companion, the workflow drawing, came with it.
  await expect(tabsOf(page, 'workflow-graph')).toHaveCount(1, { timeout: 15_000 });
  await expect(tabsOf(page, 'multi-agent')).toHaveCount(1);
  await expect(panel(page)).toBeVisible();
  // And the chat's button finds that tab again instead of opening another.
  await page.getByTestId('open-graph').first().click();
  await expect(tabsOf(page, 'multi-agent')).toHaveCount(1);
  await expect(panel(page)).toHaveAttribute('data-graph-id', graphId);

  // Started: the agent of a task is not offered for change any more.
  await expect(detail(page).getByTestId('graph-task-agent-locked')).toBeVisible();
  // The server refuses a second start (409 graph_started).
  const again = await fetch(`${studio.url}/api/graphs/${graphId}/start`, { method: 'POST' });
  expect(again.status).toBe(409);
  expect(((await again.json()) as { error: { details: unknown[] } }).error.details).toContainEqual({
    path: 'kind',
    message: 'graph_started',
  });

  // Cancel asks first; then every task under way is cancelled.
  await panel(page).getByTestId('graph-cancel').click();
  await expect(panel(page).getByTestId('graph-cancel-confirm')).toBeVisible();
  await panel(page).getByTestId('graph-cancel-confirm-accept').click();
  await expect(panel(page).getByTestId('graph-status')).toHaveAttribute(
    'data-status',
    'cancelled',
    {
      timeout: 15_000,
    },
  );
  await expect(taskItem(page, 'hold-ui')).toHaveAttribute('data-status', 'cancelled');
  await expect(taskItem(page, 'hold-api')).toHaveAttribute('data-status', 'cancelled');
  await expect(panel(page).getByTestId('graph-actions')).toHaveCount(0);
  const cancelled = await serverGraph(studio.url, graphId);
  expect(cancelled.status).toBe('cancelled');
  expect(cancelled.tasks.map((task) => [task.status, task.reasonCode])).toEqual([
    ['cancelled', 'user_cancelled'],
    ['cancelled', 'user_cancelled'],
  ]);
  // Idempotent: cancelling an ended graph returns it as it is.
  const twice = await fetch(`${studio.url}/api/graphs/${graphId}/cancel`, { method: 'POST' });
  expect(twice.status).toBe(200);
  await twice.arrayBuffer();

  expect(unexpected(issues)).toEqual([]);
});

test('multi_agent: two parallel tasks ask for the same secret; each answered from its task card, the value never shown or sent back', async ({
  page,
  studio,
  issues,
}) => {
  const values = { 'secret-ui': 'Graf-Gizli-Parola-1!q7', 'secret-api': 'Graf-Gizli-Parola-2!z9' };
  const writes = trackWrites(page);
  const { conversation } = await planGraph(page, '[[graph-secret]]');
  const [graph] = await serverGraphs(studio.url, conversation);
  const graphId = graph!.id;
  await panel(page).getByTestId('graph-start').click();
  for (const id of ['secret-ui', 'secret-api'])
    await expect(taskItem(page, id)).toHaveAttribute('data-status', 'waiting_for_input', {
      timeout: 20_000,
    });
  await expect(panel(page).getByTestId('graph-status')).toHaveAttribute(
    'data-status',
    'waiting_for_input',
  );

  // Every response from here on is kept, to prove no value ever comes back from the server.
  const bodies: Promise<string>[] = [];
  page.on('response', (response) => {
    bodies.push(response.text().catch(() => ''));
  });

  const waiting = await serverGraph(studio.url, graphId);
  for (const [taskId, title] of [
    ['secret-ui', 'Oturumlu arayüz gözlemi'],
    ['secret-api', 'Oturumlu API gözlemi'],
  ] as const) {
    const questionId = waiting.tasks.find((task) => task.id === taskId)!.questionId;
    expect(questionId).not.toBeNull();
    const { body: asked } = await getJson(`${studio.url}/api/questions/${questionId}`);
    expect(AgentQuestion.parse(asked)).toMatchObject({
      graphId,
      graphTaskId: taskId,
      status: 'open',
      questions: [{ kind: 'secret', secretName: GRAPH_SECRET_NAME }],
    });

    // The secret card, in the task's detail: it names the task and says where the value goes.
    await selectTask(page, title);
    const card = detail(page).getByTestId('graph-task-question');
    await expect(card).toHaveAttribute('data-question-id', questionId!);
    const form = card.getByTestId('secret-question');
    await expect(form).toHaveAttribute('data-graph-question', 'true');
    await expect(form).toContainText(GRAPH_SECRET_QUESTION);
    await expect(card.getByTestId('question-graph-note')).toContainText(`“${title}”`);
    await expect(card.getByTestId('question-graph-note')).toHaveAttribute('data-task-id', taskId);
    await expect(card.getByTestId('secret-destination')).toHaveAttribute(
      'data-destination',
      'graph',
    );
    await expect(card.getByTestId('secret-input')).toHaveAttribute('type', 'password');
    await card.getByTestId('secret-input').fill(values[taskId]);
    const answered = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/questions/${questionId}/answer`) &&
        response.request().method() === 'POST',
    );
    await card.getByTestId('question-answer').click();
    const answer = (await (await answered).json()) as {
      userMessageId: unknown;
      question: { status: string };
    };
    // The answer went to the task, not to the chat.
    expect(answer.userMessageId).toBeNull();
    expect(answer.question.status).toBe('answered');
    const { body: closed } = await getJson(`${studio.url}/api/questions/${questionId}`);
    expect(AgentQuestion.parse(closed).status).toBe('answered');
  }

  // Both tasks restarted with the secret's NAME only and finished; the graph is done.
  await expect(panel(page).getByTestId('graph-status')).toHaveAttribute(
    'data-status',
    'completed',
    { timeout: 20_000 },
  );
  const done = await serverGraph(studio.url, graphId);
  expect(done.tasks.map((task) => task.status)).toEqual(['completed', 'completed']);
  for (const task of done.tasks) {
    expect(task.attempts).toBe(2);
    expect(task.outputSummary).toContain(GRAPH_SECRET_NAME);
  }
  await expect(userMessages(page)).toHaveCount(1);
  expect(writes.filter((write) => write.includes('/messages'))).toEqual([]);

  // Nowhere: not in the page's text or markup, not in a field, not in any response.
  const text = await page.locator('body').innerText();
  const markup = await page.content();
  const fields = await page
    .locator('input, textarea')
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value).join('\n'));
  const responses = (await Promise.all(bodies)).join('\n');
  const graphRead = JSON.stringify(done);
  for (const value of Object.values(values)) {
    expect(text).not.toContain(value);
    expect(markup).not.toContain(value);
    expect(fields).not.toContain(value);
    expect(responses).not.toContain(value);
    expect(graphRead).not.toContain(value);
  }

  expect(unexpected(issues)).toEqual([]);
});
