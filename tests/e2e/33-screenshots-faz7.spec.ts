import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import { IMPACT_FIELD, NOTE_FIELD } from '../fixtures/jira-mock/data.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { conversationId, exchange } from './helpers/chat.ts';
import { workspace } from './helpers/faz3.ts';
import { createEnvironment, startConversation, startTarget, stopTarget } from './helpers/faz4.ts';
import { openReport } from './helpers/faz6.ts';
import {
  addConnection,
  addInPage,
  jiraCard,
  KIND,
  linkedRun,
  mockOf,
  MOCK_EXPIRED_TOKEN,
  MOCK_PAT,
  MOCK_SCOPED_NOSCOPE_TOKEN,
  MOCK_SCOPED_TOKEN,
  MOCK_TOKEN,
  pickKind,
  readFromMention,
  readIssue,
  replySettled,
  sendMessage,
  typeInComposer,
} from './helpers/faz7.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * FAZ 7 screenshots: the Jira card of the Connections page (three credential kinds and their
 * states), an issue read in the conversation and a failed read, the Jira panel (criteria, the
 * path to the evidence, the change of a record), the report's Jira source, the local defect
 * draft with its preview, approval and an unclear write, and the environment card that warns
 * about an address from the record; wave 2: content policy, projects and extra fields of the
 * card, scope and risk, regression candidates, preconditions. Written to SCREENSHOT_DIR
 * (test-results/screenshots; docs/screenshots/phase-07 with `STUDIO_UPDATE_SCREENSHOTS=1
 * STUDIO_SCREENSHOT_PHASE=07`).
 * Every picture is of a real state of the app against the MOCK Jira; no real Jira is shown.
 */
const shot = (name: string, size = '1440x900') => path.join(SCREENSHOT_DIR, `${name}-${size}.png`);

test.use({ studioJira: true });
test.describe.configure({ timeout: 180_000 });

let target: TargetApp | undefined;
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});

async function settle(page: Page, wait = 300): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(wait);
}

async function showing(page: Page, part: Locator): Promise<void> {
  await expect(part.first()).toBeVisible();
  await part.first().evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await settle(page);
}

/**
 * Opens a select and takes an option. A list stays in the page while it closes (and hidden after
 * that): opened right after another one, the option was looked up in the list on its way out, and
 * the click waited for it for ever. So: no list before, no list after.
 */
async function choose(page: Page, select: Locator, name: RegExp): Promise<void> {
  const list = page.getByRole('listbox');
  await expect(list).toHaveCount(0);
  await select.click();
  await list.getByRole('option', { name }).click();
  await expect(list).toHaveCount(0);
}

const card = (page: Page, key: string): Locator =>
  page.locator(`[data-testid="jira-card"][data-key="${key}"]`);
const panel = (page: Page, key: string): Locator =>
  workspace(page).locator(`[data-testid="jira-panel"][data-issue-key="${key}"]:visible`);

async function readInChat(page: Page, key: string): Promise<void> {
  await typeInComposer(page, `${key} kaydını oku`);
  await readFromMention(page, key);
  await typeInComposer(page, '');
}

/** The Jira card: one connection per test server (one site root), so one picture per kind. */
async function connectionShots(page: Page, mockUrl: string, size?: string): Promise<void> {
  const jira = jiraCard(page);
  await jira.getByTestId('jira-add-open').click();
  await pickKind(page, KIND.scoped);
  await jira.getByTestId('jira-add-url').fill('https://sirket.atlassian.net');
  await jira.getByTestId('jira-add-label').fill('Şirket Jira (kapsamlı)');
  await jira.getByTestId('jira-add-email').fill('qa-bot@example.test');
  await showing(page, jira);
  await page.screenshot({ path: shot('jira-card-add-scoped', size) });
  await jira.getByTestId('jira-add-cancel').click();
  void mockUrl;
}

test.describe('1440x900', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('screenshot: Jira card, Cloud API token connected, and the add form of a scoped token', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/connections');
    await addInPage(page, {
      kind: 'cloud',
      baseUrl: mockOf(studio).url,
      label: 'Sahte Jira (Cloud)',
      token: MOCK_TOKEN,
    });
    await expect(jiraCard(page).locator('li[data-state="connected"]')).toBeVisible();
    await showing(page, jiraCard(page));
    await page.screenshot({ path: shot('jira-card-cloud-connected') });
    await connectionShots(page, mockOf(studio).url);
  });

  test('screenshot: Jira card, scoped token without the scopes and then connected through the gateway', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/connections');
    await addInPage(page, {
      kind: 'scoped',
      baseUrl: mockOf(studio).url,
      label: 'Sahte Jira (kapsamlı belirteç)',
      token: MOCK_SCOPED_NOSCOPE_TOKEN,
    });
    const row = jiraCard(page).locator('li[data-state]');
    await expect(row).toHaveAttribute('data-state', 'scope_missing');
    await showing(page, jiraCard(page));
    await page.screenshot({ path: shot('jira-card-scoped-scope-missing') });

    const id = (await row.getAttribute('data-testid'))!.replace('jira-connection-', '');
    await row.getByTestId(`jira-connection-${id}-credential-open`).click();
    await row.getByTestId(`jira-connection-${id}-credential-email`).fill('qa-bot@example.test');
    await row.getByTestId(`jira-connection-${id}-credential-token`).fill(MOCK_SCOPED_TOKEN);
    await row.getByTestId(`jira-connection-${id}-credential-submit`).click();
    await expect(row).toHaveAttribute('data-state', 'connected');
    await showing(page, jiraCard(page));
    await page.screenshot({ path: shot('jira-card-scoped-gateway-connected') });
  });

  test('screenshot: Jira card, Data Center PAT with an expired token and then connected', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/connections');
    await addInPage(page, {
      kind: 'data_center',
      baseUrl: mockOf(studio).url,
      label: 'Sahte Jira (Data Center)',
      token: MOCK_EXPIRED_TOKEN,
    });
    const row = jiraCard(page).locator('li[data-state]');
    await expect(row).toHaveAttribute('data-state', 'invalid_credentials');
    await showing(page, jiraCard(page));
    await page.screenshot({ path: shot('jira-card-dc-invalid-token') });
    const id = (await row.getAttribute('data-testid'))!.replace('jira-connection-', '');
    await row.getByTestId(`jira-connection-${id}-credential-open`).click();
    await row.getByTestId(`jira-connection-${id}-credential-token`).fill(MOCK_PAT);
    await row.getByTestId(`jira-connection-${id}-credential-submit`).click();
    await expect(row).toHaveAttribute('data-state', 'connected');
    await showing(page, jiraCard(page));
    await page.screenshot({ path: shot('jira-card-dc-connected') });
  });

  test('screenshot: an issue read in the conversation, failed reads, the Jira panel with criteria and the change of a record', async ({
    page,
    studio,
  }) => {
    const mock = mockOf(studio);
    await addConnection(studio);
    await gotoConnected(page, '/');
    await exchange(page, 'Jira kaydına bakacağım', 1);
    await conversationId(page);

    await typeInComposer(page, 'DEMO-1 kaydını staging ortamında test et');
    await expect(page.getByTestId('jira-mention')).toHaveAttribute('data-status', 'resolved');
    await settle(page);
    await page.screenshot({ path: shot('jira-chat-mention') });
    await readFromMention(page, 'DEMO-1');
    await typeInComposer(page, '');
    await expect(card(page, 'DEMO-1')).toHaveCount(1);
    await settle(page);
    await page.screenshot({ path: shot('jira-chat-read-card') });

    await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
    await expect(panel(page, 'DEMO-1')).toHaveCount(1);
    await settle(page);
    await page.screenshot({ path: shot('jira-panel-criteria') });

    // Failed reads, each with its own words.
    for (const key of ['DENIED-1', 'EXPIRED-1', 'LIMIT-1']) {
      await readInChat(page, key);
      await expect(page.locator(`[data-testid="jira-attempt"][data-key="${key}"]`)).toHaveAttribute(
        'data-status',
        'failed',
        { timeout: 30_000 },
      );
    }
    await settle(page);
    await page.screenshot({ path: shot('jira-chat-read-errors') });

    // DEMO-5 changes after it was read.
    await readInChat(page, 'DEMO-5');
    await card(page, 'DEMO-5').getByTestId('jira-card-open').click();
    const shown = panel(page, 'DEMO-5');
    await expect(shown).toHaveCount(1);
    mock.update('DEMO-5');
    await shown.getByTestId('jira-reread').click();
    await shown.getByTestId('jira-show-diff').first().click();
    await showing(page, shown.getByTestId('jira-diff'));
    await page.screenshot({ path: shot('jira-panel-diff') });
  });

  test('screenshot: the path from a criterion to the evidence, the report with its Jira source, and the defect draft with preview, approval and an unclear write', async ({
    page,
    studio,
  }) => {
    const mock = mockOf(studio);
    await createEnvironment(studio.url);
    await addConnection(studio, 'cloud', { writes: true });
    const { run, conversationId: id, link } = await linkedRun(studio);

    await gotoConnected(page, `/c/${id}`);
    await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
    const traced = link.traceability.find((item) => item.caseIds.length > 0)!;
    await showing(page, panel(page, 'DEMO-1').getByTestId(`jira-trace-${traced.criterionId}`));
    await page.screenshot({ path: shot('jira-panel-trace') });

    await openReport(page, run.id);
    await settle(page);
    await page.screenshot({ path: shot('report-jira-source') });
    await showing(page, page.getByTestId('report-jira-criteria'));
    await page.screenshot({ path: shot('report-jira-criteria') });

    const defect = page.getByTestId('report-failure-defect').first();
    await defect.getByTestId('defect-create').click();
    const draft = page.getByTestId('defect-draft');
    await expect(draft).toHaveAttribute('data-status', 'draft');
    await showing(page, draft);
    await page.screenshot({ path: shot('defect-draft-local') });

    await draft.getByTestId('defect-write-open').click();
    await page.getByTestId('defect-preview-button').click();
    await expect(page.getByTestId('defect-preview')).toHaveAttribute('data-current', 'true');
    await showing(page, page.getByTestId('defect-write'));
    await page.screenshot({ path: shot('defect-write-preview') });

    await page.getByTestId('defect-approve').click();
    await expect(page.getByTestId('defect-approval').first()).toHaveAttribute(
      'data-status',
      'approved',
    );
    await showing(page, page.getByTestId('defect-approve-row'));
    await page.screenshot({ path: shot('defect-write-approved') });

    mock.setWriteMode('fail_500_no_write');
    await page.getByTestId('defect-execute').click();
    await expect(page.getByTestId('defect-approval').first()).toHaveAttribute(
      'data-status',
      'ambiguous',
      { timeout: 60_000 },
    );
    await showing(page, page.getByTestId('defect-write'));
    await page.screenshot({ path: shot('defect-write-ambiguous') });
    // Nothing was written by taking these pictures.
    expect(mock.writes).toEqual([]);
  });

  test('screenshot: the environment approval card warns that the address may come from the Jira record', async ({
    page,
    studio,
  }) => {
    await addConnection(studio);
    const id = await startConversation(studio.url, 'DEMO-3 kaydını test edelim');
    await replySettled(studio.url, id);
    await readIssue(studio.url, 'DEMO-3', { conversationId: id });
    await sendMessage(studio.url, id, '[[run-unknown-env:https://evil.example.test]]');
    await gotoConnected(page, `/c/${id}`);
    await showing(page, page.getByTestId('environment-request'));
    await expect(page.getByTestId('environment-jira-note').first()).toBeVisible();
    await page
      .getByTestId('environment-request')
      .first()
      .evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await settle(page);
    await page.screenshot({ path: shot('environment-jira-warning') });
  });

  test('screenshot (wave 2): content policy, projects and extra fields of the Jira card; scope and risk in the panel', async ({
    page,
    studio,
  }) => {
    const mock = mockOf(studio);
    mock.setProjects(
      Array.from({ length: 60 }, (_, index) => ({
        id: String(20000 + index),
        key: `PRJ${String(index).padStart(2, '0')}`,
        name: `Proje ${index + 1}`,
      })),
    );
    const { id } = await addConnection(studio, 'cloud', { accountLabel: 'Sahte Jira (Cloud)' });
    await gotoConnected(page, '/connections');
    const part = (name: string) => page.getByTestId(`jira-connection-${id}-${name}`);

    await part('policy-local_only').click();
    await expect(part('policy')).toHaveAttribute('data-policy', 'local_only');
    await showing(page, part('policy'));
    await page.screenshot({ path: shot('jira-card-content-policy') });

    await part('projects-load').click();
    await expect(part('projects-truncated')).toBeVisible();
    await showing(page, part('projects'));
    await page.screenshot({ path: shot('jira-card-projects') });

    await part('extra-load').click();
    for (const field of [NOTE_FIELD, IMPACT_FIELD]) {
      await choose(page, part('extra-select'), new RegExp(field));
      await part('extra-add').click();
      await expect(part('extra-item').filter({ hasText: field })).toHaveCount(1);
    }
    // A criteria field that is not text: the warning before it is added.
    await choose(page, part('fields-select'), /Sprint/);
    await expect(part('fields-type-warning')).toBeVisible();
    await showing(page, part('fields'));
    await page.screenshot({ path: shot('jira-card-extra-fields') });

    // The panel of DEMO-6: project, resolution, epic, extra fields, then scope and risk.
    await page.goto('/');
    await exchange(page, 'Jira kaydına bakacağım', 1);
    await conversationId(page);
    await readInChat(page, 'DEMO-6');
    await card(page, 'DEMO-6').getByTestId('jira-card-open').click();
    const shown = panel(page, 'DEMO-6');
    await expect(shown.getByTestId('jira-local-only')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('jira-panel-fields-policy') });
    await showing(page, shown.getByTestId('jira-custom-fields'));
    await page.screenshot({ path: shot('jira-panel-extra-fields') });
    await expect(shown.getByTestId('jira-risk-level')).toBeVisible();
    await showing(page, shown.getByTestId('jira-scope'));
    await page.screenshot({ path: shot('jira-panel-scope-risk') });
  });

  test('screenshot (wave 2): regression candidates in the card and the panel with the rerun plan, and the preconditions of a defect draft', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    await addConnection(studio, 'cloud', { writes: true });
    const first = await linkedRun(studio);
    await linkedRun(studio, { key: 'DEMO-2', name: 'run-login', trace: false });
    const { conversationId: id } = await linkedRun(studio, { name: 'run-login' });

    await gotoConnected(page, `/c/${id}`);
    const inCard = card(page, 'DEMO-1').getByTestId('regression-candidates');
    await expect(inCard.getByTestId('regression-candidate')).toHaveCount(3);
    await showing(page, inCard);
    await page.screenshot({ path: shot('jira-chat-regression') });
    await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
    const inPanel = panel(page, 'DEMO-1').getByTestId('regression-candidates');
    await expect(inPanel.getByTestId('regression-candidate')).toHaveCount(3);
    await showing(page, inPanel);
    await page.screenshot({ path: shot('jira-panel-regression') });
    await inPanel
      .locator(`[data-testid="regression-candidate"][data-run-id="${first.run.id}"]`)
      .getByTestId('rerun-open')
      .click();
    const dialog = page.getByTestId('rerun-dialog');
    await expect(dialog).toHaveAttribute('data-run-id', first.run.id);
    await expect(dialog.getByTestId('rerun-plan')).toBeVisible();
    await settle(page, 500);
    await page.screenshot({ path: shot('jira-regression-rerun-plan') });
    await dialog.getByTestId('rerun-cancel').click();

    // Preconditions: the editor (with its warning), then the preview that carries them.
    await openReport(page, first.run.id);
    await page.getByTestId('report-failure-defect').first().getByTestId('defect-create').click();
    const draft = page.getByTestId('defect-draft');
    await expect(draft).toHaveAttribute('data-status', 'draft');
    await draft.getByTestId('defect-edit').click();
    await page
      .getByTestId('defect-edit-preconditions')
      .fill('Kullanıcı girişsiz.\nİlan sayfası herkese açık; en az bir ilan yayında.');
    await showing(page, page.getByTestId('defect-editor'));
    await page.screenshot({ path: shot('defect-preconditions-edit') });
    await page.getByTestId('defect-edit-save').click();
    await expect(draft.getByTestId('defect-preconditions')).toContainText('Kullanıcı girişsiz.');
    await draft.getByTestId('defect-write-open').click();
    await page.getByTestId('defect-preview-button').click();
    await expect(page.getByTestId('defect-preview')).toHaveAttribute('data-current', 'true');
    await expect(page.getByTestId('defect-preview-text')).toContainText('Ön koşullar');
    await showing(page, page.getByTestId('defect-preview'));
    await page.screenshot({ path: shot('defect-preconditions-preview') });
    expect(mockOf(studio).writes).toEqual([]);
  });
});

test.describe('390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('screenshot: Jira card, the read card, the report source and the defect draft on a phone', async ({
    page,
    studio,
  }) => {
    const size = '390x844';
    await createEnvironment(studio.url);
    await addConnection(studio, 'cloud', { writes: true, accountLabel: 'Sahte Jira (Cloud)' });
    const { run, conversationId: id } = await linkedRun(studio);

    await gotoConnected(page, '/connections');
    await showing(page, jiraCard(page));
    await page.screenshot({ path: shot('jira-card-cloud-connected', size) });

    await page.goto(`/c/${id}`);
    await showing(page, card(page, 'DEMO-1'));
    await page.screenshot({ path: shot('jira-chat-read-card', size) });

    await openReport(page, run.id);
    await showing(page, page.getByTestId('report-jira'));
    await page.screenshot({ path: shot('report-jira-source', size) });

    const defect = page.getByTestId('report-failure-defect').first();
    await defect.getByTestId('defect-create').click();
    const draft = page.getByTestId('defect-draft');
    await draft.getByTestId('defect-write-open').click();
    await page.getByTestId('defect-preview-button').click();
    await expect(page.getByTestId('defect-preview')).toHaveAttribute('data-current', 'true');
    await showing(page, page.getByTestId('defect-write'));
    await page.screenshot({ path: shot('defect-write-preview', size) });
  });
});
