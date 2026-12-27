import type { Locator, Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { blocking, scan } from './helpers/axe.ts';
import {
  createSource,
  declareProfile,
  DUMP_ROOT,
  FAKE_EMAIL,
  FAKE_SECRET,
  KB_ROOT,
  knowledgeEnv,
  knowledgeTab,
  listRuns,
  openKnowledge,
  removeKnowledgeFixture,
  trackContentReads,
  writeKnowledgeFixture,
} from './helpers/faz73.ts';
import { expect, getJson, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * FAZ 7.3: the /knowledge screen against the real server and an in-process FAKE Hindsight
 * (test-server.ts). The source is a temporary, synthetic Markdown directory; nothing here reads
 * real company data, the keychain, Docker or a real Hindsight, and no extra port is opened.
 * Screenshots go to SCREENSHOT_DIR (`docs/screenshots/phase-07/faz73-*` with
 * `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=07`).
 */
const shot = (name: string) => path.join(SCREENSHOT_DIR, `faz73-${name}-1440x900.png`);

async function picture(page: Page, name: string, target?: Locator): Promise<void> {
  if (target) await target.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  // Toasts are passing; a picture of a state should not depend on one.
  await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 10_000 });
  await page.screenshot({ path: shot(name) });
}

/**
 * A `knowledge.*` event drops the list read that is on its way and asks again (cancel, then
 * invalidate: the answer in flight was written before the change). The browser reports that
 * dropped GET as ERR_ABORTED; it is the intended path, so it is not an issue. Nothing else is
 * let through.
 */
const DROPPED_READ =
  /^requestfailed: GET \/api\/knowledge\/(sources|runs|documents|health) net::ERR_ABORTED$/;
const unexpected = (issues: { all(): string[] }) =>
  issues.all().filter((issue) => !DROPPED_READ.test(issue));

const KURALLAR = 'markdown/favoriler/kurallar.md';
const REFUSAL =
  'Bu kaynak yalnız yerel modelle işlenebilir; Hindsight profili doğrulanmış local değil.';
const MASK_NOTE = 'Algılama her zaman sayar, değer gösterilmez.';

const JIRA_SITE_ORIGIN = 'https://favoriler-ornek.example.test';
/** `jira/<site>/<issue id>`, `<site>` = `s` + the first 8 hex of the origin's sha256 (K-181). */
const jiraDocumentId = (issueId: number) =>
  `jira/s${createHash('sha256').update(JIRA_SITE_ORIGIN).digest('hex').slice(0, 8)}/${issueId}`;

const count = (page: Page, id: string) => page.getByTestId(`knowledge-preview-${id}`);
const row = (page: Page, documentId: string) =>
  page.locator(`[data-testid="knowledge-document-row"][data-document-id="${documentId}"]`);

test.beforeAll(() => writeKnowledgeFixture());
test.afterAll(() => removeKnowledgeFixture());
test.describe.configure({ timeout: 60_000 });

test.describe('module off (the default install)', () => {
  // Explicitly off, whatever the shell that runs the suite has set.
  test.use({ studioEnv: { STUDIO_KNOWLEDGE_ENABLED: '0' } });

  test('says "modül kapalı": not an error, not an empty list, and asks for nothing else', async ({
    page,
    studio,
    issues,
  }) => {
    const asked: string[] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/knowledge/')) asked.push(pathname);
    });
    await gotoConnected(page, '/');
    await page.getByTestId('nav-knowledge').click();
    await expect(page).toHaveURL(`${studio.url}/knowledge`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bilgi kaynakları');

    const off = page.getByTestId('knowledge-disabled');
    await expect(off).toBeVisible();
    await expect(off).toContainText('Şirket bilgisi modülü kapalı');
    await expect(off).toContainText('STUDIO_KNOWLEDGE_ENABLED');
    await expect(page.getByTestId('knowledge-page')).toHaveAttribute('data-state', 'disabled');
    for (const absent of [
      'knowledge-tabs',
      'knowledge-error',
      'knowledge-empty',
      'knowledge-source-list',
      'knowledge-add-source',
      'knowledge-health',
      'knowledge-sync',
    ])
      await expect(page.getByTestId(absent)).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);

    // The server would refuse everything else with 409; the page never asks. The composer of
    // the landing page reads the gateway status only (it answers `enabled: false`, not 409).
    const refused = await getJson<{ error: { code: string } }>(
      `${studio.url}/api/knowledge/sources`,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('knowledge_disabled');
    expect([...new Set(asked)].sort()).toEqual([
      '/api/knowledge/gateway/status',
      '/api/knowledge/health',
    ]);
    expect(unexpected(issues)).toEqual([]);

    expect(blocking(await scan(page, 'knowledge-disabled'))).toEqual([]);
    await picture(page, 'module-off');
  });
});

test.describe('module on, Hindsight on the subscription profile', () => {
  test.use({ studioEnv: knowledgeEnv() });

  test('adds a source through the dialog and lists it', async ({ page, studio, issues }) => {
    await openKnowledge(page);
    await expect(page.getByTestId('knowledge-empty')).toBeVisible();
    // Health card: reachable, observed "abonelik", nothing declared: not verified.
    const health = page.getByTestId('knowledge-health');
    await expect(health).toHaveAttribute('data-status', 'degraded');
    await expect(page.getByTestId('knowledge-profile-observed')).toHaveAttribute(
      'data-value',
      'subscription',
    );
    await expect(page.getByTestId('knowledge-profile-declared')).toHaveAttribute(
      'data-value',
      'none',
    );
    await expect(page.getByTestId('knowledge-hindsight')).toContainText('Sürüm 1.3.3');
    await picture(page, 'empty');

    await page.getByTestId('knowledge-add-source').click();
    const form = page.getByTestId('knowledge-add-form');
    await expect(form).toBeVisible();
    // Every kind has an adapter now: nothing says "henüz yok". Git has no allowed root here.
    await expect(form).not.toContainText('henüz yok');
    for (const kind of ['jira', 'confluence', 'markdown'])
      await expect(page.getByTestId(`knowledge-add-kind-${kind}`)).toBeEnabled();
    await expect(page.getByTestId('knowledge-add-kind-git')).toBeDisabled();
    // Markdown is picked on open (the cheapest), not the dump the server lists first.
    await expect(page.getByTestId('knowledge-add-kind-markdown')).toBeChecked();
    await expect(page.getByTestId('knowledge-add-kind-jira')).not.toBeChecked();
    await expect(page.getByTestId('knowledge-add-kind-confluence')).not.toBeChecked();
    // The directory is one of the allowed roots, never a free path.
    await expect(page.getByTestId('knowledge-add-root')).toBeChecked();
    await expect(page.getByTestId('knowledge-add-dump-file')).toHaveCount(0);
    await expect(form).toContainText(KB_ROOT);

    await page.getByTestId('knowledge-add-name').fill('Favoriler bilgi notları');
    await page.getByTestId('knowledge-add-subpath').fill('favoriler');
    await page.getByTestId('knowledge-add-collection').fill('favoriler');
    await page.getByTestId('knowledge-add-scope').fill('kb-favoriler');
    // No default content policy: saving without one is stopped in the form.
    await page.getByTestId('knowledge-add-save').click();
    await expect(page.getByTestId('knowledge-add-policy-error')).toBeVisible();
    expect(
      (await getJson<{ items: unknown[] }>(`${studio.url}/api/knowledge/sources`)).body.items,
    ).toEqual([]);
    await page.getByTestId('knowledge-add-policy-external_model_allowed').check();
    await expect(form).toContainText('Banka: jqs-kb-favoriler');
    await expect(form).toContainText(MASK_NOTE);
    await expect(page.getByTestId('knowledge-add-mask-secrets')).not.toBeChecked();
    await expect(page.getByTestId('knowledge-add-mask-personal')).not.toBeChecked();
    await picture(page, 'add-source');
    await page.getByTestId('knowledge-add-save').click();
    await expect(form).toHaveCount(0);

    // Added from the overview's empty state: the new source is shown in the sources section.
    await expect(page.getByTestId('knowledge-tab-sources')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page).toHaveURL(`${studio.url}/knowledge?tab=sources`);
    const card = page.locator('[data-source-name="Favoriler bilgi notları"]');
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute('data-kind', 'markdown');
    await expect(card).toHaveAttribute('data-status', 'never_synced');
    await expect(card.getByTestId('knowledge-source-count')).toHaveText('0 belge');
    await expect(card.getByTestId('knowledge-source-synced')).toHaveText('Hiç eşitlenmedi');
    await expect(card.getByTestId('knowledge-source-scope')).toHaveText('kb-favoriler');
    await expect(card.getByTestId('knowledge-source-bank')).toHaveText('jqs-kb-favoriler');
    await expect(card.getByTestId('knowledge-source-policy')).toHaveAttribute(
      'data-policy',
      'external_model_allowed',
    );
    await expect(card.getByTestId('knowledge-source-path')).toHaveText(
      path.join(KB_ROOT, 'favoriler'),
    );
    // Masking is a state on the card; the switches are in the edit dialog only.
    await expect(card.getByTestId('knowledge-source-mask')).toHaveText('Kapalı');
    await expect(card.getByRole('checkbox')).toHaveCount(1);
    // Adding imported nothing.
    await expect(page.getByTestId('knowledge-sync-none')).toBeVisible();
    expect((await listRuns(studio)).items).toEqual([]);
    expect(blocking(await scan(page, 'knowledge-sources'))).toEqual([]);
    await picture(page, 'sources');
    await knowledgeTab(page, 'history');
    await expect(page.getByTestId('knowledge-sync-history-empty')).toBeVisible();
    await expect(page.getByTestId('knowledge-run-errors-empty')).toBeVisible();
    expect(unexpected(issues)).toEqual([]);
  });

  test('sections: tabs by keyboard, named in the address; the overview counts the list; Explorer and privacy settings (7.4)', async ({
    page,
    studio,
    issues,
  }) => {
    const source = await createSource(studio);
    await openKnowledge(page);
    const overview = page.getByTestId('knowledge-panel-overview');
    const tabs = page.getByRole('tablist', { name: 'Bilgi bölümleri' }).getByRole('tab');
    await expect(tabs).toHaveText([
      'Genel bakış',
      /^Kaynaklar/,
      'Belgeler',
      'Eşitleme geçmişi',
      'Bilgi gezgini',
      'Ayarlar',
    ]);
    // Overview: the health card (no declaration here), totals from the source list, last sync.
    await expect(overview.getByTestId('knowledge-health')).toBeVisible();
    await expect(overview.getByTestId('knowledge-profile-declare')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-overview-sources')).toHaveText('1 kaynak · 1 etkin');
    await expect(page.getByTestId('knowledge-overview-documents')).toHaveText('0');
    await expect(
      page.locator('[data-testid="knowledge-overview-kinds"] [data-kind="markdown"]'),
    ).toHaveAttribute('data-sources', '1');
    await expect(
      page.locator('[data-testid="knowledge-overview-banks"] [data-bank="jqs-kb-favoriler"]'),
    ).toHaveAttribute('data-documents', '0');
    await expect(
      page.locator(`[data-testid="knowledge-overview-source"][data-source-id="${source.id}"]`),
    ).toContainText('Hiç eşitlenmedi');
    await expect(page.getByTestId('knowledge-overview-run')).toHaveAttribute('data-state', 'none');
    await expect(page.getByTestId('knowledge-source-list')).toHaveCount(0);
    expect(blocking(await scan(page, 'knowledge-overview'))).toEqual([]);

    // Keyboard: the arrows move along the tabs, Enter opens one; the address names it.
    await tabs.first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(`${studio.url}/knowledge?tab=sources`);
    await expect(page.getByTestId(`knowledge-source-${source.id}`)).toBeVisible();
    await page.keyboard.press('End');
    await expect(tabs.last()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${studio.url}/knowledge?tab=settings`);
    // Settings: the profile declaration, the install as the server says it, and (FAZ 7.4) the
    // gateway's general setting with its default privacy mode (`company_and_code_derived`).
    await expect(page.getByTestId('knowledge-profile-declare')).toBeVisible();
    await expect(page.getByTestId('knowledge-settings-roots')).toContainText(KB_ROOT);
    await expect(page.getByTestId('knowledge-settings-bank-prefix')).toHaveText('jqs');
    await expect(page.getByTestId('knowledge-settings-privacy-pending')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-settings-defaults')).toHaveAttribute(
      'data-mode',
      'company_and_code_derived',
    );
    await expect(
      page.getByTestId('knowledge-settings-mode-company_and_code_derived'),
    ).toBeChecked();
    await expect(page.getByTestId('knowledge-settings-bank-access')).toBeVisible();
    await expect(page.getByTestId('knowledge-settings-skills')).toBeVisible();
    expect(blocking(await scan(page, 'knowledge-settings'))).toEqual([]);

    // A reload opens the section in the address.
    await page.reload();
    await expect(page.getByTestId('knowledge-page')).toHaveAttribute('data-state', 'ready');
    await expect(page.getByTestId('knowledge-tab-settings')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // The sidebar still marks the page, whatever the section.
    await expect(page.getByTestId('nav-knowledge')).toHaveAttribute('aria-current', 'page');

    // Knowledge Explorer (FAZ 7.4): a question box, filters, nothing asked until "Ara".
    await knowledgeTab(page, 'explorer');
    await expect(page).toHaveURL(`${studio.url}/knowledge?tab=explorer`);
    const explorer = page.getByTestId('knowledge-panel-explorer');
    await expect(page.getByTestId('knowledge-explorer-pending')).toHaveCount(0);
    await expect(explorer.getByTestId('knowledge-explorer-question')).toBeEditable();
    await expect(explorer.getByTestId('knowledge-explorer-search')).toBeDisabled();
    await expect(explorer.getByTestId('knowledge-explorer-idle')).toBeVisible();
    await expect(explorer.getByTestId('knowledge-explorer-result')).toHaveCount(0);
    expect(blocking(await scan(page, 'knowledge-explorer'))).toEqual([]);
    // Back steps to the section before.
    await page.goBack();
    await expect(page).toHaveURL(`${studio.url}/knowledge?tab=settings`);
    await expect(page.getByTestId('knowledge-tab-settings')).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Documents with no pick: the first source; history with no run.
    await knowledgeTab(page, 'documents');
    await expect(page.getByTestId('knowledge-documents-source')).toContainText(
      'Favoriler bilgi notları',
    );
    await expect(page.getByTestId('knowledge-documents-empty')).toBeVisible();
    await knowledgeTab(page, 'history');
    await expect(page.getByTestId('knowledge-sync-history-empty')).toBeVisible();
    expect(blocking(await scan(page, 'knowledge-history'))).toEqual([]);

    // The sidebar link is the bare address: the overview.
    await page.getByTestId('nav-knowledge').click();
    await expect(page).toHaveURL(`${studio.url}/knowledge`);
    await expect(page.getByTestId('knowledge-tab-overview')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(unexpected(issues)).toEqual([]);
  });

  test('previews the counts, imports on "Aktar", completes, and opens a document only on click', async ({
    page,
    studio,
    issues,
  }) => {
    const source = await createSource(studio);
    const reads = trackContentReads(page);
    await openKnowledge(page, 'sources');
    const card = page.getByTestId(`knowledge-source-${source.id}`);

    /* ---- preview: counted and inspected, nothing written ---- */
    await card.getByTestId('knowledge-source-preview').click();
    const preview = page.getByTestId('knowledge-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute('data-blocked', 'no');
    await expect(count(page, 'new')).toHaveText('4');
    await expect(count(page, 'changed')).toHaveText('0');
    await expect(count(page, 'unchanged')).toHaveText('0');
    await expect(count(page, 'deleted')).toHaveText('0');
    await expect(count(page, 'deferred')).toHaveText('0');
    await expect(count(page, 'deleteHeld')).toHaveText('0');
    await expect(count(page, 'skipped')).toHaveText('2');
    await expect(page.getByTestId('knowledge-preview-bank')).toHaveText('jqs-kb-favoriler');
    await expect(page.getByTestId('knowledge-preview-totals')).toHaveText(
      'Bankada değişecek 4 belge · kaynakta görülen 6 · atlanan 2',
    );
    const reasons = page.getByTestId('knowledge-preview-skip-reasons').locator('li');
    await expect(reasons).toHaveCount(2);
    await expect(page.locator('[data-reason="restricted"]').first()).toContainText('1');
    await expect(page.locator('[data-reason="invalid"]').first()).toContainText('1');
    // Found: counts only. The value itself is nowhere on the page.
    const found = page.getByTestId('knowledge-preview-found');
    await expect(found).toHaveAttribute('data-secrets', '1');
    await expect(found).toHaveAttribute('data-personal', '1');
    await expect(page.getByTestId('knowledge-preview-mask')).toHaveAttribute('data-secrets', 'off');
    await expect(page.getByTestId('knowledge-preview-mask')).toContainText(MASK_NOTE);
    await expect(page.locator('body')).not.toContainText(FAKE_SECRET);
    await expect(page.locator('body')).not.toContainText(FAKE_EMAIL);
    // Subscription profile: the cost is a number of calls.
    await expect(page.getByTestId('knowledge-preview-cost').locator('[data-cost]')).toHaveAttribute(
      'data-cost',
      'subscription',
    );
    await expect(page.getByTestId('knowledge-preview-cost')).toContainText('model çağrısı');
    // The Markdown panel: inspected files with front matter and errors, and what was left out.
    const markdown = page.getByTestId('knowledge-markdown');
    await expect(markdown.getByTestId('knowledge-markdown-file')).toHaveCount(6);
    const broken = markdown.locator(
      '[data-testid="knowledge-markdown-file"][data-path="bozuk.md"]',
    );
    await expect(broken).toHaveAttribute('data-valid', 'false');
    await expect(broken.getByTestId('knowledge-markdown-errors')).toContainText(
      'Üst bilgi (frontmatter) bozuk.',
    );
    await expect(
      markdown
        .locator('[data-testid="knowledge-markdown-file"][data-path="kurallar.md"]')
        .getByTestId('knowledge-markdown-frontmatter'),
    ).toContainText('Favori kuralları');
    const excluded = markdown.getByTestId('knowledge-markdown-excluded');
    await expect(excluded.locator('[data-reason="env"]')).toContainText('.env');
    await expect(excluded.locator('[data-reason="secret"]')).toContainText('secrets.md');
    await expect(markdown.getByTestId('knowledge-markdown-roots')).toContainText(KB_ROOT);
    // A preview writes nothing.
    expect((await listRuns(studio)).items).toEqual([]);
    await expect(card.getByTestId('knowledge-source-count')).toHaveText('0 belge');
    expect(blocking(await scan(page, 'knowledge-preview'))).toEqual([]);
    await picture(page, 'preview', preview);
    await picture(page, 'markdown-files', markdown);

    /* ---- Aktar: the run starts, goes on and completes ---- */
    const confirm = page.getByTestId('knowledge-preview-confirm');
    await expect(confirm).toBeEnabled();
    await confirm.click();
    const sync = page.getByTestId('knowledge-sync');
    await expect(sync).toHaveAttribute('data-state', 'completed');
    await expect(preview).toHaveCount(0);
    const progress = page.getByTestId('knowledge-sync-progress');
    await expect(progress).toHaveAttribute('data-done', '6');
    await expect(progress).toHaveAttribute('data-total', '6');
    await expect(page.getByTestId('knowledge-sync-counts')).toContainText(
      'Yazılan 4 · silinen 0 · atlanan 2 · hatalı 0',
    );
    await expect(page.getByTestId('knowledge-sync-cancel')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-sync-resume')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-sync-errors')).toHaveCount(0);
    // The source follows from the events: ready, counted, with a last sync time.
    await expect(card).toHaveAttribute('data-status', 'ready');
    await expect(card.getByTestId('knowledge-source-count')).toHaveText('4 belge');
    await expect(card.locator('time[data-testid="knowledge-source-synced"]')).toBeVisible();
    const [run] = (await listRuns(studio)).items;
    expect(run).toMatchObject({ status: 'completed', resumable: false });
    await picture(page, 'sync-completed', sync);
    await knowledgeTab(page, 'history');
    const history = page.locator('[data-history-row="true"]');
    await expect(history).toHaveCount(1);
    await expect(history).toHaveAttribute('data-state', 'completed');
    await expect(history).toContainText('6 / 6');
    await expect(page.getByTestId('knowledge-run-errors-empty')).toBeVisible();
    // The overview counts what the source list now says.
    await knowledgeTab(page, 'overview');
    await expect(page.getByTestId('knowledge-overview-documents')).toHaveText('4');
    await expect(
      page.locator(`[data-testid="knowledge-overview-source"][data-source-id="${source.id}"]`),
    ).toHaveAttribute('data-status', 'ready');
    await knowledgeTab(page, 'sources');

    /* ---- documents: the table reads no text; a preview reads it on the click ---- */
    await card.getByTestId('knowledge-source-documents').click();
    await expect(page).toHaveURL(`${studio.url}/knowledge?tab=documents`);
    await expect(page.getByTestId('knowledge-document-row')).toHaveCount(6);
    const kurallar = row(page, KURALLAR);
    await expect(kurallar).toHaveAttribute('data-status', 'synced');
    await expect(kurallar.getByTestId('knowledge-document-found')).toHaveAttribute(
      'data-secrets',
      '1',
    );
    await expect(kurallar.getByTestId('knowledge-document-version')).toHaveText('3');
    await expect(kurallar.getByTestId('knowledge-document-hash')).toHaveText(/^[0-9a-f]{64}$/);
    const skipped = row(page, 'markdown/favoriler/kisitli.md');
    await expect(skipped).toHaveAttribute('data-status', 'skipped');
    await expect(skipped.getByTestId('knowledge-document-preview-button')).toHaveCount(0);
    await expect(skipped.getByTestId('knowledge-document-delete')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-document-preview')).toHaveCount(0);
    await picture(page, 'documents', page.getByTestId('knowledge-documents'));
    expect(reads, 'no document text is read before the user opens a preview').toEqual([]);

    await kurallar.getByTestId('knowledge-document-preview-button').click();
    const text = page.getByTestId('knowledge-document-text');
    await expect(text).toBeVisible();
    expect(reads).toHaveLength(1);
    expect(new URL(reads[0]!).searchParams.get('documentId')).toBe(KURALLAR);
    // #249: the stored text is unmasked (the source does not mask), and it is plain text.
    await expect(text).toContainText(`password=${FAKE_SECRET}`);
    await expect(text).toContainText(FAKE_EMAIL);
    await expect(text).toContainText('[tıkla](https://evil.example/kurallar)');
    await expect(text).toContainText('<img src=x onerror=');
    const panel = page.getByTestId('knowledge-document-preview');
    await expect(panel.locator('a, img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
    await expect(page.getByTestId('knowledge-document-note')).toContainText('düz metin');
    expect(blocking(await scan(page, 'knowledge-document-preview'))).toEqual([]);
    await picture(page, 'document-preview', panel);

    // Closed: gone from the page; opening again asks the server again (nothing was kept).
    await page.getByTestId('knowledge-preview-close').click();
    await expect(panel).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(FAKE_SECRET);
    await kurallar.getByTestId('knowledge-document-preview-button').click();
    await expect(text).toBeVisible();
    expect(reads).toHaveLength(2);
    // Leaving the section closes the preview too; coming back reads nothing by itself.
    await knowledgeTab(page, 'overview');
    await expect(page.locator('body')).not.toContainText(FAKE_SECRET);
    await knowledgeTab(page, 'documents');
    await expect(page.getByTestId('knowledge-document-row')).toHaveCount(6);
    await expect(panel).toHaveCount(0);
    expect(reads).toHaveLength(2);

    /* ---- a second preview: nothing changed, "Aktar" is off ---- */
    await knowledgeTab(page, 'sources');
    await card.getByTestId('knowledge-source-preview').click();
    await expect(count(page, 'unchanged')).toHaveText('4');
    await expect(count(page, 'new')).toHaveText('0');
    await expect(page.getByTestId('knowledge-preview-totals')).toContainText(
      'Bankada değişecek 0 belge',
    );
    await expect(confirm).toBeDisabled();
    await expect(page.getByTestId('knowledge-preview-note')).toHaveText(
      'Aktarılacak değişiklik yok; bütün belgeler güncel.',
    );
    await page.getByTestId('knowledge-preview-cancel').click();

    /* ---- delete a document: asked first; then out of the bank and excluded ---- */
    await knowledgeTab(page, 'documents');
    await kurallar.getByTestId('knowledge-document-delete').click();
    const ask = page.getByTestId('knowledge-document-delete-confirm');
    await expect(ask).toContainText(KURALLAR);
    await expect(kurallar).toHaveAttribute('data-status', 'synced');
    await picture(page, 'document-delete-confirm', page.getByTestId('knowledge-documents'));
    await page.getByTestId('knowledge-document-delete-confirm-accept').click();
    await expect(kurallar).toHaveAttribute('data-status', 'skipped');
    await expect(kurallar).toHaveAttribute('data-in-bank', 'false');
    await expect(kurallar.getByTestId('knowledge-document-status')).toContainText(
      'Bilgiden çıkarıldı',
    );
    await expect(kurallar.getByTestId('knowledge-document-preview-button')).toHaveCount(0);
    await expect(kurallar.getByTestId('knowledge-document-include')).toBeVisible();
    await knowledgeTab(page, 'sources');
    await expect(card.getByTestId('knowledge-source-count')).toHaveText('3 belge');

    expect(unexpected(issues)).toEqual([]);
  });

  test('mask toggles: off by default, in the edit dialog only, saved on the source, applied to the stored copy', async ({
    page,
    studio,
    issues,
  }) => {
    const source = await createSource(studio);
    await openKnowledge(page, 'sources');
    const card = page.getByTestId(`knowledge-source-${source.id}`);
    // The card says the state; no switch there but "Etkin".
    const state = card.getByTestId('knowledge-source-mask');
    await expect(state).toHaveText('Kapalı');
    await expect(card.getByRole('checkbox')).toHaveCount(1);
    await expect(card.getByRole('checkbox')).toHaveAccessibleName('Etkin');

    await card.getByTestId('knowledge-source-edit').click();
    const form = page.getByTestId('knowledge-edit-form');
    const secrets = page.getByTestId('knowledge-edit-mask-secrets');
    const personal = page.getByTestId('knowledge-edit-mask-personal');
    // K-187: both off unless the owner turns them on.
    await expect(secrets).not.toBeChecked();
    await expect(personal).not.toBeChecked();
    await expect(page.getByTestId('knowledge-edit-mask-note')).toHaveText(MASK_NOTE);
    await expect(secrets).toHaveAccessibleName('Sırları maskele');
    await expect(personal).toHaveAccessibleName('Kişisel veriyi maskele');
    await secrets.check();
    await picture(page, 'mask-toggles', page.getByTestId('knowledge-edit-mask'));
    await page.getByTestId('knowledge-edit-save').click();
    await expect(form).toHaveCount(0);
    await expect(state).toHaveText('Sırlar');
    await expect
      .poll(
        async () =>
          (
            await getJson<{ options: { maskSecrets: boolean; maskPersonalData: boolean } }>(
              `${studio.url}/api/knowledge/sources/${source.id}`,
            )
          ).body.options,
      )
      .toMatchObject({ maskSecrets: true, maskPersonalData: false });
    await page.reload();
    await expect(page.getByTestId('knowledge-page')).toHaveAttribute('data-state', 'ready');
    await expect(state).toHaveText('Sırlar');
    await expect(state).toHaveAttribute('data-secrets', 'on');
    await expect(state).toHaveAttribute('data-personal', 'off');

    // The preview says what will be masked; detection still counts both kinds.
    await card.getByTestId('knowledge-source-preview').click();
    const mask = page.getByTestId('knowledge-preview-mask');
    await expect(mask).toHaveAttribute('data-secrets', 'on');
    await expect(mask).toHaveAttribute('data-personal', 'off');
    await expect(page.getByTestId('knowledge-preview-found')).toHaveAttribute('data-secrets', '1');
    await expect(page.getByTestId('knowledge-preview-found')).toHaveAttribute('data-personal', '1');
    await page.getByTestId('knowledge-preview-confirm').click();
    await expect(page.getByTestId('knowledge-sync')).toHaveAttribute('data-state', 'completed');

    // The stored copy: the secret is masked, the personal value (switch off) is not.
    await card.getByTestId('knowledge-source-documents').click();
    await row(page, KURALLAR).getByTestId('knowledge-document-preview-button').click();
    const text = page.getByTestId('knowledge-document-text');
    await expect(text).toContainText('Favori kuralları');
    await expect(text).not.toContainText(FAKE_SECRET);
    await expect(text).toContainText(FAKE_EMAIL);
    await expect(row(page, KURALLAR).getByTestId('knowledge-document-found')).toContainText(
      'maskelendi',
    );
    expect(unexpected(issues)).toEqual([]);
  });

  test.describe('K-317 deny: the old local-only rule (K-183)', () => {
    test.use({ studioEnv: { ...knowledgeEnv(), STUDIO_KNOWLEDGE_CODE_EXTERNAL: 'deny' } });

    test('a local_only source is blocked in the preview; a declaration that contradicts the observation is a mismatch', async ({
      page,
      studio,
      issues,
    }) => {
      const source = await createSource(studio, {
        name: 'Favoriler mimari notları',
        dir: 'yerel',
        collection: 'yerel',
        scope: 'kb-yerel',
        contentPolicy: 'local_only',
      });
      await openKnowledge(page, 'sources');
      const card = page.getByTestId(`knowledge-source-${source.id}`);
      // local_only content lives in its own "-local" bank.
      await expect(card.getByTestId('knowledge-source-bank')).toHaveText('jqs-kb-yerel-local');
      await card.getByTestId('knowledge-source-preview').click();
      const preview = page.getByTestId('knowledge-preview');
      await expect(preview).toHaveAttribute('data-blocked', 'profile_not_local');
      await expect(page.getByTestId('knowledge-preview-blocked')).toContainText(
        'Hindsight profili doğrulanmış yerel değil',
      );
      await expect(count(page, 'new')).toHaveText('1');
      await expect(page.getByTestId('knowledge-preview-confirm')).toBeDisabled();
      await picture(page, 'preview-blocked', preview);

      // The owner declares "yerel" (in the settings) while Hindsight runs on the subscription profile.
      await knowledgeTab(page, 'settings');
      await expect(page.getByTestId('knowledge-profile-local')).toBeChecked();
      await page.getByTestId('knowledge-profile-declare').click();
      const health = page.getByTestId('knowledge-health');
      await expect(health).toHaveAttribute('data-mismatch', 'true');
      await expect(page.getByTestId('knowledge-profile-declared')).toHaveAttribute(
        'data-value',
        'local',
      );
      await expect(page.getByTestId('knowledge-profile-observed')).toHaveAttribute(
        'data-value',
        'subscription',
      );
      await expect(page.getByTestId('knowledge-profile-verified')).toHaveText('Uyuşmuyor');
      await expect(page.getByTestId('knowledge-profile-mismatch')).toBeVisible();
      await expect(health).toContainText('Studio Hindsight profilini değiştirmez');
      await picture(page, 'profile-mismatch', health);
      // A preview made before the declaration is not kept.
      await knowledgeTab(page, 'sources');
      await expect(card).toBeVisible();
      await expect(preview).toHaveCount(0);
      expect((await listRuns(studio)).items).toEqual([]);
      expect(unexpected(issues)).toEqual([]);
    });
  });

  test('a Jira dump source: root from the dump roots, fixed file, preview, Aktar, documents', async ({
    page,
    studio,
    issues,
  }) => {
    const reads = trackContentReads(page);
    await openKnowledge(page, 'sources');
    await page.getByTestId('knowledge-add-source').click();
    const form = page.getByTestId('knowledge-add-form');
    await page.getByTestId('knowledge-add-kind-jira').check();
    // The dump root is one of the allowed dump roots (the temp fixture).
    const root = page.getByTestId('knowledge-add-root');
    await expect(root).toHaveCount(1);
    await expect(root).toBeChecked();
    await expect(root).toHaveValue(DUMP_ROOT);
    await expect(form).toContainText('İzinli döküm kökü');
    // The file name is the adapter's: shown, not typed.
    await expect(page.getByTestId('knowledge-add-dump-file')).toHaveText(
      path.join(DUMP_ROOT, 'jira.jsonl'),
    );
    await expect(page.getByTestId('knowledge-add-path')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-add-collection')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-add-code-docs')).toHaveCount(0);
    await page.getByTestId('knowledge-add-name').fill('FAV Jira dökümü');
    await page.getByTestId('knowledge-add-scope').fill('jira-fav');
    await page.getByTestId('knowledge-add-policy-external_model_allowed').check();
    await expect(form).toContainText('Banka: jqs-jira-fav');
    expect(blocking(await scan(page, 'knowledge-add-jira-dump'))).toEqual([]);
    await picture(page, 'jira-dump-add');
    await page.getByTestId('knowledge-add-save').click();
    await expect(form).toHaveCount(0);

    const card = page.locator('[data-source-name="FAV Jira dökümü"]');
    await expect(card).toHaveAttribute('data-kind', 'jira');
    await expect(card).toHaveAttribute('data-status', 'never_synced');
    await expect(card.getByTestId('knowledge-source-path')).toHaveText(DUMP_ROOT);
    await expect(card.getByTestId('knowledge-source-bank')).toHaveText('jqs-jira-fav');
    await expect(card.getByTestId('knowledge-source-code-docs')).toHaveCount(0);

    /* ---- preview: 2 issues go in, the restricted one is skipped; cost per chunk ---- */
    await card.getByTestId('knowledge-source-preview').click();
    const preview = page.getByTestId('knowledge-preview');
    await expect(preview).toHaveAttribute('data-blocked', 'no');
    await expect(count(page, 'new')).toHaveText('2');
    await expect(count(page, 'skipped')).toHaveText('1');
    await expect(page.locator('[data-reason="restricted"]').first()).toContainText('1');
    await expect(page.getByTestId('knowledge-preview-totals')).toHaveText(
      'Bankada değişecek 2 belge · kaynakta görülen 3 · atlanan 1',
    );
    // A dump is read locally: its content was inspected, and the estimate is per chunk (K-199).
    await expect(page.getByTestId('knowledge-preview-found')).not.toContainText('denetlenmedi');
    await expect(page.getByTestId('knowledge-preview-chunks')).toHaveAttribute('data-chunks', '2');
    await expect(page.getByTestId('knowledge-preview-chunks')).toContainText('2 Hindsight parçası');
    // Not a file source: no Markdown panel.
    await expect(page.getByTestId('knowledge-markdown')).toHaveCount(0);
    expect((await listRuns(studio)).items).toEqual([]);
    await picture(page, 'jira-dump-preview', preview);

    /* ---- Aktar ---- */
    await page.getByTestId('knowledge-preview-confirm').click();
    await expect(page.getByTestId('knowledge-sync')).toHaveAttribute('data-state', 'completed');
    await expect(page.getByTestId('knowledge-sync-counts')).toContainText(
      // The restricted issue is recorded by the run as skipped, like a restricted Markdown file.
      'Yazılan 2 · silinen 0 · atlanan 1 · hatalı 0',
    );
    await expect(card).toHaveAttribute('data-status', 'ready');
    await expect(card.getByTestId('knowledge-source-count')).toHaveText('2 belge');

    /* ---- documents: text only on the click, plain ---- */
    await card.getByTestId('knowledge-source-documents').click();
    await expect(page.getByTestId('knowledge-document-row')).toHaveCount(3);
    const story = row(page, jiraDocumentId(70001));
    await expect(story).toHaveAttribute('data-status', 'synced');
    await expect(story).toContainText('FAV-1');
    await expect(row(page, jiraDocumentId(70002))).toHaveAttribute('data-status', 'synced');
    // Restricted at the source: never sent; a skipped row, like a restricted Markdown file.
    await expect(row(page, jiraDocumentId(70003))).toHaveAttribute('data-status', 'skipped');
    // The browse address is shown as text, never as a link.
    await expect(page.getByTestId('knowledge-documents').locator('a')).toHaveCount(0);
    await picture(page, 'jira-dump-documents', page.getByTestId('knowledge-documents'));
    expect(reads, 'no document text is read before the user opens a preview').toEqual([]);

    await story.getByTestId('knowledge-document-preview-button').click();
    const text = page.getByTestId('knowledge-document-text');
    await expect(text).toContainText('FAV-1 Favori sınırı 200 ilan');
    await expect(text).toContainText('Kabul kriterleri');
    // The Markdown the bank holds (escaped), shown as plain text.
    await expect(text).toContainText('201\\. ilanda işlem reddedilir');
    await expect(text).toContainText('onerror=');
    const panel = page.getByTestId('knowledge-document-preview');
    await expect(panel.locator('a, img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(reads).toHaveLength(1);
    expect(new URL(reads[0]!).searchParams.get('documentId')).toBe(jiraDocumentId(70001));
    await page.getByTestId('knowledge-preview-close').click();
    await expect(panel).toHaveCount(0);
    expect(unexpected(issues)).toEqual([]);
  });

  test('Git is off with no git root: "İzinli depo kökü yok"; the server refuses one with 403', async ({
    page,
    studio,
    issues,
  }) => {
    const list = await getJson<{ gitRoots: string[]; dumpRoots: string[] }>(
      `${studio.url}/api/knowledge/sources`,
    );
    expect(list.body.gitRoots).toEqual([]);
    expect(list.body.dumpRoots).toEqual([DUMP_ROOT]);
    await openKnowledge(page, 'sources');
    await page.getByTestId('knowledge-add-source').click();
    const git = page.getByTestId('knowledge-add-kind-git');
    await expect(git).toBeDisabled();
    await expect(git).toHaveAttribute('data-reason', 'no_git_roots');
    await expect(
      page.getByTestId('knowledge-add-form').locator('label', { has: git }),
    ).toContainText('İzinli depo kökü yok');
    await expect(page.getByTestId('knowledge-add-code-docs')).toHaveCount(0);
    await picture(page, 'git-no-roots');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('knowledge-add-form')).toHaveCount(0);

    // What the disabled option spares the user: the server's answer to a git source.
    const refused = await fetch(`${studio.url}/api/knowledge/sources`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        kind: 'git',
        name: 'Depo',
        location: { type: 'directory', path: KB_ROOT },
        collection: 'depo',
        scope: 'code-depo',
        area: 'architecture',
        contentPolicy: 'local_only',
      }),
    });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
      'knowledge_location_forbidden',
    );
    expect(unexpected(issues)).toEqual([]);
  });

  test('edits a source in place and turns it off and on', async ({ page, studio, issues }) => {
    const source = await createSource(studio);
    await openKnowledge(page, 'sources');
    const card = page.getByTestId(`knowledge-source-${source.id}`);

    /* ---- edit: name and scope; the bank move is said before saving ---- */
    await card.getByTestId('knowledge-source-edit').click();
    const form = page.getByTestId('knowledge-edit-form');
    await expect(form).toBeVisible();
    await expect(page.getByTestId('knowledge-edit-save')).toBeDisabled();
    await expect(page.getByTestId('knowledge-edit-location')).toHaveText(
      path.join(KB_ROOT, 'favoriler'),
    );
    await expect(page.getByTestId('knowledge-edit-policy-external_model_allowed')).toBeChecked();
    await expect(page.getByTestId('knowledge-edit-code-docs')).toHaveCount(0);
    await page.getByTestId('knowledge-edit-name').fill('Favoriler kuralları');
    await page.getByTestId('knowledge-edit-scope').fill('kb-kurallar');
    await expect(page.getByTestId('knowledge-edit-bank-move')).toContainText(
      'jqs-kb-favoriler → jqs-kb-kurallar',
    );
    expect(blocking(await scan(page, 'knowledge-edit'))).toEqual([]);
    await picture(page, 'source-edit');
    await page.getByTestId('knowledge-edit-save').click();
    await expect(form).toHaveCount(0);
    await expect(card).toHaveAttribute('data-source-name', 'Favoriler kuralları');
    await expect(card.getByTestId('knowledge-source-scope')).toHaveText('kb-kurallar');
    await expect(card.getByTestId('knowledge-source-bank')).toHaveText('jqs-kb-kurallar');
    const saved = await getJson<{ name: string; scope: string; enabled: boolean }>(
      `${studio.url}/api/knowledge/sources/${source.id}`,
    );
    expect(saved.body).toMatchObject({ name: 'Favoriler kuralları', scope: 'kb-kurallar' });

    /* ---- off: not synced, said on the card and in the preview ---- */
    const enabled = card.getByTestId('knowledge-source-enabled');
    await expect(enabled).toBeChecked();
    await expect(enabled).toHaveAccessibleName('Etkin');
    await enabled.click();
    await expect(enabled).not.toBeChecked();
    await expect(card).toHaveAttribute('data-status', 'access_revoked');
    await expect(card.getByTestId('knowledge-source-enabled-note')).toHaveText(
      'Kapalı kaynak eşitlenmez; belgeleri bankada kalır, kaynak yeniden açılabilir. Belgeleri yalnız Kaldır siler.',
    );
    await expect
      .poll(
        async () =>
          (await getJson<{ enabled: boolean }>(`${studio.url}/api/knowledge/sources/${source.id}`))
            .body.enabled,
      )
      .toBe(false);
    await card.getByTestId('knowledge-source-preview').click();
    await expect(page.getByTestId('knowledge-preview')).toHaveAttribute(
      'data-blocked',
      'source_disabled',
    );
    await expect(page.getByTestId('knowledge-preview-blocked')).toContainText('Kaynak kapalı');
    await expect(page.getByTestId('knowledge-preview-confirm')).toBeDisabled();
    await picture(page, 'source-disabled');

    /* ---- on again: the stale preview goes, the source can be synced ---- */
    await enabled.click();
    await expect(enabled).toBeChecked();
    await expect(page.getByTestId('knowledge-preview')).toHaveCount(0);
    await expect(card).toHaveAttribute('data-status', 'never_synced');
    await card.getByTestId('knowledge-source-preview').click();
    await expect(page.getByTestId('knowledge-preview')).toHaveAttribute('data-blocked', 'no');
    expect((await listRuns(studio)).items).toEqual([]);
    expect(unexpected(issues)).toEqual([]);
  });
});

test.describe('module on, Hindsight on the local profile', () => {
  test.use({ studioEnv: knowledgeEnv({ profile: 'local' }) });

  test.describe('K-317 deny: the old local-only rule (K-183)', () => {
    test.use({
      studioEnv: { ...knowledgeEnv({ profile: 'local' }), STUDIO_KNOWLEDGE_CODE_EXTERNAL: 'deny' },
    });

    test("verified local profile imports local_only; a refusal (409) is shown in the server's words", async ({
      page,
      studio,
      issues,
    }) => {
      const source = await createSource(studio, {
        name: 'Favoriler mimari notları',
        dir: 'yerel',
        collection: 'yerel',
        scope: 'kb-yerel',
        contentPolicy: 'local_only',
      });
      await openKnowledge(page, 'settings');
      const health = page.getByTestId('knowledge-health');
      await expect(health).toHaveAttribute('data-status', 'degraded');
      await page.getByTestId('knowledge-profile-declare').click();
      // Declared and observed agree: verified, healthy.
      await expect(health).toHaveAttribute('data-verified', 'true');
      await expect(health).toHaveAttribute('data-status', 'ok');
      await expect(page.getByTestId('knowledge-profile-verified')).toHaveText('Doğrulandı');
      await expect(page.getByTestId('knowledge-hindsight')).toHaveAttribute('data-health', 'ok');
      await picture(page, 'profile-verified', health);

      await knowledgeTab(page, 'sources');
      const card = page.getByTestId(`knowledge-source-${source.id}`);
      await card.getByTestId('knowledge-source-preview').click();
      const preview = page.getByTestId('knowledge-preview');
      await expect(preview).toHaveAttribute('data-blocked', 'no');
      // Local profile: the cost is a duration, no quota.
      await expect(
        page.getByTestId('knowledge-preview-cost').locator('[data-cost]'),
      ).toHaveAttribute('data-cost', 'local');
      const confirm = page.getByTestId('knowledge-preview-confirm');
      await expect(confirm).toBeEnabled();

      // The declaration changes elsewhere after the preview was made: the server refuses the start.
      await declareProfile(studio, 'subscription');
      await confirm.click();
      const refused = page.getByTestId('knowledge-preview-start-error');
      await expect(refused).toBeVisible();
      await expect(refused).toContainText('Aktarma reddedildi');
      await expect(refused).toContainText(REFUSAL);
      // Nothing started; the preview stays; the card catches up with the profile.
      expect((await listRuns(studio)).items).toEqual([]);
      await expect(preview).toBeVisible();
      await expect(page.getByTestId('knowledge-sync-none')).toBeVisible();
      await picture(page, 'profile-refused', preview);
      await knowledgeTab(page, 'overview');
      await expect(health).toHaveAttribute('data-mismatch', 'true');
      expect(issues.badResponses).toEqual([`POST /api/knowledge/sources/${source.id}/sync -> 409`]);
      expect(issues.pageErrors).toEqual([]);

      // Declared local again: verified, and the import goes through.
      await knowledgeTab(page, 'settings');
      await page.getByTestId('knowledge-profile-local').check();
      await page.getByTestId('knowledge-profile-declare').click();
      await expect(health).toHaveAttribute('data-verified', 'true');
      await knowledgeTab(page, 'sources');
      await card.getByTestId('knowledge-source-preview').click();
      await expect(preview).toHaveAttribute('data-blocked', 'no');
      await page.getByTestId('knowledge-preview-confirm').click();
      await expect(page.getByTestId('knowledge-sync')).toHaveAttribute('data-state', 'completed');
      await expect(card.getByTestId('knowledge-source-count')).toHaveText('1 belge');
    });
  });
});

test.describe('a slow import with one refused document', () => {
  test.use({ studioEnv: knowledgeEnv({ retainMs: 1500, reject: 'reddedilen' }) });

  test('Durdur stops at a checkpoint, "sürdür" goes on, and the error list words the code', async ({
    page,
    studio,
    issues,
  }) => {
    const source = await createSource(studio);
    await openKnowledge(page, 'sources');
    const card = page.getByTestId(`knowledge-source-${source.id}`);
    await card.getByTestId('knowledge-source-preview').click();
    await page.getByTestId('knowledge-preview-confirm').click();

    const sync = page.getByTestId('knowledge-sync');
    await expect(sync).toHaveAttribute('data-state', 'running');
    await expect(card).toHaveAttribute('data-status', 'syncing');
    // The overview follows the run in progress and leads back to it.
    await knowledgeTab(page, 'overview');
    await expect(page.getByTestId('knowledge-overview-run')).toHaveAttribute(
      'data-state',
      'running',
    );
    await page.getByTestId('knowledge-overview-follow').click();
    await expect(page.getByTestId('knowledge-tab-sources')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByTestId('knowledge-sync-bar')).toBeVisible();
    await picture(page, 'sync-running', sync);

    await page.getByTestId('knowledge-sync-cancel').click();
    await expect(sync).toHaveAttribute('data-state', 'cancelled');
    const resume = page.getByTestId('knowledge-sync-resume');
    await expect(resume).toBeVisible();
    await expect(page.getByTestId('knowledge-sync-cancel')).toHaveCount(0);
    await expect(page.getByTestId('knowledge-sync-resume-note')).toBeVisible();
    await expect(page.getByTestId('knowledge-sync-checkpoint')).toContainText(
      'markdown/favoriler/',
    );
    const stoppedAt = Number(
      await page.getByTestId('knowledge-sync-progress').getAttribute('data-done'),
    );
    expect(stoppedAt).toBeGreaterThan(0);
    expect(stoppedAt).toBeLessThan(6);
    const [stopped] = (await listRuns(studio)).items;
    expect(stopped).toMatchObject({ status: 'cancelled', resumable: true, attempt: 1 });
    await picture(page, 'sync-cancelled', sync);

    await resume.click();
    await expect(sync).toHaveAttribute('data-state', 'completed', { timeout: 20_000 });
    await expect(page.getByTestId('knowledge-sync-progress')).toHaveAttribute('data-done', '6');
    await expect(page.getByTestId('knowledge-sync-counts')).toContainText('2. başlatma');
    await expect(page.getByTestId('knowledge-sync-counts')).toContainText('hatalı 1');
    await expect(resume).toHaveCount(0);
    // The error: the code and the document id from the server, the sentence from this app.
    const errors = page.getByTestId('knowledge-sync-error');
    await expect(errors).toHaveCount(1);
    await expect(errors).toHaveAttribute('data-code', 'knowledge_rejected');
    await expect(errors.getByTestId('knowledge-sync-error-text')).toHaveText(
      'Bilgi servisi belgeyi reddetti.',
    );
    await expect(errors.getByTestId('knowledge-sync-error-code')).toHaveText(
      'Kod: knowledge_rejected',
    );
    await expect(errors.getByTestId('knowledge-sync-error-document')).toHaveText(
      'Belge: markdown/favoriler/reddedilen.md',
    );
    expect(blocking(await scan(page, 'knowledge-sync-errors'))).toEqual([]);
    await picture(page, 'sync-errors', sync);
    // One run, resumed: the history has one row, and its error is listed there too.
    await knowledgeTab(page, 'history');
    const history = page.locator('[data-history-row="true"]');
    await expect(history).toHaveCount(1);
    await expect(history).toHaveAttribute('data-state', 'completed');
    const runErrors = page.getByTestId('knowledge-run-errors-run');
    await expect(runErrors).toHaveCount(1);
    await expect(runErrors.getByTestId('knowledge-sync-error')).toHaveAttribute(
      'data-code',
      'knowledge_rejected',
    );
    await expect(runErrors.getByTestId('knowledge-sync-error-document')).toHaveText(
      'Belge: markdown/favoriler/reddedilen.md',
    );
    expect(blocking(await scan(page, 'knowledge-run-errors'))).toEqual([]);
    await knowledgeTab(page, 'sources');
    await expect(card.getByTestId('knowledge-source-count')).toHaveText('3 belge');
    await card.getByTestId('knowledge-source-documents').click();
    const failed = row(page, 'markdown/favoriler/reddedilen.md');
    await expect(failed).toHaveAttribute('data-status', 'failed');
    await expect(failed.getByTestId('knowledge-document-status')).toContainText(
      'Bilgi servisi belgeyi reddetti.',
    );
    expect(unexpected(issues)).toEqual([]);
  });

  test('a change while the source syncs is refused (409) and told the shared way', async ({
    page,
    studio,
    issues,
  }) => {
    const source = await createSource(studio);
    await openKnowledge(page, 'sources');
    const card = page.getByTestId(`knowledge-source-${source.id}`);
    await card.getByTestId('knowledge-source-preview').click();
    await page.getByTestId('knowledge-preview-confirm').click();
    const sync = page.getByTestId('knowledge-sync');
    await expect(sync).toHaveAttribute('data-state', 'running');

    // Turning it off now: the server refuses, the box keeps what the server has.
    const enabled = card.getByTestId('knowledge-source-enabled');
    await enabled.click();
    const error = page.getByTestId('knowledge-action-error');
    await expect(error).toContainText('Kaynak açılıp kapatılamadı');
    await expect(error).toContainText('Bu kaynağın eşitlemesi sürüyor.');
    await expect(error).toContainText('knowledge_run_active');
    await expect(enabled).toBeChecked();

    // The edit dialog says the same and stays open.
    await card.getByTestId('knowledge-source-edit').click();
    await page.getByTestId('knowledge-edit-name').fill('Favoriler yeni ad');
    await page.getByTestId('knowledge-edit-save').click();
    const refused = page.getByTestId('knowledge-edit-error');
    await expect(refused).toContainText('Kaynak kaydedilemedi');
    await expect(refused).toContainText('Bu kaynağın eşitlemesi sürüyor.');
    await expect(page.getByTestId('knowledge-edit-form')).toBeVisible();
    await picture(page, 'source-edit-refused');
    await page.keyboard.press('Escape');
    expect(
      (
        await getJson<{ name: string; enabled: boolean }>(
          `${studio.url}/api/knowledge/sources/${source.id}`,
        )
      ).body,
    ).toMatchObject({ name: 'Favoriler bilgi notları', enabled: true });

    await page.getByTestId('knowledge-sync-cancel').click();
    await expect(sync).toHaveAttribute('data-state', 'cancelled');
    expect(issues.badResponses).toEqual([
      `PATCH /api/knowledge/sources/${source.id} -> 409`,
      `PATCH /api/knowledge/sources/${source.id} -> 409`,
    ]);
    expect(issues.pageErrors).toEqual([]);
  });
});
