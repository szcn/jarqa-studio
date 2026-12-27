import type { Page } from '@playwright/test';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { conversationId, exchange, expectReply, send } from './helpers/chat.ts';
import { draftEditor, workspace } from './helpers/faz3.ts';
import { createEnvironment, marker, startTarget, stopTarget, waitForRun } from './helpers/faz4.ts';
import { activeStep, followBar, pickAgent, selectedTab, startInChat } from './helpers/faz5.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * FAZ 5 screenshots: the workspace next to a conversation while an agent writes a skill, plans
 * and runs real tests against the fixture application "Pazar". Written to SCREENSHOT_DIR
 * (test-results/screenshots; docs/screenshots/phase-05 with `STUDIO_UPDATE_SCREENSHOTS=1
 * STUDIO_SCREENSHOT_PHASE=05`). Every picture is of a real state: the scripted model drives the
 * real execution engine, nothing on screen is typed in by the test.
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

/** Fonts are in, no hover state, fades have finished. Short: a run is working meanwhile. */
async function settle(page: Page, wait = 300): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(wait);
}

/** The live frame has been decoded, so the picture shows the page and not a blank box. */
async function frameDrawn(page: Page): Promise<void> {
  const image = workspace(page).getByTestId('live-frame');
  await expect(image).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(300);
}

async function openDock(page: Page): Promise<void> {
  await workspace(page).getByTestId('timeline-toggle').click();
  await expect(workspace(page).getByTestId('workspace-timeline')).toHaveAttribute(
    'data-open',
    'true',
  );
}

test.describe('1440x900', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('screenshot: a skill written in the conversation with the rule it gained, and a plan', async ({
    page,
  }) => {
    await gotoConnected(page, '/');
    await exchange(page, 'Giriş ekranı için bir skill yaz [[skill-draft]]', 1);
    await exchange(page, 'Kilitlenen hesap kuralını da ekle [[skill-draft-v2]]', 2);
    await expect(draftEditor(page).getByTestId('rule-diff')).toHaveAttribute('data-added', '1');
    await settle(page);
    await page.screenshot({ path: shot('skill-authoring-rule-diff') });

    await exchange(page, 'Uygun, kaydet [[skill-save]]', 3);
    await expect(draftEditor(page).getByTestId('saved-diff-match')).toHaveAttribute(
      'data-same',
      'true',
    );
    await draftEditor(page).getByTestId('saved-diff-match').scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('skill-saved-revision-diff') });

    await gotoConnected(page, '/');
    await exchange(page, 'Giriş formu için test planı çıkar [[plan]]', 1);
    await expect(workspace(page).getByTestId('test-plan')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('plan-columns') });
  });

  test('screenshot: a UI step with its live frame, pinned with "Yeni", the API step and automatic mode', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    await startInChat(page, `Arayüzü ve API’yi sına ${marker('run-mixed')}`);
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
      timeout: 20_000,
    });
    await frameDrawn(page);
    await expect(activeStep(page)).toBeVisible();
    await settle(page, 150);
    await page.screenshot({ path: shot('workspace-ui-step-live') });

    await workspace(page).getByTestId('workspace-pin').click();
    await expect(followBar(page)).toHaveAttribute('data-mode', 'pinned');
    await expect(workspace(page).getByTestId('follow-pill')).toContainText('API adımı', {
      timeout: 20_000,
    });
    await settle(page, 150);
    await page.screenshot({ path: shot('workspace-pinned-new-pill') });

    await workspace(page).getByTestId('follow-auto').click();
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'api-inspector');
    await expect(workspace(page).getByTestId('api-inspector')).toBeVisible();
    await settle(page, 200);
    await page.screenshot({ path: shot('workspace-api-step') });

    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
      timeout: 20_000,
    });
    await expect(followBar(page)).toHaveAttribute('data-mode', 'auto');
    await frameDrawn(page);
    await settle(page, 150);
    await page.screenshot({ path: shot('workspace-auto-mode') });
    await expectReply(page, 1, 'completed', 60_000);
  });

  test('screenshot: the timeline under the panel and "bu ajanı izle" while a run works', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    // The agent activity panel is opened first; it moves into the conversation with its task.
    await gotoConnected(page, '/');
    await page.getByTestId('workspace-toggle').click();
    await page.getByTestId('workspace-open-activity').click();
    await pickAgent(page, /UI Test Expert/);
    await send(page, `Yavaşça gözle ${marker('run-slow')}`);
    await waitForRun(studio.url, await conversationId(page), (run) => run.state === 'running');
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
      timeout: 20_000,
    });
    await frameDrawn(page);
    await openDock(page);
    await expect(workspace(page).getByTestId('activity-feed')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('workspace-timeline') });
    await workspace(page).getByTestId('timeline-toggle').click();

    await workspace(page).getByTestId('workspace-tab-agent-activity').click();
    const watch = workspace(page).getByTestId('agent-watch');
    await expect(watch.locator('li[data-agent="ui-test-expert"]')).toBeVisible();
    await watch.getByTestId('agent-watch-toggle').first().click();
    await expect(workspace(page).getByTestId('agent-watch-status')).toHaveAttribute(
      'data-active',
      'true',
    );
    await settle(page);
    await page.screenshot({ path: shot('workspace-agent-watch') });
    await workspace(page).getByTestId('follow-auto').click();
    await workspace(page).getByTestId('run-stop').click();
    await page.getByTestId('run-stop-confirm-accept').click();
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'cancelled', {
      timeout: 20_000,
    });
  });

  test('screenshot: a failure side by side with the evidence of its step, and the run summary', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    await startInChat(page, `Girişi ve başlığı sına ${marker('run-login-fail')}`);
    await expectReply(page, 1, 'completed', 60_000);
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary');
    await expect(workspace(page).getByTestId('run-summary-facts')).toHaveAttribute(
      'data-final',
      'true',
    );
    await settle(page);
    await page.screenshot({ path: shot('workspace-run-summary') });

    await workspace(page).getByTestId('workspace-tab-failure-analysis').click();
    await expect(workspace(page).getByTestId('failure-evidence-item').first()).toBeVisible();
    await settle(page, 600);
    await page.screenshot({ path: shot('workspace-failure-side-by-side') });
  });
});

for (const size of [
  { label: '1024x768', width: 1024, height: 768, name: 'workspace-layout' },
  { label: '390x844', width: 390, height: 844, name: 'workspace-narrow-selector' },
]) {
  test.describe(size.label, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`screenshot: a working run at ${size.label}`, async ({ page, studio }) => {
      await createEnvironment(studio.url);
      await startInChat(page, `Yavaşça gözle ${marker('run-slow')}`);
      await waitForRun(studio.url, await conversationId(page), (run) => run.state === 'running');
      if (size.width < 1024) {
        await settle(page);
        await page.screenshot({ path: shot(`${size.name}-chat`, size.label) });
        await page.getByTestId('view-panel').click();
      }
      await frameDrawn(page);
      await settle(page);
      await page.screenshot({ path: shot(size.name, size.label) });
      if (size.width < 1024) {
        await page.getByTestId('view-timeline').click();
        await expect(page.getByTestId('activity-feed')).toBeVisible();
        await settle(page);
        await page.screenshot({ path: shot(`${size.name}-timeline`, size.label) });
        await page.getByTestId('view-panel').click();
      }
      await workspace(page).getByTestId('run-stop').click();
      await page.getByTestId('run-stop-confirm-accept').click();
      await expect(workspace(page).getByTestId('run-state')).toHaveAttribute(
        'data-state',
        'cancelled',
        { timeout: 20_000 },
      );
    });
  });
}
