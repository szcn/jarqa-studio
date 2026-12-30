import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  AgentDetail,
  TestRunListResponse,
  WorkspaceLayoutsSummary,
} from '../../packages/contracts/src/index.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { conversationId, exchange } from './helpers/chat.ts';
import { agentTab, expectNoSidewaysScroll, postJson } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  startRun,
  startTarget,
  stopRun,
  stopTarget,
} from './helpers/faz4.ts';
import { knowledgeEnv, removeKnowledgeFixture, writeKnowledgeFixture } from './helpers/faz73.ts';
import { addConnection, replySettled, sendMessage } from './helpers/faz7.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';
import { REPO_ROOT } from './helpers/server.ts';

/**
 * FAZ 7.1 reviewer B (frontend & UX) fixes, in the browser against the production build, the
 * real server, the scripted model, "Pazar" and (where needed) the mock Jira:
 *  - B71-01 /reports is the index of the reports of ended runs, as the server lists them;
 *  - B71-02 Settings › reset layout is stored on the server and survives a reload; it is
 *    offered when /settings is opened directly and the server holds a changed layout;
 *  - B71-03 "+" › "Jira kaydı ekle" puts the Jira template in, key placeholder selected;
 *  - B71-04 a proposal for an issue not read in the conversation says so, not "no connection";
 *  - B71-05 an inline confirmation gives focus back to its trigger on Esc;
 *  - B71-06 the send button does not move when the first key is typed; in a conversation with
 *    a long agent name (company knowledge off and on) the toolbar stays one row, the name cut;
 *  - B71-12 the mobile menu button says whether the menu is open;
 *  - B71-16 a detail page names its item in the document title;
 *  - B71-17 an agent trial asks before the model call.
 * Pictures go to docs/screenshots/phase-07-1 (prefix `ux-`) with STUDIO_UPDATE_SCREENSHOTS=1,
 * otherwise to test-results/screenshots.
 */
test.describe.configure({ timeout: 150_000 });

const SHOT_DIR =
  process.env.STUDIO_UPDATE_SCREENSHOTS === '1'
    ? path.join(REPO_ROOT, 'docs/screenshots/phase-07-1')
    : path.join(REPO_ROOT, 'test-results/screenshots');
mkdirSync(SHOT_DIR, { recursive: true });
const shot = (name: string, size: string) => path.join(SHOT_DIR, `ux-${name}-${size}.png`);

const SIZES = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
] as const;

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

const layouts = async (baseUrl: string) =>
  WorkspaceLayoutsSummary.parse((await getJson(`${baseUrl}/api/workspace-layouts`)).body);

/* ------------------------------------------------------------------ B71-01 */

test.describe('B71-01 reports index', () => {
  let target: TargetApp | undefined;
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });

  test('lists the reports of ended runs, newest first, with verdict, report link and exports; a live run is not listed', async ({
    page,
    studio,
  }) => {
    // Fresh: the honest empty state, no phase label.
    await gotoConnected(page, '/reports');
    await expect(page.getByTestId('reports-empty')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('reports-empty', '1440x900') });

    await createEnvironment(studio.url);
    const older = await finishedRun(studio.url, 'run-login-fail');
    const newer = await finishedRun(studio.url, 'run-api');
    const live = await startRun(studio.url, 'run-hold');
    const ended = TestRunListResponse.parse(
      (await getJson(`${studio.url}/api/test-runs?phase=ended&includeTotal=1`)).body,
    );
    expect(ended.items.map((run) => run.id)).toEqual([newer.id, older.id]);

    await gotoConnected(page, '/reports');
    const rows = page.getByTestId('report-list').locator('> li');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute('data-testid', `report-row-${newer.id}`);
    await expect(rows.nth(1)).toHaveAttribute('data-testid', `report-row-${older.id}`);
    await expect(page.getByTestId(`report-row-${live.id}`)).toHaveCount(0);
    await expect(page.getByTestId('reports-shown')).toHaveAttribute('data-total', '2');
    const main = page.locator('main');
    await expect(main).not.toContainText(/FAZ \d|Henüz hazır değil|henüz üretilmiş/);
    await expect(page.getByTestId('page-phase')).toHaveCount(0);

    // Each row carries the server's verdict, and its exports are the report's own files.
    for (const item of ended.items) {
      const row = page.getByTestId(`report-row-${item.id}`);
      await expect(row).toHaveAttribute('data-verdict', item.verdict ?? 'none');
      await expect(row.getByTestId('report-link')).toHaveText(item.title);
      for (const format of ['json', 'html'] as const) {
        const href = await row.getByTestId(`report-row-${format}`).getAttribute('href');
        expect(href).toBe(`/api/test-runs/${item.id}/report.${format}?download=1`);
        const answer = await fetch(`${studio.url}${href}`, { method: 'HEAD' });
        expect(answer.status).toBe(200);
        expect(answer.headers.get('content-disposition')).toContain('attachment');
      }
    }
    expect(blocking(await scan(page, 'reports-index'))).toEqual([]);
    await settle(page);
    await page.screenshot({ path: shot('reports', '1440x900'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(rows).toHaveCount(2);
    await expectNoSidewaysScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('reports', '390x844'), fullPage: true });

    // The title opens the report.
    await page.setViewportSize({ width: 1440, height: 900 });
    await rows.nth(0).getByTestId('report-link').click();
    await expect(page).toHaveURL(new RegExp(`/runs/${newer.id}/report$`));
    await expect(page.getByTestId('report-page')).toBeVisible();
    // B71-16: the tab names the run, on the report and on the run screen.
    await expect(page).toHaveTitle(`${newer.title} · Koşular · JARQA Studio`);
    await gotoConnected(page, `/runs/${newer.id}`);
    await expect(page).toHaveTitle(`${newer.title} · Koşular · JARQA Studio`);
    await stopRun(studio.url, live.id);
  });
});

/* ------------------------------------------------------------------ B71-02 */

test('B71-02 Settings › reset layout is stored on the server; after a reload the conversation opens with the default layout', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Düzen sınaması', 1);
  const id = await conversationId(page);
  // B71-16: a conversation names itself in the tab.
  await expect(page).toHaveTitle('Düzen sınaması · JARQA Studio');
  await page.getByTestId('workspace-toggle').click();
  await expect(page.getByTestId('workspace')).toBeVisible();
  const handle = page.getByTestId('workspace-resize-handle');
  await handle.focus();
  for (let step = 0; step < 3; step += 1) await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await layouts(studio.url)).conversationsCustomised).toBe(1);

  const deletes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'DELETE' && request.url().includes('/api/workspace-layouts'))
      deletes.push(request.url());
  });
  await page.getByTestId('nav-settings').click();
  const reset = page.getByTestId('setting-reset-layout');
  await expect(reset).toBeEnabled();
  await reset.click();
  await expect(page.getByText('Çalışma alanı düzeni sıfırlandı')).toBeVisible();
  expect(deletes).toHaveLength(1);
  await expect
    .poll(async () => layouts(studio.url))
    .toMatchObject({ globalCustomised: false, conversationsCustomised: 0 });
  await expect(reset).toBeDisabled();
  await settle(page);
  await page.screenshot({ path: shot('settings-reset-done', '1440x900') });

  // Reload: the conversation's layout is the default, not the one before the reset.
  await page.waitForTimeout(500);
  await gotoConnected(page, `/c/${id}`);
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId('workspace')).toHaveCount(0);
  await expect(page.getByTestId('workspace-toggle')).toHaveAttribute('aria-pressed', 'false');
  expect((await layouts(studio.url)).conversationsCustomised).toBe(0);
});

test('B71-02 opened directly, /settings offers the reset when the server holds a changed layout', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await exchange(page, 'Düzen sınaması', 1);
  await page.getByTestId('workspace-toggle').click();
  await page.getByTestId('workspace-resize-handle').focus();
  for (let step = 0; step < 3; step += 1) await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await layouts(studio.url)).conversationsCustomised).toBe(1);
  // A new load straight into Settings: the button reads the server, not this page's store.
  await gotoConnected(page, '/settings');
  const reset = page.getByTestId('setting-reset-layout');
  await expect(reset).toBeEnabled();
  await expect(page.locator('main')).toContainText('Düzeni değişmiş 1 konuşma da sıfırlanır.');
  await settle(page);
  await page.screenshot({ path: shot('settings-reset-offered', '1440x900') });
  await reset.click();
  await expect(page.getByText('Çalışma alanı düzeni sıfırlandı')).toBeVisible();
  await expect(reset).toBeDisabled();
  await expect(page.locator('main')).toContainText('Düzen zaten varsayılan durumda.');
});

/* ------------------------------------------------------------ B71-03, B71-06 */

for (const size of SIZES) {
  test(`B71-06 the send button stays where it is when typing starts; B71-03 "Jira kaydı ekle" works (${size.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await gotoConnected(page, '/');
    const send = page.getByTestId('composer-send');
    // Measured once the landing screen is laid out (fonts, quick starts).
    await expect(page.getByTestId('composer-more')).toBeVisible();
    await settle(page);
    const before = (await send.boundingBox())!;
    await page.getByTestId('composer-input').fill('G');
    await expect(page.getByTestId('composer-clear')).toBeVisible();
    await page.getByTestId('composer-input').pressSequentially('iriş sayfasını test et');
    await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', /synced|pending/);
    await page.waitForTimeout(800);
    const after = (await send.boundingBox())!;
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(1);
    await settle(page);
    await page.screenshot({ path: shot('composer-typing', size.name) });

    // B71-03: the Jira item is real and the key placeholder is selected for typing.
    await page.getByTestId('composer-clear').click();
    await page.getByTestId('composer-more').click();
    const item = page.getByRole('menuitem', { name: 'Jira kaydı ekle' });
    await expect(item).toBeEnabled();
    await expect(item).not.toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('menuitem', { name: /Jira kaydı ekle · henüz yok/ })).toHaveCount(
      0,
    );
    await item.click();
    const input = page.getByTestId('composer-input');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(/^<JIRA-KAYDI> kaydını test et\./);
    expect(
      await input.evaluate((node: HTMLTextAreaElement) =>
        node.value.slice(node.selectionStart, node.selectionEnd),
      ),
    ).toBe('<JIRA-KAYDI>');
    await page.keyboard.type('DEMO-1');
    await expect(input).toHaveValue(/^DEMO-1 kaydını test et\./);
    await settle(page);
    await page.screenshot({ path: shot('composer-jira', size.name) });
  });
}

/* --------------------------------------------------- B71-06 in a conversation */

const LONG_AGENT = {
  id: 'sepet-odeme-iade-uzmani',
  name: 'Sepet, Ödeme ve İade Akışlarının Uçtan Uca Test Uzmanı (Web ve Mobil)',
};

const CONVERSATION_SIZES = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1024x768', width: 1024, height: 768 },
] as const;

/** An enabled agent with a long name, copied from a library agent through the API. */
async function longNamedAgent(baseUrl: string): Promise<void> {
  const base = AgentDetail.parse((await getJson(`${baseUrl}/api/agents/ui-test-expert`)).body);
  const { status, body } = await postJson(`${baseUrl}/api/agents`, {
    definition: { ...base.definition, ...LONG_AGENT, status: 'enabled' },
  });
  expect(status, `POST /api/agents ${JSON.stringify(body)}`).toBe(201);
}

/**
 * Where the composer's toolbar controls sit: a control on a second row has another centre, a
 * hint is either whole on the first line of its box or on the clipped second one.
 */
async function toolbarLayout(page: Page) {
  return page.getByTestId('composer-toolbar').evaluate((toolbar) => {
    const box = toolbar.getBoundingClientRect();
    const ids = [
      'composer-more',
      'agent-picker',
      'model-picker',
      'knowledge-toggle',
      'knowledge-settings',
      'composer-clear',
      'composer-send',
    ];
    const centres = ids.flatMap((id) => {
      const node = toolbar.querySelector(`[data-testid="${id}"]`);
      if (node === null) return [];
      const rect = node.getBoundingClientRect();
      return [{ id, centre: rect.top + rect.height / 2 }];
    });
    const hintsBox = toolbar.querySelector('[data-testid="composer-hints"]');
    const hints =
      hintsBox === null || getComputedStyle(hintsBox).display === 'none'
        ? []
        : [...hintsBox.querySelectorAll<HTMLElement>('[data-hint]')].map((hint) => {
            const outer = hintsBox.getBoundingClientRect();
            const rect = hint.getBoundingClientRect();
            const onFirstLine = Math.abs(rect.top - outer.top) < 1;
            return {
              hint: hint.dataset.hint,
              state: !onFirstLine
                ? rect.top >= outer.bottom - 0.5
                  ? 'hidden'
                  : 'between'
                : rect.left >= outer.left - 0.5 && rect.right <= outer.right + 0.5
                  ? 'shown'
                  : 'cut',
            };
          });
    const name = toolbar.querySelector('[data-testid="agent-picker"] .truncate');
    const model = toolbar.querySelector('[data-testid="model-picker"] .truncate');
    return {
      height: box.height,
      overflow: toolbar.scrollWidth - toolbar.clientWidth,
      spread: Math.max(...centres.map((c) => c.centre)) - Math.min(...centres.map((c) => c.centre)),
      centres,
      hints,
      agentName: name?.textContent ?? null,
      agentNameCut: name === null ? null : name.scrollWidth > name.clientWidth,
      modelNameCut: model === null ? null : model.scrollWidth > model.clientWidth,
    };
  });
}

function expectOneRow(layout: Awaited<ReturnType<typeof toolbarLayout>>): void {
  expect(layout.spread, JSON.stringify(layout.centres)).toBeLessThanOrEqual(1);
  // One row of 32 px controls in 8 px padding (min-h-12).
  expect(layout.height).toBeLessThanOrEqual(48.5);
  expect(layout.overflow).toBeLessThanOrEqual(0);
  for (const hint of layout.hints) expect(['shown', 'hidden']).toContain(hint.state);
}

for (const knowledge of ['off', 'on'] as const) {
  test.describe(`B71-06 in a conversation (company knowledge ${knowledge})`, () => {
    if (knowledge === 'on') {
      test.use({ studioEnv: knowledgeEnv() });
      test.beforeAll(() => writeKnowledgeFixture());
      test.afterAll(() => removeKnowledgeFixture());
    }

    for (const size of CONVERSATION_SIZES) {
      test(`with a long agent name the toolbar stays one row and the send button stays where it is (${size.name})`, async ({
        page,
        studio,
        issues,
      }) => {
        const asked: string[] = [];
        page.on('request', (request) => {
          const { pathname } = new URL(request.url());
          if (pathname.startsWith('/api/knowledge/')) asked.push(`${request.method()} ${pathname}`);
        });
        await longNamedAgent(studio.url);
        const { status, body } = await postJson<{ conversation: { id: string } }>(
          `${studio.url}/api/conversations`,
          { text: 'Merhaba', clientRequestId: crypto.randomUUID(), agentId: LONG_AGENT.id },
        );
        expect(status, `POST /api/conversations ${JSON.stringify(body)}`).toBeLessThan(300);
        const id = body.conversation.id;
        await replySettled(studio.url, id);

        await page.setViewportSize({ width: size.width, height: size.height });
        await gotoConnected(page, `/c/${id}`);
        const picker = page.getByTestId('agent-picker');
        await expect(picker).toHaveAttribute('data-agent', LONG_AGENT.id);
        await expect(picker).toContainText(LONG_AGENT.name);
        if (knowledge === 'on')
          await expect(page.getByTestId('knowledge-toggle')).toHaveAttribute(
            'data-state',
            /^(on|off)$/,
          );
        await settle(page);

        const before = await toolbarLayout(page);
        expectOneRow(before);
        // The name is cut with an ellipsis, not wrapped.
        expect(before.agentName).toBe(LONG_AGENT.name);
        expect(before.agentNameCut).toBe(true);
        // The hints never take room from a control: the short model name is whole.
        expect(before.modelNameCut).toBe(false);
        // The send hint goes last: a newline hint drawn means the send hint is drawn too.
        const state = Object.fromEntries(before.hints.map((hint) => [hint.hint, hint.state]));
        if (state.newline === 'shown') expect(state.send).toBe('shown');
        await page.screenshot({
          path: shot(`conversation-composer-knowledge-${knowledge}`, size.name),
        });

        const send = page.getByTestId('composer-send');
        const sendBefore = (await send.boundingBox())!;
        await page.getByTestId('composer-input').fill('G');
        await expect(page.getByTestId('composer-clear')).toBeVisible();
        await page.getByTestId('composer-input').pressSequentially('iriş sayfasını test et');
        await expect(page.getByTestId('draft-status')).toHaveAttribute(
          'data-state',
          /synced|pending/,
        );
        await page.waitForTimeout(800);
        const sendAfter = (await send.boundingBox())!;
        expect(Math.abs(sendAfter.y - sendBefore.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(sendAfter.x - sendBefore.x)).toBeLessThanOrEqual(1);
        const after = await toolbarLayout(page);
        expectOneRow(after);
        expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
        await settle(page);
        await page.screenshot({
          path: shot(`conversation-composer-typing-knowledge-${knowledge}`, size.name),
        });

        if (knowledge === 'off') {
          // The module is off: the composer reads the gateway status only, never a 409.
          await expect(page.getByTestId('knowledge-control')).toHaveCount(0);
          expect([...new Set(asked)]).toEqual(['GET /api/knowledge/gateway/status']);
        }
        expect(issues.badResponses.filter((entry) => entry.includes('/api/knowledge/'))).toEqual(
          [],
        );
      });
    }
  });
}

/* ------------------------------------------------------------------ B71-04 */

test.describe('B71-04 Jira proposal before a read', () => {
  test.use({ studioJira: true });

  test('the failed tool call says the issue was not read in this conversation, not "no Jira connection"', async ({
    page,
    studio,
  }) => {
    await addConnection(studio);
    await gotoConnected(page, '/');
    await exchange(page, 'Jira kaydına bakacağım', 1);
    const id = await conversationId(page);
    await sendMessage(studio.url, id, 'Kriterleri çıkar [[jira-propose:DEMO-2]]');
    await replySettled(studio.url, id);
    const reason = page.getByTestId('tool-error');
    await expect(reason).toHaveAttribute('data-code', 'jira_issue_not_read');
    await expect(reason).toContainText('Kayıt bu konuşmada okunmadı');
    await expect(page.locator('main')).not.toContainText('Jira bağlantısı yok');
    await settle(page);
    await page.screenshot({ path: shot('jira-not-read', '1440x900') });
    // Düzeltme 8: the reason has its own line under the tool's name; nothing leaves the card,
    // wide or narrow, and the name stays in sight.
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const card = page.getByTestId('tool-activity').filter({ has: reason });
      await expect(card.locator('summary .font-mono')).toBeVisible();
      const out = await card.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const inner = el.querySelector('[data-testid="tool-error"]')!.getBoundingClientRect();
        return {
          scroll: el.scrollWidth - el.clientWidth,
          right: Math.round(inner.right - box.right),
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(out.scroll).toBeLessThanOrEqual(0);
      expect(out.right).toBeLessThanOrEqual(0);
      expect(out.page).toBeLessThanOrEqual(0);
      await page.screenshot({ path: shot('tool-error-line', width + 'x900') });
    }
  });
});

/* ------------------------------------------------------------------ B71-05 */

test.describe('B71-05 inline confirmation focus', () => {
  let target: TargetApp | undefined;
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });

  test('Esc on "Durdur" gives focus back to the stop button; Esc on "Yanıtlamadan kapat" back to its button', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const held = await startRun(studio.url, 'run-hold');
    await gotoConnected(page, `/runs/${held.id}`);
    const stop = page.getByTestId('run-stop');
    await stop.focus();
    await page.keyboard.press('Enter');
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole('button', { name: 'Vazgeç' })).toBeFocused();
    await settle(page);
    await page.screenshot({ path: shot('run-stop-confirm', '1440x900') });
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(stop).toBeFocused();
    await stopRun(studio.url, held.id);

    // The question card's trigger is disabled while the confirmation is open.
    const asking = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    await gotoConnected(page, `/c/${asking.conversationId}`);
    const card = page.getByTestId('chat-pane').getByTestId('secret-question');
    const dismiss = card.getByTestId('question-dismiss');
    await dismiss.focus();
    await page.keyboard.press('Enter');
    await expect(card.getByTestId('question-dismiss-confirm-cancel')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(card.getByTestId('question-dismiss-confirm')).toHaveCount(0);
    await expect(dismiss).toBeFocused();
    await stopRun(studio.url, asking.id);
  });
});

/* ------------------------------------------------------------ B71-16, B71-17 */

test('B71-17 an agent trial asks before the model call; B71-16 the page names the agent', async ({
  page,
}) => {
  const starts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/agents\/[^/]+\/runs$/.test(request.url()))
      starts.push(request.url());
  });
  await gotoConnected(page, '/agents/ui-test-expert');
  const name = (await page.getByTestId('agent-name').textContent())!.trim();
  await expect(page).toHaveTitle(`${name} · Ajanlar · JARQA Studio`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);

  await agentTab(page, 'trial').click();
  await page.getByTestId('agent-trial-input').fill('Giriş formunun olumsuz senaryolarını yaz.');
  const start = page.getByTestId('agent-trial-start');
  await start.click();
  const confirm = page.getByTestId('agent-trial-confirm');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('model kullanımından düşer');
  await page.waitForTimeout(300);
  expect(starts).toEqual([]);
  await settle(page);
  await page.screenshot({ path: shot('agent-trial-confirm', '1440x900') });
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(start).toBeFocused();
  expect(starts).toEqual([]);

  await start.click();
  await page.getByTestId('agent-trial-confirm-accept').click();
  await expect(page.getByTestId('run-view')).toBeVisible();
  expect(starts).toHaveLength(1);
});

/* ------------------------------------------------------------------ B71-12 */

test('B71-12 the mobile menu button says whether the menu is open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoConnected(page, '/runs');
  const button = page.getByTestId('mobile-menu-button');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  const controls = await button.getAttribute('aria-controls');
  expect(controls).not.toBeNull();
  await expect(page.locator(`#${controls}`)).toBeVisible();
  await settle(page);
  await page.screenshot({ path: shot('mobile-menu', '390x844') });
  await page.keyboard.press('Escape');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(button).toBeFocused();
});
