import type { Page } from '@playwright/test';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { activePanel, expectNoSidewaysScroll, overlaySettled } from './helpers/faz3.ts';
import {
  barResult,
  createEnvironment,
  finishedRun,
  openRunPanel,
  runPage,
  serverAssertions,
  serverEvidence,
  serverRuns,
  SPARE_URL,
  startRun,
  startTarget,
  statusBar,
  stopRun,
  stopTarget,
  TARGET_URL,
} from './helpers/faz4.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * FAZ 4 deliverable screenshots: the run list, the run screen and its panels, the questions a
 * run asks and the environments page. Written to SCREENSHOT_DIR (test-results/screenshots;
 * docs/screenshots/phase-04 with `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=04`,
 * running this file only). Each test asserts the state it photographs, so a file name never
 * lies. Everything in the pictures is what the server holds: real runs of the real engine
 * against the fixture application "Pazar"; only the model is scripted.
 */
const shot = (name: string, size = '1440x900') => path.join(SCREENSHOT_DIR, `${name}-${size}.png`);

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

async function settle(page: Page): Promise<void> {
  const toasts = page.getByTestId('toast');
  for (let left = await toasts.count(); left > 0; left--) {
    await page.getByTestId('toast-close').first().click();
    await expect(toasts).toHaveCount(left - 1);
  }
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(2, 2); // no hover state in the picture
  await page.waitForTimeout(350); // fades and tab indicators have finished
}

async function openRun(page: Page, runId: string): Promise<void> {
  await gotoConnected(page, `/runs/${runId}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', runId);
}

/** The picture of a panel has been decoded, so the screenshot shows it and not a blank box. */
async function pictureDrawn(page: Page, testId: string): Promise<void> {
  const image = activePanel(page).getByTestId(testId);
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(300);
}

test.describe('1440x900', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('screenshot: run list, and a working run with its status bar, controls and live browser', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const login = await finishedRun(studio.url, 'run-login');
    const api = await finishedRun(studio.url, 'run-api');
    const slow = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');

    await gotoConnected(page, '/runs');
    await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(3);
    await expect(page.getByTestId(`run-row-${slow.id}`)).toHaveAttribute('data-state', 'running');
    await expect(page.getByTestId(`run-row-${login.id}`)).toHaveAttribute('data-result', 'passed');
    await expect(page.getByTestId(`run-row-${api.id}`)).toHaveAttribute('data-result', 'failed');
    await settle(page);
    await page.screenshot({ path: shot('runs-list') });

    await page.getByTestId(`run-row-${slow.id}`).getByTestId('run-link').click();
    await expect(runPage(page)).toHaveAttribute('data-run-id', slow.id);
    await expect(statusBar(page)).toHaveAttribute('data-state', 'running');
    await expect(barResult(page)).toHaveAttribute('data-result', 'none');
    await expect(page.getByTestId('run-pause')).toBeEnabled();
    await expect(activePanel(page).getByTestId('live-browser')).toHaveAttribute(
      'data-live',
      'true',
    );
    await pictureDrawn(page, 'live-frame');
    await settle(page);
    await page.screenshot({ path: shot('run-live-browser') });

    // Paused, with an instruction waiting to be delivered: the controls of a paused run.
    await page.getByTestId('run-pause').click();
    await expect(statusBar(page)).toHaveAttribute('data-state', 'paused');
    await page.getByTestId('run-instruction-input').fill('Mobil görünümü de denetle');
    await page.getByTestId('run-instruction-send').click();
    await expect(page.getByTestId('run-instruction-list').locator('> li')).toHaveCount(1);
    await expect(activePanel(page).getByTestId('live-browser')).toHaveAttribute(
      'data-stale-reason',
      'paused',
    );
    await settle(page);
    await page.screenshot({ path: shot('run-paused-controls') });

    // The stop confirmation, over a run that still exists.
    await page.getByTestId('run-stop').click();
    await expect(page.getByTestId('run-stop-confirm')).toBeVisible();
    await overlaySettled(page);
    await settle(page);
    await page.screenshot({ path: shot('run-stop-confirm') });
    await page.getByTestId('run-stop-confirm-cancel').click();
    await stopRun(studio.url, slow.id);
    await expect(statusBar(page)).toHaveAttribute('data-state', 'cancelled');
  });

  test('screenshot: an ended run — timeline, failed verification, evidence viewer, result summary', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const api = await finishedRun(studio.url, 'run-api');
    const failed = (await serverAssertions(studio.url, api.id)).find(
      (item) => item.status === 'failed',
    )!;
    await openRun(page, api.id);
    await expect(barResult(page)).toHaveAttribute('data-result', 'failed');

    await openRunPanel(page, 'execution_timeline');
    await expect(activePanel(page).getByTestId('timeline-step').first()).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('run-timeline') });

    await page
      .getByTestId(`run-failed-assertion-${failed.id}`)
      .getByTestId('run-failed-assertion-open')
      .click();
    await expect(activePanel(page).locator(`[data-assertion="${failed.id}"]`)).toHaveAttribute(
      'data-status',
      'failed',
    );
    await page.getByTestId('run-summary-result').scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('run-failed-verification') });

    await page
      .getByTestId(`run-failed-assertion-${failed.id}`)
      .getByTestId('run-failed-assertion-evidence')
      .click();
    await expect(activePanel(page).getByTestId('evidence-detail')).toHaveAttribute(
      'data-evidence',
      failed.evidenceIds[0]!,
    );
    await expect(activePanel(page).getByTestId('evidence-preview')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('run-evidence-viewer') });

    // The summary of the run: lifecycle, result, counts, failed checks, evidence.
    await openRunPanel(page, 'test_matrix');
    await expect(page.getByTestId('run-summary-failed').locator('> li')).toHaveCount(1);
    // The whole summary, from its heading down.
    await page
      .getByTestId('run-summary-lifecycle')
      .evaluate((node) => node.closest('section')?.scrollIntoView({ block: 'start' }));
    await settle(page);
    await page.screenshot({ path: shot('run-result-summary') });

    // The tests of the run and the rerun choices, further down the same column.
    await page.getByTestId('run-rerun-start').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('run-rerun-scope-failed')).toBeEnabled();
    await settle(page);
    await page.screenshot({ path: shot('run-cases-rerun') });

    // Withdrawing the failure of a wrongly built test: asked in place, with a reason.
    await page.getByTestId('run-case-retract').click();
    const retract = page.getByTestId('run-case-retract-form');
    await retract
      .getByTestId('run-case-retract-reason')
      .fill('Sağlık ucu 200 döner; beklenen 404 yanlış kurulmuştu, ürün doğru.');
    await expect(retract.getByTestId('run-case-retract-confirm')).toBeEnabled();
    await retract.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await settle(page);
    await page.screenshot({ path: shot('run-case-retract') });
  });

  test('screenshot: a browser run — timeline of browser steps, sensitive evidence gate, sensitive last frame', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const login = await finishedRun(studio.url, 'run-login');
    const shots = (await serverEvidence(studio.url, login.id)).filter(
      (item) => item.type === 'screenshot',
    );
    await openRun(page, login.id);
    await expect(barResult(page)).toHaveAttribute('data-result', 'passed');
    await expect(activePanel(page).getByTestId('live-sensitive')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('run-live-sensitive-frame') });

    await openRunPanel(page, 'execution_timeline');
    await expect(activePanel(page).getByTestId('timeline-step').nth(5)).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('run-timeline-browser') });

    await openRunPanel(page, 'evidence_viewer');
    await activePanel(page)
      .getByTestId('evidence-list')
      .locator(`[data-evidence="${shots[0]!.id}"]`)
      .click();
    await expect(activePanel(page).getByTestId('evidence-sensitive-gate')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('run-evidence-sensitive-gate') });

    // Asked for: the real screenshot the engine took at the check.
    await activePanel(page).getByTestId('evidence-sensitive-show').click();
    await pictureDrawn(page, 'evidence-image');
    await activePanel(page)
      .getByTestId('evidence-image')
      .evaluate((node) => node.scrollIntoView({ block: 'end' }));
    await settle(page);
    await page.screenshot({ path: shot('run-evidence-screenshot') });
  });

  test('screenshot: API inspector with a masked exchange', async ({ page, studio }) => {
    await createEnvironment(studio.url);
    const run = await finishedRun(studio.url, 'run-api-auth');
    await openRun(page, run.id);
    await openRunPanel(page, 'api_inspector');
    const rows = activePanel(page).getByTestId('api-list').locator('[data-evidence]');
    await expect(rows).toHaveCount(2);
    await rows.first().click();
    await expect(activePanel(page).getByTestId('api-request')).toContainText('••••••');
    await expect(activePanel(page).getByTestId('api-masked-note')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('run-api-inspector') });
  });

  test('screenshot: secret input card (empty) and environment approval card', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const ask = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    await openRun(page, ask.id);
    await expect(statusBar(page)).toHaveAttribute('data-state', 'waiting_for_input');
    const secret = page.getByTestId('run-question-card');
    await expect(secret.getByTestId('secret-input')).toHaveValue('');
    await secret.scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('run-secret-question') });

    // The same question in the conversation that started the run.
    await gotoConnected(page, `/c/${ask.conversationId}`);
    await expect(page.getByTestId('secret-input')).toHaveValue('');
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'waiting_for_input');
    await settle(page);
    await page.screenshot({ path: shot('chat-secret-question') });
    await stopRun(studio.url, ask.id);

    const env = await startRun(studio.url, 'run-env-ask', (r) => r.state === 'waiting_for_input');
    await openRun(page, env.id);
    const approval = page.getByTestId('run-question-card').getByTestId('environment-approval');
    await expect(approval.getByTestId('environment-address')).toHaveText(SPARE_URL);
    // The card takes the focus on arrival, never a control that approves.
    await expect(approval).toBeFocused();
    await approval.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(350);
    // The focus ring around the card is part of this picture: no choice is preselected.
    await page.screenshot({ path: shot('run-environment-approval') });
    await stopRun(studio.url, env.id);
  });

  test('screenshot: environments list and form', async ({ page, studio }) => {
    await createEnvironment(studio.url);
    await createEnvironment(studio.url, {
      name: 'Pazar (ön üretim)',
      baseUrl: 'https://staging.pazar.example',
      kind: 'staging',
      allowWrites: false,
    });
    const production = await createEnvironment(studio.url, {
      name: 'Pazar (canlı)',
      baseUrl: 'https://pazar.example',
      kind: 'production',
      allowWrites: false,
    });
    await gotoConnected(page, '/environments');
    await expect(page.getByTestId('environments-list').locator('> li')).toHaveCount(3);
    await settle(page);
    await page.screenshot({ path: shot('environments') });

    await page
      .getByTestId(`environment-row-${production.id}`)
      .getByTestId('environment-edit')
      .click();
    await expect(page.getByTestId('environment-allow-writes')).toBeDisabled();
    await expect(page.getByTestId('environment-writes-hint')).toContainText('Üretim');
    await overlaySettled(page);
    await settle(page);
    await page.screenshot({ path: shot('environment-form-production') });
  });
});

test.describe('390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('screenshot (phone): run list, run screen, a panel as a layer, environments', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const api = await finishedRun(studio.url, 'run-api');
    const login = await finishedRun(studio.url, 'run-login');
    expect(await serverRuns(studio.url)).toHaveLength(2);

    await gotoConnected(page, '/runs');
    await expect(page.getByTestId('run-list').locator('> li')).toHaveCount(2);
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('runs-list', '390x844') });

    await page.getByTestId(`run-row-${api.id}`).getByTestId('run-screen-link').click();
    await expect(runPage(page)).toHaveAttribute('data-run-id', api.id);
    await expect(barResult(page)).toHaveAttribute('data-result', 'failed');
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('run-screen', '390x844') });

    await page.getByTestId('run-open-test_matrix').scrollIntoViewIfNeeded();
    await openRunPanel(page, 'test_matrix');
    await expect(activePanel(page).getByTestId('test-matrix')).toBeVisible();
    await expect(activePanel(page)).toContainText('Sağlık ucu 404 döner');
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('run-matrix-layer', '390x844') });

    await gotoConnected(page, `/runs/${login.id}`);
    await expect(runPage(page)).toHaveAttribute('data-run-id', login.id);
    await page.getByTestId('run-open-execution_timeline').scrollIntoViewIfNeeded();
    await openRunPanel(page, 'execution_timeline');
    await expect(activePanel(page).getByTestId('timeline-step').nth(3)).toBeVisible();
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('run-timeline-layer', '390x844') });

    await gotoConnected(page, '/environments');
    await expect(page.getByTestId('environment-url').first()).toHaveText(TARGET_URL);
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('environments', '390x844') });
  });

  test('screenshot (phone): secret input card on the run screen', async ({ page, studio }) => {
    await createEnvironment(studio.url);
    const ask = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    await openRun(page, ask.id);
    const card = page.getByTestId('run-question-card');
    await expect(card.getByTestId('secret-input')).toHaveValue('');
    await card.scrollIntoViewIfNeeded();
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('run-secret-question', '390x844') });
    await stopRun(studio.url, ask.id);
  });
});
