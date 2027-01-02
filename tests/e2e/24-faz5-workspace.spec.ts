import type { Page, Request } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import {
  chatRow,
  conversationId,
  exchange,
  expectReply,
  openChats,
  recentChat,
  send,
  serverConversation,
} from './helpers/chat.ts';
import {
  draftEditor,
  expectNoSidewaysScroll,
  postJson,
  serverSkill,
  skillFile,
  workspace,
} from './helpers/faz3.ts';
import {
  createEnvironment,
  isTerminal,
  marker,
  serverAssertions,
  serverEvidence,
  serverRun,
  serverSteps,
  startTarget,
  stopTarget,
  TARGET_PASSWORD,
  waitForRun,
  waitForRunState,
} from './helpers/faz4.ts';
import {
  activeStep,
  conversationPreference,
  eventLog,
  followBar,
  pickAgent,
  recordTabs,
  repeated,
  selectedTab,
  serverRevisions,
  serverSummary,
  startInChat,
  tabsSeen,
} from './helpers/faz5.ts';
import {
  DRAFT_SKILL,
  DRAFT_SKILL_V2,
  DRAFT_SKILL_V2_RULE,
  FIXTURE_AGENTS,
} from './helpers/fixture-library.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * FAZ 5 — the workspace next to a conversation (Skill Mode) follows REAL work: the scripted
 * model drives the real execution engine (real Chromium, real HTTP) against the fixture
 * application "Pazar". Test names start with the acceptance number of faz5.md (`F5-n`). What
 * the page shows is compared with what the server holds (event log, steps, assertions,
 * evidence, summary, stored preference), never with what the page itself said earlier.
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

/**
 * Stops the conversation's run from its panel: "Durdur", then "Koşuyu durdur". The live panel
 * re-lays out while steps arrive (every few hundred ms), and a click can lose to that shift: the
 * trace of F5-6's flake shows the accept button "not stable", the click performed, the
 * confirmation still open and NO `POST …/stop` sent (so `[[run-slow]]` then completed on its
 * own). The click is therefore repeated until the stop request really went out, and it goes out
 * exactly once.
 */
async function stopFromPanel(page: Page): Promise<void> {
  const stops: string[] = [];
  const onRequest = (request: Request) => {
    if (request.method() === 'POST' && /\/api\/test-runs\/[^/]+\/stop$/.test(request.url()))
      stops.push(request.url());
  };
  page.on('request', onRequest);
  try {
    const accept = page.getByTestId('run-stop-confirm-accept');
    await expect(async () => {
      if (stops.length === 0) {
        if (!(await accept.isVisible()))
          await workspace(page).getByTestId('run-stop').click({ timeout: 2_000 });
        await accept.click({ timeout: 2_000 });
      }
      expect(stops).toHaveLength(1);
    }).toPass({ timeout: 20_000, intervals: [250, 500, 1_000] });
  } finally {
    page.off('request', onRequest);
  }
}

const SKILL = 'login-checks';
/** K-450: a conversation is reopened from the sidebar's last conversations. */
const conversationLink = (page: Page, id: string) => recentChat(page, id);
const RUN_END = 60_000;

test('F5-1 a rule added in the conversation: the difference on screen is the saved revision', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş ekranı için bir skill yaz [[skill-draft]]', 1);
  const editor = draftEditor(page);
  await expect(editor).toHaveAttribute('data-iteration', '1');
  const draftId = (await editor.getAttribute('data-draft-id'))!;

  // The rule arrives through the conversation; the panel shows what it changed.
  await exchange(page, 'Kilitlenen hesap kuralını da ekle [[skill-draft-v2]]', 2);
  await expect(editor).toHaveAttribute('data-iteration', '2');
  const context = editor.getByTestId('skill-context');
  const diff = context.getByTestId('rule-diff');
  await expect(diff).toHaveAttribute('data-added', '1');
  await expect(diff).toHaveAttribute('data-removed', '0');
  await expect(diff.getByTestId('rule-added')).toContainText(DRAFT_SKILL_V2_RULE);
  // The version list is the server's history of the draft, not what this tab happened to see.
  const versions = context.getByTestId('skill-versions');
  await expect(versions).toHaveAttribute('data-source', 'server');
  const revisions = await serverRevisions(studio.url, draftId);
  expect(revisions.map((revision) => revision.iteration)).toEqual([2, 1]);
  expect(revisions[0]!.content).toBe(DRAFT_SKILL_V2);
  expect(revisions[1]!.content).toBe(DRAFT_SKILL);
  await expect(versions.locator('[data-version]')).toHaveCount(revisions.length);

  // Saved: the file on disk is exactly the text whose difference is on screen.
  await exchange(page, 'Uygun, kaydet [[skill-save]]', 3);
  await expect(editor).toHaveAttribute('data-draft-status', 'saved');
  const saved = await serverSkill(studio.url, SKILL);
  const match = context.getByTestId('saved-diff-match');
  await expect(match).toHaveAttribute('data-same', 'true');
  await expect(match).toHaveAttribute('data-revision', String(saved.skill.revision));
  await expect(match).toHaveAttribute('data-added', '1');
  await expect(match).toHaveAttribute('data-removed', '0');
  expect(await skillFile(studio, SKILL)).toBe(DRAFT_SKILL_V2);
  expect(saved.markdown).toBe(DRAFT_SKILL_V2);
  // The one line that differs between the two stored texts is the rule shown as added.
  const added = DRAFT_SKILL_V2.split('\n').filter(
    (line) => !DRAFT_SKILL.split('\n').includes(line),
  );
  expect(added).toEqual([`- ${DRAFT_SKILL_V2_RULE}`]);
  await expect(context.getByTestId('saved-diff')).toContainText(DRAFT_SKILL_V2_RULE);
  expect(issues.all()).toEqual([]);
});

test('F5-1 a rule added to an EXISTING skill: the difference is against its stored revision, on screen and once saved', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  // The skill exists: written and saved in an earlier conversation (revision 1).
  await exchange(
    page,
    'Giriş ekranı için bir skill yaz ve kaydet [[skill-draft]] [[skill-save]]',
    1,
  );
  await expect(draftEditor(page)).toHaveAttribute('data-draft-status', 'saved');
  expect((await serverSkill(studio.url, SKILL)).markdown).toBe(DRAFT_SKILL);
  const base = (await serverSkill(studio.url, SKILL)).skill.revision;

  // A new conversation adds one rule to it: the draft's first iteration edits the stored skill.
  await page.getByTestId('new-chat').click();
  await expect(page).toHaveURL(/\/$/);
  await exchange(page, 'Mevcut skill’e kilitlenen hesap kuralını ekle [[skill-draft-v2]]', 1);
  const editor = draftEditor(page);
  await expect(editor).toHaveAttribute('data-iteration', '1');
  const context = editor.getByTestId('skill-context');
  // Not "the first version": the one rule added to revision `base`, nothing else.
  await expect(context.getByText('Bu ilk sürüm: karşılaştırılacak önceki sürüm yok.')).toHaveCount(
    0,
  );
  const diff = context.getByTestId('rule-diff');
  await expect(diff).toHaveAttribute('data-added', '1');
  await expect(diff).toHaveAttribute('data-removed', '0');
  await expect(diff.getByTestId('rule-added')).toContainText(DRAFT_SKILL_V2_RULE);
  await expect(diff).toContainText(`Kayıtlı revizyon ${base}`);

  // Saved: the stored revision is compared from revision `base`, and it is the text on screen.
  await exchange(page, 'Uygun, kaydet [[skill-save]]', 2);
  await expect(editor).toHaveAttribute('data-draft-status', 'saved');
  const saved = await serverSkill(studio.url, SKILL);
  expect(saved.skill.revision).toBe(base + 1);
  // The draft kept the version, so the server raised its patch number on save (and did nothing
  // else): the panel calls the revision the text on screen and names the version it wrote.
  expect(saved.markdown).toBe(
    DRAFT_SKILL_V2.replace('studio-version: 1.0.0', 'studio-version: 1.0.1'),
  );
  const match = context.getByTestId('saved-diff-match');
  await expect(match).toHaveAttribute('data-same', 'true');
  await expect(match).toHaveAttribute('data-revision', String(saved.skill.revision));
  await expect(match).toHaveAttribute('data-version-bump', '1.0.0>1.0.1');
  await expect(context.getByTestId('saved-drift')).toHaveCount(0);
  await expect(context.getByTestId('saved-diff')).toContainText(DRAFT_SKILL_V2_RULE);
});

test('F5-2 UI run: the panel goes browser → failure → summary by itself, and the failure panel shows the evidence of the SAME step', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await startInChat(page, `Girişi ve başlığı sına ${marker('run-login-fail')}`, {
    recordTabs: true,
  });
  const conversation = await conversationId(page);
  // The live browser panel opens by itself, on the step that is being driven.
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
    timeout: 20_000,
  });
  await expect(followBar(page)).toHaveAttribute('data-mode', 'auto');
  await expect(workspace(page).getByTestId('ui-step')).toBeVisible();
  const run = await waitForRun(studio.url, conversation);

  await expectReply(page, 1, 'completed', RUN_END);
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary');
  // Nobody clicked a tab: the browser, then the failure when the assertion failed (back to the
  // browser if the run drove on after that test was closed), and the summary at the end.
  const seen = await tabsSeen(page);
  expect(seen[0]).toBe('live-browser');
  expect(seen.at(-1)).toBe('run-summary');
  expect(seen).toContain('failure-analysis');
  expect(seen.indexOf('failure-analysis')).toBeLessThan(seen.lastIndexOf('run-summary'));
  expect(
    seen.filter((id) => !['live-browser', 'failure-analysis', 'run-summary'].includes(id)),
  ).toEqual([]);
  expect(seen.filter((id) => id === 'failure-analysis')).toHaveLength(1);
  expect(seen.filter((id) => id === 'run-summary')).toHaveLength(1);

  // What failed, on the server: ONE assertion. Its step SUCCEEDED (the browser did compare).
  const ended = (await serverRun(studio.url, run.id)).run;
  expect(ended).toMatchObject({ state: 'completed', result: 'failed' });
  const failed = (await serverAssertions(studio.url, run.id)).filter(
    (assertion) => assertion.status === 'failed',
  );
  expect(failed).toHaveLength(1);
  const steps = await serverSteps(studio.url, run.id);
  const step = steps.find((item) => item.id === failed[0]!.stepId)!;
  expect(step.status).toBe('succeeded');
  expect(steps.filter((item) => item.status === 'failed')).toEqual([]);

  // The failure panel is on that assertion and that step.
  await workspace(page).getByTestId('workspace-tab-failure-analysis').click();
  const panel = workspace(page).getByTestId('failure-analysis');
  await expect(panel).toHaveAttribute('data-assertion-id', failed[0]!.id);
  await expect(panel).toHaveAttribute('data-step-id', step.id);
  const view = panel.getByTestId('failure-context');
  await expect(view.getByTestId('failure-expected')).toContainText('Vitrin');
  await expect(view.getByTestId('failure-actual')).toContainText('İlanlar');
  // Every piece of evidence beside it belongs to the SAME step, by the server's own record.
  const evidence = await serverEvidence(studio.url, run.id);
  const own = evidence.filter((item) => item.stepId === step.id);
  expect(own.length).toBeGreaterThan(0);
  const items = view.getByTestId('failure-evidence-item');
  await expect(items).toHaveCount(own.length);
  const shown = await items.evaluateAll((nodes) =>
    nodes.map((node) => ({
      id: node.getAttribute('data-evidence'),
      step: node.getAttribute('data-evidence-step'),
    })),
  );
  expect(shown.map((item) => item.id).sort()).toEqual(own.map((item) => item.id).sort());
  expect(shown.every((item) => item.step === step.id)).toBe(true);
  await expect(view.getByTestId('failure-foreign-evidence')).toHaveCount(0);

  // The summary panel shows the server's summary of the run.
  await workspace(page).getByTestId('workspace-tab-run-summary').click();
  const summary = await serverSummary(studio.url, run.id);
  expect(summary.final).toBe(true);
  expect(summary.steps).toEqual({ total: steps.length, failed: 0 });
  const facts = workspace(page).getByTestId('run-summary-facts');
  await expect(facts).toHaveAttribute('data-final', 'true');
  await expect(facts.getByTestId('run-summary-steps')).toHaveAttribute(
    'data-total',
    String(summary.steps.total),
  );
  await expect(facts.getByTestId('run-summary-environment')).toContainText(summary.environmentName);
  await expect(workspace(page).getByTestId('run-result')).toHaveAttribute('data-result', 'failed');
  await expect(workspace(page).getByTestId('run-evidence-count')).toHaveAttribute(
    'data-count',
    String(evidence.length),
  );
});

test('F5-2 API run: the panel goes API → failure → summary, and the failed request is the one the server recorded', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await startInChat(page, `API’yi sına ${marker('run-api')}`, { recordTabs: true });
  const conversation = await conversationId(page);
  await expect(workspace(page)).toBeVisible({ timeout: 20_000 });
  await expectReply(page, 1, 'completed', RUN_END);
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary');
  const seen = await tabsSeen(page);
  // No browser was driven, so no browser panel was ever opened.
  expect(seen).not.toContain('live-browser');
  expect(seen[0]).toBe('api-inspector');
  expect(seen.at(-1)).toBe('run-summary');
  expect(seen).toContain('failure-analysis');
  expect(seen.indexOf('api-inspector')).toBeLessThan(seen.indexOf('failure-analysis'));

  const run = await waitForRun(studio.url, conversation, isTerminal);
  const failed = (await serverAssertions(studio.url, run.id)).filter(
    (assertion) => assertion.status === 'failed',
  );
  expect(failed.length).toBeGreaterThan(0);
  await workspace(page).getByTestId('workspace-tab-failure-analysis').click();
  const panel = workspace(page).getByTestId('failure-analysis');
  const shownStep = await panel.getAttribute('data-step-id');
  const shownAssertion = await panel.getAttribute('data-assertion-id');
  const record = failed.find((assertion) => assertion.id === shownAssertion)!;
  expect(record).toBeDefined();
  expect(record.stepId).toBe(shownStep);
  const steps = await serverSteps(studio.url, run.id);
  expect(steps.find((step) => step.id === shownStep)!.kind).toBe('http');
  const evidence = await serverEvidence(studio.url, run.id);
  const shown = await panel
    .getByTestId('failure-evidence-item')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-evidence')));
  expect(shown.length).toBeGreaterThan(0);
  for (const id of shown) expect(evidence.find((item) => item.id === id)!.stepId).toBe(shownStep);
});

test('F5-2 a run the agent planned first: plan → browser → failure → its summary at the end, not the plan', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await gotoConnected(page, '/');
  await pickAgent(page, /UI Test Expert/);
  // Watch the tabs from before the first panel opens: the plan is the first thing shown.
  await recordTabs(page);
  await send(page, `Önce planla, sonra girişi sına [[plan]] ${marker('run-login-fail')}`);
  const conversation = await conversationId(page);
  await expectReply(page, 1, 'completed', RUN_END);
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary');
  await expect(followBar(page)).toHaveAttribute('data-mode', 'auto');
  const seen = await tabsSeen(page);
  expect(seen[0]).toBe('test-plan');
  expect(seen).toContain('live-browser');
  expect(seen).toContain('failure-analysis');
  // Nobody clicked a tab, and the end is the summary: the plan never came back.
  expect(seen.at(-1)).toBe('run-summary');
  expect(seen.filter((id) => id === 'test-plan')).toHaveLength(1);
  expect(seen.filter((id) => id === 'run-summary')).toHaveLength(1);

  // The server agrees: the plan was submitted before the run began, and the run is over.
  const run = await waitForRun(studio.url, conversation, isTerminal);
  expect((await serverRun(studio.url, run.id)).run).toMatchObject({
    state: 'completed',
    result: 'failed',
  });
  const log = await eventLog(studio.url, 'conversation', conversation);
  const planAt = log.find(
    (event) => event.type === 'workspace.draft.updated' && event.payload.kind === 'plan',
  )!.sequence;
  const createdAt = log.find((event) => event.type === 'run.created')!.sequence;
  expect(planAt).toBeLessThan(createdAt);
  await expect(workspace(page).getByTestId('run-summary-facts')).toBeVisible();
});

test('F5-5 a question answered from its card above the composer does not keep the summary of its run behind a pill', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await startInChat(page, `Gizli parolayla gir ${marker('run-ask')}`);
  const conversation = await conversationId(page);
  const run = await waitForRun(
    studio.url,
    conversation,
    (item) => item.state === 'waiting_for_input',
  );
  await expectReply(page, 1, 'completed', RUN_END);
  // K-451: the question is answered in the chat, above the composer; the workspace does not
  // draw the same form a second time and keeps the run's live screen meanwhile.
  const card = page.getByTestId('chat-pane').getByTestId('secret-question');
  await expect(card).toBeVisible();
  await expect(workspace(page).getByTestId('secret-question')).toHaveCount(0);
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser');
  await card.getByTestId('secret-input').fill(TARGET_PASSWORD);
  // A double click: the second click lands where the button was.
  await card.getByTestId('question-answer').dblclick();
  await waitForRunState(studio.url, run.id, isTerminal);
  // The run's end brings its summary by itself; the answered question does not hold the panel.
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary', {
    timeout: 10_000,
  });
  await expect(followBar(page)).toHaveAttribute('data-mode', 'auto');
  await expect(workspace(page).getByTestId('follow-pill')).toHaveCount(0);
});

test('F5-3 pinned: the browser panel stays while an API step runs, "Yeni" says what was held back, and back in automatic the panel is on the current step', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await startInChat(page, `Arayüzü ve API’yi sına ${marker('run-mixed')}`);
  const conversation = await conversationId(page);
  // Skill Mode: the conversation and the panel are side by side.
  await expect(page.getByTestId('chat-pane')).toBeVisible();
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
    timeout: 20_000,
  });
  await expect(workspace(page).getByTestId('live-browser')).toBeVisible();
  const run = await waitForRun(studio.url, conversation);
  await expect(activeStep(page)).toHaveAttribute('data-step-id', /.+/);

  // Pin the browser panel.
  await workspace(page).getByTestId('workspace-pin').click();
  await expect(followBar(page)).toHaveAttribute('data-mode', 'pinned');
  const pinnedStep = (await activeStep(page).getAttribute('data-step-id'))!;
  // Stored in the conversation's own scope: "pinned" is `manual` plus the pinned panel's id.
  await expect
    .poll(() => conversationPreference(studio.url, conversation, 'pinnedPanel'))
    .toBe('live-browser');
  expect(await conversationPreference(studio.url, conversation, 'followMode')).toBe('manual');

  // The run goes on to its API steps: the panel does not move, the pill says what is new.
  const pill = workspace(page).getByTestId('follow-pill');
  await expect(pill).toContainText('API adımı', { timeout: 20_000 });
  const steps = await serverSteps(studio.url, run.id);
  expect(steps.some((step) => step.kind === 'http')).toBe(true);
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser');
  await expect(workspace(page).locator('[role="tab"]')).toHaveCount(1);
  await expect(activeStep(page)).toHaveAttribute('data-step-id', pinnedStep);
  await expect(workspace(page).getByTestId('follow-show')).toHaveCount(0);

  // Back to automatic while the API steps still run: the panel jumps to the current one.
  await workspace(page).getByTestId('follow-auto').click();
  await expect(followBar(page)).toHaveAttribute('data-mode', 'auto');
  await expect(pill).toHaveCount(0);
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'api-inspector');
  await expect
    .poll(() => conversationPreference(studio.url, conversation, 'followMode'))
    .toBe('auto');
  await expect
    .poll(() => conversationPreference(studio.url, conversation, 'pinnedPanel'))
    .toBeNull();
  // ... and follows the run back into the browser, on the step the server is on right now.
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
    timeout: 20_000,
  });
  await expect
    .poll(
      async () => {
        const onScreen = await activeStep(page).getAttribute('data-step-id');
        const newest = (await serverSteps(studio.url, run.id)).at(-1)!;
        return onScreen === newest.id && onScreen !== pinnedStep && newest.kind !== 'http';
      },
      { intervals: [50, 100, 150], timeout: 15_000 },
    )
    .toBe(true);

  await expectReply(page, 1, 'completed', RUN_END);
  expect((await serverRun(studio.url, run.id)).run).toMatchObject({
    state: 'completed',
    result: 'passed',
  });
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary');
});

/** The answers the page sends: their request ids, and the raw bodies (never printed). */
function trackAnswers(page: Page): { ids: string[]; bodies: string[]; urls: string[] } {
  const seen = { ids: [] as string[], bodies: [] as string[], urls: [] as string[] };
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    if (!/^\/api\/questions\/[^/]+\/answer$/.test(new URL(request.url()).pathname)) return;
    const body = request.postDataJSON() as { clientRequestId?: string };
    seen.ids.push(body.clientRequestId ?? '');
    seen.bodies.push(request.postData() ?? '');
    seen.urls.push(request.url());
  });
  return seen;
}

test('F5-5 two runs of two agents: stopping one leaves the other as it was, and a question answered twice (double click, then a retry) is answered once on the server', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  // A second agent that carries the execution tools (the fixture library has one).
  const second = await postJson(`${studio.url}/api/agents`, {
    markdown: FIXTURE_AGENTS['ui-test-expert']!.replaceAll(
      'ui-test-expert',
      'api-test-expert',
    ).replace('UI Test Expert', 'API Test Expert'),
  });
  expect(second.status).toBe(201);

  // Run A (UI Test Expert): waits for a secret.
  await startInChat(page, `Gizli parolayla gir ${marker('run-ask')}`);
  const first = await conversationId(page);
  const runA = await waitForRun(studio.url, first, (run) => run.state === 'waiting_for_input');
  await expectReply(page, 1, 'completed', RUN_END);
  await expect(page.getByTestId('chat-pane').getByTestId('secret-input')).toBeVisible();

  // Run B (API Test Expert), in its own conversation, while A still waits.
  await page.getByTestId('new-chat').click();
  await expect(page).toHaveURL(/\/$/);
  await pickAgent(page, /API Test Expert/);
  // `run-hold`: open until stopped, so the stop below cannot race the run's own end.
  await page.getByTestId('composer-input').fill(`Yavaşça gözle ${marker('run-hold')}`);
  await page.getByTestId('composer-input').press('Enter');
  await expect(page).not.toHaveURL(new RegExp(`/c/${first}$`));
  const other = await conversationId(page);
  expect(other).not.toBe(first);
  const runB = await waitForRun(studio.url, other, (run) => run.state === 'running');
  expect(runB.id).not.toBe(runA.id);
  await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
    timeout: 20_000,
  });
  // Each conversation's panel is on its own run and its own agent.
  await expect(activeStep(page)).toContainText('api-test-expert');
  const logB = await eventLog(studio.url, 'conversation', other);
  expect(logB.every((event) => event.testRunId === null || event.testRunId === runB.id)).toBe(true);

  // Switch to the other agent's conversation and back: both are as the server says.
  await conversationLink(page, first).click();
  await expect(page).toHaveURL(new RegExp(`/c/${first}$`));
  await expect(page.getByTestId('chat-pane').getByTestId('secret-input')).toBeVisible();
  await expect(page.getByTestId('test-run')).toHaveAttribute('data-run-id', runA.id);
  await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'waiting_for_input');
  await conversationLink(page, other).click();
  await expect(page).toHaveURL(new RegExp(`/c/${other}$`));
  await expect(page.getByTestId('test-run')).toHaveAttribute('data-run-id', runB.id);
  await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'running');

  // Stop run B from its panel.
  const before = (await serverRun(studio.url, runA.id)).run;
  await stopFromPanel(page);
  const stopped = await waitForRunState(studio.url, runB.id, isTerminal);
  expect(stopped).toMatchObject({ state: 'cancelled', result: null });
  await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'cancelled');
  // Run A did not notice: same state, same counts, nothing new in its event log.
  const after = (await serverRun(studio.url, runA.id)).run;
  expect(after).toEqual(before);
  expect(after.state).toBe('waiting_for_input');
  const logA = await eventLog(studio.url, 'run', runA.id);
  expect(logA.some((event) => event.type === 'run.state' && event.testRunId !== runA.id)).toBe(
    false,
  );
  expect(logA.filter((event) => event.type === 'question.answered')).toEqual([]);

  // Back at A, this time through the table of all conversations (K-450): its question is still
  // open, and the table says that it waits for an answer. Answer it with a double click; the
  // first request is lost on the way (it never reaches the server), so the user sends again.
  await openChats(page);
  await expect(chatRow(page, first).getByTestId('chat-status')).toHaveAttribute(
    'data-status',
    'waiting',
  );
  await chatRow(page, first).getByTestId('conversation-link').click();
  await expect(page).toHaveURL(new RegExp(`/c/${first}$`));
  // K-451: its card stands above the composer, and only there.
  const card = page.getByTestId('chat-pane').getByTestId('secret-question');
  await expect(workspace(page).getByTestId('secret-question')).toHaveCount(0);
  await expect(card.getByTestId('secret-input')).toBeVisible();
  const sent = trackAnswers(page);
  let attempts = 0;
  await page.route(/\/api\/questions\/[^/]+\/answer$/, (route) => {
    attempts += 1;
    return attempts === 1 ? route.abort('connectionreset') : route.continue();
  });
  await card.getByTestId('secret-input').fill(TARGET_PASSWORD);
  await card.getByTestId('question-answer').dblclick();
  await expect(card.getByTestId('question-error')).toBeVisible();
  // One request for two clicks, and the server heard nothing.
  expect(sent.ids).toHaveLength(1);
  expect((await serverRun(studio.url, runA.id)).run.state).toBe('waiting_for_input');
  if ((await card.getByTestId('secret-input').inputValue()) === '') {
    await card.getByTestId('secret-input').fill(TARGET_PASSWORD);
  }
  await card.getByTestId('question-answer').click();
  await expect.poll(() => sent.ids.length).toBe(2);
  // The retry carries the SAME request id, so the server can tell it is the same answer.
  expect(sent.ids[0]).toMatch(/^.{8,}$/);
  expect(sent.ids[1]).toBe(sent.ids[0]);

  const done = await waitForRunState(studio.url, runA.id, isTerminal);
  expect(done).toMatchObject({ state: 'completed', result: 'passed' });
  // ONE answer on the server: one answered event, one answer message, one turn after it.
  const log = await eventLog(studio.url, 'conversation', first);
  expect(log.filter((event) => event.type === 'question.answered')).toHaveLength(1);
  const stored = await serverConversation(studio.url, first);
  expect(stored.messages.filter((message) => message.role === 'user')).toHaveLength(2);
  expect(stored.messages.filter((message) => message.role === 'assistant')).toHaveLength(2);
  expect(repeated(log.map((event) => event.id))).toEqual([]);
  expect(JSON.stringify(stored)).not.toContain(TARGET_PASSWORD);
  // The same answer delivered once more (a retry whose first try did arrive): the server
  // answers it again without answering the question again.
  const again = await fetch(sent.urls[1]!.replace(/^https?:\/\/[^/]+/, studio.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: sent.bodies[1]!,
  });
  await again.arrayBuffer();
  expect(again.status).toBe(200);
  const relog = await eventLog(studio.url, 'conversation', first);
  expect(relog.filter((event) => event.type === 'question.answered')).toHaveLength(1);
  expect(relog).toHaveLength(log.length);
  expect((await serverConversation(studio.url, first)).messages).toHaveLength(
    stored.messages.length,
  );
  // Run B stayed stopped.
  expect((await serverRun(studio.url, runB.id)).run.state).toBe('cancelled');
  await page.unroute(/\/api\/questions\/[^/]+\/answer$/);
});

for (const size of [
  { name: '1440', width: 1440, height: 900 },
  { name: '1024', width: 1024, height: 768 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`${size.name}px`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`F5-6 at ${size.name}px a run can be started, watched, stopped and its summary reached`, async ({
      page,
      studio,
    }) => {
      const narrow = size.width < 1024;
      await createEnvironment(studio.url);
      // `run-hold`: open until stopped (≤ 90 s), so the stop cannot race the run's own end.
      await startInChat(page, `Yavaşça gözle ${marker('run-hold')}`);
      const conversation = await conversationId(page);
      const run = await waitForRun(studio.url, conversation, (item) => item.state === 'running');
      if (narrow) {
        // One view at a time: the selector takes the reader from the conversation to the panel.
        await expect(page.getByTestId('view-selector')).toBeVisible();
        await page.getByTestId('view-panel').click();
        await expect(page.getByTestId('view-panel')).toHaveAttribute('aria-pressed', 'true');
      } else {
        await expect(page.getByTestId('chat-pane')).toBeVisible();
        await expect(page.getByTestId('view-selector')).toHaveCount(0);
      }
      // Watch: the live panel, the active step, the run's controls.
      await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
        timeout: 20_000,
      });
      await expect(workspace(page).getByTestId('live-browser')).toBeVisible();
      await expect(activeStep(page)).toBeVisible();
      await expect(workspace(page).getByTestId('run-stop')).toBeVisible();
      await expectNoSidewaysScroll(page);

      // The timeline: the newest line, then the whole list.
      if (narrow) {
        await page.getByTestId('view-timeline').click();
        await expect(page.getByTestId('activity-feed')).toBeVisible();
      } else {
        await workspace(page).getByTestId('timeline-toggle').click();
        await expect(workspace(page).getByTestId('workspace-timeline')).toHaveAttribute(
          'data-open',
          'true',
        );
        await expect(workspace(page).getByTestId('activity-feed')).toBeVisible();
      }
      await expect(
        page.getByTestId('activity-feed').locator('> li[data-agent="ui-test-expert"]').first(),
      ).toBeVisible();
      await expectNoSidewaysScroll(page);
      if (narrow) await page.getByTestId('view-panel').click();
      else await workspace(page).getByTestId('timeline-toggle').click();

      // Stop it from the panel while it visibly runs; the summary comes by itself.
      await expect(activeStep(page)).toBeVisible();
      await expect(workspace(page).getByTestId('run-stop')).toBeEnabled();
      expect((await serverRun(studio.url, run.id)).run.state).toBe('running');
      await stopFromPanel(page);
      await waitForRunState(studio.url, run.id, isTerminal);
      await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary', {
        timeout: 20_000,
      });
      await expect(workspace(page).getByTestId('run-state')).toHaveAttribute(
        'data-state',
        'cancelled',
      );
      await expect(workspace(page).getByTestId('run-summary-facts')).toBeVisible();
      await expectNoSidewaysScroll(page);
      // And back to the conversation, where the next task can be typed.
      if (narrow) await page.getByTestId('view-chat').click();
      await expect(page.getByTestId('composer-input')).toBeVisible();
      await expect(page.getByTestId('composer-input')).toBeEditable();
    });
  });
}
