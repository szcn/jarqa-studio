import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import {
  ComposedSkill,
  DraftProposal,
  WorkspaceDraft,
} from '../../packages/contracts/src/index.ts';
import { conversationId, exchange } from './helpers/chat.ts';
import { COMPOSED_RULES } from './helpers/faz8-fixtures.ts';
import {
  DRAFT_AGENT,
  DRAFT_SKILL,
  DRAFT_SKILL_V3_DESCRIPTION,
  DRAFT_SKILL_V3_RULE,
} from './helpers/fixture-library.ts';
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
 * FAZ 8 (paket C, real composition service and draft service): a task-specific skill composed
 * by the scripted composer (`skill.compose`, helpers/test-server.ts, STUDIO_E2E_FAZ8=1) shown
 * with where every rule came from, its conflicts decided by the user (a mandatory rule is
 * protected by the server), and collaborative authoring: a hand edit refused with 409
 * `stale_iteration` becomes a merge offer, an agent's write over the user's edit becomes a
 * proposal decided hunk by hunk. Screenshots: `STUDIO_UPDATE_SCREENSHOTS=1
 * STUDIO_SCREENSHOT_PHASE=08`.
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

/** Refusals this spec provokes on purpose, and reads an event drops on its way. */
const EXPECTED = [
  /^response: POST \/api\/compositions\/[^/]+\/conflicts\/C2\/resolve -> 409$/,
  /^response: PUT \/api\/workspace-drafts\/[^/]+ -> 409$/,
  /^requestfailed: GET \/api\/.* net::ERR_ABORTED$/,
];
const unexpected = (issues: PageIssues) => unexpectedIssues(issues, EXPECTED);

async function serverComposition(baseUrl: string, id: string): Promise<ComposedSkill> {
  const { status, body } = await getJson(`${baseUrl}/api/compositions/${id}`);
  expect(status).toBe(200);
  return ComposedSkill.parse(body);
}

async function serverDraft(baseUrl: string, id: string): Promise<WorkspaceDraft> {
  const { status, body } = await getJson(`${baseUrl}/api/workspace-drafts/${id}`);
  expect(status).toBe(200);
  return WorkspaceDraft.parse(body);
}

async function putDraft(baseUrl: string, id: string, content: string, baseIteration: number) {
  const response = await fetch(`${baseUrl}/api/workspace-drafts/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, baseIteration }),
  });
  const body = (await response.json()) as unknown;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return WorkspaceDraft.parse(body);
}

const editor = (page: Page) => page.getByTestId('draft-editor');
const rule = (scope: Locator, id: string) =>
  scope.locator(`[data-testid="composed-rule"][data-rule-id="${id}"]`);
const conflict = (scope: Locator, id: string) =>
  scope.locator(`[data-testid="composition-conflict"][data-conflict-id="${id}"]`);

async function draftIdOf(page: Page): Promise<string> {
  const id = await page.getByTestId('draft-ref').last().getAttribute('data-draft-id');
  expect(id).toBeTruthy();
  return id!;
}

test('composition: rules with their sources, a not-applicable rule, conflicts decided by the user, the mandatory rule protected', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş formu için bileşik bir skill hazırlayacağız', 1);
  await conversationId(page);

  // Started from the composer (#374): `POST /api/compositions` (202) with the typed task; the
  // composition's panel opens at once and fills as the server's stages go.
  const started = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/compositions' &&
      response.request().method() === 'POST',
  );
  await page
    .getByTestId('composer-input')
    .fill("Giriş formunun doğrulaması için form-validation skill'ine dayanan bir skill bileştir.");
  await page.getByTestId('composer-more').click();
  await page.getByRole('menuitem', { name: 'Bu görev için skill bileştir' }).click();
  const response = await started;
  expect(response.status()).toBe(202);
  const compositionId = ComposedSkill.parse(await response.json()).id;

  // Its SKILL.md is an ordinary skill draft of the conversation, shown with the composition in
  // the one panel the user opened (no second tab for the same draft).
  const composition = page.locator('[role="tabpanel"]:not([inert]) [data-testid="composition"]');
  await expect(composition).toHaveAttribute('data-composition-id', compositionId, {
    timeout: 20_000,
  });
  await expect(composition).toHaveAttribute('data-status', 'needs_resolution');
  await expect(page.getByTestId('composition')).toHaveCount(1);
  const record = await serverComposition(studio.url, compositionId);
  expect(record.status).toBe('needs_resolution');
  expect(record.draftId).not.toBeNull();

  // Every rule with where it came from; the mandatory step of the base skill is kept.
  await expect(composition.getByTestId('composed-rule')).toHaveCount(6);
  await expect(rule(composition, 'R1')).toHaveAttribute('data-mandatory', 'true');
  await expect(rule(composition, 'R1')).toContainText(COMPOSED_RULES.inventory);
  await expect(rule(composition, 'R1').locator('[data-source-kind="skill"]')).toContainText(
    'form-validation',
  );
  await expect(rule(composition, 'R3').locator('[data-source-kind="user"]')).toHaveCount(1);
  await expect(rule(composition, 'R4').locator('[data-source-kind="agent"]')).toHaveCount(1);
  await expect(rule(composition, 'R6')).toHaveAttribute('data-applicability', 'not_applicable');
  await expect(composition.getByTestId('composition-not-applicable')).toContainText(
    COMPOSED_RULES.mobile,
  );
  await expect(composition.getByTestId('composition-mandatory-rules')).toContainText(
    COMPOSED_RULES.inventory,
  );
  await expect(
    composition.getByTestId('composition-conflicts').getByTestId('composition-conflict'),
  ).toHaveCount(2);
  await picture(page, 'composition', composition);

  // The mandatory rule cannot go: "drop all" is not offered, and keeping only the other rule
  // is refused by the server (409 mandatory_rule_protected), said in words.
  const scope = conflict(composition, 'C2');
  await expect(scope.getByRole('button', { name: 'Hepsini çıkar' })).toBeDisabled();
  await scope.getByRole('button', { name: 'Yalnız R5 kalsın' }).click();
  await expect(scope.getByTestId('conflict-error')).toHaveText(
    'Zorunlu kural çıkarılamaz ve gevşetilemez.',
  );
  expect((await serverComposition(studio.url, compositionId)).rules.map((r) => r.id)).toContain(
    'R1',
  );

  // The user decides both conflicts; the composition is then ready.
  await scope.getByRole('button', { name: 'Yalnız R1 kalsın' }).click();
  await expect(conflict(composition, 'C2')).toHaveAttribute('data-resolution', 'resolved');
  await conflict(composition, 'C1').getByRole('button', { name: 'Yalnız R3 kalsın' }).click();
  await expect(conflict(composition, 'C1')).toHaveAttribute('data-resolution', 'resolved');
  await expect(composition).toHaveAttribute('data-status', 'ready');
  const ready = await serverComposition(studio.url, compositionId);
  expect(ready.status).toBe('ready');
  expect(ready.rules.map((r) => r.id).sort()).toEqual(['R1', 'R2', 'R3', 'R6']);
  expect(ready.quality?.mandatory).toMatchObject({ preserved: 1, total: 1, missing: [] });
  const draft = await serverDraft(studio.url, ready.draftId!);
  expect(draft.content).not.toContain(COMPOSED_RULES.min12);
  expect(draft.content).not.toContain(COMPOSED_RULES.narrow);
  expect(draft.content).toContain(COMPOSED_RULES.inventory);
  // Nothing was written to the library: saving is the draft's own, approved step.
  expect((await getJson(`${studio.url}/api/skills/${ready.targetName}`)).status).toBe(404);

  // "Make these checks the standard of our skills" (#374): one separate draft per skill (202);
  // the library skill itself is untouched.
  const standard = composition.getByTestId('standard-proposals');
  await standard
    .locator('[data-testid="standard-proposal-skill"][data-skill="api-contract"]')
    .check();
  const proposed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/skills/standard-proposals' &&
      response.request().method() === 'POST',
  );
  await standard.getByTestId('standard-proposal-submit').click();
  expect((await proposed).status()).toBe(202);
  const opened = standard.locator(
    '[data-testid="standard-proposal-results"] [data-skill="api-contract"]',
  );
  await expect(opened).toHaveAttribute('data-draft-id', /.+/);
  const apiDraft = await serverDraft(studio.url, (await opened.getAttribute('data-draft-id'))!);
  expect(apiDraft).toMatchObject({ kind: 'skill', name: 'api-contract', status: 'draft' });
  const library = await getJson<{ skill: { revision: number } }>(
    `${studio.url}/api/skills/api-contract`,
  );
  expect(library.body.skill.revision).toBe(1);

  expect(unexpected(issues)).toEqual([]);
});

test('co-authoring: a hand edit on an old iteration is refused (409 stale_iteration), offered as a merge and applied on the current text', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş uzmanı ajanını taslakla [[agent-draft]]', 1);
  const id = await draftIdOf(page);
  await expect(editor(page)).toHaveAttribute('data-iteration', '1');

  // The user starts editing the source of iteration 1.
  await editor(page).getByRole('tab', { name: 'Kaynak' }).click();
  await editor(page).getByRole('button', { name: 'Kaynağı düzenle' }).click();
  const field = editor(page).getByLabel('Dosya metni');
  const mine = DRAFT_AGENT.replace(
    'Giriş akışını adım adım çıkar.',
    'Giriş akışını adım adım çıkar ve her adımı kanıtla.',
  );
  expect(mine).not.toBe(DRAFT_AGENT);
  await field.fill(mine);

  // Meanwhile another writer (a second tab) changes another line: iteration 2.
  const theirs = DRAFT_AGENT.replace(
    'description: Giriş akışlarının testlerini tasarlar.',
    'description: Giriş ve oturum akışlarının testlerini tasarlar.',
  );
  expect(theirs).not.toBe(DRAFT_AGENT);
  await putDraft(studio.url, id, theirs, 1);
  await expect(editor(page)).toHaveAttribute('data-iteration', '2');

  // Applying the edit made on iteration 1: nothing is overwritten, the merge is offered.
  await editor(page).getByRole('button', { name: 'Taslağa uygula' }).click();
  const merge = editor(page).getByTestId('draft-stale-merge');
  await expect(merge).toBeVisible();
  await expect(merge).toHaveAttribute('data-base-iteration', '1');
  await expect(merge).toHaveAttribute('data-current-iteration', '2');
  expect((await serverDraft(studio.url, id)).content).toBe(theirs);
  await picture(page, 'stale-merge', merge);

  // Merged on the current text: both changes are in, written as iteration 3.
  await merge.getByRole('button', { name: 'Birleştir ve uygula' }).click();
  await expect(merge).toHaveCount(0);
  await expect(editor(page)).toHaveAttribute('data-iteration', '3');
  const merged = await serverDraft(studio.url, id);
  expect(merged.iteration).toBe(3);
  expect(merged.content).toContain('Giriş ve oturum akışlarının testlerini tasarlar.');
  expect(merged.content).toContain('Giriş akışını adım adım çıkar ve her adımı kanıtla.');
  expect(merged.lastEditor).toBe('user');

  expect(unexpected(issues)).toEqual([]);
});

test('co-authoring: the agent writes over the user’s edit as a proposal; one hunk accepted, one rejected', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş ekranı için bir skill yaz [[skill-draft]]', 1);
  const id = await draftIdOf(page);
  expect((await serverDraft(studio.url, id)).content).toBe(DRAFT_SKILL);

  // The user edits the purpose (the last writer is now the user).
  const userEdit = DRAFT_SKILL.replace(
    'Giriş akışının olumlu ve olumsuz yollarını sınamak.',
    'Giriş akışının olumlu, olumsuz ve sınır yollarını sınamak.',
  );
  expect(userEdit).not.toBe(DRAFT_SKILL);
  const edited = await putDraft(studio.url, id, userEdit, 1);
  expect(edited.lastEditor).toBe('user');

  // The agent's next version does not overwrite it: it is a proposal with two hunks.
  await exchange(page, 'Kilitlenme kuralını ekle [[skill-draft-v3]]', 2);
  const proposals = editor(page).getByTestId('draft-proposals');
  const proposal = proposals.getByTestId('draft-proposal');
  await expect(proposal).toHaveCount(1);
  const hunks = proposal.getByTestId('proposal-hunk');
  await expect(hunks).toHaveCount(2);
  const current = await serverDraft(studio.url, id);
  expect(current.content).toBe(userEdit);
  expect(current.openProposals).toBe(1);
  await picture(page, 'proposals', proposals);

  // The description is accepted, the extra rule rejected.
  await hunks.nth(0).getByRole('button', { name: 'Kabul et' }).click();
  await expect(hunks.nth(0)).toHaveAttribute('data-status', 'accepted');
  await hunks.nth(1).getByRole('button', { name: 'Reddet' }).click();
  await expect(proposals.getByTestId('proposal-outcome').last()).toBeVisible();

  const after = await serverDraft(studio.url, id);
  expect(after.content).toContain(`description: ${DRAFT_SKILL_V3_DESCRIPTION}`);
  expect(after.content).not.toContain(DRAFT_SKILL_V3_RULE);
  // The user's own edit is kept.
  expect(after.content).toContain('Giriş akışının olumlu, olumsuz ve sınır yollarını sınamak.');
  expect(after.openProposals ?? 0).toBe(0);
  const { body } = await getJson<{ items: unknown[] }>(
    `${studio.url}/api/workspace-drafts/${id}/proposals`,
  );
  const [decided] = body.items.map((item) => DraftProposal.parse(item));
  expect(decided).toMatchObject({ status: 'partially_accepted' });
  expect(decided!.hunks.map((hunk) => hunk.status)).toEqual(['accepted', 'rejected']);

  expect(unexpected(issues)).toEqual([]);
});

test('co-authoring #380: the agent’s newer write replaces its open proposal; the old one says so and offers no decision', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş ekranı için bir skill yaz [[skill-draft]]', 1);
  const id = await draftIdOf(page);
  const userEdit = DRAFT_SKILL.replace(
    'Giriş akışının olumlu ve olumsuz yollarını sınamak.',
    'Giriş akışının olumlu, olumsuz ve sınır yollarını sınamak.',
  );
  await putDraft(studio.url, id, userEdit, 1);

  // The first proposal is open; the agent then writes again over the user's edit.
  await exchange(page, 'Kilitlenme kuralını ekle [[skill-draft-v3]]', 2);
  const proposals = editor(page).getByTestId('draft-proposals');
  await expect(proposals.getByTestId('draft-proposal')).toHaveCount(1);
  const first = await proposals.getByTestId('draft-proposal').getAttribute('data-proposal-id');
  await exchange(page, 'Bir kural daha ekle [[skill-draft-v2]]', 3);

  const { body } = await getJson<{ items: unknown[] }>(
    `${studio.url}/api/workspace-drafts/${id}/proposals`,
  );
  const items = body.items.map((item) => DraftProposal.parse(item));
  expect(items.find((item) => item.id === first)?.status).toBe('superseded');
  const replaced = proposals.locator(`[data-testid="draft-proposal"][data-proposal-id="${first}"]`);
  await expect(replaced).toHaveAttribute('data-status', 'superseded');
  await expect(replaced.getByTestId('proposal-superseded')).toHaveText(
    'Ajan bu taslağa daha yeni bir metin yazdı; bu öneri geçersiz ve artık kabul ya da reddedilemez.',
  );
  await expect(replaced.getByRole('button')).toHaveCount(0);
  // The newer proposal (if the agent's text still differs from the user's) is the one to decide.
  const open = items.filter((item) => item.status === 'open');
  for (const item of open)
    await expect(
      proposals.locator(`[data-testid="draft-proposal"][data-proposal-id="${item.id}"]`),
    ).toHaveAttribute('data-status', 'open');
  // Nothing was written over the user's edit.
  expect((await serverDraft(studio.url, id)).content).toBe(userEdit);

  expect(unexpected(issues)).toEqual([]);
});

test('composition #437: a mandatory conflict closes "Kaydet" (409 from the server too); the optional one is accepted by name, then reads as accepted', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş formu için bileşik bir skill hazırlayacağız', 1);
  await conversationId(page);
  const started = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/compositions' &&
      response.request().method() === 'POST',
  );
  await page
    .getByTestId('composer-input')
    .fill("Giriş formunun doğrulaması için form-validation skill'ine dayanan bir skill bileştir.");
  await page.getByTestId('composer-more').click();
  await page.getByRole('menuitem', { name: 'Bu görev için skill bileştir' }).click();
  const compositionId = ComposedSkill.parse(await (await started).json()).id;
  const panel = page.locator('[role="tabpanel"]:not([inert])');
  const composition = panel.getByTestId('composition');
  await expect(composition).toHaveAttribute('data-status', 'needs_resolution', {
    timeout: 20_000,
  });
  const { draftId, targetName } = await serverComposition(studio.url, compositionId);
  const save = panel.getByRole('button', { name: 'Kaydet', exact: true });

  // C2 touches the mandatory R1: the save is closed, and says why.
  await expect(save).toBeDisabled();
  await expect(panel.getByTestId('draft-save-hint')).toHaveAttribute('data-blocked', 'conflicts');
  await expect(panel.getByTestId('draft-save-hint')).toContainText('C2');
  // The server refuses the same save on its own (409 composition_unresolved_conflicts).
  const refused = await fetch(`${studio.url}/api/workspace-drafts/${draftId}/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acceptUnresolvedConflictIds: ['C1', 'C2'] }),
  });
  expect(refused.status).toBe(409);
  const error = ((await refused.json()) as { error: { code: string; details: unknown[] } }).error;
  expect(error.code).toBe('composition_unresolved_conflicts');
  expect(error.details).toContainEqual({ path: 'mandatoryConflictIds', message: 'C2' });
  expect((await getJson(`${studio.url}/api/skills/${targetName}`)).status).toBe(404);

  // C2 decided; C1 stays open: "Kaydet" asks first, naming C1.
  await conflict(composition, 'C2').getByRole('button', { name: 'Yalnız R1 kalsın' }).click();
  await expect(conflict(composition, 'C2')).toHaveAttribute('data-resolution', 'resolved');
  await expect(save).toBeEnabled();
  await save.click();
  const confirm = panel.getByTestId('draft-unresolved-confirm');
  await expect(confirm.locator('[data-conflict-id]')).toHaveCount(1);
  await expect(confirm.locator('[data-conflict-id="C1"]')).toBeVisible();
  await confirm.getByRole('button', { name: 'Önce çözeyim' }).click();
  await expect(confirm).toHaveCount(0);
  expect((await getJson(`${studio.url}/api/skills/${targetName}`)).status).toBe(404);

  await save.click();
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/workspace-drafts/${draftId}/save` &&
      response.request().method() === 'POST',
  );
  await panel
    .getByTestId('draft-unresolved-confirm')
    .getByRole('button', { name: 'Çözmeden kaydet' })
    .click();
  const response = await saved;
  expect(response.status()).toBe(200);
  expect(JSON.parse(response.request().postData() ?? '{}')).toEqual({
    acceptUnresolvedConflictIds: ['C1'],
  });
  await expect(panel.getByTestId('draft-saved')).toBeVisible();
  expect((await getJson(`${studio.url}/api/skills/${targetName}`)).status).toBe(200);

  // The composition records the acceptance; C1 reads as accepted, not as waiting.
  const after = await serverComposition(studio.url, compositionId);
  expect(after.customizations).toContainEqual(
    expect.objectContaining({ op: 'accept_unresolved_conflict', conflictId: 'C1' }),
  );
  await expect(conflict(composition, 'C1')).toHaveAttribute('data-accepted', 'true');
  await expect(conflict(composition, 'C1').getByTestId('conflict-accepted')).toBeVisible();

  expect(unexpected(issues)).toEqual([]);
});
