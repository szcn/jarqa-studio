import path from 'node:path';
import { WorkspaceLayout } from '../../packages/contracts/src/index.ts';
import { serverAgents } from './helpers/faz3.ts';
import { expect, gotoConnected, putJson, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * Deliverable screenshots of single states at 1440x900, written to SCREENSHOT_DIR
 * (test-results/screenshots; docs/screenshots/phase-NN with STUDIO_UPDATE_SCREENSHOTS=1). The
 * viewport matrix is written by the quality sweep (07), offline/recovered by resilience (05).
 * Each test asserts the state it photographs, so a file name never lies.
 */
const shot = (name: string) => path.join(SCREENSHOT_DIR, `${name}-1440x900.png`);

test.use({ viewport: { width: 1440, height: 900 } });

test('screenshot: quick action inserted with its placeholder selected', async ({ page }) => {
  await gotoConnected(page, '/');
  await page.getByTestId('quick-action-jira').click();
  const input = page.getByTestId('composer-input');
  await expect(input).toBeFocused();
  expect(
    await input.evaluate((el: HTMLTextAreaElement) =>
      el.value.slice(el.selectionStart, el.selectionEnd),
    ),
  ).toBe('<JIRA-KAYDI>');
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
  await page.mouse.move(700, 850); // no hover state on the button in the picture
  await page.screenshot({ path: shot('state-quick-action') });
});

test.describe('provider needs a sign-in', () => {
  test.use({ studioEnv: { STUDIO_TEST_PROVIDER_STATE: 'authentication_required' } });

  test('screenshot: send blocked because the model provider cannot be used', async ({ page }) => {
    await gotoConnected(page, '/');
    await page.getByTestId('composer-input').click();
    await page.keyboard.type('Sepet akışını test et: ürün ekle, adet değiştir, ödeme adımına geç.');
    await page.keyboard.press('Enter');
    const notice = page.getByTestId('composer-notice');
    await expect(notice).toHaveAttribute('data-kind', 'blocked');
    await expect(notice).toContainText(
      'Gönderilmedi: model sağlayıcısı kullanılamıyor (Kimlik doğrulama gerekli).',
    );
    await expect(page.getByTestId('provider-notice')).toBeVisible();
    await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
    await page.screenshot({ path: shot('state-send-blocked') });
  });
});

// Until FAZ 3 this was the "not yet" placeholder; the page now lists the real agent library.
test('screenshot: agents page /agents', async ({ page, studio }) => {
  const reported = await serverAgents(studio.url);
  await gotoConnected(page, '/agents');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ajanlar');
  await expect(page.getByTestId('page-phase')).toHaveCount(0);
  await expect(page.getByTestId('agent-list').locator('> li')).toHaveCount(reported.items.length);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: shot('agents') });
});

test('screenshot: workspace with several panels (layout stored through the API)', async ({
  page,
  studio,
}) => {
  const layout = WorkspaceLayout.parse({
    version: 1,
    mode: 'split',
    chatSize: 42,
    workspaceCollapsed: false,
    fullscreenPanelId: null,
    activePanelId: 'test-plan',
    panels: [
      { id: 'test-plan', kind: 'test_plan' },
      { id: 'live-browser', kind: 'live_browser' },
      { id: 'api-inspector', kind: 'api_inspector' },
      { id: 'evidence-viewer', kind: 'evidence_viewer' },
      { id: 'run-summary', kind: 'run_summary' },
    ],
  });
  expect(await putJson(`${studio.url}/api/preferences/workspace/layout`, { value: layout })).toBe(
    200,
  );
  await gotoConnected(page, '/');
  await expect(page.getByTestId('workspace')).toHaveAttribute('data-panel-count', '5');
  await expect(page.getByTestId('workspace-tab-test-plan')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('[role="tabpanel"]:not([inert])')).toContainText('Test planı');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: shot('workspace-panels') });
});
