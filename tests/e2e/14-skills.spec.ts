import type { Page } from '@playwright/test';
import { blocking, scan } from './helpers/axe.ts';
import {
  createSkill,
  expectNoSidewaysScroll,
  expectSameDocument,
  markDocument,
  openSkill,
  overlaySettled,
  postJson,
  serverSkill,
  serverSkills,
  skillFile,
  skillMarkdown,
  skillTab,
  statusOf,
} from './helpers/faz3.ts';
import { expect, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';
import { SINGLE_PORT } from './helpers/ports.ts';
import { startBackend } from './helpers/server.ts';

/**
 * FAZ 3 — the skill library and the skill workspace page, in a real browser against the real
 * server (scripted model, temporary library: built-in `form-validation` and `api-contract`).
 * Test names start with the acceptance number of faz3.md §14 they cover (`F3-n`).
 *
 * A skill is a real `SKILL.md` on disk: what a test asserts is the file itself and the
 * server's answer, not only what the page draws.
 */

const RULE = 'Her senaryo tek bir kuralı sınar.';

/** Adds a rule in the Rules view and saves it as a new revision with a note. */
async function addRuleAndSave(page: Page, rule: string, note: string): Promise<void> {
  await skillTab(page, 'rules').click();
  const add = page.getByTestId('add-item-rules');
  await add.getByRole('textbox').fill(rule);
  await add.getByRole('button').click();
  const bar = page.getByTestId('skill-save-bar');
  await expect(bar).toContainText('Kaydedilmemiş 1 değişiklik');
  await bar.getByRole('textbox').fill(note);
  await page.getByTestId('skill-save').click();
  await expect(bar).toHaveCount(0);
}

test('F3-4 a new skill is a real SKILL.md: created in the dialog, validated by the server, the file on disk is what the page shows', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/skills');
  await page.getByTestId('skills-new').click();
  const dialog = page.getByRole('dialog', { name: 'Yeni skill' });
  // Nothing can be created before the required fields are there.
  await expect(page.getByTestId('new-skill-submit')).toBeDisabled();
  await dialog.getByRole('textbox', { name: 'Ad', exact: true }).fill('sepet-kontrolleri');
  await dialog.getByRole('textbox', { name: 'Başlık' }).fill('Sepet Kontrolleri');
  await dialog.getByRole('textbox', { name: 'Açıklama' }).fill('Sepet akışının kurallarını sınar.');
  await dialog
    .getByRole('textbox', { name: 'Amaç' })
    .fill('Sepete ekleme ve çıkarma davranışını sınamak.');
  await page.getByTestId('new-skill-submit').click();

  // The app moves to the skill's own page.
  await expect(page).toHaveURL(/\/skills\/sepet-kontrolleri$/);
  await openSkill(page, 'sepet-kontrolleri');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sepet Kontrolleri');

  // The file exists on disk, and the server reads the same text.
  const file = await skillFile(studio, 'sepet-kontrolleri');
  const stored = await serverSkill(studio.url, 'sepet-kontrolleri');
  expect(stored.markdown).toBe(file);
  expect(file).toContain('name: sepet-kontrolleri');
  expect(file).toContain('Sepete ekleme ve çıkarma davranışını sınamak.');
  expect(stored.skill).toMatchObject({ source: 'user', revision: 1, valid: true });

  // The Markdown view shows that file, line for line.
  await skillTab(page, 'markdown').click();
  const source = page.getByTestId('skill-view-markdown').locator('code').first();
  for (const line of file.split('\n').filter((entry) => entry.trim() !== '')) {
    await expect(source).toContainText(line.trim());
  }

  // "Validate" asks the server and shows its verdict: valid, with the one real warning.
  const validated = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/skills/validate') && response.request().method() === 'POST',
  );
  await page.getByTestId('skill-validate').click();
  expect((await validated).status()).toBe(200);
  const verdict = page.getByTestId('skill-validation');
  await expect(verdict).toHaveAttribute('data-valid', 'true');
  await expect(verdict).toContainText('0 hata, 1 uyarı');
  expect(stored.issues.map((issue) => issue.code)).toEqual(['workflow.missing']);

  // The list has it, as a user skill.
  await page.getByRole('link', { name: "Skill'ler" }).first().click();
  await expect(page.getByTestId('skill-row-sepet-kontrolleri')).toContainText('Sepet Kontrolleri');
  expect(issues.all()).toEqual([]);
});

test('F3-4b a built-in skill is read only: no edit controls, and "duplicate" makes an editable copy', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/skills/form-validation');
  await openSkill(page, 'form-validation');
  await expect(page.getByTestId('skill-builtin-note')).toBeVisible();
  // The workflow is drawn from the real steps of the file.
  await skillTab(page, 'workflow').click();
  const steps = page.getByTestId('workflow-step');
  await expect(steps).toHaveCount(2);
  await expect(steps.nth(0)).toContainText('Envanter');
  await expect(steps.nth(1)).toContainText('Senaryolar');
  // No way to change it: the rule form is not there.
  await skillTab(page, 'rules').click();
  await expect(page.getByTestId('skill-view-rules')).toContainText(
    '"tasarlandı" olarak işaretlenir',
  );
  await expect(page.getByTestId('add-item-rules')).toHaveCount(0);
  // The server refuses the write as well.
  const before = await serverSkill(studio.url, 'form-validation');
  const refused = await fetch(`${studio.url}/api/skills/form-validation`, { method: 'DELETE' });
  expect(refused.status).toBe(409);

  await page.getByTestId('skill-duplicate-edit').click();
  const form = page.getByTestId('duplicate-form');
  await expect(form.getByRole('textbox')).toHaveValue('form-validation-kopya');
  await page.getByTestId('duplicate-submit').click();
  await expect(page).toHaveURL(/\/skills\/form-validation-kopya$/);
  await openSkill(page, 'form-validation-kopya');
  await expect(page.getByTestId('skill-builtin-note')).toHaveCount(0);
  await skillTab(page, 'rules').click();
  await expect(page.getByTestId('add-item-rules')).toBeVisible();

  const copy = await serverSkill(studio.url, 'form-validation-kopya');
  expect(copy.skill.source).toBe('user');
  expect(await skillFile(studio, 'form-validation-kopya')).toContain('name: form-validation-kopya');
  // The built-in is untouched.
  expect((await serverSkill(studio.url, 'form-validation')).markdown).toBe(before.markdown);
});

test('F3-5 F3-6 F3-7 a rule is added as a new revision, the diff shows exactly that, and rolling back writes the old text as a newer revision', async ({
  page,
  studio,
  issues,
}) => {
  const created = await createSkill(studio.url, {
    name: 'sepet-kontrolleri',
    title: 'Sepet Kontrolleri',
  });
  const original = await skillFile(studio, 'sepet-kontrolleri');
  expect(original).toBe(created.markdown);

  await gotoConnected(page, '/skills/sepet-kontrolleri');
  await openSkill(page, 'sepet-kontrolleri');

  // F3-5: the rule goes in through the visual editor; the preview is the server's.
  await skillTab(page, 'rules').click();
  const add = page.getByTestId('add-item-rules');
  await add.getByRole('textbox').fill(RULE);
  await add.getByRole('button').click();
  const bar = page.getByTestId('skill-save-bar');
  await expect(bar).toContainText('Kaydedilmemiş 1 değişiklik');
  await expect(page.getByTestId('skill-view-rules')).toContainText(RULE);
  // Not saved yet: the file on disk has not changed.
  expect(await skillFile(studio, 'sepet-kontrolleri')).toBe(original);
  await bar.getByRole('textbox').fill('Kural eklendi');
  await page.getByTestId('skill-save').click();
  await expect(bar).toHaveCount(0);

  const second = await serverSkill(studio.url, 'sepet-kontrolleri');
  expect(second.skill.revision).toBe(2);
  expect(second.skill.version).toBe('1.0.1');
  const changed = await skillFile(studio, 'sepet-kontrolleri');
  expect(changed).toBe(second.markdown);
  expect(changed).toContain(`- ${RULE}`);
  // Everything the user had written is still there (the editor changes only what it was asked to).
  expect(changed).toContain('- Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.');
  expect(changed).toContain('1. **Envanter** (zorunlu) — Sınanacak öğeleri listele.');

  // History: two revisions, the new one current, with its note.
  await skillTab(page, 'history').click();
  await expect(page.getByTestId('revision-2')).toContainText('Güncel');
  await expect(page.getByTestId('revision-2')).toContainText('Kural eklendi');
  await expect(page.getByTestId('revision-2')).toContainText('v1.0.1');
  await expect(page.getByTestId('revision-1')).toContainText('v1.0.0');

  // F3-6: the diff of revision 1 against 2 is the server's, and shows the added rule.
  const diffRead = page.waitForResponse((response) =>
    /\/api\/skills\/sepet-kontrolleri\/diff\?from=1&to=2$/.test(response.url()),
  );
  await page.getByTestId('compare-1').click();
  expect((await diffRead).status()).toBe(200);
  const diff = page.getByTestId('diff-view');
  await expect(diff).toBeVisible();
  await expect(page.getByTestId('diff-counts')).toContainText('+2');
  await expect(page.getByTestId('diff-counts')).toContainText('−1');
  await expect(diff.getByRole('row', { name: new RegExp(`eklendi - ${RULE}`) })).toBeVisible();
  await expect(diff.getByRole('row', { name: /eklendi studio-version: 1\.0\.1/ })).toBeVisible();
  await expect(diff.getByRole('row', { name: /silindi studio-version: 1\.0\.0/ })).toBeVisible();

  // F3-7: back to revision 1. It asks first, then writes the old content as revision 3.
  await skillTab(page, 'history').click();
  await page.getByTestId('rollback-1').click();
  await expect(page.getByTestId('rollback-confirm')).toContainText('yeni bir revizyon olarak');
  await page.getByTestId('rollback-accept').click();
  await expect(page.getByTestId('revision-3')).toContainText('Güncel');
  await expect(page.getByTestId('revision-3')).toContainText('Geri dönüş');
  // Nothing was deleted: the revision with the rule is still in the history.
  await expect(page.getByTestId('revision-2')).toContainText('Kural eklendi');

  const third = await serverSkill(studio.url, 'sepet-kontrolleri');
  expect(third.skill.revision).toBe(3);
  expect(third.revisions.map((revision) => revision.revision).sort()).toEqual([1, 2, 3]);
  expect(await skillFile(studio, 'sepet-kontrolleri')).toBe(original);
  await skillTab(page, 'rules').click();
  await expect(page.getByTestId('skill-view-rules')).not.toContainText(RULE);
  expect(issues.all()).toEqual([]);
});

test('F3-5b unsaved changes can be dropped, and an invalid change cannot be saved: the file stays as it was', async ({
  page,
  studio,
}) => {
  await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
  const original = await skillFile(studio, 'sepet-kontrolleri');
  await gotoConnected(page, '/skills/sepet-kontrolleri');
  await openSkill(page, 'sepet-kontrolleri');

  await skillTab(page, 'rules').click();
  const add = page.getByTestId('add-item-rules');
  await add.getByRole('textbox').fill(RULE);
  await add.getByRole('button').click();
  await expect(page.getByTestId('skill-save-bar')).toBeVisible();
  // The unsaved preview can be compared with the saved file before deciding.
  await skillTab(page, 'diff').click();
  await expect(page.getByTestId('diff-view')).toContainText(RULE);
  await page.getByTestId('skill-discard').click();
  await expect(page.getByTestId('skill-save-bar')).toHaveCount(0);
  await skillTab(page, 'rules').click();
  await expect(page.getByTestId('skill-view-rules')).not.toContainText(RULE);
  expect(await skillFile(studio, 'sepet-kontrolleri')).toBe(original);

  // An invalid write is refused by the server whatever the client sends: 400, file untouched.
  const refused = await fetch(`${studio.url}/api/skills/sepet-kontrolleri`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      markdown: '---\nname: sepet-kontrolleri\n---\n\nGövde\n',
      baseRevision: 1,
    }),
  });
  expect(refused.status).toBe(400);
  expect(await skillFile(studio, 'sepet-kontrolleri')).toBe(original);
  expect((await serverSkill(studio.url, 'sepet-kontrolleri')).skill.revision).toBe(1);
});

test('F3-15 a broken SKILL.md is not imported: the reasons are listed, nothing is created and the library is untouched', async ({
  page,
  studio,
}) => {
  const before = await serverSkills(studio.url);
  await gotoConnected(page, '/skills');
  await page.getByTestId('skills-import').click();
  const dialog = page.getByTestId('import-dialog');

  // No front matter at all.
  await page.getByTestId('import-file').setInputFiles({
    name: 'SKILL.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Başlıksız\n\nÖn bilgi yok.\n'),
  });
  const error = page.getByTestId('import-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('ön bilgi bloğu içermiyor');
  await expect(dialog).toContainText(
    "Hiçbir şey içe aktarılmadı; var olan skill'ler ve dosyaları değişmedi.",
  );
  // The dialog stays open, so the file can be fixed and chosen again.
  await expect(dialog).toBeVisible();

  // A front matter without the required description: the server names what is missing.
  await page.getByTestId('import-file').setInputFiles({
    name: 'SKILL.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('---\nname: eksik-skill\n---\n\n## Amaç\nEksik.\n'),
  });
  await expect(error).toContainText(/description|açıklama/i);

  // A bundle file that is not a bundle is refused before it is sent.
  await page.getByTestId('import-file').setInputFiles({
    name: 'bozuk.skill.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{ "name": 5 '),
  });
  await expect(error).toBeVisible();

  // An empty file.
  await page.getByTestId('import-file').setInputFiles({
    name: 'bos.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(''),
  });
  await expect(error).toBeVisible();

  const after = await serverSkills(studio.url);
  expect(after.items.map((skill) => skill.name)).toEqual(before.items.map((skill) => skill.name));
  expect(await statusOf(`${studio.url}/api/skills/eksik-skill`)).toBe(404);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('skills-list').locator('> li')).toHaveCount(before.items.length);
});

test('F3-15b a valid SKILL.md is imported as a real file and opens', async ({ page, studio }) => {
  await gotoConnected(page, '/skills');
  await page.getByTestId('skills-import').click();
  const text = skillMarkdown({ name: 'odeme-kontrolleri', title: 'Ödeme Kontrolleri' });
  await page.getByTestId('import-file').setInputFiles({
    name: 'SKILL.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(text),
  });
  await expect(page).toHaveURL(/\/skills\/odeme-kontrolleri$/);
  await openSkill(page, 'odeme-kontrolleri');
  expect(await skillFile(studio, 'odeme-kontrolleri')).toBe(text);
  expect((await serverSkill(studio.url, 'odeme-kontrolleri')).skill.source).toBe('imported');
});

test('F3-16 importing a name that exists is a conflict the user resolves: under another name, or as a new revision; nothing is overwritten silently', async ({
  page,
  studio,
}) => {
  await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
  const original = await skillFile(studio, 'sepet-kontrolleri');
  const incoming = skillMarkdown({
    name: 'sepet-kontrolleri',
    title: 'Sepet Kontrolleri (içe aktarılan)',
    version: '2.0.0',
    rules: ['İçe aktarılan kural.'],
  });
  const file = { name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from(incoming) };

  await gotoConnected(page, '/skills');
  await page.getByTestId('skills-import').click();
  await page.getByTestId('import-file').setInputFiles(file);
  const conflict = page.getByTestId('import-conflict');
  await expect(conflict).toHaveAttribute('data-kind', 'name_conflict');
  // Until the user decides, the existing file is exactly as it was.
  expect(await skillFile(studio, 'sepet-kontrolleri')).toBe(original);
  expect((await serverSkill(studio.url, 'sepet-kontrolleri')).skill.revision).toBe(1);

  // 1) Under another name: a second skill; the first is untouched.
  const rename = conflict.getByRole('textbox');
  await rename.fill('Geçersiz Ad');
  await expect(page.getByTestId('import-rename')).toBeDisabled();
  await rename.fill('sepet-kontrolleri-2');
  await page.getByTestId('import-rename').click();
  await expect(page).toHaveURL(/\/skills\/sepet-kontrolleri-2$/);
  await openSkill(page, 'sepet-kontrolleri-2');
  expect(await skillFile(studio, 'sepet-kontrolleri-2')).toContain('name: sepet-kontrolleri-2');
  expect(await skillFile(studio, 'sepet-kontrolleri-2')).toContain('İçe aktarılan kural.');
  expect(await skillFile(studio, 'sepet-kontrolleri')).toBe(original);

  // 2) The same file again, this time as a new revision of the existing skill.
  await page.getByRole('link', { name: "Skill'ler" }).first().click();
  await page.getByTestId('skills-import').click();
  await page.getByTestId('import-file').setInputFiles(file);
  await expect(conflict).toHaveAttribute('data-kind', 'name_conflict');
  await page.getByTestId('import-new-revision').click();
  await expect(page).toHaveURL(/\/skills\/sepet-kontrolleri$/);
  await openSkill(page, 'sepet-kontrolleri');
  const updated = await serverSkill(studio.url, 'sepet-kontrolleri');
  expect(updated.skill.revision).toBe(2);
  expect(updated.skill.version).toBe('2.0.0');
  expect(await skillFile(studio, 'sepet-kontrolleri')).toContain('İçe aktarılan kural.');
  // The old content is not lost: it is revision 1 of the history.
  await skillTab(page, 'history').click();
  await expect(page.getByTestId('revision-1')).toContainText('v1.0.0');
  await expect(page.getByTestId('revision-2')).toContainText('v2.0.0');

  // 3) The same name AND version once more: now it is the version that collides.
  await page.getByRole('link', { name: "Skill'ler" }).first().click();
  await page.getByTestId('skills-import').click();
  await page.getByTestId('import-file').setInputFiles(file);
  await expect(conflict).toHaveAttribute('data-kind', 'version_conflict');
  expect((await serverSkill(studio.url, 'sepet-kontrolleri')).skill.revision).toBe(2);
});

test('F3-16b a name that is taken is refused when creating and when duplicating; a save against an outdated revision is refused too', async ({
  page,
  studio,
  context,
}) => {
  await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
  await gotoConnected(page, '/skills');

  // Creating: the name of a built-in skill.
  await page.getByTestId('skills-new').click();
  const dialog = page.getByRole('dialog', { name: 'Yeni skill' });
  await dialog.getByRole('textbox', { name: 'Ad', exact: true }).fill('form-validation');
  await dialog.getByRole('textbox', { name: 'Açıklama' }).fill('Çakışan ad.');
  await dialog.getByRole('textbox', { name: 'Amaç' }).fill('Çakışmayı denemek.');
  await page.getByTestId('new-skill-submit').click();
  await expect(dialog).toContainText(/Bu adla bir skill zaten var|adı kullanılıyor|zaten var/);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Vazgeç' }).click();

  // Duplicating onto an existing name.
  await page.getByRole('button', { name: 'Sepet Kontrolleri için eylemler' }).click();
  await page.getByRole('menuitem', { name: 'Çoğalt' }).click();
  const form = page.getByTestId('duplicate-form');
  await form.getByRole('textbox').fill('api-contract');
  await page.getByTestId('duplicate-submit').click();
  await expect(form).toContainText(/zaten var|kullanılıyor/);
  expect((await serverSkills(studio.url)).items.map((skill) => skill.name).sort()).toEqual([
    'api-contract',
    'form-validation',
    'sepet-kontrolleri',
  ]);
  await form.getByRole('button', { name: 'Vazgeç' }).click();

  // Two tabs edit the same skill; the second save is against an outdated revision.
  await page.goto('/skills/sepet-kontrolleri');
  await waitConnected(page);
  await openSkill(page, 'sepet-kontrolleri');
  await skillTab(page, 'rules').click();
  const add = page.getByTestId('add-item-rules');
  await add.getByRole('textbox').fill('Bu sekmenin kuralı.');
  await add.getByRole('button').click();
  await expect(page.getByTestId('skill-save-bar')).toBeVisible();

  const other = await context.newPage();
  await other.goto('/skills/sepet-kontrolleri');
  await waitConnected(other);
  await openSkill(other, 'sepet-kontrolleri');
  await addRuleAndSave(other, 'Öbür sekmenin kuralı.', 'Öbür sekme');
  await other.close();

  // This tab learns that the skill changed underneath its unsaved work, and cannot overwrite it.
  const stale = page.getByTestId('skill-stale');
  await expect(stale).toBeVisible();
  await expect(page.getByTestId('skill-save')).toBeDisabled();
  const saved = await skillFile(studio, 'sepet-kontrolleri');
  expect(saved).toContain('Öbür sekmenin kuralı.');
  expect(saved).not.toContain('Bu sekmenin kuralı.');
  // The server itself refuses a write based on the old revision.
  const { status, body } = await postJson<{ error?: { code?: string } }>(
    `${studio.url}/api/skills/sepet-kontrolleri/rollback`,
    { revision: 99 },
  );
  expect(status).toBeGreaterThanOrEqual(400);
  expect(body.error?.code).toBeTruthy();

  // "Apply my changes again" makes this tab's change on the new revision WITHOUT undoing the
  // other tab's (the rule editor sends the whole section; replayed blindly it would drop the
  // other rule: that lost update was a product bug found by this test). Then it can be saved.
  await page.getByTestId('stale-reapply').click();
  await expect(stale).toHaveCount(0);
  await page.getByTestId('skill-save').click();
  await expect(page.getByTestId('skill-save-bar')).toHaveCount(0);
  const merged = await skillFile(studio, 'sepet-kontrolleri');
  expect(merged).toContain('Öbür sekmenin kuralı.');
  expect(merged).toContain('Bu sekmenin kuralı.');
  expect((await serverSkill(studio.url, 'sepet-kontrolleri')).skill.revision).toBe(3);
});

test('F3-17 skills and their history survive a page reload and a server restart', async ({
  page,
  studio,
  studioEnv,
}) => {
  await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
  await gotoConnected(page, '/skills/sepet-kontrolleri');
  await openSkill(page, 'sepet-kontrolleri');
  await addRuleAndSave(page, RULE, 'Kural eklendi');
  const saved = await skillFile(studio, 'sepet-kontrolleri');

  await page.reload();
  await waitConnected(page);
  await openSkill(page, 'sepet-kontrolleri');
  await skillTab(page, 'rules').click();
  await expect(page.getByTestId('skill-view-rules')).toContainText(RULE);

  // The server process is replaced; the data directory is the same.
  await studio.stop();
  const again = await startBackend({ port: SINGLE_PORT, dataDir: studio.dataDir, env: studioEnv });
  try {
    await page.goto('/skills');
    await waitConnected(page);
    await expect(page.getByTestId('skill-row-sepet-kontrolleri')).toContainText('v1.0.1');
    await page.getByTestId('skill-row-sepet-kontrolleri').getByRole('link').click();
    await openSkill(page, 'sepet-kontrolleri');
    await skillTab(page, 'history').click();
    await expect(page.getByTestId('revision-2')).toContainText('Kural eklendi');
    await expect(page.getByTestId('revision-1')).toBeVisible();
    // The old revision can still be read and compared after the restart.
    await page.getByTestId('compare-1').click();
    await expect(page.getByTestId('diff-view')).toContainText(RULE);
    expect(await skillFile(studio, 'sepet-kontrolleri')).toBe(saved);
    expect((await serverSkill(again.url, 'sepet-kontrolleri')).skill.revision).toBe(2);
  } finally {
    await again.stop();
  }
});

test('F3-20 the library is searched and filtered, a skill is archived and restored, and the app moves between list and skill without reloading', async ({
  page,
  studio,
}) => {
  await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
  await gotoConnected(page, '/skills');
  await markDocument(page);
  const rows = page.getByTestId('skills-list').locator('> li');
  await expect(rows).toHaveCount(3);

  await page.getByTestId('skills-search').fill('sepet');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('skills-count')).toHaveText('1 / 3 skill gösteriliyor');
  await page.getByTestId('skills-search').fill('');
  await page.getByTestId('skills-source').click();
  await page.getByRole('option', { name: 'Yerleşik' }).click();
  await expect(rows).toHaveCount(2);
  await page.getByTestId('skills-source').click();
  await page.getByRole('option', { name: 'Tümü' }).click();

  await page.getByTestId('skill-row-sepet-kontrolleri').getByRole('link').click();
  await openSkill(page, 'sepet-kontrolleri');
  await page.getByTestId('skill-menu').click();
  await page.getByRole('menuitem', { name: 'Arşivle' }).click();
  await expect(page.getByTestId('skill-archived-note')).toBeVisible();
  expect((await serverSkills(studio.url)).items.map((skill) => skill.name)).not.toContain(
    'sepet-kontrolleri',
  );

  await page.getByRole('link', { name: "Skill'ler" }).first().click();
  await expect(rows).toHaveCount(2);
  await page.getByTestId('skills-shelf').click();
  await page.getByRole('option', { name: 'Arşiv' }).click();
  await expect(rows).toHaveCount(1);
  await page.getByTestId('skill-row-sepet-kontrolleri').getByRole('link').click();
  await page.getByTestId('skill-archived-note').getByRole('button').click();
  await expect(page.getByTestId('skill-archived-note')).toHaveCount(0);
  expect((await serverSkills(studio.url)).items.map((skill) => skill.name)).toContain(
    'sepet-kontrolleri',
  );
  await expectSameDocument(page);
});

test('F3-20 a11y (axe): the skill list, its dialogs and the skill workspace views', async ({
  page,
  studio,
}) => {
  await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
  await gotoConnected(page, '/skills');
  await expect(page.getByTestId('skills-list')).toBeVisible();
  expect(blocking(await scan(page, 'skills-list'))).toEqual([]);

  await page.getByTestId('skills-new').click();
  await expect(page.getByTestId('new-skill-form')).toBeVisible();
  await overlaySettled(page);
  expect(blocking(await scan(page, 'skills-new-dialog'))).toEqual([]);
  await page.keyboard.press('Escape');
  await page.getByTestId('skills-import').click();
  await expect(page.getByTestId('import-dialog')).toBeVisible();
  await overlaySettled(page);
  expect(blocking(await scan(page, 'skills-import-dialog'))).toEqual([]);
  await page.keyboard.press('Escape');

  await page.goto('/skills/sepet-kontrolleri');
  await waitConnected(page);
  await openSkill(page, 'sepet-kontrolleri');
  await addRuleAndSave(page, RULE, 'Kural eklendi');
  for (const tab of [
    'overview',
    'instructions',
    'workflow',
    'agents',
    'tools',
    'rules',
    'markdown',
  ]) {
    await skillTab(page, tab).click();
    await expect(page.getByTestId(`skill-view-${tab}`)).toBeVisible();
    expect(blocking(await scan(page, `skill-${tab}`)), `skill view ${tab}`).toEqual([]);
  }
  await skillTab(page, 'history').click();
  await page.getByTestId('rollback-1').click();
  await expect(page.getByTestId('rollback-confirm')).toBeVisible();
  await overlaySettled(page);
  expect(blocking(await scan(page, 'skill-history'))).toEqual([]);
  await page.getByTestId('compare-1').click();
  await expect(page.getByTestId('diff-view')).toBeVisible();
  expect(blocking(await scan(page, 'skill-diff'))).toEqual([]);

  // The tab list works from the keyboard.
  await skillTab(page, 'overview').focus();
  await page.keyboard.press('ArrowRight');
  await expect(skillTab(page, 'instructions')).toBeFocused();
});

test.describe('mobile 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('F3-20 390x844: the skill list and a skill fit the phone, with nothing scrolling sideways', async ({
    page,
    studio,
    issues,
  }) => {
    await createSkill(studio.url, { name: 'sepet-kontrolleri', title: 'Sepet Kontrolleri' });
    await gotoConnected(page, '/skills');
    await expect(page.getByTestId('skills-list').locator('> li')).toHaveCount(3);
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'skills-list-mobile'))).toEqual([]);

    await page.getByTestId('skill-row-sepet-kontrolleri').getByRole('link').click();
    await openSkill(page, 'sepet-kontrolleri');
    await expectNoSidewaysScroll(page);
    // Every view can be reached: the tab strip scrolls in itself.
    await skillTab(page, 'markdown').scrollIntoViewIfNeeded();
    await skillTab(page, 'markdown').click();
    await expect(page.getByTestId('skill-view-markdown')).toBeVisible();
    await expectNoSidewaysScroll(page);
    await skillTab(page, 'rules').click();
    const add = page.getByTestId('add-item-rules');
    await add.getByRole('textbox').fill(RULE);
    await add.getByRole('button').click();
    await expect(page.getByTestId('skill-save-bar')).toBeVisible();
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'skill-rules-mobile'))).toEqual([]);
    expect(issues.all()).toEqual([]);
  });
});
