import type { Locator, Page } from '@playwright/test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ConversationKnowledge,
  KnowledgeSearchTimings,
  KnowledgeSettings,
  KnowledgeSkillSettingList,
  KnowledgeSource,
  KnowledgeSyncRun,
} from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { postJson } from './helpers/faz3.ts';
import {
  createSource,
  knowledgeEnv,
  openKnowledge,
  removeKnowledgeFixture,
  writeKnowledgeFixture,
} from './helpers/faz73.ts';
import { replySettled, sendMessage } from './helpers/faz7.ts';
import { KNOWLEDGE_AGENT_ID } from './helpers/fixture-library.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';
import type { Backend } from './helpers/server.ts';

/**
 * FAZ 7.4: the knowledge gateway's UI against the REAL Studio server (scripted model, no
 * Claude) and the in-process FAKE Hindsight of test-server.ts (no port). The fake is steered
 * while the server runs through a control file (`STUDIO_E2E_KNOWLEDGE_CONTROL`): a slow recall
 * (`recallDelayMs`, the real median is 20–30 s) and an unreachable Hindsight (`down`); it writes
 * back how many recall requests were aborted on their way (`<control>.seen.json`). The source is
 * the synthetic Markdown directory of FAZ 7.3. Screenshots: `faz74-*` (with
 * `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=07`).
 */
const shot = (name: string) => path.join(SCREENSHOT_DIR, `faz74-${name}-1440x900.png`);

async function picture(page: Page, name: string, target?: Locator): Promise<void> {
  // Scrolls the target's own scroller only (scrollIntoView would also move the app shell).
  if (target)
    await target.evaluate((node) => {
      let box = node.parentElement;
      while (
        box &&
        !(box.scrollHeight > box.clientHeight && getComputedStyle(box).overflowY !== 'visible')
      )
        box = box.parentElement;
      if (box)
        box.scrollTop += node.getBoundingClientRect().top - box.getBoundingClientRect().top - 16;
    });
  await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 10_000 });
  await page.screenshot({ path: shot(name) });
}

const CONTROL = path.join(
  os.tmpdir(),
  `jarqa-studio-e2e-knowledge-control-${process.env.STUDIO_E2E_PORT_BASE ?? '8911'}.json`,
);
const control = (value: { recallDelayMs?: number; down?: boolean }) =>
  writeFileSync(CONTROL, JSON.stringify(value));
const SEEN = `${CONTROL}.seen.json`;
/** Recall requests the fake Hindsight saw aborted while on their way (K-240). */
const recallsAborted = (): number => {
  try {
    return (JSON.parse(readFileSync(SEEN, 'utf8')) as { recallsAborted: number }).recallsAborted;
  } catch {
    return 0;
  }
};

/**
 * The reads a `knowledge.*` event drops and asks again (cancel, then invalidate) and the
 * search the user cancels are reported by the browser as ERR_ABORTED: the intended paths.
 */
const DROPPED =
  /^requestfailed: (GET \/api\/knowledge\/[a-z/-]+[^ ]* |POST \/api\/knowledge\/(explore|reflect) )net::ERR_ABORTED$/;
const unexpected = (issues: { all(): string[] }) =>
  issues.all().filter((issue) => !DROPPED.test(issue));

const env = (over: Record<string, string> = {}) => ({
  ...knowledgeEnv(),
  STUDIO_E2E_KNOWLEDGE_CONTROL: CONTROL,
  STUDIO_E2E_KNOWLEDGE_AGENT: '1',
  ...over,
});

async function api<T>(studio: Backend, method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(`${studio.url}/api/knowledge${url}`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url} -> ${response.status} ${text}`);
  return JSON.parse(text) as T;
}

/** The Favoriler source (or another), imported into the fake bank by the real sync engine. */
async function syncedSource(
  studio: Backend,
  over?: Parameters<typeof createSource>[1],
): Promise<KnowledgeSource> {
  const source = await createSource(studio, over);
  const run = await api<KnowledgeSyncRun>(studio, 'POST', `/sources/${source.id}/sync`, {});
  await expect
    .poll(async () => (await api<KnowledgeSyncRun>(studio, 'GET', `/runs/${run.id}`)).status, {
      timeout: 20_000,
    })
    .toBe('completed');
  return source;
}

/** A conversation with the knowledge-aware fixture agent, its first reply settled. */
async function conversationWithAgent(studio: Backend, text: string): Promise<string> {
  const { status, body } = await postJson<{ conversation: { id: string } }>(
    `${studio.url}/api/conversations`,
    { text, clientRequestId: crypto.randomUUID(), agentId: KNOWLEDGE_AGENT_ID },
  );
  expect(status, `POST /api/conversations ${JSON.stringify(body)}`).toBeLessThan(300);
  await replySettled(studio.url, body.conversation.id);
  return body.conversation.id;
}

const QUESTION = 'Favori sınırı kuralı nedir?';

async function ask(page: Page, question: string = QUESTION): Promise<void> {
  await page.getByTestId('knowledge-explorer-question').fill(question);
  await page.getByTestId('knowledge-explorer-search').click();
}

test.beforeAll(() => writeKnowledgeFixture());
test.afterAll(() => {
  removeKnowledgeFixture();
  rmSync(CONTROL, { force: true });
  rmSync(SEEN, { force: true });
});
test.beforeEach(() => {
  control({});
  rmSync(SEEN, { force: true });
});
test.describe.configure({ timeout: 90_000 });

test.describe('Bilgi gezgini', () => {
  test.use({ studioEnv: env() });

  test('a search shows the cited documents as plain text; a document opens only on click', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    const documentReads: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/knowledge/gateway/document')
        documentReads.push(request.url());
    });
    await openKnowledge(page, 'explorer');
    await expect(page.getByTestId('knowledge-explorer-idle')).toBeVisible();
    await ask(page);

    const result = page.getByTestId('knowledge-explorer-result');
    await expect(result).toHaveAttribute('data-status', 'ok');
    await expect(page.getByTestId('knowledge-explorer-applied-mode')).toHaveAttribute(
      'data-value',
      'company_and_code_derived',
    );
    const documents = page.getByTestId('knowledge-explorer-document');
    await expect(documents.first()).toBeVisible();
    const kurallar = page.locator(
      '[data-testid="knowledge-explorer-document"][data-document-id="markdown/favoriler/kurallar.md"]',
    );
    await expect(kurallar.getByTestId('knowledge-explorer-document-title')).toHaveText(
      'Favori kuralları',
    );
    await expect(kurallar.getByTestId('knowledge-explorer-document-id')).toContainText(
      'markdown/favoriler/kurallar.md',
    );
    await expect(kurallar.getByTestId('knowledge-explorer-version')).toHaveText('3');
    // Company text is text: the link and the HTML in the document are neither link nor markup.
    const list = page.getByTestId('knowledge-explorer-documents');
    await expect(list).toContainText('evil.example');
    await expect(list.locator('a, img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as { __pwned?: unknown }).__pwned)).toBeUndefined();
    // Nothing of a document's stored text was read for the answer.
    expect(documentReads).toEqual([]);
    expect(blocking(await scan(page, 'knowledge-explorer'))).toEqual([]);
    await picture(page, 'explorer-results', page.getByTestId('knowledge-explorer-form-panel'));

    await kurallar.getByTestId('knowledge-explorer-open').click();
    const preview = page.getByTestId('knowledge-document-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('Bir kullanıcı en çok 200 ilan favorileyebilir');
    await expect(preview.locator('a, img')).toHaveCount(0);
    expect(documentReads).toHaveLength(1);
    expect(new URL(documentReads[0]!).searchParams.get('documentId')).toBe(
      'markdown/favoriler/kurallar.md',
    );
    expect(unexpected(issues)).toEqual([]);
  });

  test('a slow recall shows its real stages and the time passed, and a cancel stops it at the server too', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    control({ recallDelayMs: 6_000 });
    await openKnowledge(page, 'explorer');
    const explores: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/knowledge/explore')
        explores.push(request.postData() ?? '');
    });
    await ask(page);
    const progress = page.getByTestId('knowledge-explorer-progress');
    await expect(progress).toBeVisible();
    // K-241: the ask carries its own query id; the stages the server publishes under it are
    // drawn next to the time passed (permission filtering done, the documents being asked).
    expect(explores).toHaveLength(1);
    const queryId = (JSON.parse(explores[0]!) as { queryId?: string }).queryId;
    expect(queryId).toMatch(/^[0-9a-f-]{36}$/);
    const stage = (name: string) =>
      progress.locator(
        `[data-testid="knowledge-explorer-progress-stages-item"][data-stage="${name}"]`,
      );
    await expect(stage('permission_filtering')).toHaveAttribute('data-status', 'completed');
    await expect(stage('technical_docs')).toHaveAttribute('data-status', 'started');
    // The fixture has no Jira source: that stage is said to be skipped (no banks).
    await expect(stage('jira_records')).toHaveAttribute('data-status', 'skipped');
    // The server's limit (STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS, 30 s by default) is the scale.
    await expect(page.getByTestId('knowledge-explorer-progress-elapsed')).toHaveText(
      /^[1-9] \/ 120 sn$/,
      { timeout: 4_000 },
    );
    await expect(progress).toContainText('120 sn bekler');
    await picture(page, 'explorer-loading', page.getByTestId('knowledge-explorer-form-panel'));

    expect(recallsAborted()).toBe(0);
    await page.getByTestId('knowledge-explorer-progress-cancel').click();
    const cancelled = page.getByTestId('knowledge-explorer-cancelled');
    await expect(cancelled).toBeVisible();
    await expect(progress).toHaveCount(0);
    await expect(page.getByTestId('knowledge-explorer-search')).toBeEnabled();
    // K-240: the browser's abort closed the request; the gateway let go of Hindsight's recall,
    // and the stage it gave up on is told as cancelled (not "unavailable").
    await expect.poll(recallsAborted, { timeout: 5_000 }).toBeGreaterThan(0);
    await expect(
      cancelled.locator(
        '[data-testid="knowledge-explorer-cancelled-stages-item"][data-stage="technical_docs"]',
      ),
    ).toHaveAttribute('data-code', 'cancelled');
    await expect(cancelled).toContainText('İptal edildi');
    await expect(page.getByTestId('knowledge-explorer-slow')).toHaveCount(0);
    // Well past the slow answer: still nothing from it on screen.
    await page.waitForTimeout(7_000);
    await expect(page.getByTestId('knowledge-explorer-cancelled')).toBeVisible();
    await expect(page.getByTestId('knowledge-explorer-result')).toHaveCount(0);

    // A new question answers normally, under a new query id (the answer echoes it).
    control({});
    await ask(page);
    const result = page.getByTestId('knowledge-explorer-result');
    await expect(result).toHaveAttribute('data-status', 'ok');
    expect(explores).toHaveLength(2);
    const second = (JSON.parse(explores[1]!) as { queryId: string }).queryId;
    expect(second).not.toBe(queryId);
    await expect(result).toHaveAttribute('data-query-id', second);
    expect(unexpected(issues)).toEqual([]);
  });

  test('K-423: what one bank found is on screen while the next is searched; a stop keeps it and only the rest is asked again', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    await syncedSource(studio, {
      name: 'Mimari notları',
      dir: 'yerel',
      collection: 'yerel',
      scope: 'kb-yerel',
    });
    control({ recallDelayMs: 3_000 });
    await openKnowledge(page, 'explorer');
    await ask(page);
    // One bank at a time: the first answers after three seconds, the second is then on its way.
    const soFar = page.getByTestId('knowledge-explorer-so-far');
    await expect(soFar.getByTestId('knowledge-explorer-status')).toHaveText(
      '1 / 2 banka yanıt verdi, kalanlar aranıyor',
      { timeout: 10_000 },
    );
    await expect(page.getByTestId('knowledge-explorer-progress')).toBeVisible();
    await expect(page.getByTestId('knowledge-explorer-document').first()).toBeVisible();
    await expect(page.getByTestId('knowledge-explorer-result')).toHaveCount(0);
    await picture(page, 'explorer-so-far', page.getByTestId('knowledge-explorer-form-panel'));

    expect(recallsAborted()).toBe(0);
    await page.getByTestId('knowledge-explorer-progress-cancel').click();
    await expect(page.getByTestId('knowledge-explorer-cancelled')).toBeVisible();
    // The answer had begun: ending its body closes the request, and the second bank is let go.
    await expect.poll(recallsAborted, { timeout: 5_000 }).toBe(1);
    await expect(page.getByTestId('knowledge-explorer-answered')).toHaveText(
      '1 / 2 banka yanıt verdi',
    );
    await expect(page.getByTestId('knowledge-explorer-document').first()).toBeVisible();
    expect(blocking(await scan(page, 'knowledge-explorer'))).toEqual([]);
    await picture(page, 'explorer-stopped', page.getByTestId('knowledge-explorer-form-panel'));

    control({});
    await page.getByTestId('knowledge-explorer-ask-rest').click();
    await expect(page.getByTestId('knowledge-explorer-result')).toHaveAttribute(
      'data-status',
      'ok',
    );
    await expect(page.getByTestId('knowledge-explorer-ask-rest')).toHaveCount(0);
    // K-424: the server's own record of it. The bank that had answered came from the cache.
    const timings = await api<KnowledgeSearchTimings>(studio, 'GET', '/gateway/searches');
    expect(timings.items[0]!.banks.map((bank) => bank.status).sort()).toEqual(['cached', 'ok']);
    expect(unexpected(issues)).toEqual([]);
  });

  test('says "slow or unreachable" when Hindsight is down, and asks again on Retry', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    await openKnowledge(page, 'explorer');
    control({ down: true });
    await ask(page);
    const slow = page.getByTestId('knowledge-explorer-slow');
    await expect(slow).toBeVisible({ timeout: 20_000 });
    await expect(slow).toContainText('Bilgi şu an yavaş ya da erişilemez');
    await expect(slow).toHaveAttribute('data-kind', 'unreachable');
    await expect(page.getByTestId('knowledge-explorer-error')).toHaveCount(0);
    // Studio itself is fine: the page and the connection are up.
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    expect(blocking(await scan(page, 'knowledge-explorer'))).toEqual([]);
    await picture(page, 'explorer-unavailable', page.getByTestId('knowledge-explorer-form-panel'));

    control({});
    await page.getByTestId('knowledge-explorer-slow-retry').click();
    await expect(page.getByTestId('knowledge-explorer-result')).toHaveAttribute(
      'data-status',
      'ok',
    );
    await expect(slow).toHaveCount(0);
    // The 503 the gateway answered while Hindsight was down is the case under test.
    expect(
      unexpected(issues).filter(
        (issue) => !/^response: \S+ \/api\/knowledge\/\S+ -> 503$/.test(issue),
      ),
    ).toEqual([]);
  });
});

test.describe('Bilgi gezgini: the server’s recall limit', () => {
  test.use({ studioEnv: env({ STUDIO_KNOWLEDGE_RECALL_TIMEOUT_MS: '2000' }) });

  test('a recall past the limit is told as "slow", with the banks that timed out', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    control({ recallDelayMs: 5_000 });
    await openKnowledge(page, 'explorer');
    await ask(page);
    await expect(page.getByTestId('knowledge-explorer-progress-elapsed')).toHaveText(/\/ 2 sn$/);
    const slow = page.getByTestId('knowledge-explorer-slow');
    await expect(slow).toHaveAttribute('data-kind', 'slow', { timeout: 15_000 });
    await expect(page.getByTestId('knowledge-explorer-result')).toHaveAttribute(
      'data-status',
      'unavailable',
    );
    await expect(page.getByTestId('knowledge-explorer-failed-banks')).toContainText(
      'jqs-kb-favoriler',
    );
    expect(unexpected(issues)).toEqual([]);
  });
});

test.describe('Ayarlar: privacy mode and per-skill mode', () => {
  test.use({ studioEnv: env() });

  test('the default mode is company_and_code_derived; a change is saved and kept; a skill’s mode is one value everywhere', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    await openKnowledge(page, 'settings');
    const form = page.getByTestId('knowledge-settings-defaults');
    await expect(form).toHaveAttribute('data-mode', 'company_and_code_derived');
    await expect(page.getByTestId('knowledge-code-derived-active').first()).toBeVisible();
    const access = page.getByTestId('knowledge-settings-bank-access');
    await expect(access).toHaveAttribute('data-mode', 'company_and_code_derived');
    await expect(
      access.locator('[data-testid="knowledge-settings-bank"][data-bank="jqs-kb-favoriler"]'),
    ).toHaveAttribute('data-access', 'allowed');
    // Every skill of the library is listed, none has chosen a mode yet.
    const skill = (name: string) =>
      page.locator(`[data-testid="knowledge-settings-skill"][data-skill="${name}"]`);
    await expect(skill('form-validation')).toHaveAttribute('data-mode', 'none');
    await expect(skill('api-contract')).toHaveAttribute('data-mode', 'none');
    expect(blocking(await scan(page, 'knowledge-settings'))).toEqual([]);
    await picture(page, 'settings', form);

    // A mode chosen but not saved: the table previews it (K-242, `?privacyMode=`), says so, and
    // nothing is saved by it.
    const previews: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/knowledge/gateway/banks' && url.searchParams.has('privacyMode'))
        previews.push(url.search);
    });
    await page.getByTestId('knowledge-settings-mode-full_local').check();
    await expect(page.getByTestId('knowledge-settings-banks-preview')).toBeVisible();
    await expect(access).toHaveAttribute('data-preview', 'true');
    await expect(access).toHaveAttribute('data-mode', 'full_local');
    await expect(
      access.locator('[data-testid="knowledge-settings-bank"][data-bank="jqs-kb-favoriler"]'),
    ).toHaveAttribute('data-access', 'denied');
    expect(previews).toEqual(['?privacyMode=full_local']);
    expect((await api<KnowledgeSettings>(studio, 'GET', '/settings')).privacyMode).toBe(
      'company_and_code_derived',
    );
    await page.getByTestId('knowledge-settings-save').click();
    await expect(form).toHaveAttribute('data-mode', 'full_local');
    await expect(access).toHaveAttribute('data-mode', 'full_local');
    await expect(access).toHaveAttribute('data-preview', 'false');
    await expect(page.getByTestId('knowledge-settings-banks-preview')).toHaveCount(0);
    await expect(
      access.locator('[data-testid="knowledge-settings-bank"][data-bank="jqs-kb-favoriler"]'),
    ).toHaveAttribute('data-access', 'denied');
    expect((await api<KnowledgeSettings>(studio, 'GET', '/settings')).privacyMode).toBe(
      'full_local',
    );
    await page.reload();
    await expect(page.getByTestId('knowledge-settings-defaults')).toHaveAttribute(
      'data-mode',
      'full_local',
    );
    await expect(page.getByTestId('knowledge-settings-mode-full_local')).toBeChecked();

    // Per skill: chosen here, the same value on the skill's own page (one read, one key).
    await skill('form-validation').getByTestId('knowledge-settings-skill-mode').click();
    await page.getByRole('option', { name: 'Şirket bilgisi', exact: true }).click();
    await expect(skill('form-validation')).toHaveAttribute('data-mode', 'company_allowed');
    // K-243: the server lists every active skill, those that chose none with `null`.
    const modes = async () =>
      Object.fromEntries(
        (await api<KnowledgeSkillSettingList>(studio, 'GET', '/skills')).items.map((item) => [
          item.skill,
          item.privacyMode,
        ]),
      );
    expect(await modes()).toMatchObject({
      'form-validation': 'company_allowed',
      'api-contract': null,
    });
    await gotoConnected(page, '/skills/form-validation');
    await expect(page.getByTestId('skill-knowledge-company_allowed')).toBeChecked();
    // Controlled by the server's answer: checked once the PUT is answered.
    await page.getByTestId('skill-knowledge-none').click();
    await expect(page.getByTestId('skill-knowledge-none')).toBeChecked();
    // `null` keeps the skill listed, choosing none (not dropped from the list).
    await expect.poll(async () => (await modes())['form-validation']).toBeNull();
    await openKnowledge(page, 'settings');
    await expect(skill('form-validation')).toHaveAttribute('data-mode', 'none');
    await expect(skill('api-contract')).toHaveAttribute('data-mode', 'none');
    expect(unexpected(issues)).toEqual([]);
  });
});

test.describe('Skill Mode', () => {
  test.use({ studioEnv: env() });

  test('the "Şirket bilgisi" toggle is saved on the conversation and shown in the panel', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    const id = await conversationWithAgent(studio, 'Merhaba');
    await gotoConnected(page, `/c/${id}`);
    const toggle = page.getByTestId('knowledge-toggle');
    await expect(toggle).toHaveAttribute('data-state', 'on');
    await expect(page.getByTestId('knowledge-code-derived-icon')).toBeVisible();

    // The popover: mode in force, the banks as agents see them in THIS conversation's mode.
    await page.getByTestId('knowledge-settings').click();
    const popup = page.getByTestId('knowledge-settings-popup');
    await expect(popup).toBeVisible();
    await expect(popup.getByTestId('knowledge-banks-mode')).toHaveAttribute(
      'data-mode',
      'company_and_code_derived',
    );
    await expect(
      popup.locator('[data-testid="knowledge-banks"] [data-value="jqs-kb-favoriler"]'),
    ).toHaveText(/jqs-kb-favoriler/);
    // The popup fades in: the picture waits for it to be fully drawn.
    await expect(popup).toHaveCSS('opacity', '1');
    await picture(page, 'skill-mode-popover');
    // K-242: the chosen mode's banks are read at once (a preview while the save is on its way),
    // in the conversation's own read: `?conversationId=&privacyMode=`.
    const banksReads: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/knowledge/gateway/banks') banksReads.push(url.search);
    });
    await popup.getByTestId('knowledge-mode-full_local').click();
    await expect(popup.getByTestId('knowledge-mode-full_local')).toBeChecked();
    await expect(popup.getByTestId('knowledge-banks-mode')).toHaveAttribute(
      'data-mode',
      'full_local',
    );
    await expect(
      popup.locator('[data-testid="knowledge-banks"] [data-value="jqs-kb-favoriler"]'),
    ).toContainText('bu kipte kapalı');
    await expect(popup.getByTestId('knowledge-banks-mode')).toHaveAttribute(
      'data-preview',
      'false',
    );
    expect(banksReads).toContain(`?conversationId=${id}&privacyMode=full_local`);
    await page.keyboard.press('Escape');
    await expect(popup).toHaveCount(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute('data-state', 'off');
    const saved = await api<ConversationKnowledge>(studio, 'GET', `/conversations/${id}`);
    expect(saved.settings.enabled).toBe(false);
    expect(saved.overrides).toMatchObject({ enabled: false, privacyMode: 'full_local' });
    await page.reload();
    await expect(page.getByTestId('knowledge-toggle')).toHaveAttribute('data-state', 'off');

    await page.getByTestId('knowledge-settings').click();
    await page.getByTestId('knowledge-open-panel').click();
    const panel = page.getByTestId('knowledge-sources-panel');
    await expect(panel).toHaveAttribute('data-conversation', id);
    await expect(panel.getByTestId('knowledge-enabled')).toHaveAttribute('data-enabled', 'false');
    // Turned on again here, the panel follows (the setting is the server's, read again).
    await page.keyboard.press('Escape');
    await page.getByTestId('knowledge-toggle').click();
    await expect(page.getByTestId('knowledge-toggle')).toHaveAttribute('data-state', 'on');
    await expect(panel.getByTestId('knowledge-enabled')).toHaveAttribute('data-enabled', 'true');
    expect(unexpected(issues)).toEqual([]);
  });

  test('after a scripted run the panel lists the sources used; a plan chip opens the panel on that document', async ({
    page,
    studio,
    issues,
  }) => {
    await syncedSource(studio);
    const id = await conversationWithAgent(studio, 'Merhaba');
    await gotoConnected(page, `/c/${id}`);
    await expect(page.getByTestId('knowledge-toggle')).toHaveAttribute('data-state', 'on');
    // The knowledge step runs before the agent's turn (real gateway, fake Hindsight); the
    // scripted agent then submits a plan whose S1 cites K1.
    await sendMessage(
      studio.url,
      id,
      'Favori sınırı kuralları için test planı hazırla [[plan-knowledge]]',
    );
    await replySettled(studio.url, id);
    const knowledge = await api<ConversationKnowledge>(studio, 'GET', `/conversations/${id}`);
    expect(knowledge.usedSources.length).toBeGreaterThan(0);
    const k1 = knowledge.usedSources.find((source) => source.label === 'K1')!;
    expect(k1.via).toEqual(['context']);
    expect(k1.agents).toEqual([KNOWLEDGE_AGENT_ID]);

    // The plan the agent submitted rests on K1 (resolved by the server).
    const chip = page.locator('[data-testid="plan-knowledge-chip"][data-label="K1"]').first();
    await expect(chip).toBeVisible({ timeout: 15_000 });
    await expect(chip).toHaveAttribute('data-document', k1.document.documentId);
    await expect(page.getByTestId('scenario-knowledge').first()).toContainText(
      'Kaynak belgeye dayanıyor',
    );
    await chip.click();
    const panel = page.getByTestId('knowledge-sources-panel');
    await expect(panel).toHaveAttribute('data-conversation', id);
    const focus = panel.getByTestId('knowledge-document-focus');
    await expect(focus).toHaveAttribute('data-document', k1.document.documentId);
    await expect(focus.getByTestId('knowledge-trace-scenario').first()).toContainText('S1');
    // The sources this conversation gave the model, with the real stages of the last flow.
    const used = panel.locator(`[data-testid="knowledge-source"][data-label="K1"]`);
    await expect(used).toHaveAttribute('data-document', k1.document.documentId);
    await expect(panel.getByTestId('knowledge-source')).toHaveCount(knowledge.usedSources.length);
    await expect(
      panel.locator('[data-testid="knowledge-stages"] [data-stage="source_verification"]'),
    ).toHaveAttribute('data-status', 'completed');
    // #344: domain identification counts the task's terms (its documents are 0 there).
    await expect(
      panel.locator(
        '[data-testid="knowledge-stages"] [data-stage="domain_identification"] [data-testid="knowledge-stage-counts"]',
      ),
    ).toHaveText(/^terim [1-9]\d*$/);
    // No document text was read for any of it; only an explicit excerpt reads it.
    await expect(panel.getByTestId('knowledge-excerpt-text')).toHaveCount(0);
    expect(blocking(await scan(page, 'knowledge-sources-panel'))).toEqual([]);
    await picture(page, 'panel', panel);
    expect(unexpected(issues)).toEqual([]);
  });
});
