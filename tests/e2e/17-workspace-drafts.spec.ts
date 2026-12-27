import type { Page } from '@playwright/test';
import { WorkspaceDraft } from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { conversationId, exchange } from './helpers/chat.ts';
import {
  activePanel,
  draftEditor,
  expectNoSidewaysScroll,
  expectPanels,
  expectSameDocument,
  markDocument,
  openSkill,
  serverSkill,
  serverSkills,
  serverWorkspace,
  settleMessageActions,
  skillFile,
  skillTab,
  statusOf,
  workspace,
} from './helpers/faz3.ts';
import { DRAFT_SKILL, DRAFT_SKILL_V2, DRAFT_SKILL_V2_RULE } from './helpers/fixture-library.ts';
import { expect, getJson, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';
import { SINGLE_PORT } from './helpers/ports.ts';
import { startBackend } from './helpers/server.ts';

/**
 * FAZ 3 — drafts in the workspace: what an agent writes in a conversation appears live in a
 * panel next to it, is updated in place by a follow-up, is validated by the server and becomes
 * a real file only when it is saved. Scripted model (helpers/test-server.ts); test names start
 * with the acceptance number of faz3.md §14 (`F3-n`).
 */

const SKILL = 'login-checks';

const draftButton = (page: Page, name: string) =>
  draftEditor(page).getByTestId('draft-actions').getByRole('button', { name, exact: true });

async function serverDraft(baseUrl: string, id: string): Promise<WorkspaceDraft> {
  const { status, body } = await getJson(`${baseUrl}/api/workspace-drafts/${id}`);
  expect(status).toBe(200);
  return WorkspaceDraft.parse(body);
}

/** The id of the draft the newest draft card of the conversation points at. */
async function draftId(page: Page): Promise<string> {
  const id = await page.getByTestId('draft-ref').last().getAttribute('data-draft-id');
  expect(id).toBeTruthy();
  return id!;
}

test('F3-3 chat → skill: the draft opens live next to the conversation, a follow-up updates the same draft, the server validates it, and saving writes the real SKILL.md', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  // A new conversation has no workspace content: nothing is open before the agent writes.
  await expect(page.getByTestId('draft-editor')).toHaveCount(0);

  await exchange(page, 'Giriş ekranı için bir skill yaz [[skill-draft]]', 1);
  const conversation = await conversationId(page);
  // The panel opened by itself, on the draft, without a click.
  await expectPanels(page, 1);
  const editor = draftEditor(page);
  await expect(editor).toHaveAttribute('data-iteration', '1');
  await expect(editor).toHaveAttribute('data-valid', 'true');
  await expect(editor).toHaveAttribute('data-draft-status', 'draft');
  await expect(editor.getByRole('heading', { name: 'Login Checks' }).first()).toBeVisible();
  await expect(editor.getByTestId('draft-base')).toHaveText('Yeni skill olarak kaydedilir');
  await expect(workspace(page).getByRole('tab', { name: 'Login Checks' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  // The draft is the server's, and it is not a file yet.
  const id = await draftId(page);
  const first = await serverDraft(studio.url, id);
  expect(first).toMatchObject({ kind: 'skill', name: SKILL, iteration: 1, status: 'draft' });
  expect(first.content).toBe(DRAFT_SKILL);
  expect(first.messageId).not.toBeNull();
  expect(await statusOf(`${studio.url}/api/skills/${SKILL}`)).toBe(404);
  // It is drawn as a skill (the same views as a saved one), from the draft's text.
  await expect(editor.getByTestId('skill-draft-workspace')).toBeVisible();
  await editor.getByRole('tab', { name: 'Kurallar' }).click();
  await expect(editor).toContainText('Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.');
  await expect(editor).not.toContainText(DRAFT_SKILL_V2_RULE);

  // A follow-up: the SAME draft and the SAME panel are updated, live.
  await exchange(page, 'Kilitlenen hesap kuralını da ekle [[skill-draft-v2]]', 2);
  await expectPanels(page, 1);
  await expect(editor).toHaveAttribute('data-iteration', '2');
  await expect(editor.getByTestId('draft-live')).toContainText('Taslak güncellendi: 2. sürüm');
  await expect(editor.getByTestId('draft-change-summary')).toContainText('1 satır eklendi');
  await expect(editor).toContainText(DRAFT_SKILL_V2_RULE);
  expect(await draftId(page)).toBe(id);
  const second = await serverDraft(studio.url, id);
  expect(second).toMatchObject({ iteration: 2, status: 'draft', valid: true });
  expect(second.content).toBe(DRAFT_SKILL_V2);
  expect(second.previousContent).toBe(DRAFT_SKILL);
  expect((await serverWorkspace(studio.url, conversation)).drafts).toHaveLength(1);
  // The earlier card says it is no longer the newest; both point at the one draft.
  const cards = page.getByTestId('draft-ref');
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText('Bu yanıttan sonra güncellendi; şimdi 2. sürüm.');

  // Validate: the verdict is the server's answer to writing the draft (PUT), not a guess.
  const validated = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/workspace-drafts/${id}`) &&
      response.request().method() === 'PUT',
  );
  const validateCalls: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/(skills|agents)\/validate$/.test(request.url())) validateCalls.push(request.url());
  });
  await draftButton(page, 'Doğrula').click();
  const verdict = WorkspaceDraft.parse(await (await validated).json());
  expect(verdict.valid).toBe(true);
  await expect(editor.getByTestId('draft-checked')).toContainText('yeniden doğruladı');
  await expect(editor.getByTestId('draft-validity')).toHaveText('Geçerli');
  expect(validateCalls).toEqual([]);
  // Still nothing in the library: validating is not saving.
  expect(await statusOf(`${studio.url}/api/skills/${SKILL}`)).toBe(404);

  // Save: now it is a real file with the draft's text.
  await draftButton(page, 'Kaydet').click();
  await expect(editor).toHaveAttribute('data-draft-status', 'saved');
  await expect(editor.getByTestId('draft-saved')).toContainText(
    `Kaydedildi: ${SKILL}, revizyon 1.`,
  );
  await expect(editor.getByTestId('draft-actions')).toHaveCount(0);
  const saved = await serverSkill(studio.url, SKILL);
  expect(saved.skill).toMatchObject({ source: 'user', revision: 1, valid: true });
  expect(await skillFile(studio, SKILL)).toBe(DRAFT_SKILL_V2);
  await expect(cards.last()).toHaveAttribute('data-status', 'saved');

  // From the panel to the library without loading the page again.
  await markDocument(page);
  await editor.getByTestId('draft-saved').getByRole('link').click();
  await openSkill(page, SKILL);
  await expectSameDocument(page);
  await skillTab(page, 'rules').click();
  await expect(page.getByTestId('skill-workspace')).toContainText(DRAFT_SKILL_V2_RULE);
  expect(issues.all()).toEqual([]);
});

test('F3-3b the panel opens once per draft: an update does not open it twice, and a panel the user closed stays closed', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Skill yaz [[skill-draft]]', 1);
  await expectPanels(page, 1);

  // Closed by the user: the next update of the same draft does not force it open again.
  await workspace(page).getByRole('button', { name: 'Login Checks panelini kapat' }).click();
  await expectPanels(page, 0);
  await exchange(page, 'Güncelle [[skill-draft-v2]]', 2);
  await expect(page.getByTestId('draft-ref').last()).toContainText('2. sürüm');
  await expectPanels(page, 0);
  await expect(page.getByTestId('draft-editor')).toHaveCount(0);

  // The card opens it when the user asks; asking twice still gives one panel.
  await page.getByTestId('draft-ref').last().getByTestId('draft-ref-open').click();
  await expectPanels(page, 1);
  await expect(draftEditor(page)).toHaveAttribute('data-iteration', '2');
  await page.getByTestId('draft-ref').first().getByTestId('draft-ref-open').click();
  await expectPanels(page, 1);

  // Another kind of draft gets its own panel next to it, once. The user chose the panel on
  // screen (FAZ 5: following is now "elle"), so the plan's tab opens BEHIND it and "Yeni"
  // offers it; nothing moves under the user's hands.
  await exchange(page, 'Plan çıkar [[plan]]', 3);
  await expectPanels(page, 2);
  await expect(workspace(page).getByTestId('follow-bar')).toHaveAttribute('data-mode', 'manual');
  await expect(draftEditor(page)).toHaveAttribute('data-iteration', '2');
  await expect(workspace(page).getByTestId('follow-pill')).toContainText('Test planı');
  await workspace(page).getByTestId('follow-show').click();
  await expectPanels(page, 2);
  await expect(activePanel(page).getByTestId('test-plan')).toBeVisible();
  // A reload does not multiply or reopen anything: the layout is what it was.
  await page.reload();
  await waitConnected(page);
  await expectPanels(page, 2);
});

test('F3-14 an invalid draft is shown with its errors, cannot be saved, and does not touch the valid file that is already saved', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Skill yaz ve kaydet [[skill-draft]] [[skill-save]]', 1);
  const file = await skillFile(studio, SKILL);
  expect(file).toBe(DRAFT_SKILL);
  const saved = await serverSkill(studio.url, SKILL);
  expect(saved.skill).toMatchObject({ revision: 1, valid: true });

  // The agent now writes a broken draft of the same skill (no description).
  const reply = await exchange(page, 'Yeniden yaz [[skill-draft-invalid]]', 2);
  await expect(reply.getByTestId('tool-activity')).toHaveAttribute('data-status', 'failed');
  const card = reply.getByTestId('draft-ref');
  await expect(card).toContainText('1 hata');
  await card.getByTestId('draft-ref-open').click();
  const editor = draftEditor(page);
  await expect(editor).toHaveAttribute('data-valid', 'false');
  await expect(editor.getByTestId('draft-validity')).toContainText('Geçersiz');
  await expect(editor.getByTestId('draft-issues')).toContainText('description');
  await expect(editor.getByTestId('draft-invalid-note')).toBeVisible();
  // Saving is closed, in the page and on the server.
  await expect(draftButton(page, 'Kaydet')).toBeDisabled();
  await expect(draftButton(page, 'Farklı adla kaydet')).toBeDisabled();
  await expect(editor).toContainText('Hatalar giderilene kadar kaydetme kapalı.');
  const id = await draftId(page);
  const refused = await fetch(`${studio.url}/api/workspace-drafts/${id}/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(refused.status).toBe(400);
  // "Validate" says the same; it does not make the draft valid.
  await draftButton(page, 'Doğrula').click();
  await expect(editor.getByTestId('draft-checked')).toContainText('yeniden doğruladı');
  await expect(editor).toHaveAttribute('data-valid', 'false');

  // The saved skill is byte for byte what it was, still valid, still revision 1.
  expect(await skillFile(studio, SKILL)).toBe(file);
  const after = await serverSkill(studio.url, SKILL);
  expect(after.skill).toMatchObject({ revision: 1, valid: true });
  expect(after.markdown).toBe(saved.markdown);
  await page.goto(`/skills/${SKILL}`);
  await waitConnected(page);
  await openSkill(page, SKILL);
  await expect(page.getByTestId('skill-workspace')).toContainText(
    'Giriş ekranının doğrulama ve hata davranışını sınar.',
  );
});

test('F3-16 saving a draft under a name that is taken is refused in words; another name saves it, and giving it up leaves the library alone', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Ajan tasarla [[agent-draft]]', 1);
  const editor = draftEditor(page);
  await expect(editor).toHaveAttribute('data-draft-status', 'draft');
  await expect(editor.getByTestId('draft-base')).toHaveText('Yeni ajan olarak kaydedilir');

  // "Save as" with the id of a built-in agent: refused, nothing written.
  await draftButton(page, 'Farklı adla kaydet').click();
  const name = editor.getByLabel('Yeni ad');
  await name.fill('Geçersiz Ad');
  await expect(editor).toContainText('Ad yalnız küçük harf, rakam ve tire içerebilir.');
  await name.fill('ui-test-expert');
  await name.press('Enter');
  const error = editor.getByTestId('draft-error');
  await expect(error).toHaveAttribute('data-conflict', /name_conflict|builtin_read_only/);
  await expect(editor).toHaveAttribute('data-draft-status', 'draft');
  expect(await statusOf(`${studio.url}/api/agents/login-expert`)).toBe(404);

  await name.fill('giris-uzmani');
  await name.press('Enter');
  await expect(editor).toHaveAttribute('data-draft-status', 'saved');
  await expect(editor.getByTestId('draft-saved')).toContainText('Kaydedildi: giris-uzmani');
  expect(await statusOf(`${studio.url}/api/agents/giris-uzmani`)).toBe(200);
  expect(await statusOf(`${studio.url}/api/agents/login-expert`)).toBe(404);

  // A second draft is given up: asked first, then gone, and no skill was created.
  const before = (await serverSkills(studio.url)).items.map((skill) => skill.name);
  await exchange(page, 'Skill yaz [[skill-draft]]', 2);
  await expect(draftEditor(page)).toHaveAttribute('data-draft-status', 'draft');
  await draftButton(page, 'Vazgeç').click();
  await draftEditor(page).getByRole('button', { name: 'Taslağı koru' }).click();
  await expect(draftEditor(page)).toHaveAttribute('data-draft-status', 'draft');
  await draftButton(page, 'Vazgeç').click();
  await draftEditor(page).getByRole('button', { name: 'Evet, vazgeç' }).click();
  await expect(draftEditor(page).getByTestId('draft-discarded')).toContainText(
    'Bu taslaktan vazgeçildi. Kayıtlı tanım değişmedi.',
  );
  await expect(page.getByTestId('draft-ref').last()).toHaveAttribute('data-status', 'discarded');
  expect((await serverSkills(studio.url)).items.map((skill) => skill.name)).toEqual(before);
});

test('F3-17 drafts and the open panels survive a page reload and a server restart; the draft can still be saved afterwards', async ({
  page,
  studio,
  studioEnv,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Skill yaz [[skill-draft]]', 1);
  await exchange(page, 'Plan çıkar [[plan]]', 2);
  const conversation = await conversationId(page);
  await expectPanels(page, 2);
  const stored = (await serverWorkspace(studio.url, conversation)).drafts;
  expect(stored.map((draft) => draft.kind).sort()).toEqual(['plan', 'skill']);

  await page.reload();
  await waitConnected(page);
  await expectPanels(page, 2);
  await expect(page.getByTestId('draft-ref')).toHaveCount(2);
  await expect(activePanel(page).getByTestId('test-plan')).toBeVisible();

  await studio.stop();
  const again = await startBackend({ port: SINGLE_PORT, dataDir: studio.dataDir, env: studioEnv });
  try {
    await page.goto(`/c/${conversation}`);
    await waitConnected(page);
    await expectPanels(page, 2);
    await expect(page.getByTestId('draft-ref')).toHaveCount(2);
    expect(
      (await serverWorkspace(again.url, conversation)).drafts.map((draft) => draft.id).sort(),
    ).toEqual(stored.map((draft) => draft.id).sort());
    // The skill draft is still a draft with its text, and saving it works after the restart.
    await workspace(page).getByRole('tab', { name: 'Login Checks' }).click();
    const editor = draftEditor(page);
    await expect(editor).toHaveAttribute('data-draft-status', 'draft');
    await expect(editor).toHaveAttribute('data-iteration', '1');
    await draftButton(page, 'Kaydet').click();
    await expect(editor).toHaveAttribute('data-draft-status', 'saved');
    expect(await skillFile(studio, SKILL)).toBe(DRAFT_SKILL);
  } finally {
    await again.stop();
  }
});

test('F3-20 a11y (axe): the conversation with a live skill draft, an agent draft, a plan and an invalid draft in the workspace', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Skill yaz [[skill-draft]]', 1);
  await expect(draftEditor(page)).toBeVisible();
  expect(blocking(await scan(page, 'workspace-skill-draft'))).toEqual([]);
  await exchange(page, 'Güncelle [[skill-draft-v2]]', 2);
  await draftEditor(page).getByRole('tab', { name: 'Fark' }).click();
  expect(blocking(await scan(page, 'workspace-skill-draft-diff'))).toEqual([]);

  await exchange(page, 'Ajan tasarla [[agent-draft]]', 3);
  await expect(draftEditor(page).getByTestId('definition-fields')).toBeVisible();
  expect(blocking(await scan(page, 'workspace-agent-draft'))).toEqual([]);
  await draftButton(page, 'Farklı adla kaydet').click();
  await draftEditor(page).getByRole('tab', { name: 'Kaynak' }).click();
  expect(blocking(await scan(page, 'workspace-agent-draft-source'))).toEqual([]);

  await exchange(page, 'Plan çıkar [[plan]]', 4);
  await expect(activePanel(page).getByTestId('test-plan')).toBeVisible();
  expect(blocking(await scan(page, 'workspace-plan'))).toEqual([]);

  const reply = await exchange(page, 'Boz [[skill-draft-invalid]]', 5);
  await reply.getByTestId('draft-ref-open').click();
  await expect(draftEditor(page)).toHaveAttribute('data-valid', 'false');
  await settleMessageActions(page);
  expect(blocking(await scan(page, 'workspace-invalid-draft'))).toEqual([]);

  // The panel tabs are reachable and movable from the keyboard.
  const tabs = page.getByTestId('workspace-tabstrip').getByRole('tab');
  await tabs.first().focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toBeFocused();
});

test.describe('mobile 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('F3-20 390x844: a draft does not cover the conversation by itself; "open in workspace" shows it as a layer, and it can be saved there', async ({
    page,
    studio,
    issues,
  }) => {
    await gotoConnected(page, '/');
    const reply = await exchange(page, 'Skill yaz [[skill-draft]]', 1);
    // On a phone the workspace is a layer over the conversation: an agent writing a draft
    // must not throw it over what the user is reading.
    await expect(page.getByTestId('workspace-layer')).toHaveCount(0);
    await expect(reply.getByTestId('draft-ref')).toBeVisible();
    await expectNoSidewaysScroll(page);

    await reply.getByTestId('draft-ref-open').click();
    const layer = page.getByTestId('workspace-layer');
    await expect(layer).toBeVisible();
    const editor = layer.getByTestId('draft-editor');
    await expect(editor).toHaveAttribute('data-iteration', '1');
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'workspace-layer-mobile'))).toEqual([]);

    await editor
      .getByTestId('draft-actions')
      .getByRole('button', { name: 'Kaydet', exact: true })
      .click();
    await expect(editor).toHaveAttribute('data-draft-status', 'saved');
    expect(await skillFile(studio, SKILL)).toBe(DRAFT_SKILL);
    // Closing the layer gives the conversation back.
    await page.keyboard.press('Escape');
    await expect(layer).toHaveCount(0);
    await expect(reply.getByTestId('draft-ref')).toHaveAttribute('data-status', 'saved');
    expect(issues.all()).toEqual([]);
  });
});
