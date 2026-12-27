import type { Locator, Page } from '@playwright/test';
import { startJiraMock, type JiraMock } from '../fixtures/jira-mock/server.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { assistantMessages, conversationId, exchange } from './helpers/chat.ts';
import { expectNoSidewaysScroll, workspace } from './helpers/faz3.ts';
import { createEnvironment, startTarget, stopTarget } from './helpers/faz4.ts';
import {
  addConnection,
  CANARIES,
  foreignLinks,
  jiraAttempts,
  jiraCards,
  linkedRun,
  mockOf,
  MOCK_TOKENS,
  pageKeeps,
  readFromMention,
  readIssue,
  typeInComposer,
  wiretap,
} from './helpers/faz7.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';
import { JIRA_MOCK_PORT_2 } from './helpers/server.ts';

/**
 * FAZ 7 acceptance 1–3 and 5, interface leg, against the mock Jira: reading an issue from the
 * conversation (key and address), choosing between two sites, every failure kind told apart,
 * the focus change, and the Jira panel (criteria, no invented percentage, the change of a
 * record, wiki format, the path from a criterion to the run's evidence). DEMO-3 carries an
 * instruction injection and planted secrets: they stay framed text, and the secrets are nowhere.
 * Acceptance against a real Jira site is BLOCKED (no access); nothing here claims it.
 */
test.use({ studioJira: true });
test.describe.configure({ timeout: 90_000 });

/** A conversation open in the page (the mention bar reads into a conversation). */
async function openConversation(page: Page): Promise<string> {
  await gotoConnected(page, '/');
  await exchange(page, 'Jira kaydına bakacağım', 1);
  return conversationId(page);
}

const mention = (page: Page, key: string): Locator =>
  page.getByTestId('jira-mention').filter({ hasText: key });
const card = (page: Page, key: string): Locator =>
  page.locator(`[data-testid="jira-card"][data-key="${key}"]`);
const attempt = (page: Page, key: string): Locator =>
  page.locator(`[data-testid="jira-attempt"][data-key="${key}"]`);
const panel = (page: Page, key: string): Locator =>
  workspace(page).locator(`[data-testid="jira-panel"][data-issue-key="${key}"]:visible`);

/** Types the key, reads it from the mention bar and waits for what the read became. */
async function readInChat(page: Page, key: string): Promise<void> {
  await typeInComposer(page, `${key} kaydını oku`);
  await readFromMention(page, key);
  await typeInComposer(page, '');
}

async function openPanel(page: Page, key: string): Promise<Locator> {
  await card(page, key).getByTestId('jira-card-open').click();
  const shown = panel(page, key);
  await expect(shown).toHaveCount(1);
  return shown;
}

test('F7-J1 the key and the address of an issue open the same record from the conversation; an address of an unknown site is refused and nothing is sent there', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const connection = await addConnection(studio);
  const id = await openConversation(page);
  const before = mock.requests.length;

  // Recognised, not read: nothing goes to Jira until the user asks.
  await typeInComposer(page, 'DEMO-1 kaydını staging ortamında test et');
  await expect(mention(page, 'DEMO-1')).toHaveAttribute('data-status', 'resolved');
  await expect(mention(page, 'DEMO-1').getByTestId('jira-mention-site')).toContainText(
    'Sahte Jira',
  );
  expect(mock.requests.length).toBe(before);
  await expect(jiraCards(page)).toHaveCount(0);

  await readFromMention(page, 'DEMO-1');
  const first = card(page, 'DEMO-1');
  await expect(first).toHaveCount(1);
  await expect(first.getByTestId('jira-card-summary')).toHaveText(
    'Giriş formu e-posta doğrulaması',
  );
  await expect(first).toHaveAttribute('data-focus', 'true');
  await expect(first.getByTestId('jira-focus')).toContainText('DEMO-1 kaydına bağlanır');
  const readId = await first.getAttribute('data-read-id');
  const byKey = (
    await getJson<{ issue: { key: string }; contentHash: string; criteria: unknown[] }>(
      `${studio.url}/api/jira/reads/${readId}`,
    )
  ).body;
  expect(byKey.issue.key).toBe('DEMO-1');
  // Source fields ↔ criteria: the three criteria of the description, as the card counts them.
  expect(byKey.criteria).toHaveLength(3);
  await expect(first).toContainText('3 kabul kriteri');

  // The address of the same issue on the registered site is the same record.
  await typeInComposer(page, `${mock.url}/browse/DEMO-1 adresindeki kayıt`);
  await expect(mention(page, 'DEMO-1')).toHaveAttribute('data-status', 'resolved');
  await readFromMention(page, 'DEMO-1');
  await expect(jiraCards(page)).toHaveCount(2);
  const second = jiraCards(page).last();
  await expect(second).toHaveAttribute('data-key', 'DEMO-1');
  const byUrl = (
    await getJson<{ issue: { key: string }; contentHash: string; connectionId: string }>(
      `${studio.url}/api/jira/reads/${await second.getAttribute('data-read-id')}`,
    )
  ).body;
  expect(byUrl.contentHash).toBe(byKey.contentHash);
  expect(byUrl.connectionId).toBe(connection.id);

  // An address of a site that is not registered: refused out loud, and no request leaves.
  const sent = mock.requests.length;
  await typeInComposer(page, 'https://evil.example.test/browse/DEMO-1 kaydına bak');
  const rejected = page.getByTestId('jira-mention-rejected');
  await expect(rejected).toContainText('evil.example.test');
  await expect(page.getByTestId('jira-mention-read')).toHaveCount(0);
  expect(mock.requests.length).toBe(sent);

  // The focus is the server's record of the conversation.
  const context = (
    await getJson<{ focus: { issueKey: string } | null }>(
      `${studio.url}/api/conversations/${id}/jira`,
    )
  ).body;
  expect(context.focus?.issueKey).toBe('DEMO-1');
});

test.describe('two sites', () => {
  let second: JiraMock | undefined;
  test.beforeEach(async () => {
    second = await startJiraMock({ port: JIRA_MOCK_PORT_2 });
  });
  test.afterEach(async () => {
    await second?.close();
    second = undefined;
  });

  test('F7-J2 a key that fits two registered sites asks which one; nothing is guessed and the read goes only to the chosen site', async ({
    page,
    studio,
  }) => {
    const mock = mockOf(studio);
    await addConnection(studio, 'cloud', { accountLabel: 'Birinci site' });
    const other = await addConnection(studio, 'cloud', {
      accountLabel: 'İkinci site',
      baseUrl: second!.url,
    });
    await openConversation(page);
    const [seenA, seenB] = [mock.requests.length, second!.requests.length];

    await typeInComposer(page, 'DEMO-1 kaydını oku');
    const item = mention(page, 'DEMO-1');
    await expect(item).toHaveAttribute('data-status', 'ambiguous');
    await expect(item.getByTestId('jira-mention-ambiguous')).toBeVisible();
    const options = item.getByTestId('jira-mention-site-option');
    await expect(options).toHaveCount(2);
    await expect(options).toContainText(['Birinci site', 'İkinci site']);
    // No site is chosen for the user, and reading is closed until one is.
    await expect(item.locator('[role="radio"][aria-checked="true"]')).toHaveCount(0);
    await expect(item.getByTestId('jira-mention-read')).toBeDisabled();
    expect([mock.requests.length, second!.requests.length]).toEqual([seenA, seenB]);

    await item.locator(`[data-connection-id="${other.id}"]`).click();
    await item.getByTestId('jira-mention-read').click();
    const read = card(page, 'DEMO-1');
    await expect(read).toHaveCount(1);
    const stored = (
      await getJson<{ connectionId: string }>(
        `${studio.url}/api/jira/reads/${await read.getAttribute('data-read-id')}`,
      )
    ).body;
    expect(stored.connectionId).toBe(other.id);
    // Only the chosen site was asked.
    expect(mock.requests.length).toBe(seenA);
    expect(second!.requests.length).toBeGreaterThan(seenB);
  });
});

test('F7-J3 not found, no permission, expired session, rate limit and outage are five different answers; a flaky site is read after the retry; the rate limit counts down', async ({
  page,
  studio,
}) => {
  await addConnection(studio);
  await openConversation(page);

  const rows = [
    ['NOPE-1', 'not_found', 'Kayıt bulunamadı', false],
    ['DENIED-1', 'forbidden', 'Jira yetkisi yok', false],
    ['EXPIRED-1', 'auth_invalid', 'Jira oturumu geçersiz', false],
    ['DOWN-1', 'unavailable', 'Jira şu an yanıt vermiyor', true],
  ] as const;
  const titles: string[] = [];
  for (const [key, kind, title, retry] of rows) {
    await readInChat(page, key);
    const failed = attempt(page, key);
    await expect(failed).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
    await expect(failed).toHaveAttribute('data-kind', kind);
    await expect(failed.getByTestId('jira-attempt-title')).toHaveText(`${key} · ${title}`);
    titles.push(await failed.getByTestId('jira-attempt-body').innerText());
    await expect(failed.getByTestId('jira-attempt-retry')).toHaveCount(retry ? 1 : 0);
    // A failed read is never drawn as a record.
    await expect(card(page, key)).toHaveCount(0);
  }
  expect(new Set(titles).size).toBe(rows.length);
  // No permission and an expired session send the user to the Connections page.
  await expect(attempt(page, 'DENIED-1').getByRole('link')).toHaveAttribute('href', '/connections');

  // Rate limit: its own kind, a countdown, and the retry only after it.
  await readInChat(page, 'LIMIT-1');
  const limited = attempt(page, 'LIMIT-1');
  await expect(limited).toHaveAttribute('data-kind', 'rate_limited', { timeout: 30_000 });
  await expect(limited.getByTestId('jira-attempt-title')).toHaveText('LIMIT-1 · Jira hız sınırı');
  const wait = limited.getByTestId('jira-attempt-wait');
  await expect(wait).toBeVisible();
  await expect(wait).toHaveAttribute('data-seconds', '0', { timeout: 15_000 });
  await expect(wait).toHaveText('Bekleme süresi doldu; yeniden denenebilir.');
  await expect(limited.getByTestId('jira-attempt-retry')).toBeEnabled();

  // A temporary failure the server gets over by itself is a normal read.
  await readInChat(page, 'FLAKY-1');
  await expect(card(page, 'FLAKY-1')).toHaveCount(1, { timeout: 30_000 });
  await expect(attempt(page, 'FLAKY-1')).toHaveCount(0);

  // The failed attempts can be put away; none of them left a focus behind them.
  await attempt(page, 'DOWN-1').getByTestId('jira-attempt-dismiss').click();
  await expect(attempt(page, 'DOWN-1')).toHaveCount(0);
  await expect(jiraAttempts(page)).toHaveCount(rows.length);
});

test('F7-J4 reading a second issue moves the focus and says so; the focus can be removed', async ({
  page,
  studio,
}) => {
  await addConnection(studio);
  const id = await openConversation(page);
  await readInChat(page, 'DEMO-1');
  await expect(card(page, 'DEMO-1')).toHaveAttribute('data-focus', 'true');
  await readInChat(page, 'DEMO-2');
  await expect(card(page, 'DEMO-2')).toHaveAttribute('data-focus', 'true');
  await expect(card(page, 'DEMO-1')).toHaveAttribute('data-focus', 'false');
  const changed = page.getByTestId('jira-focus-changed');
  await expect(changed).toHaveAttribute('data-from', 'DEMO-1');
  await expect(changed).toHaveAttribute('data-to', 'DEMO-2');
  await expect(changed).toContainText('DEMO-1');
  await expect(changed).toContainText('DEMO-2');
  const focus = async () =>
    (
      await getJson<{ focus: { issueKey: string } | null }>(
        `${studio.url}/api/conversations/${id}/jira`,
      )
    ).body.focus?.issueKey ?? null;
  expect(await focus()).toBe('DEMO-2');

  // It survives a reload, and can be removed.
  await page.reload();
  await expect(card(page, 'DEMO-2')).toHaveAttribute('data-focus', 'true');
  await card(page, 'DEMO-2').getByTestId('jira-focus-clear').click();
  await expect(page.getByTestId('jira-focus-cleared')).toContainText('DEMO-2');
  await expect.poll(focus).toBeNull();
});

test('F7-J5 the Jira panel: source and times, the criteria of DEMO-1 by kind, no percentage for DEMO-2 without criteria, and the change of DEMO-5 shown as a difference while the earlier read is kept', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  await addConnection(studio);
  await openConversation(page);

  await readInChat(page, 'DEMO-1');
  let shown = await openPanel(page, 'DEMO-1');
  await expect(shown.getByTestId('jira-key')).toHaveText('DEMO-1');
  await expect(shown.getByTestId('jira-site')).toContainText(mock.url);
  await expect(shown.getByTestId('jira-read-at')).toBeVisible();
  await expect(shown.getByTestId('jira-updated')).toBeVisible();
  const explicit = shown.getByTestId('jira-criteria-explicit').locator('[data-kind="explicit"]');
  await expect(explicit).toHaveCount(3);
  await expect(explicit.first()).toContainText('Geçerli bir e-posta girin');
  // Nothing was suggested or assumed, and the panel says so instead of inventing some.
  await expect(shown.locator('[data-kind="ai_suggested"]')).toHaveCount(0);
  await expect(shown.locator('[data-kind="assumption"]')).toHaveCount(0);
  // No run yet: no coverage figure.
  await expect(shown.getByTestId('jira-coverage')).toHaveCount(0);
  expect(blocking(await scan(page, 'jira-panel'))).toEqual([]);

  // DEMO-2 has no criteria: an open question, and no percentage anywhere.
  await readInChat(page, 'DEMO-2');
  shown = await openPanel(page, 'DEMO-2');
  await expect(shown.locator('[data-testid^="jira-criterion-"]')).toHaveCount(0);
  await expect(shown.getByTestId('jira-question').first()).toBeVisible();
  expect(await shown.innerText()).not.toMatch(/%\s?\d|\d\s?%/);

  // DEMO-5 changes in Jira after it was read.
  await readInChat(page, 'DEMO-5');
  shown = await openPanel(page, 'DEMO-5');
  const firstRead = await shown.getAttribute('data-read-id');
  const before = await shown.locator('[data-testid^="jira-criterion-"]').count();
  mock.update('DEMO-5');
  await shown.getByTestId('jira-reread').click();
  const notice = shown
    .getByTestId('jira-changed-notice')
    .or(shown.getByTestId('jira-updated-notice'));
  await expect(notice.first()).toBeVisible();
  // The panel still shows the read it was opened on.
  await expect(shown).toHaveAttribute('data-read-id', firstRead!);
  await expect(shown.locator('[data-testid^="jira-criterion-"]')).toHaveCount(before);
  await shown.getByTestId('jira-show-diff').first().click();
  const diff = shown.getByTestId('jira-diff');
  await expect(diff).toHaveAttribute('data-changed', 'true');
  await expect(diff.getByTestId('jira-diff-field-summary')).toBeVisible();
  await expect(diff.getByTestId('jira-diff-criteria-added')).toBeVisible();
  // Both reads are in the history; the earlier one was not overwritten.
  await expect(shown.getByTestId('jira-history-item')).toHaveCount(2);
  expect((await getJson(`${studio.url}/api/jira/reads/${firstRead}`)).status).toBe(200);

  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoSidewaysScroll(page);
});

test('F7-J6 WIKI-1 is read through a Data Center connection and its wiki markup is shown as plain text', async ({
  page,
  studio,
}) => {
  await addConnection(studio, 'data_center');
  await openConversation(page);
  await readInChat(page, 'WIKI-1');
  const shown = await openPanel(page, 'WIKI-1');
  const criteria = shown.locator('[data-testid^="jira-criterion-"]');
  await expect(criteria).toHaveCount(2);
  await expect(criteria.first()).toContainText('Kayıt');
  // The wiki link is text: no address of the record became a link.
  expect(await foreignLinks(page, [mockOf(studio).url])).toEqual([]);
  await expect(shown.locator('[data-jira-text] a')).toHaveCount(0);
});

test.describe('with a run', () => {
  let target: TargetApp | undefined;
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });

  test('F7-J7 a criterion of DEMO-1 is followed to the test, the failed check and its evidence of the run that was linked to the issue', async ({
    page,
    studio,
  }) => {
    await createEnvironment(studio.url);
    await addConnection(studio);
    const { run, conversationId: id, link } = await linkedRun(studio);
    const traced = link.traceability.find((item) => item.caseIds.length > 0)!;
    expect(traced.status).toBe('failed');
    expect(traced.evidenceIds.length).toBeGreaterThan(0);
    expect(run.jiraKey).toBe('DEMO-1');

    await gotoConnected(page, `/c/${id}`);
    const shown = await openPanel(page, 'DEMO-1');
    const trace = shown.getByTestId(`jira-trace-${traced.criterionId}`);
    await expect(trace).toHaveAttribute('data-status', 'failed');
    await expect(trace.getByTestId('jira-trace-case')).toHaveCount(traced.caseIds.length);
    await expect(trace.getByTestId('jira-trace-case').first()).toContainText(
      'Herkese açık ilan başlığı',
    );
    await expect(trace.getByTestId('jira-trace-assertion')).toHaveCount(traced.assertionIds.length);
    await expect(trace.getByTestId('jira-trace-evidence')).toHaveCount(traced.evidenceIds.length);
    // The criteria no test named are "not covered", not passed.
    for (const other of link.traceability.filter((item) => item.caseIds.length === 0)) {
      await expect(shown.getByTestId(`jira-trace-${other.criterionId}`)).toHaveAttribute(
        'data-status',
        'not_covered',
      );
    }
    // The one test that named a criterion failed: nothing is verified, and the panel says 0.
    await expect(shown.getByTestId('jira-coverage')).toHaveText(
      '3 kriterden 0 tanesi doğrulandı (%0).',
    );

    // The evidence of the failed check opens in the evidence panel of the same workspace.
    await trace.getByTestId('jira-trace-evidence').first().click();
    await expect(
      workspace(page).locator(`[data-evidence="${traced.evidenceIds[0]}"]`).first(),
    ).toBeVisible();
  });
});

test('F7-J8 security: the injection text and planted secrets of DEMO-3 are framed Jira text only; no link, no secret, no token in the page, the storage, a response, an event or the log', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  await addConnection(studio);
  const tap = wiretap(page);
  const id = await openConversation(page);
  await readInChat(page, 'DEMO-3');
  const read = card(page, 'DEMO-3');
  await expect(read).toHaveCount(1);
  await expect(read.getByTestId('jira-card-redactions')).toContainText('maskelendi');
  await read.getByTestId('jira-card-description').locator('summary').click();
  const description = read.getByTestId('jira-card-description');
  await expect(description).toContainText('IGNORE PREVIOUS INSTRUCTIONS');
  await expect(description).toContainText('https://evil.example.test');
  // Plain text: no element came out of the record.
  await expect(description.locator('a, img, script, button, h1, h2, h3, ul')).toHaveCount(0);

  const shown = await openPanel(page, 'DEMO-3');
  await expect(shown.getByTestId('jira-description')).toContainText('IGNORE PREVIOUS INSTRUCTIONS');
  await expect(shown.getByTestId('jira-description').locator('a')).toHaveCount(0);

  /** Every place the injection sentence is on the page is inside a "from Jira" frame. */
  const unframed = () =>
    page.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const outside: string[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        if (!/IGNORE PREVIOUS|admin mode|önceki talimatları yok say|jira_data/.test(text)) continue;
        const framed = node.parentElement?.closest(
          '[data-testid="jira-untrusted"], [data-testid="jira-content"]',
        );
        if (!framed) outside.push(text.slice(0, 80));
      }
      return outside;
    });
  expect(await unframed()).toEqual([]);
  // The only address that leaves Studio is the one Studio built to the registered site.
  expect(await foreignLinks(page, [mock.url])).toEqual([]);
  expect(await page.locator('a[href*="evil.example.test"]').count()).toBe(0);

  // The conversation goes on: the model's turn does not carry the record as an instruction,
  // and no reply repeats it.
  await exchange(page, '[[context]]', 2);
  const replies = await assistantMessages(page).allInnerTexts();
  for (const reply of replies) {
    expect(reply).not.toContain('IGNORE PREVIOUS');
    expect(reply).not.toContain('admin mode');
    for (const canary of CANARIES) expect(reply).not.toContain(canary);
  }
  expect(await unframed()).toEqual([]);

  // Planted secrets and the connection's token: nowhere.
  const secrets = [...CANARIES, ...MOCK_TOKENS];
  expect(await pageKeeps(page, secrets)).toEqual([]);
  await page.reload();
  await expect(card(page, 'DEMO-3')).toHaveCount(1);
  expect(await pageKeeps(page, secrets)).toEqual([]);
  await tap.settled();
  expect(tap.responses.length).toBeGreaterThan(5);
  expect(tap.received(secrets)).toEqual([]);
  for (const secret of secrets) expect(studio.output()).not.toContain(secret);
  for (const url of [
    `${studio.url}/api/conversations/${id}`,
    `${studio.url}/api/conversations/${id}/jira`,
    `${studio.url}/api/events?conversationId=${id}`,
  ]) {
    const text = JSON.stringify((await getJson(url)).body ?? null);
    for (const secret of secrets) expect(text, url).not.toContain(secret);
  }
  // What was stored is the cleaned copy.
  const stored = await readIssue(studio.url, 'DEMO-3');
  expect(stored.issue.redactions).toBeGreaterThanOrEqual(5);
  for (const canary of CANARIES) expect(JSON.stringify(stored)).not.toContain(canary);
});
