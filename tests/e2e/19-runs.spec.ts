import type { Page } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { assistantMessages, conversationId, send, serverConversation } from './helpers/chat.ts';
import { activePanel, expectNoSidewaysScroll, postJson, workspace } from './helpers/faz3.ts';
import {
  barResult,
  barState,
  createEnvironment,
  finishedRun,
  isTerminal,
  marker,
  openRunPanel,
  runPage,
  serverAssertions,
  serverEvidence,
  serverRun,
  serverRuns,
  serverSteps,
  startRun,
  startTarget,
  statusBar,
  stopRun,
  stopTarget,
  TARGET_URL,
  waitForRun,
  waitForRunState,
} from './helpers/faz4.ts';
import { expect, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';

/**
 * FAZ 4 — the run list and the run screen, against REAL runs: the scripted model drives the
 * real execution engine (real Chromium, real HTTP) against the fixture application "Pazar".
 * Test names carry the scenario number of faz4.md §17 where one applies (S7, S8, S9, S11,
 * S12); what the page shows is compared with what the server holds.
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 90_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

/** Starts a run the way a user does: picks the agent that carries the tools, sends the task. */
async function startFromComposer(page: Page, text: string): Promise<void> {
  await gotoConnected(page, '/');
  await page.getByTestId('agent-picker').click();
  await page.getByRole('option', { name: /UI Test Expert/ }).click();
  await expect(page.getByTestId('agent-picker')).toHaveAttribute('data-agent', 'ui-test-expert');
  await send(page, text);
}

async function openRun(page: Page, runId: string): Promise<void> {
  await gotoConnected(page, `/runs/${runId}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', runId);
}

const cell = (page: Page, name: string) => statusBar(page).getByTestId(`run-${name}`);

test('F4 start: a run started in the conversation is shown there, in the list and on its screen while it works; S9 a reload keeps the real state', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  await startFromComposer(page, `Pazar ilanlarını gözle ${marker('run-slow')}`);
  const conversation = await conversationId(page);

  // The conversation shows the run the answer started, with the server's state, and no result.
  const card = page.getByTestId('test-run');
  await expect(card).toHaveAttribute('data-state', 'running', { timeout: 20_000 });
  await expect(card).toHaveAttribute('data-result', 'none');
  await expect(card.getByTestId('test-run-title')).toHaveText('Pazar yavaş gözlem');
  const run = await waitForRun(studio.url, conversation);
  await expect(card).toHaveAttribute('data-run-id', run.id);

  // The list: one row, the server's run, working, with no result and no made-up counts.
  await page.getByTestId('nav-runs').click();
  const row = page.getByTestId(`run-row-${run.id}`);
  await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(1);
  await expect(row).toHaveAttribute('data-state', 'running');
  await expect(row).toHaveAttribute('data-result', 'none');
  await expect(row.getByTestId('run-link')).toHaveText('Pazar yavaş gözlem');
  await expect(row.getByTestId('run-row-agent')).toContainText('UI Test Expert');
  await expect(row.getByTestId('run-row-environment')).toContainText(TARGET_URL);
  await expect(row.getByTestId('run-row-tests')).toContainText('1 test');
  await expect(row.getByTestId('run-row-tests')).toContainText('1 açık');
  await expect(row).not.toContainText('Geçti');

  // The run screen, opened from the list.
  await row.getByTestId('run-link').click();
  await expect(page).toHaveURL(`${studio.url}/runs/${run.id}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', run.id);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'running');
  await expect(statusBar(page).getByTestId('run-title')).toHaveText('Pazar yavaş gözlem');
  await expect(barState(page)).toHaveText('Çalışıyor');
  // A working run has no result: "Sonuç yok", never a verdict in advance.
  await expect(barResult(page)).toHaveAttribute('data-result', 'none');
  await expect(barResult(page)).toHaveText(/sonuç yok/i);
  await expect(cell(page, 'active-agent')).toContainText('UI Test Expert');
  await expect(cell(page, 'active-agent')).toContainText('ui-test-expert');
  await expect(cell(page, 'active-skills')).toContainText(/form-validation/i);
  await expect(cell(page, 'task')).toContainText(marker('run-slow'));
  await expect(cell(page, 'current-case')).toContainText('Yavaş gözlem');
  await expect(cell(page, 'current-step')).toContainText(/sayfayı gözle|aç: /);
  await expect(cell(page, 'environment')).toContainText('Pazar (yerel)');
  await expect(cell(page, 'environment')).toContainText(TARGET_URL);
  await expect(cell(page, 'environment')).toContainText('yazma açık');
  // The total is not known while the agent adds tests: counts, but no percentage and no bar.
  await expect(cell(page, 'progress')).toHaveText(/0 test bitti · 1 açık/);
  await expect(page.getByTestId('run-percent')).toHaveCount(0);
  await expect(page.getByTestId('run-progress-bar')).toHaveCount(0);
  await expect(statusBar(page).getByTestId('run-duration')).toHaveText(/^\d+ sn$/);
  // Controls of a working run; a rerun is for a run that ended, and says so.
  await expect(page.getByTestId('run-pause')).toBeEnabled();
  await expect(page.getByTestId('run-stop')).toBeEnabled();
  await expect(page.getByTestId('run-rerun-not-ended')).toBeVisible();
  await expect(page.getByTestId('run-retry-step')).toContainText('henüz yok');
  await expect(page.getByTestId('run-summary-live')).toBeVisible();
  // Its workspace holds this run's panels, the live browser first.
  await expect(workspace(page)).toHaveAttribute('data-panel-count', '5');
  await expect(activePanel(page).getByTestId('live-browser')).toHaveAttribute('data-live', 'true');

  // S9: a reload in the middle of the run reads the run again; nothing is restarted or lost.
  const before = (await serverRun(studio.url, run.id)).run;
  expect(before.state).toBe('running');
  await page.reload();
  await waitConnected(page);
  await expect(runPage(page)).toHaveAttribute('data-run-id', run.id);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'running');
  await expect(barResult(page)).toHaveAttribute('data-result', 'none');
  await expect(cell(page, 'current-case')).toContainText('Yavaş gözlem');
  await expect(activePanel(page).getByTestId('live-browser')).toHaveAttribute('data-live', 'true');
  const after = (await serverRun(studio.url, run.id)).run;
  expect(after.id).toBe(before.id);
  expect(after.startedAt).toBe(before.startedAt);
  expect(after.state).toBe('running');
  expect(await serverRuns(studio.url)).toHaveLength(1);
  // The timeline of the reloaded page holds the steps the server recorded, still growing.
  await openRunPanel(page, 'execution_timeline');
  const steps = activePanel(page).getByTestId('timeline-step');
  await expect(steps.nth(1)).toBeVisible();
  const count = await steps.count();
  await expect.poll(() => steps.count()).toBeGreaterThan(count);

  // The run goes on to its real end: completed, and the result the server derived.
  await expect(statusBar(page)).toHaveAttribute('data-state', 'completed', { timeout: 30_000 });
  await expect(barResult(page)).toHaveAttribute('data-result', 'passed');
  const done = (await serverRun(studio.url, run.id)).run;
  expect(done).toMatchObject({ state: 'completed', result: 'passed' });
  await expect(page.getByTestId('run-controls')).toHaveCount(0);
  // Every test is finished, so the total is measurable now: a percentage may be shown.
  await expect(cell(page, 'progress')).toContainText('1 test bitti · 0 açık');
});

test('S7 pause → instruction → resume: the run stops between steps, takes the instruction and goes on', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');
  await openRun(page, run.id);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'running');

  await page.getByTestId('run-pause').click();
  // Either the step in flight ends first (said as such) or the run is paused at once.
  await expect(statusBar(page)).toHaveAttribute('data-state', 'paused');
  await expect(barState(page)).toHaveText('Duraklatıldı');
  await expect(barResult(page)).toHaveAttribute('data-result', 'none');
  expect((await serverRun(studio.url, run.id)).run.state).toBe('paused');
  await expect(page.getByTestId('run-resume')).toBeEnabled();
  await expect(page.getByTestId('run-pause')).toHaveCount(0);
  // Paused means paused: no step is recorded while it waits.
  const pausedSteps = (await serverSteps(studio.url, run.id)).length;
  await page.waitForTimeout(1200);
  expect((await serverSteps(studio.url, run.id)).length).toBe(pausedSteps);
  // The picture of a paused run is the last frame, not a live one.
  const live = activePanel(page).getByTestId('live-browser');
  await expect(live).toHaveAttribute('data-live', 'false');
  await expect(live).toHaveAttribute('data-stale-reason', 'paused');

  // An instruction given while paused is queued, then delivered once the run goes on.
  await page.getByTestId('run-instruction-input').fill('Mobil görünümü de denetle');
  await page.getByTestId('run-instruction-send').click();
  const instruction = page.getByTestId('run-instruction-list').locator('> li');
  await expect(instruction).toHaveCount(1);
  await expect(instruction).toContainText('Mobil görünümü de denetle');
  await expect(page.getByTestId('run-instruction-input')).toHaveValue('');
  // What cannot be changed while a run works is said, not silently ignored.
  await expect(page.getByTestId('run-instruction-unsupported')).toContainText('tarayıcı motoru');

  await page.getByTestId('run-resume').click();
  await expect(statusBar(page)).toHaveAttribute('data-state', 'running');
  await expect(instruction).toHaveAttribute('data-status', 'delivered');
  await expect(instruction).toContainText('iletildi');
  await expect
    .poll(async () => (await serverSteps(studio.url, run.id)).length)
    .toBeGreaterThan(pausedSteps);
  await expect(live).toHaveAttribute('data-live', 'true');

  // It finishes on its own, from where it was: one run, one test, passed.
  await expect(statusBar(page)).toHaveAttribute('data-state', 'completed', { timeout: 30_000 });
  await expect(barResult(page)).toHaveAttribute('data-result', 'passed');
  const detail = await serverRun(studio.url, run.id);
  expect(detail.run.counts).toMatchObject({ total: 1, passed: 1, open: 0 });
  expect(await serverRuns(studio.url)).toHaveLength(1);
});

test('S8 stop: asks first, then the run is cancelled, has no result, records no further step, and the reply ends', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');
  await openRun(page, run.id);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'running');

  const stops: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/stop')) stops.push(request.url());
  });
  // Declining the confirmation sends nothing.
  await page.getByTestId('run-stop').click();
  await expect(page.getByTestId('run-stop-confirm')).toContainText('geri alınamaz');
  await page.getByTestId('run-stop-confirm-cancel').click();
  await expect(page.getByTestId('run-stop-confirm')).toHaveCount(0);
  expect(stops).toEqual([]);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'running');

  await page.getByTestId('run-stop').click();
  await page.getByTestId('run-stop-confirm-accept').click();
  await expect(statusBar(page)).toHaveAttribute('data-state', 'cancelled');
  expect(stops).toHaveLength(1);
  await expect(barState(page)).toHaveText('Durduruldu');
  // A stopped run has no verdict: not passed, not failed.
  await expect(barResult(page)).toHaveAttribute('data-result', 'none');
  await expect(statusBar(page).getByTestId('run-state-reason')).toContainText(
    'Kullanıcı koşuyu durdurdu',
  );
  await expect(page.getByTestId('run-controls')).toHaveCount(0);
  await expect(page.getByTestId('run-instruction-ended')).toBeVisible();
  const openCase = page.getByTestId('run-case-list').locator('> li');
  await expect(openCase).toHaveCount(1);
  await expect(openCase).toHaveAttribute('data-result', 'cancelled');
  await expect(openCase).not.toContainText('Geçti');

  // The server agrees, and the work really stopped: no step is added afterwards.
  const stopped = await serverRun(studio.url, run.id);
  expect(stopped.run).toMatchObject({ state: 'cancelled', result: null });
  expect(stopped.run.counts).toMatchObject({ passed: 0, cancelled: 1, open: 0 });
  const steps = await serverSteps(studio.url, run.id);
  expect(steps.filter((step) => step.status === 'running')).toEqual([]);
  await page.waitForTimeout(1500);
  expect((await serverSteps(studio.url, run.id)).length).toBe(steps.length);
  // The picture is the last frame of an ended run.
  const live = activePanel(page).getByTestId('live-browser');
  await expect(live).toHaveAttribute('data-live', 'false');
  await expect(live).toHaveAttribute('data-stale-reason', 'ended');
  // The reply that drove the run ended with it; the conversation shows the run as stopped.
  await expect
    .poll(async () => {
      const conversation = await serverConversation(studio.url, run.conversationId);
      return conversation.messages.at(-1)?.status;
    })
    .toBe('cancelled');
  await page.getByTestId('run-conversation').click();
  await expect(page).toHaveURL(`${studio.url}/c/${run.conversationId}`);
  await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'cancelled');
  await expect(assistantMessages(page).last()).toHaveAttribute('data-status', 'cancelled');
  // A cancelled run in the list: stopped, without a result.
  await page.getByTestId('nav-runs').click();
  const row = page.getByTestId(`run-row-${run.id}`);
  await expect(row).toHaveAttribute('data-state', 'cancelled');
  await expect(row).toHaveAttribute('data-result', 'none');
});

test('S11 two runs at once: each screen shows its own run, steps, frames and evidence; stopping one leaves the other working', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const a = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');
  const b = await startRun(studio.url, 'run-login', () => true);
  expect(b.id).not.toBe(a.id);
  // Both exist side by side on the server, in different conversations.
  expect(b.conversationId).not.toBe(a.conversationId);

  await gotoConnected(page, '/runs');
  await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(2);
  await expect(page.getByTestId(`run-row-${a.id}`).getByTestId('run-link')).toHaveText(
    'Pazar yavaş gözlem',
  );
  await expect(page.getByTestId(`run-row-${b.id}`).getByTestId('run-link')).toHaveText(
    'Pazar giriş testleri',
  );

  // Run B finishes on its own while A still works.
  await waitForRunState(studio.url, b.id, isTerminal);
  expect((await serverRun(studio.url, a.id)).run.state).toBe('running');

  const tabTargets = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[role="tabpanel"] [data-run-id]')].map((node) =>
        node.getAttribute('data-run-id'),
      ),
    );
  const timelineOf = async (runId: string) => {
    await openRunPanel(page, 'execution_timeline');
    const shown = activePanel(page).getByTestId('timeline-step');
    const stored = await serverSteps(studio.url, runId);
    await expect
      .poll(async () => (await shown.count()) >= stored.length, { timeout: 15_000 })
      .toBe(true);
    return shown.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-step-id')));
  };

  // Screen of A: its title, its state, its steps; none of B's.
  await page.getByTestId(`run-row-${a.id}`).getByTestId('run-link').click();
  await expect(runPage(page)).toHaveAttribute('data-run-id', a.id);
  await expect(statusBar(page).getByTestId('run-title')).toHaveText('Pazar yavaş gözlem');
  await expect(statusBar(page)).toHaveAttribute('data-state', 'running');
  const stepsOfB = new Set((await serverSteps(studio.url, b.id)).map((step) => step.id));
  const shownA = await timelineOf(a.id);
  expect(shownA.length).toBeGreaterThan(0);
  expect(shownA.filter((id) => id !== null && stepsOfB.has(id))).toEqual([]);
  await openRunPanel(page, 'live_browser');
  await expect(activePanel(page).getByTestId('live-url')).toHaveText(`${TARGET_URL}/listings`);

  // Screen of B (same page, in-app move): the panels are B's from the first frame.
  await page.getByTestId('run-back').click();
  // B has ended: its title opens the report (FAZ 6); the run screen is the link beside it.
  await page.getByTestId(`run-row-${b.id}`).getByTestId('run-screen-link').click();
  await expect(runPage(page)).toHaveAttribute('data-run-id', b.id);
  await expect(statusBar(page).getByTestId('run-title')).toHaveText('Pazar giriş testleri');
  await expect(statusBar(page)).toHaveAttribute('data-state', 'completed');
  await expect(barResult(page)).toHaveAttribute('data-result', 'passed');
  const stepsOfA = new Set((await serverSteps(studio.url, a.id)).map((step) => step.id));
  const shownB = await timelineOf(b.id);
  expect(shownB).toHaveLength(stepsOfB.size);
  expect(shownB.filter((id) => id !== null && stepsOfA.has(id))).toEqual([]);
  expect(await tabTargets()).not.toContain(a.id);
  // B's last frame is B's page (the login form), not A's listings.
  await openRunPanel(page, 'live_browser');
  await expect(activePanel(page).getByTestId('live-url')).toHaveText(`${TARGET_URL}/login`);
  // B's evidence is B's alone.
  const evidenceOfA = new Set((await serverEvidence(studio.url, a.id)).map((item) => item.id));
  const evidenceOfB = await serverEvidence(studio.url, b.id);
  expect(evidenceOfB.length).toBeGreaterThan(0);
  expect(evidenceOfB.every((item) => item.runId === b.id && !evidenceOfA.has(item.id))).toBe(true);
  await openRunPanel(page, 'evidence_viewer');
  const listed = activePanel(page).getByTestId('evidence-list').locator('[data-evidence]');
  await expect(listed).toHaveCount(evidenceOfB.length);
  expect(
    (await listed.evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-evidence')))).sort(),
  ).toEqual(evidenceOfB.map((item) => item.id).sort());

  // Stopping A (from its own screen) does not touch B.
  expect(await stopRun(studio.url, a.id)).toBe(200);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'completed');
  await expect(barResult(page)).toHaveAttribute('data-result', 'passed');
  await page.getByTestId('run-back').click();
  await expect(page.getByTestId(`run-row-${a.id}`)).toHaveAttribute('data-state', 'cancelled');
  await expect(page.getByTestId(`run-row-${b.id}`)).toHaveAttribute('data-state', 'completed');
  await expect(page.getByTestId(`run-row-${b.id}`)).toHaveAttribute('data-result', 'passed');
});

test('S12 an unreachable environment: the run fails as a run; nothing is "passed" and no product defect is reported', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  // The application is taken away before the run starts.
  await stopTarget(target);
  target = undefined;
  try {
    const run = await startRun(studio.url, 'run-login', isTerminal);
    await openRun(page, run.id);

    // Lifecycle says the run could not do its work; that is not a test result.
    await expect(statusBar(page)).toHaveAttribute('data-state', 'failed');
    await expect(barState(page)).toHaveText('Koşu hata verdi');
    await expect(barResult(page)).toHaveAttribute('data-result', 'none');
    await expect(statusBar(page).getByTestId('run-state-reason')).toContainText(
      `Ortam yanıt vermiyor: ${TARGET_URL}`,
    );
    await expect(statusBar(page).getByTestId('run-state-hint')).toContainText(
      'Bu bir test sonucu değildir',
    );
    // No test ran, so no test is counted, none passed, and nothing is called a defect.
    await expect(page.getByTestId('run-cases-empty')).toBeVisible();
    await expect(page.getByTestId('run-summary-no-assertions')).toBeVisible();
    await expect(page.getByTestId('run-summary-result')).toContainText(/sonuç yok/i);
    const text = await runPage(page).innerText();
    expect(text).not.toMatch(/Geçti|geçti\b/);
    expect(text).not.toMatch(/ürün hatası/i);
    await openRunPanel(page, 'test_matrix');
    await expect(activePanel(page).getByTestId('defect')).toHaveCount(0);
    await expect(activePanel(page)).not.toContainText('Geçti');
    // No browser picture is invented for a run that never opened a page.
    await openRunPanel(page, 'live_browser');
    await expect(activePanel(page).getByTestId('live-empty')).toBeVisible();
    await expect(activePanel(page).locator('img')).toHaveCount(0);

    const stored = await serverRun(studio.url, run.id);
    expect(stored.run).toMatchObject({ state: 'failed', result: null });
    expect(stored.run.counts).toMatchObject({ total: 0, passed: 0, failed: 0 });
    expect(stored.cases).toEqual([]);
    expect(await serverAssertions(studio.url, run.id)).toEqual([]);

    // The list says the same: failed as a run, no result.
    await page.getByTestId('run-back').click();
    const row = page.getByTestId(`run-row-${run.id}`);
    await expect(row).toHaveAttribute('data-state', 'failed');
    await expect(row).toHaveAttribute('data-result', 'none');
    await expect(row).not.toContainText('Geçti');
    // The conversation tells why, in the agent's reply.
    await page.goto(`/c/${run.conversationId}`);
    await waitConnected(page);
    await expect(assistantMessages(page).last()).toContainText('Ortam yanıt vermiyor');
    await expect(assistantMessages(page).last()).toContainText('Hiçbir test yürütülmedi');
  } finally {
    target = await startTarget();
  }
});

test('F4 list and summary: the list shows exactly the runs the server reports, the filters are real, and the result summary is the server’s numbers', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const login = await finishedRun(studio.url, 'run-login');
  const api = await finishedRun(studio.url, 'run-api');
  const reported = await serverRuns(studio.url);
  expect(reported.map((run) => run.id).sort()).toEqual([login.id, api.id].sort());

  await gotoConnected(page, '/runs');
  const rows = page.getByTestId('run-list').locator('> li');
  await expect(rows).toHaveCount(reported.length);
  const RESULT_LABEL = { passed: 'Geçti', failed: 'Test başarısız' } as const;
  for (const run of reported) {
    const row = page.getByTestId(`run-row-${run.id}`);
    await expect(row).toHaveAttribute('data-state', run.state);
    await expect(row).toHaveAttribute('data-result', run.result ?? 'none');
    await expect(row.getByTestId('run-link')).toHaveText(run.title);
    // An ended run opens on its report (FAZ 6); its run screen is one link away.
    await expect(row.getByTestId('run-link')).toHaveAttribute('href', `/runs/${run.id}/report`);
    await expect(row.getByTestId('run-screen-link')).toHaveAttribute('href', `/runs/${run.id}`);
    await expect(row.getByTestId('run-state')).toHaveText('Tamamlandı');
    await expect(row.getByTestId('run-result').first()).toHaveText(
      new RegExp(RESULT_LABEL[run.result as 'passed' | 'failed'], 'i'),
    );
    await expect(row.getByTestId('run-row-agent')).toContainText(run.agents[0]!.name);
    await expect(row.getByTestId('run-row-environment')).toContainText(run.environment.name);
    await expect(row.getByTestId('run-row-environment')).toContainText(run.environment.baseUrl);
    await expect(row.getByTestId('run-row-tests')).toContainText(`${run.counts.total} test`);
    for (const result of ['passed', 'failed'] as const) {
      const count = row.getByTestId('run-row-tests').locator(`[data-count="${result}"]`);
      if (run.counts[result] === 0) await expect(count).toHaveCount(0);
      else await expect(count).toContainText(String(run.counts[result]));
    }
  }
  // Lifecycle and result are separate columns: "Tamamlandı" next to "Test başarısız".
  const apiRow = page.getByTestId(`run-row-${api.id}`);
  await expect(apiRow.getByTestId('run-state')).toHaveAttribute('data-state', 'completed');
  await expect(apiRow).toHaveAttribute('data-result', 'failed');

  // The filters narrow the real list and say how many are shown.
  // (FAZ 6: the server filters; the result filter is a set of checkboxes.)
  // K-467: the result choices are behind the filter button until a filter of theirs is set.
  await page.getByTestId('runs-filters-toggle').click();
  await page.getByTestId('runs-filter-result').locator('input[data-value="failed"]').check();
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId(`run-row-${api.id}`)).toBeVisible();
  await expect(page.getByTestId('runs-shown')).toHaveAttribute('data-shown', '1');
  await expect(page.getByTestId('runs-shown')).toHaveAttribute('data-total', '1');
  await page.getByTestId('runs-filter-phase').click();
  await page.getByRole('option', { name: 'Sürenler' }).click();
  await expect(page.getByTestId('run-list')).toHaveCount(0);
  await expect(page.getByTestId('runs-empty-filter')).toBeVisible();
  await page.getByTestId('runs-filter-clear').click();
  await expect(rows).toHaveCount(2);

  // The summary of the failed run: every number is the server's.
  await apiRow.getByTestId('run-screen-link').click();
  await expect(runPage(page)).toHaveAttribute('data-run-id', api.id);
  const detail = await serverRun(studio.url, api.id);
  const assertions = await serverAssertions(studio.url, api.id);
  const evidence = await serverEvidence(studio.url, api.id);
  await expect(barState(page)).toHaveText('Tamamlandı');
  await expect(barResult(page)).toHaveAttribute('data-result', 'failed');
  await expect(statusBar(page).getByTestId('run-state-hint')).toContainText(
    'Bu, testlerin geçtiği anlamına gelmez',
  );
  const counts = page.getByTestId('run-summary-counts');
  await expect(counts.locator('[data-count="total"]')).toContainText(
    String(detail.run.counts.total),
  );
  await expect(counts.locator('[data-count="passed"]')).toContainText('1');
  await expect(counts.locator('[data-count="failed"]')).toContainText('1');
  const deterministic = assertions.filter((item) => item.source !== 'ai_judgement');
  const passed = deterministic.filter((item) => item.status === 'passed').length;
  const failed = deterministic.filter((item) => item.status === 'failed');
  expect(failed).toHaveLength(1);
  await expect(page.getByTestId('run-summary-deterministic')).toContainText(
    `${failed.length} başarısız · ${passed} geçti`,
  );
  // The model's opinion is counted apart, and there is none in this run.
  await expect(page.getByTestId('run-summary-ai')).toContainText('yok');
  const failedList = page.getByTestId('run-summary-failed').locator('> li');
  await expect(failedList).toHaveCount(1);
  await expect(page.getByTestId(`run-failed-assertion-${failed[0]!.id}`)).toContainText(
    failed[0]!.description,
  );
  await expect(page.getByTestId('run-evidence-count')).toHaveAttribute(
    'data-count',
    String(evidence.length),
  );
  await expect(page.getByTestId('run-summary-note')).toContainText(detail.run.summary!);
  // The tests of the run, each with its own result; the failed one says how it was verified.
  const cases = page.getByTestId('run-case-list').locator('> li');
  await expect(cases).toHaveCount(detail.cases.length);
  for (const testCase of detail.cases) {
    const item = page.getByTestId(`run-case-${testCase.id}`);
    await expect(item).toHaveAttribute('data-result', testCase.result ?? 'none');
    await expect(item).toContainText(testCase.title);
  }
  const failedCase = detail.cases.find((item) => item.result === 'failed')!;
  expect(failedCase.verification).toMatchObject({ attempts: 2, failures: 2 });
  await expect(
    page.getByTestId(`run-case-${failedCase.id}`).getByTestId('run-case-verification'),
  ).toBeVisible();

  // A run that does not exist is said to be missing; no run is shown in its place.
  await gotoConnected(page, '/runs/boyle-bir-kosu-yok');
  await expect(page.getByTestId('run-missing')).toContainText('Koşu bulunamadı');
  await expect(page.getByTestId('run-status-bar')).toHaveCount(0);
  await expect(page.locator('[data-testid="workspace"]:not([data-panel-count="0"])')).toHaveCount(
    0,
  );
});

test('F4 rerun: all tests of an ended run, then only the failed ones; each rerun is a new run that names its source', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const api = await finishedRun(studio.url, 'run-api');
  await openRun(page, api.id);
  const section = page.getByTestId('run-rerun');
  await expect(section.getByTestId('run-rerun-scope-all')).toBeChecked();
  await expect(section.getByTestId('run-rerun-scope-failed')).toBeEnabled();
  await expect(section).toContainText('Yalnız başarısız ve hatalı testler (1)');
  await expect(section.getByTestId('run-rerun-side-effects')).not.toBeChecked();

  // All tests.
  await section.getByTestId('run-rerun-start').click();
  await expect(page.getByTestId('run-rerun-started')).toBeVisible();
  const all = (await serverRuns(studio.url)).find((run) => run.rerunOf === api.id)!;
  expect(all).toBeDefined();
  expect(all.mode).toBe('replay');
  await expect(page.getByTestId('run-rerun-started')).toContainText(all.id);
  await page.getByTestId('run-rerun-open').click();
  await expect(runPage(page)).toHaveAttribute('data-run-id', all.id);
  await expect(page.getByTestId('run-source')).toHaveAttribute('href', `/runs/${api.id}`);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'completed', { timeout: 30_000 });
  // The same real request fails again, for real; every test shows the result the server
  // derived for it, and the run's result is the server's.
  await expect(barResult(page)).toHaveAttribute('data-result', 'failed');
  const replayed = await serverRun(studio.url, all.id);
  expect(replayed.run.result).toBe('failed');
  expect(replayed.cases.map((item) => item.title)).toEqual([
    'İlan listesi',
    'Sağlık ucu 404 döner',
  ]);
  expect(replayed.cases[1]!.result).toBe('failed');
  expect(replayed.run.counts.total).toBe(2);
  await expect(page.getByTestId('run-case-list').locator('> li')).toHaveCount(2);
  for (const testCase of replayed.cases) {
    const item = page.getByTestId(`run-case-${testCase.id}`);
    await expect(item).toHaveAttribute('data-result', testCase.result ?? 'none');
    // A test that could not be measured again says why; it is never rounded up to "passed".
    if (testCase.resultReason !== null)
      await expect(item.getByTestId('run-case-reason')).toContainText(testCase.resultReason);
  }
  await expect(page.getByTestId('run-summary-counts').locator('[data-count="passed"]')).toHaveCount(
    replayed.run.counts.passed === 0 ? 0 : 1,
  );
  // No agent drives a replay, and the screen says so instead of naming one.
  await expect(cell(page, 'active-agent')).not.toContainText('Çalışıyor');

  // Only the failed ones, from the source run.
  await page.getByTestId('run-source').click();
  await expect(runPage(page)).toHaveAttribute('data-run-id', api.id);
  await section.getByTestId('run-rerun-scope-failed').check();
  await section.getByTestId('run-rerun-start').click();
  await expect(page.getByTestId('run-rerun-started')).toBeVisible();
  await expect
    .poll(async () => (await serverRuns(studio.url)).filter((r) => r.rerunOf === api.id).length)
    .toBe(2);
  const failedOnly = (await serverRuns(studio.url)).find(
    (run) => run.rerunOf === api.id && run.id !== all.id,
  )!;
  await page.getByTestId('run-rerun-open').click();
  await expect(runPage(page)).toHaveAttribute('data-run-id', failedOnly.id);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'completed', { timeout: 30_000 });
  await expect(barResult(page)).toHaveAttribute('data-result', 'failed');
  const second = await serverRun(studio.url, failedOnly.id);
  expect(second.cases.map((item) => item.title)).toEqual(['Sağlık ucu 404 döner']);
  expect(second.run.counts).toMatchObject({ total: 1, passed: 0, failed: 1 });
  const cases = page.getByTestId('run-case-list').locator('> li');
  await expect(cases).toHaveCount(1);
  await expect(cases).toContainText('Sağlık ucu 404 döner');

  // Three runs in the list now; the reruns are marked as such.
  await page.getByTestId('run-back').click();
  await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(3);
  await expect(page.getByTestId(`run-row-${all.id}`)).toContainText('yeniden koşu');
  await expect(page.getByTestId(`run-row-${api.id}`)).not.toContainText('yeniden koşu');
});

test('F4 retract: the failure of a wrongly built test is withdrawn with a reason; the test becomes inconclusive, its checks and evidence stay, and it cannot be withdrawn twice', async ({
  page,
  studio,
}) => {
  const REASON = 'Sağlık ucu 200 döner; beklenen 404 yanlış kurulmuştu, ürün doğru.';
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-api');
  const before = await serverRun(studio.url, run.id);
  const failedCase = before.cases.find((item) => item.result === 'failed')!;
  const passedCase = before.cases.find((item) => item.result === 'passed')!;
  const assertionsBefore = await serverAssertions(studio.url, run.id);
  const evidenceBefore = await serverEvidence(studio.url, run.id);
  const posts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/retract'))
      posts.push(request.postData() ?? '');
  });

  await openRun(page, run.id);
  const row = page.getByTestId(`run-case-${failedCase.id}`);
  await expect(row).toHaveAttribute('data-result', 'failed');
  // A consistent repeat is what was measured; the label does not pose as a final verdict.
  await expect(row.getByTestId('run-case-verification')).toContainText(
    'Ürün hatası (tutarlı yinelendi)',
  );
  // Only the failed test can be withdrawn.
  await expect(
    page.getByTestId(`run-case-${passedCase.id}`).getByTestId('run-case-retract'),
  ).toHaveCount(0);
  await row.getByTestId('run-case-retract').click();
  const form = row.getByTestId('run-case-retract-form');
  await expect(form.getByTestId('run-case-retract-note')).toContainText(
    'Kanıt ve doğrulamalar silinmez',
  );
  const confirm = form.getByTestId('run-case-retract-confirm');
  await expect(confirm).toBeDisabled();
  await form.getByTestId('run-case-retract-reason').fill('yanlış test');
  await expect(form.getByTestId('run-case-retract-count')).toHaveText('11 / 1000');
  await expect(form.getByTestId('run-case-retract-hint')).toContainText('9 karakter daha yaz');
  await expect(confirm).toBeDisabled();
  expect(blocking(await scan(page, 'run-case-retract'))).toEqual([]);
  // Cancel sends nothing.
  await form.getByTestId('run-case-retract-cancel').click();
  await expect(form).toHaveCount(0);
  expect(posts).toEqual([]);
  expect(
    (await serverRun(studio.url, run.id)).cases.find((c) => c.id === failedCase.id)!.result,
  ).toBe('failed');

  await row.getByTestId('run-case-retract').click();
  await form.getByTestId('run-case-retract-reason').fill(REASON);
  await expect(form.getByTestId('run-case-retract-count')).toHaveText(`${REASON.length} / 1000`);
  await confirm.click();
  await expect(row).toHaveAttribute('data-result', 'inconclusive');
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0]!)).toEqual({ reason: REASON });
  await expect(row.getByTestId('run-case-reason')).toContainText(`Geri çekildi: ${REASON}`);
  await expect(row.getByTestId('run-case-verification')).toHaveAttribute(
    'data-class',
    'test_error',
  );
  await expect(row.getByTestId('run-case-verification')).toContainText(
    'Test hatası (geri çekildi)',
  );
  await expect(row.getByTestId('run-case-retract')).toHaveCount(0);
  await expect(form).toHaveCount(0);

  // The server's record: inconclusive with the reason; the checks and the evidence untouched.
  const after = await serverRun(studio.url, run.id);
  const retracted = after.cases.find((item) => item.id === failedCase.id)!;
  expect(retracted).toMatchObject({
    result: 'inconclusive',
    resultReason: `Geri çekildi: ${REASON}`,
  });
  expect(retracted.verification).toMatchObject({ classification: 'test_error' });
  expect(await serverAssertions(studio.url, run.id)).toEqual(assertionsBefore);
  expect((await serverEvidence(studio.url, run.id)).map((item) => item.id)).toEqual(
    evidenceBefore.map((item) => item.id),
  );
  // The run's result and counts on the page are the server's after the withdrawal.
  await expect(barResult(page)).toHaveAttribute('data-result', after.run.result ?? 'none');
  expect(after.run.counts).toMatchObject({ failed: 0, inconclusive: 1, passed: 1 });
  await expect(page.getByTestId('run-summary-counts').locator('[data-count="failed"]')).toHaveCount(
    0,
  );
  // The failed check is still shown as failed in the matrix, under a test marked withdrawn.
  await row.getByTestId('run-case-open').click();
  const matrix = activePanel(page).getByTestId('test-matrix');
  const failedCheck = assertionsBefore.find((item) => item.status === 'failed')!;
  await expect(matrix.locator(`[data-assertion="${failedCheck.id}"]`)).toHaveAttribute(
    'data-status',
    'failed',
  );
  await expect(matrix.getByTestId('verification')).toHaveAttribute('data-class', 'test_error');
  await expect(matrix.getByTestId('defect')).toHaveCount(0);

  // A second withdrawal is refused by the server (409); so is one for the passed test.
  for (const caseId of [failedCase.id, passedCase.id]) {
    const refused = await postJson(
      `${studio.url}/api/test-runs/${run.id}/cases/${caseId}/retract`,
      { reason: REASON },
    );
    expect(refused.status).toBe(409);
  }
});

test('F4 a11y (axe): the run list and the run screen (working and ended) have no serious violation', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const api = await finishedRun(studio.url, 'run-api');
  const slow = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');
  try {
    await gotoConnected(page, '/runs');
    await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(2);
    expect(blocking(await scan(page, 'runs'))).toEqual([]);

    await openRun(page, slow.id);
    await expect(activePanel(page).getByTestId('live-frame')).toBeVisible();
    expect(blocking(await scan(page, 'run-working'))).toEqual([]);
    await page.getByTestId('run-stop').click();
    await expect(page.getByTestId('run-stop-confirm')).toBeVisible();
    expect(blocking(await scan(page, 'run-stop-confirm'))).toEqual([]);
    await page.getByTestId('run-stop-confirm-cancel').click();

    await openRun(page, api.id);
    for (const kind of ['execution_timeline', 'test_matrix', 'evidence_viewer'] as const) {
      await openRunPanel(page, kind);
      await expect(activePanel(page).locator('[data-testid]').first()).toBeVisible();
      expect(blocking(await scan(page, `run-ended-${kind}`))).toEqual([]);
    }
  } finally {
    await stopRun(studio.url, slow.id);
  }
});

test.describe('390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('F4 phone: the run list and the run screen fit, and a panel opens as a layer over the run', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const api = await finishedRun(studio.url, 'run-api');
    await gotoConnected(page, '/runs');
    const row = page.getByTestId(`run-row-${api.id}`);
    await expect(row).toBeVisible();
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'runs-390'))).toEqual([]);

    await row.getByTestId('run-screen-link').click();
    await expect(runPage(page)).toHaveAttribute('data-run-id', api.id);
    await expect(barResult(page)).toHaveAttribute('data-result', 'failed');
    await expectNoSidewaysScroll(page);
    // The summary, the tests and the rerun are all reachable by scrolling the one column.
    await page.getByTestId('run-rerun-start').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('run-rerun-start')).toBeVisible();
    await expectNoSidewaysScroll(page);
    // A failed test has three buttons: they wrap, none of them ends outside the screen.
    const buttons = page.getByTestId(/^run-case-(open|rerun|retract)$/);
    await expect(page.getByTestId('run-case-retract')).toHaveCount(1);
    for (const button of await buttons.all()) {
      const box = (await button.boundingBox())!;
      expect(box.x + box.width, await button.innerText()).toBeLessThanOrEqual(390);
    }
    expect(blocking(await scan(page, 'run-390'))).toEqual([]);

    // A panel is a layer on a phone: asking for one shows it.
    await page.getByTestId('run-open-test_matrix').scrollIntoViewIfNeeded();
    await openRunPanel(page, 'test_matrix');
    await expect(activePanel(page).getByTestId('test-matrix')).toBeVisible();
    await expect(activePanel(page)).toContainText('Sağlık ucu 404 döner');
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'run-390-panel'))).toEqual([]);
  });
});
