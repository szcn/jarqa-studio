import type { Page } from '@playwright/test';
import path from 'node:path';
import { exchange } from './helpers/chat.ts';
import {
  activePanel,
  agentTab,
  createSkill,
  draftEditor,
  expectNoSidewaysScroll,
  expectPanels,
  openSkill,
  serverAgents,
  serverSkills,
  skillTab,
} from './helpers/faz3.ts';
import { DRAFT_SKILL_V2_RULE } from './helpers/fixture-library.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test, waitConnected } from './helpers/fixtures.ts';

/**
 * FAZ 3 deliverable screenshots: skills, agents, agent conversations and the live workspace.
 * Written to SCREENSHOT_DIR (test-results/screenshots; docs/screenshots/phase-03 with
 * `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=03`, running this file only). Each test
 * asserts the state it photographs, so a file name never lies. Everything in the pictures is
 * what the server holds: the temporary test library, a skill and an agent made in the test,
 * and the scripted model's answers.
 */
const shot = (name: string, size = '1440x900') => path.join(SCREENSHOT_DIR, `${name}-${size}.png`);

const RULE = 'Stokta olmayan ürün sepete eklenemez.';

async function settle(page: Page): Promise<void> {
  // A "saved" toast is a passing notice of the step before; it must not cover the picture.
  const toasts = page.getByTestId('toast');
  for (let left = await toasts.count(); left > 0; left--) {
    await page.getByTestId('toast-close').first().click();
    await expect(toasts).toHaveCount(left - 1);
  }
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(2, 2); // no hover state in the picture
  await page.waitForTimeout(350); // fades and tab indicators have finished
}

/** A user skill with two revisions (a rule added through the visual editor). */
async function skillWithHistory(page: Page, baseUrl: string): Promise<void> {
  await createSkill(baseUrl, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
  await gotoConnected(page, '/skills/sepet-kontrolleri');
  await openSkill(page, 'sepet-kontrolleri');
  await skillTab(page, 'rules').click();
  const add = page.getByTestId('add-item-rules');
  await add.getByRole('textbox').fill(RULE);
  await add.getByRole('button').click();
  const bar = page.getByTestId('skill-save-bar');
  await bar.getByRole('textbox').fill('Stok kuralı eklendi');
  await page.getByTestId('skill-save').click();
  await expect(bar).toHaveCount(0);
  await expect(page.getByTestId('skill-view-rules')).toContainText(RULE);
}

async function createAgent(page: Page): Promise<void> {
  await gotoConnected(page, '/agents');
  await page.getByTestId('agent-create-open').click();
  await page.getByTestId('agent-create-name').fill('Sepet Uzmanı');
  await page.getByTestId('agent-create-id').fill('sepet-uzmani');
  await page.getByTestId('agent-create-role').fill('Sepet akışı test uzmanı');
  await page.getByTestId('agent-create-description').fill('Sepet akışlarının testlerini tasarlar.');
  await page
    .getByTestId('agent-create-instructions')
    .fill('Sepet akışını adım adım çıkar; her kuralı ayrı senaryoda sına.');
  await page.getByTestId('agent-create-submit').click();
  await expect(page.getByTestId('agent-detail-page')).toBeVisible();
  await agentTab(page, 'tools').click();
  await page.getByTestId('agent-tool-skill.read').check();
  await page.getByTestId('agent-save').click();
  await expect(page.getByTestId('agent-dirty-state')).toHaveText('Kaydedilmemiş değişiklik yok');
  await agentTab(page, 'skills').click();
  await page.getByTestId('agent-skill-form-validation').check();
  await page.getByTestId('agent-skills-save').click();
  await expect(page.getByTestId('agent-skills-save')).toBeDisabled();
}

test.describe('1440x900', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('screenshot: skill list, skill workspace views and the diff of two revisions', async ({
    page,
    studio,
  }) => {
    await skillWithHistory(page, studio.url);

    await page.getByRole('link', { name: "Skill'ler" }).first().click();
    await expect(page).toHaveURL(/\/skills$/);
    const reported = await serverSkills(studio.url);
    await expect(page.getByTestId('skills-list').locator('> li')).toHaveCount(
      reported.items.length,
    );
    await expect(page.getByTestId('skill-row-sepet-kontrolleri')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('skills-list') });

    await page.getByTestId('skill-row-sepet-kontrolleri').getByRole('link').first().click();
    await openSkill(page, 'sepet-kontrolleri');
    for (const [tab, name] of [
      ['overview', 'skill-overview'],
      ['workflow', 'skill-workflow'],
      ['rules', 'skill-rules'],
      ['markdown', 'skill-markdown'],
    ] as const) {
      await skillTab(page, tab).click();
      await expect(skillTab(page, tab)).toHaveAttribute('aria-selected', 'true');
      await settle(page);
      await page.screenshot({ path: shot(name) });
    }

    await skillTab(page, 'history').click();
    await expect(page.getByTestId('revision-2')).toContainText('Stok kuralı eklendi');
    await settle(page);
    await page.screenshot({ path: shot('skill-history') });
    await page.getByTestId('compare-1').click();
    await expect(page.getByTestId('diff-view')).toContainText(RULE);
    await settle(page);
    await page.screenshot({ path: shot('skill-diff') });
  });

  test('screenshot: agent list, agent editor and a trial run with a denied tool', async ({
    page,
    studio,
  }) => {
    await createAgent(page);
    await agentTab(page, 'general').click();
    await expect(page.getByTestId('agent-field-role')).toHaveValue('Sepet akışı test uzmanı');
    await settle(page);
    await page.screenshot({ path: shot('agent-editor') });
    await agentTab(page, 'tools').click();
    await expect(page.getByTestId('agent-tool-skill.read')).toBeChecked();
    await settle(page);
    await page.screenshot({ path: shot('agent-tools') });

    await agentTab(page, 'trial').click();
    await page.getByTestId('agent-trial-input').fill('Sepet dizinini listele [[tool-denied]]');
    await page.getByTestId('agent-trial-start').click();
    await page.getByTestId('agent-trial-confirm-accept').click();
    await expect(page.getByTestId('run-status')).toHaveText('Tamamlandı', { timeout: 15_000 });
    await expect(page.getByTestId('run-denied')).toContainText('Bash');
    await expect(page.getByTestId('run-skills')).toContainText('form-validation');
    await page.getByTestId('run-view').scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('agent-trial-run') });

    await page.getByTestId('agent-back').click();
    const reported = await serverAgents(studio.url);
    await expect(page.getByTestId('agent-list').locator('> li')).toHaveCount(reported.items.length);
    await expect(
      page.getByTestId('agent-row-sepet-uzmani').getByTestId('agent-last-run'),
    ).toContainText('Tamamlandı');
    await page.getByRole('heading', { level: 1 }).scrollIntoViewIfNeeded();
    await page.getByTestId('page-scroll').evaluate((node) => node.scrollTo(0, 0));
    await settle(page);
    await page.screenshot({ path: shot('agents-list') });
  });

  test('screenshot: a skill draft live in the workspace next to the conversation', async ({
    page,
  }) => {
    await gotoConnected(page, '/');
    await exchange(page, 'Giriş ekranı için bir skill yaz [[skill-draft]]', 1);
    // The panel is open on the first version before the follow-up arrives.
    await expect(draftEditor(page)).toHaveAttribute('data-iteration', '1');
    await exchange(page, 'Kilitlenen hesap kuralını da ekle [[skill-draft-v2]]', 2);
    await expectPanels(page, 1);
    const editor = draftEditor(page);
    await expect(editor).toHaveAttribute('data-iteration', '2');
    await expect(editor.getByTestId('draft-live')).toContainText('Taslak güncellendi: 2. sürüm');
    await editor.getByRole('tab', { name: 'Kurallar' }).click();
    await expect(editor).toContainText(DRAFT_SKILL_V2_RULE);
    // The composer's own "saving the draft text" note has gone (the text was sent).
    await expect(page.getByTestId('draft-status')).not.toHaveAttribute('data-state', 'pending');
    await settle(page);
    await page.screenshot({ path: shot('chat-skill-draft-live') });
  });

  test('screenshot: selection summary', async ({ page }) => {
    await gotoConnected(page, '/');
    await exchange(page, 'Giriş formunu test etmek istiyorum', 1);
    await page.getByTestId('composer-input').fill('Giriş formunun doğrulamasını test et');
    await page.getByTestId('composer-more').click();
    await page.getByRole('menuitem', { name: /ajan ve skill seç/i }).click();
    await expect(page.getByTestId('selection-draft')).toBeVisible();
    const panel = activePanel(page).getByTestId('task-selection');
    await expect(panel.getByTestId('selection-steps').locator('li')).toHaveCount(3);
    await expect(panel).toContainText('Başarı puanı ya da sıralama yoktur.');
    await settle(page);
    await page.screenshot({ path: shot('chat-selection-summary') });
  });

  test('screenshot: test plan with designed and blocked scenarios', async ({ page }) => {
    await gotoConnected(page, '/');
    await exchange(page, 'Giriş formu için test planı çıkar [[plan]]', 1);
    const plan = activePanel(page).getByTestId('test-plan');
    await expect(plan.getByTestId('plan-counts')).toHaveText(
      '1 tasarlandı · 0 bekliyor · 1 engelli',
    );
    await expect(plan.getByTestId('plan-not-executed')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('chat-test-plan') });
    await plan.getByTestId('plan-scenarios').scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('chat-test-plan-scenarios') });
  });

  test('screenshot: question card and a denied tool call in the conversation', async ({ page }) => {
    await gotoConnected(page, '/');
    const reply = await exchange(page, 'Dizini listele, sonra bana sor [[ask]] [[tool-denied]]', 1);
    const question = page.getByTestId('question');
    await expect(question.getByTestId('question-status')).toHaveText('yanıt bekliyor');
    await question.getByRole('radio', { name: 'Hazırlık' }).check();
    const denied = reply.getByTestId('tool-activity').last();
    await expect(denied).toHaveAttribute('data-status', 'denied');
    await denied.locator('summary').click();
    await expect(reply.getByTestId('tool-denied-note')).toBeVisible();
    await question.scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('chat-question-card') });
    await denied.scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('chat-denied-tool') });
  });
});

test.describe('390x844', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mobile = (name: string) => shot(name, '390x844');

  test('screenshot (phone): skill list, a skill, and a draft opened as a layer', async ({
    page,
    studio,
  }) => {
    await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
    await gotoConnected(page, '/skills');
    await expect(page.getByTestId('skill-row-sepet-kontrolleri')).toBeVisible();
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: mobile('skills-list') });

    await page.goto('/skills/sepet-kontrolleri');
    await waitConnected(page);
    await openSkill(page, 'sepet-kontrolleri');
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: mobile('skill-overview') });

    await page.goto('/');
    await waitConnected(page);
    const reply = await exchange(page, 'Giriş ekranı için bir skill yaz [[skill-draft]]', 1);
    await expect(reply.getByTestId('draft-ref')).toBeVisible();
    await expect(page.getByTestId('workspace-layer')).toHaveCount(0);
    await settle(page);
    await page.screenshot({ path: mobile('chat-skill-draft-card') });
    await reply.getByTestId('draft-ref-open').click();
    await expect(page.getByTestId('workspace-layer').getByTestId('draft-editor')).toBeVisible();
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: mobile('chat-skill-draft-layer') });
  });

  test('screenshot (phone): agent editor', async ({ page }) => {
    await gotoConnected(page, '/agents/ui-test-expert');
    await expect(page.getByTestId('agent-readonly')).toBeVisible();
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: mobile('agent-editor') });
  });
});
