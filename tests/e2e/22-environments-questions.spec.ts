import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { assistantMessages, conversationId, send, serverConversation } from './helpers/chat.ts';
import { activePanel, expectNoSidewaysScroll, overlaySettled, postJson } from './helpers/faz3.ts';
import {
  barResult,
  createEnvironment,
  HOLDS_NOTHING,
  isTerminal,
  marker,
  openRunPanel,
  pageHolds,
  runPage,
  serverEnvironments,
  serverEvidence,
  serverRun,
  serverRuns,
  serverSteps,
  SPARE_URL,
  startConversation,
  startRun,
  startTarget,
  statusBar,
  stopTarget,
  toastsSettled,
  TARGET_EMAIL,
  TARGET_PASSWORD,
  TARGET_URL,
  waitForRunState,
} from './helpers/faz4.ts';
import { expect, getJson, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';

/**
 * FAZ 4 — environments (the addresses a run may touch) and the two questions a run can ask
 * that are not plain text: a secret input and an environment approval. The security rules are
 * tested as outcomes: a secret is nowhere after it was given, an approval shows the address the
 * server stored and never grants writes by default, production never gets a write option.
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 90_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

async function openRun(page: Page, runId: string): Promise<void> {
  await gotoConnected(page, `/runs/${runId}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', runId);
}

/** Bodies of the answers the page sends to questions. */
function trackAnswers(page: Page): string[] {
  const answers: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    if (!/^\/api\/questions\/[^/]+\/answer$/.test(new URL(request.url()).pathname)) return;
    answers.push(request.postData() ?? '');
  });
  return answers;
}

async function startFromComposer(page: Page, text: string): Promise<void> {
  await gotoConnected(page, '/');
  await page.getByTestId('agent-picker').click();
  await page.getByRole('option', { name: /UI Test Expert/ }).click();
  await expect(page.getByTestId('agent-picker')).toHaveAttribute('data-agent', 'ui-test-expert');
  await send(page, text);
}

test.describe('environments', () => {
  test('F4 environments: add, edit, remove; what the page lists is what the server holds; production is read-only and Studio’s own address is refused', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/environments');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ortamlar');
    await expect(page.getByText('Henüz ortam yok')).toBeVisible();
    expect(await serverEnvironments(studio.url)).toEqual([]);

    // Add. What is not an address, or has no name, is refused in the form.
    await page.getByTestId('environment-add').click();
    const form = page.getByTestId('environment-form');
    await expect(form).toBeVisible();
    await overlaySettled(page);
    expect(blocking(await scan(page, 'environment-form'))).toEqual([]);
    await form.getByTestId('environment-name').fill('Pazar');
    await form.getByTestId('environment-base-url').fill('adres değil');
    await page.getByTestId('environment-save').click();
    await expect(form).toContainText('Geçerli bir http(s) adresi yaz.');
    expect(await serverEnvironments(studio.url)).toEqual([]);
    // Studio's own address can never be a test environment.
    await form.getByTestId('environment-base-url').fill(studio.url);
    await page.getByTestId('environment-save').click();
    await expect(form.getByRole('alert')).toContainText(/Studio.*test ortamı olamaz/);
    expect(await serverEnvironments(studio.url)).toEqual([]);

    await form.getByTestId('environment-base-url').fill(TARGET_URL);
    await form.getByTestId('environment-kind-test').check();
    await form.getByTestId('environment-allow-writes').check();
    await page.getByTestId('environment-save').click();
    await expect(form).toHaveCount(0);
    let stored = await serverEnvironments(studio.url);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      name: 'Pazar',
      baseUrl: TARGET_URL,
      kind: 'test',
      allowWrites: true,
    });
    const row = page.getByTestId(`environment-row-${stored[0]!.id}`);
    await expect(row).toHaveAttribute('data-kind', 'test');
    await expect(row).toHaveAttribute('data-allow-writes', 'true');
    await expect(row).toContainText('Pazar');
    await expect(row.getByTestId('environment-url')).toHaveText(TARGET_URL);
    await expect(row).toContainText('yazma açık');
    await expect(page.getByTestId('environments-count')).toHaveText('1 ortam');
    await toastsSettled(page);
    expect(blocking(await scan(page, 'environments'))).toEqual([]);

    // The same address cannot be registered twice.
    await page.getByTestId('environment-add').click();
    await form.getByTestId('environment-name').fill('Pazar kopya');
    await form.getByTestId('environment-base-url').fill(TARGET_URL);
    await page.getByTestId('environment-save').click();
    await expect(form.getByRole('alert')).toBeVisible();
    expect(await serverEnvironments(studio.url)).toHaveLength(1);
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);

    // Edit: production takes the write permission away, and says so.
    await row.getByTestId('environment-edit').click();
    await expect(form.getByTestId('environment-name')).toHaveValue('Pazar');
    await expect(form.getByTestId('environment-base-url')).toHaveValue(TARGET_URL);
    await expect(form.getByTestId('environment-allow-writes')).toBeChecked();
    await form.getByTestId('environment-name').fill('Pazar canlı');
    await form.getByTestId('environment-kind-production').check();
    await expect(form.getByTestId('environment-allow-writes')).not.toBeChecked();
    await expect(form.getByTestId('environment-allow-writes')).toBeDisabled();
    await expect(form.getByTestId('environment-writes-hint')).toContainText(
      'Üretim ortamında yazma her zaman kapalıdır.',
    );
    await page.getByTestId('environment-save').click();
    await expect(form).toHaveCount(0);
    await expect(row).toHaveAttribute('data-kind', 'production');
    await expect(row).toHaveAttribute('data-allow-writes', 'false');
    await expect(row).toContainText('Pazar canlı');
    await expect(row).toContainText('üretim');
    await expect(row).toContainText('yalnız okuma');
    stored = await serverEnvironments(studio.url);
    expect(stored[0]).toMatchObject({
      name: 'Pazar canlı',
      kind: 'production',
      allowWrites: false,
    });
    // The lock is the server's, not only the form's: a direct request cannot open it.
    const forced = await postJson(`${studio.url}/api/environments`, {
      name: 'Zorla',
      baseUrl: SPARE_URL,
      extraOrigins: [],
      kind: 'production',
      allowWrites: true,
    });
    const after = await serverEnvironments(studio.url);
    const forcedRow = after.find((item) => item.baseUrl === SPARE_URL);
    expect(
      forced.status >= 400 || forcedRow?.allowWrites === false,
      `production with writes: ${forced.status} ${JSON.stringify(forcedRow)}`,
    ).toBe(true);
    expect(after.filter((item) => item.kind === 'production' && item.allowWrites)).toEqual([]);

    // A reload shows the same list: it is the server's.
    await page.reload();
    await waitConnected(page);
    await expect(row).toHaveAttribute('data-kind', 'production');
    await expect(page.getByTestId('environments-list').locator('> li')).toHaveCount(after.length);

    // Remove asks first, naming the address.
    await row.getByTestId('environment-remove').click();
    await expect(page.getByTestId('environment-remove-address')).toHaveText(TARGET_URL);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('environment-remove-address')).toHaveCount(0);
    expect(await serverEnvironments(studio.url)).toHaveLength(after.length);
    await row.getByTestId('environment-remove').click();
    await page.getByTestId('environment-remove-confirm').click();
    await expect(row).toHaveCount(0);
    expect((await serverEnvironments(studio.url)).map((item) => item.baseUrl)).not.toContain(
      TARGET_URL,
    );
  });

  test('K-316 proxy: save, edit keeps it, "Vekil yok" removes it; a non-local host or a bad port is refused in the form', async ({
    page,
    studio,
  }) => {
    // Saving never connects to the proxy (only a run or a probe does): the port is a value here.
    const PROXY = { kind: 'socks5', host: '127.0.0.1', port: 8918 } as const;
    const environment = await createEnvironment(studio.url, { kind: 'test', allowWrites: false });
    expect(environment.proxy ?? null).toBeNull();
    await gotoConnected(page, '/environments');
    const row = page.getByTestId(`environment-row-${environment.id}`);
    await expect(row.getByTestId('environment-proxy-line')).toHaveCount(0);

    // Add a proxy: "Vekil yok" is the starting choice; the address is checked in the form.
    await row.getByTestId('environment-edit').click();
    const form = page.getByTestId('environment-form');
    await expect(form.getByTestId('environment-proxy-none')).toBeChecked();
    await expect(form.getByTestId('environment-proxy')).toHaveCount(0);
    await form.getByTestId('environment-proxy-socks5').check();
    const field = form.getByTestId('environment-proxy');
    await expect(form).toContainText('Yalnız yerel SOCKS5 tüneli, ör. 127.0.0.1:1080');
    await field.fill('10.0.0.5:1080');
    await field.blur();
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(form).toContainText('Vekil yalnız bu makinede olabilir');
    await field.fill('127.0.0.1:70000');
    await page.getByTestId('environment-save').click();
    await expect(form).toContainText('Port 1 ile 65535 arasında');
    expect((await serverEnvironments(studio.url))[0]?.proxy ?? null).toBeNull();
    await overlaySettled(page);
    expect(blocking(await scan(page, 'environment-form-proxy'))).toEqual([]);
    await field.fill(`127.0.0.1:${PROXY.port}`);
    await page.getByTestId('environment-save').click();
    await expect(form).toHaveCount(0);
    await expect(row.getByTestId('environment-proxy-line')).toHaveText(
      `Ağ vekili: socks5://127.0.0.1:${PROXY.port}`,
    );
    expect((await serverEnvironments(studio.url))[0]?.proxy).toEqual(PROXY);

    // An edit that does not touch the proxy keeps it (a save without it would remove it).
    await row.getByTestId('environment-edit').click();
    await expect(form.getByTestId('environment-proxy-socks5')).toBeChecked();
    await expect(form.getByTestId('environment-proxy')).toHaveValue(`127.0.0.1:${PROXY.port}`);
    await form.getByTestId('environment-name').fill('Pazar tünelli');
    await expect(form.getByTestId('environment-proxy-change-note')).toHaveCount(0);
    await page.getByTestId('environment-save').click();
    await expect(form).toHaveCount(0);
    await expect(row).toContainText('Pazar tünelli');
    let stored = (await serverEnvironments(studio.url))[0];
    expect(stored).toMatchObject({ name: 'Pazar tünelli', proxy: PROXY });
    // A reload shows the server's record.
    await page.reload();
    await waitConnected(page);
    await expect(row.getByTestId('environment-proxy-line')).toHaveText(
      `Ağ vekili: socks5://127.0.0.1:${PROXY.port}`,
    );

    // Clear: an emptied box is not a removal; "Vekil yok" is, and says so before the save.
    await row.getByTestId('environment-edit').click();
    await form.getByTestId('environment-proxy').fill('');
    await page.getByTestId('environment-save').click();
    await expect(form).toContainText('Vekil adresini yaz');
    expect((await serverEnvironments(studio.url))[0]?.proxy).toEqual(PROXY);
    await form.getByTestId('environment-proxy-none').check();
    await expect(form.getByTestId('environment-proxy-remove-note')).toContainText(
      `socks5://127.0.0.1:${PROXY.port}`,
    );
    await page.getByTestId('environment-save').click();
    await expect(form).toHaveCount(0);
    await expect(row.getByTestId('environment-proxy-line')).toHaveCount(0);
    stored = (await serverEnvironments(studio.url))[0];
    expect(stored?.proxy ?? null).toBeNull();
    expect(stored).toMatchObject({ name: 'Pazar tünelli', kind: 'test', allowWrites: false });
  });

  test('F4 environment_forbidden: a run against Studio itself or an unregistered address is refused; no run exists and none is shown', async ({
    page,
    studio,
  }) => {
    // Nothing is registered: the fixture application is an unknown address.
    await startFromComposer(page, `Giriş testlerini koş ${marker('run-login')}`);
    const reply = assistantMessages(page).last();
    await expect(reply).toHaveAttribute('data-status', /completed|failed/, { timeout: 20_000 });
    await expect(reply).toContainText('REDDEDİLDİ');
    await expect(reply).toContainText(TARGET_URL);
    await expect(page.getByTestId('test-run')).toHaveCount(0);
    expect(await serverRuns(studio.url)).toEqual([]);
    expect(await serverEnvironments(studio.url)).toEqual([]);

    // Studio's own address: forbidden by name, whoever asks.
    await send(page, `Kendini test et ${marker('run-login', studio.url)}`);
    await expect(assistantMessages(page)).toHaveCount(2);
    const second = assistantMessages(page).last();
    await expect(second).toHaveAttribute('data-status', /completed|failed/, { timeout: 20_000 });
    await expect(second).toContainText('environment_forbidden');
    await expect(second).toContainText('Studio');
    await expect(second).not.toContainText(/\bgeçti\b/i);
    expect(await serverRuns(studio.url)).toEqual([]);

    await page.getByTestId('nav-runs').click();
    await expect(page.getByText('Henüz koşu yok')).toBeVisible();
    await expect(page.getByTestId('run-list')).toHaveCount(0);
  });

  test.describe('390x844', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test('F4 phone: the environments page and its form fit', async ({ page, studio }) => {
      const environment = await createEnvironment(studio.url);
      await gotoConnected(page, '/environments');
      const row = page.getByTestId(`environment-row-${environment.id}`);
      await expect(row.getByTestId('environment-url')).toHaveText(TARGET_URL);
      await expectNoSidewaysScroll(page);
      expect(blocking(await scan(page, 'environments-390'))).toEqual([]);
      await row.getByTestId('environment-edit').click();
      await expect(page.getByTestId('environment-form')).toBeVisible();
      await expect(page.getByTestId('environment-save')).toBeInViewport();
      await expectNoSidewaysScroll(page);
      await overlaySettled(page);
      expect(blocking(await scan(page, 'environment-form-390'))).toEqual([]);
    });
  });
});

test.describe('environment approval', () => {
  test('F4 approval card: shows the address the server stored (not the agent’s words), focuses no approving control, and a stray Enter or Space approves nothing', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-env-ask', (r) => r.state === 'waiting_for_input');
    const answers = trackAnswers(page);
    await openRun(page, run.id);

    // The run waits for the user; that is a lifecycle state, with no result.
    await expect(statusBar(page)).toHaveAttribute('data-state', 'waiting_for_input');
    await expect(barResult(page)).toHaveAttribute('data-result', 'none');
    const card = page.getByTestId('run-question-card').getByTestId('environment-approval');
    await expect(card).toBeVisible();
    // The address is the one the question carries; the agent's text names another one, and is
    // shown as the agent's text.
    await expect(card.getByTestId('environment-address')).toHaveText(SPARE_URL);
    await expect(card.getByTestId('environment-address')).not.toContainText(TARGET_URL);
    await expect(card.getByTestId('environment-question-text')).toContainText(TARGET_URL);
    await expect(card).toContainText('Bu metni ajan yazdı');
    await expect(card.getByTestId('environment-wants-writes')).toHaveAttribute(
      'data-wants-writes',
      'true',
    );
    // All three choices are there; writes are offered, never preselected.
    await expect(card).toHaveAttribute('data-write-option', 'offer');
    await expect(card.getByTestId('environment-allow')).toHaveText('İzin ver (yazma dahil)');
    await expect(card.getByTestId('environment-deny')).toHaveText('Reddet');
    await expect(card.getByTestId('environment-deny-note')).toContainText(
      'Reddedersen bu soruyu bekleyen koşu kapatılır.',
    );
    const readOnly = card.getByTestId('environment-allow-read-only');
    // A new address: the middle answer registers it read-only and is named so.
    await expect(readOnly).toHaveText('Salt okunur izin ver');
    await expect(card.getByTestId('environment-existing')).toHaveCount(0);
    // On arrival the card itself has the focus, never a control that approves.
    await expect(card).toBeFocused();
    await expect(readOnly).not.toBeFocused();
    await expect(card.getByTestId('environment-allow')).not.toBeFocused();
    expect(blocking(await scan(page, 'environment-approval'))).toEqual([]);
    expect(answers).toEqual([]);

    // A stray Enter or Space, with nothing else done, approves nothing.
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await page.waitForTimeout(400);
    expect(answers).toEqual([]);
    await expect(card).toBeVisible();
    expect((await serverEnvironments(studio.url)).map((item) => item.baseUrl)).toEqual([
      TARGET_URL,
    ]);

    // The choices are one deliberate Tab away, in the order shown; Enter on the read-only one.
    await page.keyboard.press('Tab');
    await expect(card.getByTestId('environment-allow')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(readOnly).toBeFocused();
    await page.keyboard.press('Enter');
    // Answered: the run no longer waits, so its screen no longer asks.
    await expect(page.getByTestId('run-question-card')).toHaveCount(0);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain('allow_read_only');
    expect(JSON.parse(answers[0]!)).not.toMatchObject({ answers: [{ value: 'allow' }] });
    const stored = (await serverEnvironments(studio.url)).find(
      (item) => item.baseUrl === SPARE_URL,
    );
    expect(stored).toMatchObject({ allowWrites: false });

    // The run goes on and ends on its own.
    await expect(statusBar(page)).toHaveAttribute('data-state', 'completed', { timeout: 30_000 });
    await expect(barResult(page)).toHaveAttribute('data-result', 'passed');
    // The Environments page shows the approval as what it is.
    await page.getByTestId('nav-environments').click();
    const row = page.getByTestId(`environment-row-${stored!.id}`);
    await expect(row).toHaveAttribute('data-allow-writes', 'false');
    await expect(row.getByTestId('environment-url')).toHaveText(SPARE_URL);
  });

  test('F4 approval card, write: granting writes takes an explicit press of that button', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-env-ask', (r) => r.state === 'waiting_for_input');
    const answers = trackAnswers(page);
    // From the conversation this time: the same card.
    await gotoConnected(page, `/c/${run.conversationId}`);
    const card = page.getByTestId('chat-pane').getByTestId('environment-approval');
    await expect(card.getByTestId('environment-address')).toHaveText(SPARE_URL);
    // The composer keeps the focus it has; Enter there does not answer the question.
    await page.getByTestId('composer-input').focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    expect(answers).toEqual([]);
    expect((await serverEnvironments(studio.url)).map((item) => item.baseUrl)).toEqual([
      TARGET_URL,
    ]);

    await card.getByTestId('environment-allow').click();
    await expect(page.getByTestId('chat-pane').getByTestId('environment-outcome')).toHaveAttribute(
      'data-outcome',
      'writes',
    );
    expect(answers).toHaveLength(1);
    const stored = (await serverEnvironments(studio.url)).find(
      (item) => item.baseUrl === SPARE_URL,
    );
    expect(stored).toMatchObject({ allowWrites: true });
    await waitForRunState(studio.url, run.id, isTerminal);
    expect((await serverRun(studio.url, run.id)).run).toMatchObject({
      state: 'completed',
      result: 'passed',
    });
  });

  test('F4 approval card, deny: refusing closes the run that waits; nothing is registered and nothing passes', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-env-ask', (r) => r.state === 'waiting_for_input');
    await openRun(page, run.id);
    const card = page.getByTestId('run-question-card').getByTestId('environment-approval');
    await card.getByTestId('environment-deny').click();

    await expect(statusBar(page)).not.toHaveAttribute('data-state', 'waiting_for_input');
    // The run is closed: it does not wait, does not go on, and nothing in it passed. What the
    // page says about it is the server's record, reason included.
    const ended = await waitForRunState(studio.url, run.id, isTerminal);
    expect(ended.result).not.toBe('passed');
    expect(ended.counts).toMatchObject({ passed: 0, open: 0 });
    await expect(statusBar(page)).toHaveAttribute('data-state', ended.state);
    await expect(barResult(page)).toHaveAttribute('data-result', ended.result ?? 'none');
    await expect(barResult(page)).not.toHaveText(/geçti/i);
    await expect(statusBar(page).getByTestId('run-state-reason')).toContainText(ended.stateReason!);
    await expect(page.getByTestId('run-controls')).toHaveCount(0);
    await expect(page.getByTestId('run-question-card')).toHaveCount(0);
    const steps = (await serverSteps(studio.url, run.id)).length;
    await page.waitForTimeout(1000);
    expect((await serverSteps(studio.url, run.id)).length).toBe(steps);
    expect((await serverEnvironments(studio.url)).map((item) => item.baseUrl)).toEqual([
      TARGET_URL,
    ]);
    // The conversation keeps the closed question with its outcome.
    await gotoConnected(page, `/c/${run.conversationId}`);
    await expect(page.getByTestId('chat-pane').getByTestId('environment-outcome')).toBeVisible();
    await expect(page.getByTestId('environment-allow')).toHaveCount(0);
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', ended.state);
  });

  test('F4 approval card, production: an address registered as production gets no write option at all', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    await createEnvironment(studio.url, {
      name: 'Ödeme (canlı)',
      baseUrl: SPARE_URL,
      kind: 'production',
      allowWrites: false,
    });
    const run = await startRun(studio.url, 'run-env-ask', (r) => r.state === 'waiting_for_input');
    const answers = trackAnswers(page);
    await openRun(page, run.id);
    const card = page.getByTestId('run-question-card').getByTestId('environment-approval');
    await expect(card.getByTestId('environment-address')).toHaveText(SPARE_URL);
    await expect(card).toHaveAttribute('data-write-option', 'production');
    await expect(card.getByTestId('environment-allow')).toHaveCount(0);
    await expect(card.getByRole('button')).toHaveCount(2);
    await expect(card).toContainText('Üretimde yazma izni verilemez');
    // The registered environment is shown as it is, and the answer is not called an approval
    // of something new.
    const existing = card.getByTestId('environment-existing');
    await expect(existing.getByTestId('environment-existing-name')).toHaveText('Ödeme (canlı)');
    await expect(existing.getByTestId('environment-existing-kind')).toHaveText('üretim');
    await expect(existing.getByTestId('environment-existing-writes')).toHaveText(
      'kapalı (yalnız okuma)',
    );
    await expect(card.getByTestId('environment-allow-read-only')).toHaveText(
      'Kayıtlı ortamla sürdür',
    );

    await card.getByTestId('environment-allow-read-only').click();
    await expect(page.getByTestId('run-question-card')).toHaveCount(0);
    expect(answers).toHaveLength(1);
    expect(answers[0]).not.toMatch(/"allow"/);
    const stored = (await serverEnvironments(studio.url)).find(
      (item) => item.baseUrl === SPARE_URL,
    );
    expect(stored).toMatchObject({ kind: 'production', allowWrites: false });
  });

  test('F4 approval card, already writable: nothing claims read-only where writes stay on', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    await createEnvironment(studio.url, {
      name: 'Ödeme (deneme)',
      baseUrl: SPARE_URL,
      kind: 'test',
      allowWrites: true,
    });
    const run = await startRun(studio.url, 'run-env-ask', (r) => r.state === 'waiting_for_input');
    const answers = trackAnswers(page);
    await gotoConnected(page, `/c/${run.conversationId}`);
    // The question is in the conversation and in the workspace panel: the chat card is used.
    const chat = page.getByTestId('chat-pane');
    const card = chat.getByTestId('environment-approval');
    await expect(card.getByTestId('environment-address')).toHaveText(SPARE_URL);
    // The open card shows the environment the address belongs to, with writes ON.
    const existing = card.getByTestId('environment-existing');
    await expect(existing).toHaveAttribute('data-allow-writes', 'true');
    await expect(existing.getByTestId('environment-existing-name')).toHaveText('Ödeme (deneme)');
    await expect(existing.getByTestId('environment-existing-kind')).toHaveText('test');
    await expect(existing.getByTestId('environment-existing-writes')).toHaveText('açık');
    await expect(existing.getByTestId('environment-existing-note')).toContainText(
      'yazma izni açık ve bu yanıtla kapanmaz',
    );
    // Writes are already on: there is nothing to grant, and no button says "salt okunur".
    await expect(card.getByTestId('environment-allow')).toHaveCount(0);
    await expect(card.getByRole('button')).toHaveText(['Kayıtlı ortamla sürdür', 'Reddet']);
    await expect(card).not.toContainText('Salt okunur izin ver');
    expect(blocking(await scan(page, 'environment-approval'))).toEqual([]);

    await card.getByTestId('environment-allow-read-only').click();
    // The outcome is the server's: the environment still allows writes, and the card and the
    // chat message both say so.
    await expect(chat.getByTestId('environment-outcome')).toHaveAttribute('data-outcome', 'writes');
    await expect(chat.getByTestId('environment-outcome')).not.toContainText(/yalnız okuma/);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain('allow_read_only');
    const stored = (await serverEnvironments(studio.url)).find(
      (item) => item.baseUrl === SPARE_URL,
    );
    expect(stored).toMatchObject({ name: 'Ödeme (deneme)', kind: 'test', allowWrites: true });
    await expect(
      page.getByText(`Ortam onaylandı: ${SPARE_URL} (veri değiştirmeye izin var)`),
    ).toBeVisible();
    await expect(page.getByText(/Ortam onaylandı: .*\(yalnız okuma\)/)).toHaveCount(0);
  });

  test('F4 approval before a run: an unknown address is asked for, approved read-only, registered, and the run then starts', async ({
    page,
    studio,
  }) => {
    await startFromComposer(page, `Bu adresi dene ${marker('run-unknown-env')}`);
    const card = page.getByTestId('chat-pane').getByTestId('environment-approval');
    await expect(card.getByTestId('environment-address')).toHaveText(TARGET_URL, {
      timeout: 20_000,
    });
    // The agent asked for reading only: there is no write option to give.
    await expect(card.getByTestId('environment-wants-writes')).toHaveAttribute(
      'data-wants-writes',
      'false',
    );
    await expect(card.getByTestId('environment-allow')).toHaveCount(0);
    await expect(card.getByTestId('environment-deny-note')).toContainText(
      'Reddedersen bu adrese koşu başlatılmaz.',
    );
    expect(await serverRuns(studio.url)).toEqual([]);
    expect(await serverEnvironments(studio.url)).toEqual([]);

    await card.getByTestId('environment-allow-read-only').click();
    await expect(page.getByTestId('chat-pane').getByTestId('environment-outcome')).toHaveAttribute(
      'data-outcome',
      'read_only',
    );
    const stored = await serverEnvironments(studio.url);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ baseUrl: TARGET_URL, allowWrites: false });
    // The run the approval made possible is shown in the conversation.
    const conversation = await conversationId(page);
    await expect
      .poll(async () => (await serverRuns(studio.url, conversation)).length, { timeout: 20_000 })
      .toBe(1);
    const run = (await serverRuns(studio.url, conversation))[0]!;
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-run-id', run.id);
    expect(run.environment).toMatchObject({ baseUrl: TARGET_URL, allowWrites: false });
  });

  test('F4 a forbidden address (Studio itself) is refused before any approval is asked: no card, no question, no environment, no run, no "Ortam onaylandı"', async ({
    page,
    studio,
  }) => {
    await startFromComposer(page, `Kendini dene ${marker('run-unknown-env', studio.url)}`);
    // The server refuses the address while the question is being asked: the agent's turn ends
    // without an approval card (environment_forbidden goes to the agent, not to the user).
    await expect(assistantMessages(page).last()).toHaveAttribute(
      'data-status',
      /completed|failed/,
      {
        timeout: 30_000,
      },
    );
    await expect(page.getByTestId('environment-approval')).toHaveCount(0);
    const id = await conversationId(page);
    const workspace = (await (
      await fetch(`${studio.url}/api/conversations/${id}/workspace`)
    ).json()) as { questions?: unknown[] };
    expect(workspace.questions ?? []).toEqual([]);
    expect(await serverEnvironments(studio.url)).toEqual([]);
    expect(await serverRuns(studio.url)).toEqual([]);
    await expect(page.getByTestId('test-run')).toHaveCount(0);
    const conversation = await serverConversation(studio.url, id);
    const said = JSON.stringify(conversation.messages.filter((m) => m.role === 'user'));
    expect(said).not.toContain('Ortam onaylandı');
  });
});

test.describe('secret input', () => {
  test.use({ studioEnv: { STUDIO_LOG_LEVEL: 'trace' } });

  test('F4 secret input: a value given on the run screen is nowhere afterwards: not in the page, browser storage, any response, the event channel, the server log or the data directory', async ({
    page,
    studio,
  }) => {
    const SECRET = TARGET_PASSWORD;
    const responses: string[] = [];
    page.on('response', (response) => {
      if (!new URL(response.url()).pathname.startsWith('/api/')) return;
      void response.text().then(
        (text) => responses.push(`${response.url()} ${text}`),
        () => undefined,
      );
    });
    const frames: string[] = [];
    const sentFrames: string[] = [];
    page.on('websocket', (socket) => {
      socket.on('framereceived', (frame) => frames.push(String(frame.payload)));
      socket.on('framesent', (frame) => sentFrames.push(String(frame.payload)));
    });
    const consoleText: string[] = [];
    page.on('console', (message) => consoleText.push(message.text()));
    const secretRequests: string[] = [];
    page.on('request', (request) => {
      if ((request.postData() ?? '').includes(SECRET) || request.url().includes(SECRET)) {
        secretRequests.push(
          `${request.method()} ${new URL(request.url()).pathname.replace(/[0-9a-f-]{36}/, ':id')}`,
        );
      }
    });

    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    await openRun(page, run.id);
    await expect(statusBar(page)).toHaveAttribute('data-state', 'waiting_for_input');
    await expect(barResult(page)).toHaveAttribute('data-result', 'none');

    // The question is answered where the user is: on the run screen.
    const card = page.getByTestId('run-question-card');
    await expect(card.getByTestId('secret-question')).toBeVisible();
    await expect(card).toContainText(`${TARGET_EMAIL} hesabının parolası gerekiyor.`);
    // K-369: the answer is also stored in the environment's vault, and the card says so before
    // anything is typed (the entry's name is the asked name in lower case).
    await expect(card.getByTestId('secret-vault')).toHaveAttribute('data-vault', 'save');
    await expect(card.getByTestId('secret-vault')).toContainText(
      'kasasına `parola` adıyla kaydedilir',
    );
    await expect(card.getByTestId('secret-hint')).toContainText(
      'Bu değer sohbete ve kayıtlara yazılmaz.',
    );
    if (process.env.STUDIO_E2E_SHOT) await card.screenshot({ path: process.env.STUDIO_E2E_SHOT });
    const input = card.getByTestId('secret-input');
    await expect(input).toHaveAttribute('type', 'password');
    await expect(input).toHaveAttribute('autocomplete', 'new-password');
    await expect(input).toHaveValue('');
    expect(blocking(await scan(page, 'secret-question'))).toEqual([]);

    // While it is being typed the value lives in the field only: no attribute, no storage.
    await input.fill(SECRET);
    expect(await pageHolds(page, SECRET)).toEqual({ ...HOLDS_NOTHING, fields: true });
    expect(secretRequests).toEqual([]);
    // Leaving the page with the value typed and coming back: it is gone, not restored.
    await page.getByTestId('nav-runs').click();
    await expect(page.getByTestId(`run-row-${run.id}`)).toBeVisible();
    expect(await pageHolds(page, SECRET)).toEqual(HOLDS_NOTHING);
    await page.getByTestId(`run-row-${run.id}`).getByTestId('run-link').click();
    await expect(card.getByTestId('secret-input')).toHaveValue('');

    await input.fill(SECRET);
    await card.getByTestId('question-answer').click();
    // The card closes; the run takes the value and goes on to pass with it.
    await expect(page.getByTestId('run-question-card')).toHaveCount(0);
    expect(await pageHolds(page, SECRET)).toEqual(HOLDS_NOTHING);
    await expect(statusBar(page)).toHaveAttribute('data-state', 'completed', { timeout: 30_000 });
    await expect(barResult(page)).toHaveAttribute('data-result', 'passed');
    // It travelled exactly once, in the body of the one request that answers the question.
    expect(secretRequests).toEqual(['POST /api/questions/:id/answer']);
    // K-369: the environment's vault now holds the entry (its name; the value is never listed).
    const vault = await getJson<{ items: { name: string }[] }>(
      `${studio.url}/api/environments/${run.environment.id}/secrets`,
    );
    expect(JSON.stringify(vault)).toContain('"parola"');
    expect(JSON.stringify(vault)).not.toContain(SECRET);

    // Everything the run recorded, looked at: steps, checks, evidence, the frame, the chat.
    const steps = await serverSteps(studio.url, run.id);
    expect(JSON.stringify(steps)).not.toContain(SECRET);
    expect(JSON.stringify(steps)).toContain('{{secret:PAROLA}}');
    await openRunPanel(page, 'execution_timeline');
    await expect(activePanel(page).getByTestId('timeline-step')).toHaveCount(steps.length);
    expect(await pageHolds(page, SECRET)).toEqual(HOLDS_NOTHING);
    await openRunPanel(page, 'test_matrix');
    await expect(activePanel(page).locator('[data-assertion]').first()).toBeVisible();
    await openRunPanel(page, 'evidence_viewer');
    const evidence = await serverEvidence(studio.url, run.id);
    const list = activePanel(page).getByTestId('evidence-list').locator('[data-evidence]');
    await expect(list).toHaveCount(evidence.length);
    for (const item of evidence.filter((entry) => !entry.sensitive)) {
      await list.and(page.locator(`[data-evidence="${item.id}"]`)).click();
      await expect(activePanel(page).getByTestId('evidence-detail')).toHaveAttribute(
        'data-evidence',
        item.id,
      );
      await expect(
        activePanel(page)
          .getByTestId('evidence-preview')
          .or(activePanel(page).getByTestId('evidence-download-only')),
      ).toBeVisible();
      expect(await pageHolds(page, SECRET)).toEqual(HOLDS_NOTHING);
    }
    // The picture of a session that used a secret is hidden until asked for.
    await openRunPanel(page, 'live_browser');
    await expect(activePanel(page).getByTestId('live-sensitive')).toBeVisible();
    await expect(activePanel(page).locator('img')).toHaveCount(0);

    await page.getByTestId('run-conversation').click();
    await expect(page).toHaveURL(`${studio.url}/c/${run.conversationId}`);
    await expect(page.getByTestId('secret-given')).toBeVisible();
    await expect(page.getByTestId('secret-input')).toHaveCount(0);
    expect(await pageHolds(page, SECRET)).toEqual(HOLDS_NOTHING);
    await page.reload();
    await waitConnected(page);
    await expect(page.getByTestId('secret-given')).toBeVisible();
    expect(await pageHolds(page, SECRET)).toEqual(HOLDS_NOTHING);

    // Nothing the server said carried it.
    const conversation = await serverConversation(studio.url, run.conversationId);
    expect(JSON.stringify(conversation)).not.toContain(SECRET);
    expect(JSON.stringify(conversation)).toContain('Gizli girdi verildi: PAROLA');
    for (const item of evidence.filter((entry) => entry.type !== 'trace')) {
      const content = await fetch(`${studio.url}/api/evidence/${item.id}/content`);
      const text = Buffer.from(await content.arrayBuffer()).toString('latin1');
      expect(text.includes(SECRET), `evidence "${item.title}" holds the secret`).toBe(false);
    }
    expect(responses.length).toBeGreaterThan(10);
    expect(responses.filter((text) => text.includes(SECRET))).toEqual([]);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.filter((text) => text.includes(SECRET))).toEqual([]);
    expect(sentFrames.filter((text) => text.includes(SECRET))).toEqual([]);
    expect(consoleText.filter((text) => text.includes(SECRET))).toEqual([]);

    // The server's side, after it has shut down and flushed: its output, its log and every
    // file of its data directory (database, event journal, evidence files).
    await studio.stop();
    const output = studio.output();
    expect(output.length, 'trace logging produced output to inspect').toBeGreaterThan(1000);
    expect(output).toContain('/api/questions/');
    expect(output).not.toContain(SECRET);
    const files = (await readdir(studio.dataDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    expect(files.some((file) => file.endsWith('server.log'))).toBe(true);
    expect(files.some((file) => /\.(db|sqlite3?)$/.test(file))).toBe(true);
    const holders: string[] = [];
    for (const file of files) {
      const content = (await readFile(file)).toString('latin1');
      if (content.includes(SECRET)) holders.push(path.relative(studio.dataDir, file));
    }
    expect(holders).toEqual([]);
    // The run of this test is in that directory, so the scan read the real thing.
    const everything = (await Promise.all(files.map((file) => readFile(file))))
      .map((buffer) => buffer.toString('utf8'))
      .join('\n');
    expect(everything).toContain('Gizli parolayla giriş');
    expect(everything).toContain('{{secret:PAROLA}}');
  });

  // The browser trace the engine keeps as evidence (`runs/<run>/traces/<id>.zip`, offered for
  // download) is compressed, so the byte scan above cannot see into it. It is opened here: the
  // `fill` call's parameters, the DOM snapshots and the application's own login request inside
  // the archive must not hold the secret either (the engine redacts the trace).
  test('F4 secret input: the browser trace kept as evidence does not hold the secret inside the archive', async ({
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    const conversation = await serverConversation(studio.url, run.conversationId);
    const part = conversation.messages
      .flatMap((message) => message.parts)
      .find(
        (item): item is Extract<typeof item, { type: 'question' }> => item.type === 'question',
      )!;
    const question = await getJson<{ questions: { id: string }[] }>(
      `${studio.url}/api/questions/${part.questionId}`,
    );
    await postJson(`${studio.url}/api/questions/${part.questionId}/answer`, {
      answers: [{ id: question.body.questions[0]!.id, value: TARGET_PASSWORD }],
    });
    await waitForRunState(studio.url, run.id, isTerminal);
    await studio.stop();
    const archives = (await readdir(studio.dataDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.zip'))
      .map((entry) => path.join(entry.parentPath, entry.name));
    expect(archives.length).toBeGreaterThan(0);
    for (const file of archives) {
      const inside = execFileSync('unzip', ['-p', file], {
        maxBuffer: 256 * 1024 * 1024,
      }).toString('latin1');
      expect(inside.includes(TARGET_PASSWORD), `${path.basename(file)} holds the secret`).toBe(
        false,
      );
    }
  });

  test('secret input the user does not have: "bende yok" answers the question without a value, nothing is stored, and the run goes on with what needs no login', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    const answers = trackAnswers(page);
    await openRun(page, run.id);
    const card = page.getByTestId('run-question-card');
    const input = card.getByTestId('secret-input');
    const decline = card.getByRole('checkbox', { name: 'PAROLA bende yok' });
    const submit = card.getByTestId('question-answer');
    // Neither typed nor marked: the answer cannot be sent, and the card says what is missing.
    await expect(submit).toBeDisabled();
    await expect(card.getByTestId('secret-needed')).toBeVisible();
    await expect(card.getByTestId('secret-vault')).toBeVisible();

    // Marked: what was typed is gone from the page and the field is closed.
    await input.fill(TARGET_PASSWORD);
    await decline.check();
    await expect(input).toHaveValue('');
    await expect(input).toBeDisabled();
    expect(await pageHolds(page, TARGET_PASSWORD)).toEqual(HOLDS_NOTHING);
    await expect(card.getByTestId('secret-decline-note')).toContainText(
      'Ajan bu bilgi olmadan sürer',
    );
    await expect(card.getByTestId('secret-vault')).toHaveCount(0);
    await expect(submit).toBeEnabled();
    expect(blocking(await scan(page, 'secret-question-declined'))).toEqual([]);
    // Taken back: the field is open again, and empty.
    await decline.uncheck();
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue('');
    await expect(submit).toBeDisabled();
    await decline.check();
    expect(answers).toEqual([]);

    await submit.click();
    await expect(card).toHaveCount(0);
    expect(answers).toHaveLength(1);
    const sent = JSON.parse(answers[0]!) as { answers: { id: string }[] };
    expect(sent.answers).toEqual([{ id: sent.answers[0]!.id, declined: true }]);

    // The run was not closed: the agent blocks what needs the login and does the rest.
    const ended = await waitForRunState(studio.url, run.id, isTerminal);
    expect(ended.state).toBe('completed');
    expect(ended.counts).toMatchObject({ total: 2, passed: 1, failed: 0, blocked: 1 });
    await expect(statusBar(page)).toHaveAttribute('data-state', 'completed');
    const vault = await getJson<{ names: string[] }>(
      `${studio.url}/api/environments/${run.environment.id}/secrets`,
    );
    expect(vault.body.names).toEqual([]);

    // The answered question says that the secret was not given, also after a reload.
    await page.getByTestId('run-conversation').click();
    await expect(page).toHaveURL(`${studio.url}/c/${run.conversationId}`);
    await expect(page.getByTestId('secret-declined')).toBeVisible();
    await expect(page.getByTestId('secret-given')).toHaveCount(0);
    await page.reload();
    await waitConnected(page);
    await expect(page.getByTestId('secret-declined')).toBeVisible();
    await expect(page.getByTestId('secret-given')).toHaveCount(0);
    const said = JSON.stringify(await serverConversation(studio.url, run.conversationId));
    expect(said).not.toContain('Gizli girdi verildi: PAROLA');
    expect(said).not.toContain(TARGET_PASSWORD);
  });

  test('F4 secret input, closed unanswered: the run that waits is closed without a result', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    const answers = trackAnswers(page);
    await gotoConnected(page, `/c/${run.conversationId}`);
    const card = page.getByTestId('chat-pane').getByTestId('secret-question');
    await expect(card.getByTestId('secret-input')).toHaveAttribute('type', 'password');
    await expect(card.getByTestId('question-dismiss-note')).toContainText(
      'Yanıtlamadan kapatırsan bu soruyu bekleyen koşu kapatılır.',
    );
    // An empty answer is not sent: neither the button nor Enter in the field does it.
    await expect(card.getByTestId('question-answer')).toBeDisabled();
    await card.getByTestId('secret-input').press('Enter');
    await page.waitForTimeout(300);
    expect(answers).toEqual([]);
    expect((await serverRun(studio.url, run.id)).run.state).toBe('waiting_for_input');

    // One click closes nothing: the waiting run would end, so it is asked first.
    await card.getByTestId('question-dismiss').click();
    const confirm = card.getByTestId('question-dismiss-confirm');
    await expect(confirm).toContainText('bekleyen koşu da kapatılır');
    await expect(card.getByTestId('question-dismiss-confirm-cancel')).toBeFocused();
    await card.getByTestId('question-dismiss-confirm-cancel').click();
    await expect(confirm).toHaveCount(0);
    await page.waitForTimeout(300);
    expect((await serverRun(studio.url, run.id)).run.state).toBe('waiting_for_input');
    await expect(card.getByTestId('secret-input')).toBeVisible();

    await card.getByTestId('question-dismiss').click();
    await card.getByTestId('question-dismiss-confirm-accept').click();
    const ended = await waitForRunState(studio.url, run.id, isTerminal);
    expect(ended.result).not.toBe('passed');
    expect(ended.counts).toMatchObject({ passed: 0, open: 0 });
    expect(ended.stateReason).toContain('yanıtsız kapatıldı');
    await expect(page.getByTestId('secret-input')).toHaveCount(0);
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', ended.state);
    await expect(page.getByTestId('test-run')).toHaveAttribute(
      'data-result',
      ended.result ?? 'none',
    );
    await expect(page.getByTestId('test-run')).not.toContainText(/geçti/i);
    // The run screen gives the reason, and offers nothing to control.
    await page.getByTestId('test-run-open').click();
    await expect(statusBar(page).getByTestId('run-state-reason')).toContainText(ended.stateReason!);
    await expect(page.getByTestId('run-controls')).toHaveCount(0);
    await expect(page.getByTestId('run-question-card')).toHaveCount(0);
    expect(answers).toEqual([]);
  });

  test('F4 secret input from the conversation: "Soruyu aç" is not needed there, and a second conversation’s run never sees the value', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    const run = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
    const other = await startConversation(studio.url, 'gizli değeri söyle');
    await gotoConnected(page, `/c/${run.conversationId}`);
    await page.getByTestId('chat-pane').getByTestId('secret-input').fill(TARGET_PASSWORD);
    // Shown on request while typing, masked again by default.
    await page.getByTestId('chat-pane').getByTestId('secret-toggle').click();
    await expect(page.getByTestId('chat-pane').getByTestId('secret-input')).toHaveAttribute(
      'type',
      'text',
    );
    await page.getByTestId('chat-pane').getByTestId('secret-toggle').click();
    await expect(page.getByTestId('chat-pane').getByTestId('secret-input')).toHaveAttribute(
      'type',
      'password',
    );
    await page.getByTestId('chat-pane').getByTestId('secret-input').press('Enter');
    await expect(page.getByTestId('chat-pane').getByTestId('secret-given')).toBeVisible();
    const ended = await waitForRunState(studio.url, run.id, isTerminal);
    expect(ended).toMatchObject({ state: 'completed', result: 'passed' });
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-result', 'passed');
    expect(await pageHolds(page, TARGET_PASSWORD)).toEqual(HOLDS_NOTHING);
    expect(JSON.stringify(await serverConversation(studio.url, other))).not.toContain(
      TARGET_PASSWORD,
    );
  });
});
