import { test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { cpSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KnowledgeSource,
  KnowledgeSyncRun,
  REVIEW_CRITICAL_SCREENS,
  REVIEW_PACKAGE_DIR,
  REVIEW_SCREENS,
  TaskGraph,
  type ReviewScreen,
  type TestRun,
} from '../../packages/contracts/src/index.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { conversationId, exchange, expectReply, send } from './helpers/chat.ts';
import { activePanel, postJson, workspace } from './helpers/faz3.ts';
import {
  createEnvironment,
  marker,
  openRunPanel,
  runPage,
  serverAssertions,
  startConversation,
  startTarget,
  stopRun,
  stopTarget,
  waitForRun,
} from './helpers/faz4.ts';
import { pickAgent } from './helpers/faz5.ts';
import { openReport } from './helpers/faz6.ts';
import { addConnection, linkedRun, readIssue, replySettled, sendMessage } from './helpers/faz7.ts';
import {
  declareProfile,
  KB_ROOT,
  knowledgeEnv,
  openKnowledge,
  removeKnowledgeFixture,
  writeKnowledgeFixture,
} from './helpers/faz73.ts';
import { KNOWLEDGE_AGENT_ID } from './helpers/fixture-library.ts';
import { expect, getJson, waitConnected } from './helpers/fixtures.ts';
import { SINGLE_PORT, SINGLE_PORT_URL } from './helpers/ports.ts';
import {
  makeDataDir,
  removeDataDir,
  REPO_ROOT,
  startBackend,
  type Backend,
} from './helpers/server.ts';

/**
 * FAZ 8 §15 (W7): the review package's 40 screenshots, `docs/review/phase-01-09/screenshots/`
 * `NN-<screen>-<desktop|mobile>.png` (NN = 1-based place in `REVIEW_SCREENS`). Every screen at
 * 1440 × 900, the 10 `REVIEW_CRITICAL_SCREENS` also at 390 × 844.
 *
 * Only on request: `STUDIO_REVIEW_SCREENSHOTS=1 ./pnpm test:e2e tests/e2e/47-review-screenshots.spec.ts`
 * (playwright.config.ts leaves this file out otherwise; it overwrites the deliverable set).
 *
 * One server for the whole file (the real server, scripted model: helpers/test-server.ts), with
 * synthetic data only: the fixture application "Pazar", the mock Jira (synthetic `DEMO-*` keys,
 * a Data Center PAT so no account e-mail is on screen), the in-process fake Hindsight with the
 * synthetic Markdown notes of FAZ 7.3 (bank prefix `t8`, secrets and personal data masked), FAZ 8
 * graphs and selections. Never the inbox, never a real Hindsight, never Claude. The images are
 * not scanned automatically (#412): each is checked by eye before it is committed.
 */

const OUT_DIR = path.join(REPO_ROOT, REVIEW_PACKAGE_DIR, 'screenshots');
const DESKTOP = { width: 1440, height: 900 } as const;
const MOBILE = { width: 390, height: 844 } as const;

/**
 * The synthetic notes are copied to a neutral directory: the source card shows its path, and the
 * per-user temp directory of the OS is not what a reviewer needs to see.
 */
const REVIEW_KB = path.join(
  realpathSync('/tmp'),
  `jarqa-studio-review-kb-${process.env.STUDIO_E2E_PORT_BASE ?? '8911'}`,
);

const CONTROL = path.join(
  os.tmpdir(),
  `jarqa-studio-e2e-knowledge-control-${process.env.STUDIO_E2E_PORT_BASE ?? '8911'}.json`,
);

test.use({ viewport: DESKTOP });
test.describe.configure({ timeout: 300_000 });

function fileOf(screen: ReviewScreen, viewport: 'desktop' | 'mobile'): string {
  const index = REVIEW_SCREENS.indexOf(screen) + 1;
  return path.join(OUT_DIR, `${String(index).padStart(2, '0')}-${screen}-${viewport}.png`);
}

/** Nothing on screen is loading, no toast covers it, fonts are in, no hover state. */
async function settle(page: Page, wait = 500): Promise<void> {
  const toasts = page.getByTestId('toast');
  for (let left = await toasts.count(); left > 0; left--) {
    const close = page.getByTestId('toast-close').first();
    if (await close.isVisible()) await close.click();
    else break;
  }
  await expect(toasts).toHaveCount(0, { timeout: 15_000 });
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const busy = [
            ...document.querySelectorAll(
              '[aria-busy="true"], [data-testid$="-loading"], [role="status"][aria-label="Yükleniyor"]',
            ),
          ];
          return busy.filter((node) => (node as HTMLElement).offsetParent !== null).length;
        }),
      { timeout: 30_000 },
    )
    .toBe(0);
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(wait);
}

/** Scrolls `part` to the top of its own scroller (not the app shell). */
async function bringUp(part: Locator, offset = 16): Promise<void> {
  await expect(part).toBeVisible({ timeout: 30_000 });
  await part.evaluate((node, gap) => {
    let box = node.parentElement;
    while (
      box &&
      !(box.scrollHeight > box.clientHeight && getComputedStyle(box).overflowY !== 'visible')
    )
      box = box.parentElement;
    if (box)
      box.scrollTop += node.getBoundingClientRect().top - box.getBoundingClientRect().top - gap;
  }, offset);
}

async function capture(
  page: Page,
  screen: ReviewScreen,
  viewport: 'desktop' | 'mobile',
  wait?: number,
): Promise<void> {
  const size = page.viewportSize();
  expect(size, `${screen}: viewport`).toEqual(viewport === 'desktop' ? DESKTOP : MOBILE);
  if (viewport === 'mobile')
    expect(REVIEW_CRITICAL_SCREENS as readonly string[], `${screen} is critical`).toContain(screen);
  await settle(page, wait);
  await page.screenshot({ path: fileOf(screen, viewport) });
}

async function phone(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: MOBILE,
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 1,
    baseURL: SINGLE_PORT_URL,
    locale: 'tr-TR',
  });
  return { context, page: await context.newPage() };
}

async function go(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await waitConnected(page);
}

/* ------------------------------------------------------------------ shared state */

interface State {
  studio: Backend;
  dataDir: string;
  /** Run of `[[run-public-fail]]` linked to DEMO-1: one failed test with shareable evidence. */
  failed: { run: TestRun; conversationId: string };
  /** `[[run-api]]`: one passed, one failed API test. */
  api: TestRun;
  /** `[[run-planned]]`: R1 verified, R2 planned not run, R3 not covered. */
  planned: TestRun;
  /** `[[run-mixed]]`: browser, API and browser steps; passed. */
  mixed: TestRun;
  /** Skill with two revisions (the second adds a rule). */
  skillName: string;
  /** Conversation with DEMO-6 read (scope and risk) — the Jira analysis. */
  jiraConversation: string;
  /** Conversation of the knowledge-aware agent whose plan cites company knowledge. */
  knowledgeConversation: string;
  /** Conversation with a plain exchange and a rich (Markdown) answer. */
  chatConversation: string;
}

let state: State | undefined;
let target: TargetApp | undefined;
const S = (): State => {
  if (state === undefined) throw new Error('setup did not run');
  return state;
};

async function api<T>(studio: Backend, method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(`${studio.url}${url}`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url} -> ${response.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const RULE = 'Stokta olmayan ürün sepete eklenemez.';
const SKILL_NAME = 'sepet-kontrolleri';

function skillMarkdown(rules: string[]): string {
  return `---
name: ${SKILL_NAME}
description: Sepet akışının kurallarını sınar.
metadata:
  studio-title: Sepet Kontrolleri
  studio-version: 1.0.0
  studio-domain: web-ui
  studio-tags: "sepet, form"
  studio-task-types: "ui_test"
---

# Sepet Kontrolleri

## Amaç
Sepete ekleme ve çıkarma davranışını sınamak.

## İş akışı
1. **Envanter** (zorunlu) — Sınanacak öğeleri listele.
2. **Senaryolar** — Olumlu ve olumsuz senaryoları yaz.
3. **Kanıt** — Her senaryonun ekran görüntüsünü ve doğrulama çıktısını topla.

## Kurallar
${rules.map((rule) => `- ${rule}`).join('\n')}
`;
}

/** A run started the way a user words it, the scripted marker after the words. */
async function namedRun(
  baseUrl: string,
  words: string,
  name: Parameters<typeof marker>[0],
  until: (run: TestRun) => boolean = (run) =>
    ['completed', 'cancelled', 'failed', 'error'].includes(run.state),
): Promise<TestRun> {
  const conversation = await startConversation(baseUrl, `${words} ${marker(name)}`);
  return waitForRun(baseUrl, conversation, until, 120_000);
}

async function setup(): Promise<State> {
  writeKnowledgeFixture();
  rmSync(REVIEW_KB, { recursive: true, force: true });
  cpSync(KB_ROOT, REVIEW_KB, { recursive: true });
  writeFileSync(CONTROL, JSON.stringify({}));
  mkdirSync(OUT_DIR, { recursive: true });
  const dataDir = await makeDataDir();
  const studio = await startBackend({
    port: SINGLE_PORT,
    dataDir,
    jira: true,
    env: {
      ...knowledgeEnv(),
      STUDIO_KNOWLEDGE_ROOTS: REVIEW_KB,
      STUDIO_KNOWLEDGE_BANK_PREFIX: 't8',
      STUDIO_E2E_KNOWLEDGE_CONTROL: CONTROL,
      STUDIO_E2E_KNOWLEDGE_AGENT: '1',
      STUDIO_E2E_FAZ8: '1',
    },
  });

  // Environment and Jira (Data Center PAT: no account e-mail anywhere).
  await createEnvironment(studio.url);
  await addConnection(studio, 'data_center', { accountLabel: 'Sahte Jira (Data Center)' });

  // Company knowledge: the synthetic notes, masked, imported through the real sync engine.
  const source = KnowledgeSource.parse(
    await api(studio, 'POST', '/api/knowledge/sources', {
      kind: 'markdown',
      name: 'Favoriler bilgi notları',
      location: { type: 'directory', path: path.join(REVIEW_KB, 'favoriler') },
      collection: 'favoriler',
      scope: 'kb-favoriler',
      area: 'business_rules',
      contentPolicy: 'external_model_allowed',
      options: { maskSecrets: true, maskPersonalData: true },
    }),
  );
  const sync = KnowledgeSyncRun.parse(
    await api(studio, 'POST', `/api/knowledge/sources/${source.id}/sync`, {}),
  );
  await expect
    .poll(
      async () =>
        KnowledgeSyncRun.parse(await api(studio, 'GET', `/api/knowledge/runs/${sync.id}`)).status,
      { timeout: 60_000 },
    )
    .toBe('completed');
  await declareProfile(studio, 'subscription');

  // Skill with two revisions.
  await api(studio, 'POST', '/api/skills', {
    markdown: skillMarkdown(['Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.']),
  });
  await api(studio, 'PUT', `/api/skills/${SKILL_NAME}`, {
    markdown: skillMarkdown(['Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.', RULE]),
    baseRevision: 1,
    note: 'Stok kuralı eklendi',
  });

  // Runs of the real engine against "Pazar".
  const linked = await linkedRun(studio);
  const apiRun = await namedRun(studio.url, 'Pazar API uçlarını sözleşmeye göre sına', 'run-api');
  const planned = await namedRun(
    studio.url,
    'Giriş gereksinimlerini plana göre sına',
    'run-planned',
  );
  const mixed = await namedRun(studio.url, 'İlan sayfasını arayüz ve API ile sına', 'run-mixed');

  // Jira analysis: DEMO-6 read into a conversation.
  const jiraConversation = await startConversation(studio.url, 'DEMO-6 kaydını analiz edelim');
  await replySettled(studio.url, jiraConversation);
  await readIssue(studio.url, 'DEMO-6', { conversationId: jiraConversation });

  // Knowledge-aware conversation: the knowledge step, then a plan citing K1.
  const created = await postJson<{ conversation: { id: string } }>(
    `${studio.url}/api/conversations`,
    {
      text: 'Favori sınırı kuralını öğrenelim',
      clientRequestId: crypto.randomUUID(),
      agentId: KNOWLEDGE_AGENT_ID,
    },
  );
  expect(created.status).toBeLessThan(300);
  const knowledgeConversation = created.body.conversation.id;
  await replySettled(studio.url, knowledgeConversation);
  await sendMessage(
    studio.url,
    knowledgeConversation,
    'Favori sınırı kuralları için test planı hazırla [[plan-knowledge]]',
  );
  await replySettled(studio.url, knowledgeConversation);

  // A plain conversation with a rich answer.
  const chat = await postJson<{ conversation: { id: string } }>(`${studio.url}/api/conversations`, {
    text: 'Giriş formu için hangi testleri önerirsin?',
    clientRequestId: crypto.randomUUID(),
  });
  expect(chat.status).toBeLessThan(300);
  const chatConversation = chat.body.conversation.id;
  await replySettled(studio.url, chatConversation);
  await sendMessage(
    studio.url,
    chatConversation,
    'Giriş formu için test planı çıkar, eksik bilgiyi bana sor [[plan]] [[ask]]',
  );
  await replySettled(studio.url, chatConversation);

  return {
    studio,
    dataDir,
    failed: { run: linked.run, conversationId: linked.conversationId },
    api: apiRun,
    planned,
    mixed,
    skillName: SKILL_NAME,
    jiraConversation,
    knowledgeConversation,
    chatConversation,
  };
}

test.beforeAll(async () => {
  test.setTimeout(600_000);
  target = await startTarget();
  state = await setup();
});

test.afterAll(async () => {
  const current = state;
  state = undefined;
  if (current) {
    await current.studio.stop();
    await removeDataDir(current.dataDir);
  }
  await stopTarget(target);
  target = undefined;
  removeKnowledgeFixture();
  rmSync(REVIEW_KB, { recursive: true, force: true });
  rmSync(CONTROL, { force: true });
  rmSync(`${CONTROL}.seen.json`, { force: true });
});

/* ------------------------------------------------------------------ screens */

test('01 landing', async ({ page, browser }) => {
  await go(page, '/');
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await capture(page, 'landing', 'desktop');
  const mobile = await phone(browser);
  await go(mobile.page, '/');
  await expect(mobile.page.getByTestId('composer-input')).toBeVisible();
  await capture(mobile.page, 'landing', 'mobile');
  await mobile.context.close();
});

test('02 skill-mode: the agent and skill selection of a task', async ({ page }) => {
  await go(page, '/');
  await exchange(page, 'Giriş formunu test etmek istiyorum', 1);
  await conversationId(page);
  await page.getByTestId('composer-input').fill('Giriş formunun doğrulamasını test et');
  await page.getByTestId('composer-more').click();
  await page.getByRole('menuitem', { name: /ajan ve skill seç/i }).click();
  const panel = activePanel(page).getByTestId('task-selection');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId('selection-steps').locator('li').first()).toBeVisible();
  await capture(page, 'skill-mode', 'desktop');
});

test('03 conversation', async ({ page, browser }) => {
  const id = S().chatConversation;
  await go(page, `/c/${id}`);
  await expect(page.locator('[data-testid="message"][data-role="assistant"]')).toHaveCount(2);
  await capture(page, 'conversation', 'desktop');
  const mobile = await phone(browser);
  await go(mobile.page, `/c/${id}`);
  await expect(mobile.page.locator('[data-testid="message"][data-role="assistant"]')).toHaveCount(
    2,
  );
  await capture(mobile.page, 'conversation', 'mobile');
  await mobile.context.close();
});

test('04 claude-connection: the scripted provider, connected, with a connection test', async ({
  page,
}) => {
  await go(page, '/connections');
  const probe = page.getByTestId('provider-claude-local-test');
  await expect(probe).toBeEnabled({ timeout: 30_000 });
  await probe.click();
  await page.getByTestId('provider-claude-local-test-confirm-accept').click();
  await expect(page.getByTestId('provider-claude-local-test-result')).toBeVisible({
    timeout: 30_000,
  });
  await bringUp(page.getByTestId('providers-panel'));
  await capture(page, 'claude-connection', 'desktop');
});

test('05 agents', async ({ page }) => {
  await go(page, '/agents');
  await expect(page.getByTestId('agent-list').locator('> li').first()).toBeVisible();
  await capture(page, 'agents', 'desktop');
});

test('06 agent-details', async ({ page }) => {
  await go(page, '/agents/ui-test-expert');
  await expect(page.getByTestId('agent-detail-page')).toBeVisible();
  await capture(page, 'agent-details', 'desktop');
});

test('07 custom-agent-creation: the create form, filled in', async ({ page }) => {
  await go(page, '/agents');
  await page.getByTestId('agent-create-open').click();
  await expect(page.getByTestId('agent-create-form')).toBeVisible();
  await page.getByTestId('agent-create-name').fill('Sepet Uzmanı');
  await page.getByTestId('agent-create-id').fill('sepet-uzmani');
  await page.getByTestId('agent-create-role').fill('Sepet akışı test uzmanı');
  await page.getByTestId('agent-create-description').fill('Sepet akışlarının testlerini tasarlar.');
  await page
    .getByTestId('agent-create-instructions')
    .fill('Sepet akışını adım adım çıkar; her kuralı ayrı senaryoda sına.');
  await expect(page.getByTestId('agent-create-submit')).toBeEnabled();
  await capture(page, 'custom-agent-creation', 'desktop');
});

test('08 skill-library', async ({ page }) => {
  await go(page, '/skills');
  await expect(page.getByTestId(`skill-row-${S().skillName}`)).toBeVisible();
  await capture(page, 'skill-library', 'desktop');
});

test('09 skill-editor: the rules of a skill in the visual editor', async ({ page }) => {
  await go(page, `/skills/${S().skillName}`);
  await expect(page.getByTestId('skill-workspace')).toBeVisible();
  await page.getByTestId('skill-tab-rules').click();
  await expect(page.getByTestId('skill-view-rules')).toContainText(RULE);
  // A rule added in the visual editor and not saved yet: the save bar shows the change.
  const add = page.getByTestId('add-item-rules');
  await add.getByRole('textbox').fill('Sepetteki ürün adedi stoktan fazla olamaz.');
  await add.getByRole('button').click();
  await expect(page.getByTestId('skill-save-bar')).toBeVisible();
  await capture(page, 'skill-editor', 'desktop');
});

test('10 skill-version-diff: revision 1 against revision 2', async ({ page }) => {
  await go(page, `/skills/${S().skillName}`);
  await page.getByTestId('skill-tab-history').click();
  await expect(page.getByTestId('revision-2')).toContainText('Stok kuralı eklendi');
  await page.getByTestId('compare-1').click();
  await expect(page.getByTestId('diff-view')).toContainText(RULE);
  await capture(page, 'skill-version-diff', 'desktop');
});

test('11 skill-workflow', async ({ page }) => {
  await go(page, `/skills/${S().skillName}`);
  await page.getByTestId('skill-tab-workflow').click();
  await expect(page.getByTestId('skill-tab-workflow')).toHaveAttribute('aria-selected', 'true');
  await capture(page, 'skill-workflow', 'desktop');
});

/**
 * A plan and a run with a failed check, started from Skill Mode; the reply has ended. The
 * workspace fills from the events this page saw, so each viewport runs its own task.
 */
async function runInChat(page: Page): Promise<string> {
  await go(page, '/');
  await pickAgent(page, /UI Test Expert/);
  await send(page, `İlan sayfasını planla ve sına [[plan]] ${marker('run-public-fail')}`);
  await expectReply(page, 1, 'completed', 120_000);
  return conversationId(page);
}

/** On a phone: the panel view of the conversation. */
async function panelView(page: Page): Promise<void> {
  await page.getByTestId('view-panel').click();
  await expect(page.getByTestId('view-panel')).toHaveAttribute('aria-pressed', 'true');
}

test('12 dynamic-workspace: plan, run and failure analysis next to the conversation', async ({
  page,
  browser,
}) => {
  await runInChat(page);
  await expect(workspace(page).locator('[role="tab"]').nth(2)).toBeVisible();
  await capture(page, 'dynamic-workspace', 'desktop');
  const mobile = await phone(browser);
  await runInChat(mobile.page);
  await panelView(mobile.page);
  await expect(workspace(mobile.page).locator('[role="tab"]').nth(2)).toBeVisible();
  await capture(mobile.page, 'dynamic-workspace', 'mobile');
  await mobile.context.close();
});

test('13 live-browser: a working run with its live frame', async ({ page, browser }) => {
  const { studio } = S();
  const run = await namedRun(
    studio.url,
    'İlan sayfasını açık tut ve gözle',
    'run-hold',
    (r) => r.state === 'running',
  );
  try {
    await go(page, `/runs/${run.id}`);
    await expect(runPage(page)).toHaveAttribute('data-run-id', run.id);
    const live = activePanel(page).getByTestId('live-browser');
    await expect(live).toHaveAttribute('data-live', 'true', { timeout: 30_000 });
    const frame = activePanel(page).getByTestId('live-frame');
    await expect
      .poll(() => frame.evaluate((node) => (node as HTMLImageElement).naturalWidth), {
        timeout: 30_000,
      })
      .toBeGreaterThan(300);
    await capture(page, 'live-browser', 'desktop', 300);

    const mobile = await phone(browser);
    await go(mobile.page, `/runs/${run.id}`);
    await mobile.page.getByTestId('run-open-live_browser').scrollIntoViewIfNeeded();
    await mobile.page.getByTestId('run-open-live_browser').click();
    const mframe = activePanel(mobile.page).getByTestId('live-frame');
    await expect
      .poll(() => mframe.evaluate((node) => (node as HTMLImageElement).naturalWidth), {
        timeout: 30_000,
      })
      .toBeGreaterThan(300);
    await capture(mobile.page, 'live-browser', 'mobile', 300);
    await mobile.context.close();
  } finally {
    await stopRun(studio.url, run.id);
  }
});

test('14 api-inspector', async ({ page }) => {
  const { api: run } = S();
  await go(page, `/runs/${run.id}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', run.id);
  await openRunPanel(page, 'api_inspector');
  const rows = activePanel(page).getByTestId('api-list').locator('[data-evidence]');
  await expect(rows.first()).toBeVisible();
  await rows.first().click();
  await expect(activePanel(page).getByTestId('api-request')).toBeVisible();
  await capture(page, 'api-inspector', 'desktop');
});

test('15 multi-agent-execution: two agents at work at once', async ({ page, browser }) => {
  const { studio } = S();
  await go(page, '/');
  const reply = await exchange(page, 'İlan sayfasını iki uzmana paylaştır [[graph-hold]]', 1);
  const conversation = await conversationId(page);
  // The scripted marker must not show in the title of a review screenshot.
  const renamed = await fetch(`${studio.url}/api/conversations/${conversation}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'İlan sayfası: iki uzmana paylaştırma' }),
  });
  expect(renamed.ok).toBe(true);
  await expect(page.getByText('İlan sayfası: iki uzmana paylaştırma').first()).toBeVisible();
  await reply.getByTestId('open-graph').click();
  const panel = page.getByTestId('multi-agent-panel');
  await expect(panel).toBeVisible();
  const { body } = await getJson<{ items: unknown[] }>(
    `${studio.url}/api/conversations/${conversation}/graphs`,
  );
  const graph = TaskGraph.parse(body.items[0]);
  try {
    await panel.getByTestId('graph-start').click();
    await expect(panel.getByTestId('graph-status')).toHaveAttribute('data-status', 'running');
    for (const id of ['hold-ui', 'hold-api'])
      await expect(
        panel.locator(`[data-testid="graph-task"][data-task-id="${id}"]`),
      ).toHaveAttribute('data-status', 'running');
    // The panel was opened by hand; back to automatic, the workspace shows the parallel view.
    const auto = workspace(page).getByTestId('follow-auto');
    if (await auto.isVisible()) await auto.click();
    await expect(page.getByTestId('multi-agent-panel')).toBeVisible();
    await capture(page, 'multi-agent-execution', 'desktop', 300);

    // The phone opens the same graph from the reply that planned it.
    const mobile = await phone(browser);
    await go(mobile.page, `/c/${conversation}`);
    await mobile.page.getByTestId('open-graph').first().click();
    if (await mobile.page.getByTestId('view-panel').isVisible()) {
      const pressed = await mobile.page.getByTestId('view-panel').getAttribute('aria-pressed');
      if (pressed !== 'true') await panelView(mobile.page);
    }
    const mpanel = mobile.page.getByTestId('multi-agent-panel');
    await expect(mpanel).toBeVisible({ timeout: 30_000 });
    await expect(mpanel.getByTestId('graph-status')).toHaveAttribute('data-status', 'running');
    await capture(mobile.page, 'multi-agent-execution', 'mobile', 300);
    await mobile.context.close();
  } finally {
    await fetch(`${studio.url}/api/graphs/${graph.id}/cancel`, { method: 'POST' }).then((r) =>
      r.arrayBuffer(),
    );
  }
});

test('16 execution-timeline: browser and API steps of one run', async ({ page }) => {
  const { mixed } = S();
  await go(page, `/runs/${mixed.id}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', mixed.id);
  await openRunPanel(page, 'execution_timeline');
  await expect(activePanel(page).getByTestId('timeline-step').nth(5)).toBeVisible();
  await capture(page, 'execution-timeline', 'desktop');
});

test('17 assertions: tests and their checks', async ({ page }) => {
  const { api: run } = S();
  await go(page, `/runs/${run.id}`);
  await openRunPanel(page, 'test_matrix');
  await expect(activePanel(page).getByTestId('test-matrix')).toBeVisible();
  await expect(activePanel(page)).toContainText('Sağlık ucu 404 döner');
  await capture(page, 'assertions', 'desktop');
});

async function openFailed(page: Page, open = true): Promise<string> {
  const { studio, failed } = S();
  const assertion = (await serverAssertions(studio.url, failed.run.id)).find(
    (item) => item.status === 'failed',
  )!;
  await go(page, `/runs/${failed.run.id}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', failed.run.id);
  const item = page.getByTestId(`run-failed-assertion-${assertion.id}`);
  await item.scrollIntoViewIfNeeded();
  if (!open) return assertion.id;
  await item.getByTestId('run-failed-assertion-open').click();
  await expect(activePanel(page).locator(`[data-assertion="${assertion.id}"]`)).toHaveAttribute(
    'data-status',
    'failed',
  );
  return assertion.id;
}

test('18 failed-test: a failed check with its evidence', async ({ page, browser }) => {
  await openFailed(page);
  await page.getByTestId('run-summary-result').scrollIntoViewIfNeeded();
  await capture(page, 'failed-test', 'desktop');
  const mobile = await phone(browser);
  await openFailed(mobile.page);
  await capture(mobile.page, 'failed-test', 'mobile');
  await mobile.context.close();
});

async function openEvidence(page: Page): Promise<void> {
  // Straight to the evidence: on a phone an opened panel is a layer over the run screen.
  const id = await openFailed(page, false);
  await page
    .getByTestId(`run-failed-assertion-${id}`)
    .getByTestId('run-failed-assertion-evidence')
    .click();
  await expect(activePanel(page).getByTestId('evidence-detail')).toBeVisible();
  const image = activePanel(page).getByTestId('evidence-image');
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(300);
}

test('19 evidence-viewer: the screenshot the engine took at the failed check', async ({
  page,
  browser,
}) => {
  await openEvidence(page);
  await capture(page, 'evidence-viewer', 'desktop');
  const mobile = await phone(browser);
  await openEvidence(mobile.page);
  await capture(mobile.page, 'evidence-viewer', 'mobile');
  await mobile.context.close();
});

test('20 runs', async ({ page }) => {
  await go(page, '/runs');
  await expect(page.getByTestId('run-list').locator('> li').nth(3)).toBeVisible();
  await capture(page, 'runs', 'desktop');
});

test('21 reports', async ({ page, browser }) => {
  await go(page, '/reports');
  await expect(page.locator('[data-testid^="report-row-"]').first()).toBeVisible();
  await capture(page, 'reports', 'desktop');
  const mobile = await phone(browser);
  await go(mobile.page, '/reports');
  await expect(mobile.page.locator('[data-testid^="report-row-"]').first()).toBeVisible();
  await capture(mobile.page, 'reports', 'mobile');
  await mobile.context.close();
});

test('22 jira-integration: the Jira card, connected to the mock site', async ({ page }) => {
  await go(page, '/connections');
  const card = page.getByTestId('jira-panel');
  await expect(card.locator('li[data-state="connected"]')).toBeVisible({ timeout: 30_000 });
  await bringUp(card);
  await capture(page, 'jira-integration', 'desktop');
});

test('23 jira-analysis: criteria, scope and risk of a read issue', async ({ page }) => {
  await go(page, `/c/${S().jiraConversation}`);
  const card = page.locator('[data-testid="jira-card"][data-key="DEMO-6"]');
  await card.getByTestId('jira-card-open').click();
  const shown = workspace(page).locator(
    '[data-testid="jira-panel"][data-issue-key="DEMO-6"]:visible',
  );
  await expect(shown).toHaveCount(1);
  await expect(shown.getByTestId('jira-risk-level')).toBeVisible();
  await bringUp(shown.getByTestId('jira-scope'));
  await capture(page, 'jira-analysis', 'desktop');
});

test('24 coverage-matrix: requirement → scenario → test traceability of a report', async ({
  page,
}) => {
  await openReport(page, S().planned.id);
  await bringUp(page.getByTestId('report-trace'));
  await capture(page, 'coverage-matrix', 'desktop');
});

/** The overview's totals: sources, documents in the banks, kinds, banks, the last sync. */
async function overviewTotals(page: Page): Promise<void> {
  await openKnowledge(page);
  await expect(page.getByTestId('knowledge-overview-sources')).toHaveText('1 kaynak · 1 etkin');
  await expect(page.getByTestId('knowledge-overview-documents')).toHaveText('4');
  await bringUp(page.getByTestId('knowledge-overview-totals'));
}

test('25 knowledge-overview', async ({ page, browser }) => {
  await overviewTotals(page);
  await capture(page, 'knowledge-overview', 'desktop');
  const mobile = await phone(browser);
  await overviewTotals(mobile.page);
  await capture(mobile.page, 'knowledge-overview', 'mobile');
  await mobile.context.close();
});

test('26 knowledge-sources', async ({ page }) => {
  await openKnowledge(page, 'sources');
  await expect(page.locator('[data-source-name="Favoriler bilgi notları"]')).toHaveAttribute(
    'data-status',
    /.+/,
  );
  await capture(page, 'knowledge-sources', 'desktop');
});

test('27 knowledge-explorer: a question answered from the synced notes', async ({ page }) => {
  await openKnowledge(page, 'explorer');
  await page.getByTestId('knowledge-explorer-question').fill('Favori sınırı kuralı nedir?');
  await page.getByTestId('knowledge-explorer-search').click();
  await expect(page.getByTestId('knowledge-explorer-result')).toHaveAttribute('data-status', 'ok', {
    timeout: 60_000,
  });
  await expect(page.getByTestId('knowledge-explorer-document').first()).toBeVisible();
  await bringUp(page.getByTestId('knowledge-explorer-result'));
  await capture(page, 'knowledge-explorer', 'desktop');
});

test('28 hindsight-dashboard: Hindsight health, profile and the knowledge gateway', async ({
  page,
}) => {
  // The overview's first cards: Hindsight and its LLM profile (declared = observed: verified),
  // then the knowledge gateway's status.
  await openKnowledge(page);
  const health = page.getByTestId('knowledge-health');
  await expect(health).toHaveAttribute('data-verified', 'true');
  await expect(page.getByTestId('knowledge-gateway')).toBeVisible();
  await bringUp(health);
  await capture(page, 'hindsight-dashboard', 'desktop');
});

test('29 knowledge-aware-execution: the sources a task used', async ({ page }) => {
  await go(page, `/c/${S().knowledgeConversation}`);
  // The plan the agent submitted, opened from its card in the conversation.
  await page.getByTestId('draft-ref-open').last().click();
  const chip = page.locator('[data-testid="plan-knowledge-chip"][data-label="K1"]').first();
  await expect(chip).toBeVisible({ timeout: 30_000 });
  await chip.click();
  const panel = page.getByTestId('knowledge-sources-panel');
  await expect(panel.getByTestId('knowledge-source').first()).toBeVisible();
  await expect(
    panel.locator('[data-testid="knowledge-stages"] [data-stage="source_verification"]'),
  ).toHaveAttribute('data-status', 'completed');
  await capture(page, 'knowledge-aware-execution', 'desktop');
});

async function showReport(page: Page): Promise<void> {
  // FAZ 5: the run's end shows its summary and opens no other tab; the report is opened from
  // the summary, as a user does.
  const open = workspace(page).getByTestId('run-summary-open-report');
  await expect(open).toBeVisible({ timeout: 30_000 });
  await open.click();
  await expect(workspace(page).getByRole('tab', { name: /^Rapor/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  const viewer = workspace(page).getByTestId('report-viewer');
  await expect(viewer).toHaveAttribute('data-final', 'true', { timeout: 30_000 });
}

test('30 final-report: the report of a finished run in the workspace', async ({
  page,
  browser,
}) => {
  const id = await runInChat(page);
  await showReport(page);
  await capture(page, 'final-report', 'desktop');
  const mobile = await phone(browser);
  await runInChat(mobile.page);
  await panelView(mobile.page);
  await showReport(mobile.page);
  await capture(mobile.page, 'final-report', 'mobile');
  await mobile.context.close();
  // The run behind it ended as the server says.
  const runs = await waitForRun(S().studio.url, id, (run) => run.state === 'completed');
  expect(runs.result).toBe('failed');
});
