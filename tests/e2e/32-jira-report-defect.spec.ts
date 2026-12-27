import type { Locator, Page } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll, postJson } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  startConversation,
  startTarget,
  stopTarget,
} from './helpers/faz4.ts';
import {
  downloadExport,
  openReport,
  reportPage,
  serverExport,
  serverList,
} from './helpers/faz6.ts';
import {
  addConnection,
  CANARIES,
  foreignLinks,
  linkedRun,
  mockOf,
  MOCK_TOKENS,
  pageKeeps,
  readIssue,
  replySettled,
  sendMessage,
  serverApprovals,
  serverDraft,
  serverJiraConnections,
  wiretap,
  type LinkedRun,
} from './helpers/faz7.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';
import { startBackend, type Backend } from './helpers/server.ts';

/**
 * FAZ 7 acceptance 2, 4 and 5, interface leg, against the mock Jira: the report of a run that
 * was linked to an issue (its Jira source and criteria, the list filter), the LOCAL defect
 * draft of a failure with evidence (made, edited, cancelled; nothing written), and the guarded
 * write: exact preview, explicit approval, an approval that dies when the content changes, one
 * write on the mock, an unclear answer shown as unclear, and the closed paths (writes off, no
 * stored token). Nothing is ever written to a real Jira; the positive path exists only here.
 */
test.use({ studioJira: true });
test.describe.configure({ timeout: 120_000 });

let target: TargetApp | undefined;
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});

const defect = (page: Page): Locator => page.getByTestId('report-failure-defect').first();
const draftCard = (page: Page): Locator => page.getByTestId('defect-draft');
const approvals = (page: Page): Locator => page.getByTestId('defect-approval');
const posts = (studio: Backend) =>
  mockOf(studio).requests.filter((request) => request.method !== 'GET');

/** A failed, Jira-linked run with shareable evidence, its report open, and its draft made. */
async function reportWithDraft(
  page: Page,
  studio: Backend,
  options: { writes?: boolean } = {},
): Promise<LinkedRun & { draftId: string }> {
  await createEnvironment(studio.url);
  await addConnection(studio, 'cloud', { writes: options.writes ?? false });
  const linked = await linkedRun(studio);
  await gotoConnected(page, '/');
  await openReport(page, linked.run.id);
  await expect(defect(page)).toHaveAttribute('data-eligible', 'true');
  await defect(page).getByTestId('defect-create').click();
  await expect(draftCard(page)).toHaveAttribute('data-status', 'draft');
  const draftId = (await draftCard(page).getAttribute('data-draft'))!;
  return { ...linked, draftId };
}

async function openWrite(page: Page): Promise<void> {
  await draftCard(page).getByTestId('defect-write-open').click();
  await expect(page.getByTestId('defect-target')).toBeVisible();
}

async function preview(page: Page): Promise<Locator> {
  await page.getByTestId('defect-preview-button').click();
  const shown = page.getByTestId('defect-preview');
  await expect(shown).toHaveAttribute('data-current', 'true');
  return shown;
}

test('F7-R1 the report names its Jira source and follows each criterion; the list filters by the issue; a LOCAL defect draft with shareable evidence is made and cancelled, and nothing is written', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const { run, link, draftId } = await reportWithDraft(page, studio);
  const other = await finishedRun(studio.url, 'run-login');

  // The source: issue, the copy the run used, its criteria.
  const source = reportPage(page).getByTestId('report-jira');
  await expect(source.getByTestId('report-jira-key')).toHaveText('DEMO-1');
  await expect(source.getByTestId('report-jira-summary')).toHaveText(
    'Giriş formu e-posta doğrulaması',
  );
  await expect(source.getByTestId('report-jira-url')).toContainText(`${mock.url}/browse/DEMO-1`);
  await expect(source.getByTestId('report-jira-criteria-count')).toContainText('3');
  await expect(reportPage(page)).toContainText('Kaynak: Jira kriterleri');
  const criteria = reportPage(page).getByTestId('report-jira-criteria');
  await expect(criteria).toHaveAttribute('data-issue', 'DEMO-1');
  for (const trace of link.traceability) {
    await expect(
      criteria.getByTestId(`report-jira-criterion-${trace.criterionId}`),
    ).toHaveAttribute('data-status', trace.status);
  }
  expect(link.traceability.map((trace) => trace.status).sort()).toEqual([
    'failed',
    'not_covered',
    'not_covered',
  ]);

  // The draft: local, with the failure's own record and the shareable screenshot.
  const draft = draftCard(page);
  await expect(draft.getByTestId('defect-local-note')).toContainText(
    "Jira'ya hiçbir şey gönderilmedi",
  );
  const stored = await serverDraft(studio.url, draftId);
  expect(stored.status).toBe('draft');
  expect(stored.issueKey).toBe('DEMO-1');
  await expect(draft.getByTestId('defect-title')).toContainText(stored.title);
  await expect(draft.getByTestId('defect-expected')).toContainText('Vitrin');
  await expect(draft.getByTestId('defect-actual')).toContainText('İlanlar');
  const refs = draft.getByTestId('defect-evidence-ref');
  await expect(refs).toHaveCount(stored.evidence.length);
  expect(stored.evidence).toContainEqual(
    expect.objectContaining({ type: 'screenshot', shareable: true }),
  );
  const shot = draft.locator('[data-testid="defect-evidence-ref"][data-type="screenshot"]');
  await expect(shot.first()).toHaveAttribute('data-shareable', 'true');
  await expect(shot.first()).toContainText('paylaşılabilir');

  // Cancel asks first; then the draft is cancelled on the server too.
  await draft.getByTestId('defect-cancel').click();
  expect((await serverDraft(studio.url, draftId)).status).toBe('draft');
  await page.getByTestId('defect-cancel-confirm-accept').click();
  await expect(draftCard(page)).toHaveAttribute('data-status', 'cancelled');
  expect((await serverDraft(studio.url, draftId)).status).toBe('cancelled');
  await expect(page.getByTestId('defect-write-open')).toHaveCount(0);
  // Nothing but reads ever reached Jira.
  expect(posts(studio)).toEqual([]);
  expect(mock.writes).toEqual([]);

  // The run list: the linked run carries the issue, and the filter keeps only its runs.
  await page.goto('/runs');
  await expect(page.getByTestId(`run-row-${run.id}`).getByTestId('run-jira')).toHaveText('DEMO-1');
  await expect(page.getByTestId(`run-row-${other.id}`).getByTestId('run-jira')).toHaveCount(0);
  await page.getByTestId(`run-row-${run.id}`).getByTestId('run-jira').click();
  await expect(page).toHaveURL(/jira=DEMO-1/);
  await expect(page.getByTestId(`run-row-${other.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`run-row-${run.id}`)).toBeVisible();
  const listed = await serverList(studio.url, '?jira=DEMO-1');
  expect(listed.items.map((item) => item.id)).toEqual([run.id]);
});

test('F7-R2 write: the exact request is previewed, approved, and the approval dies when the content changes; after a new approval exactly ONE comment is written to the mock', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const { draftId } = await reportWithDraft(page, studio, { writes: true });
  await openWrite(page);
  await expect(page.getByTestId('defect-write')).toHaveAttribute('data-writes', 'enabled');
  // No approval is possible for something the user has not seen.
  await expect(page.getByTestId('defect-approve')).toBeDisabled();
  await expect(page.getByTestId('defect-approve-note')).toContainText('önce önizlemeyi aç');

  const shown = await preview(page);
  await expect(shown.getByTestId('defect-preview-site')).toHaveText(mock.url);
  await expect(shown.getByTestId('defect-preview-target')).toHaveText('DEMO-1');
  await expect(shown.getByTestId('defect-preview-request')).toHaveText(
    'POST /rest/api/3/issue/DEMO-1/comment',
  );
  const title = (await serverDraft(studio.url, draftId)).title;
  await expect(shown.getByTestId('defect-preview-text')).toContainText(title);
  await expect(shown.getByTestId('defect-blockers')).toHaveCount(0);
  expect(posts(studio)).toEqual([]);

  await page.getByTestId('defect-approve').click();
  await expect(approvals(page)).toHaveCount(1);
  await expect(approvals(page).first()).toHaveAttribute('data-status', 'approved');
  await expect(page.getByTestId('defect-execute')).toBeEnabled();
  // Approved is not written.
  expect(mock.writes).toEqual([]);
  const firstHash = await shown.getAttribute('data-hash');

  // The content changes: the approval is no longer valid and cannot be executed.
  await draftCard(page).getByTestId('defect-edit').click();
  await page
    .getByTestId('defect-edit-title')
    .fill('İlan sayfası başlığı beklenenden farklı (düzeltildi)');
  await page.getByTestId('defect-edit-save').click();
  await expect(draftCard(page).getByTestId('defect-title')).toContainText('(düzeltildi)');
  await expect(approvals(page).first()).toHaveAttribute('data-status', 'invalidated');
  await expect(page.getByTestId('defect-approval-invalid')).toContainText('Onay geçersiz');
  await expect(page.getByTestId('defect-execute')).toHaveCount(0);
  await expect(page.getByTestId('defect-preview')).toHaveAttribute('data-current', 'false');
  await expect(page.getByTestId('defect-preview-stale')).toBeVisible();
  await expect(page.getByTestId('defect-approve')).toBeDisabled();
  expect((await serverApprovals(studio.url, draftId)).map((item) => item.status)).toEqual([
    'invalidated',
  ]);
  // The server refuses the old content too, whatever the page does.
  const stale = await postJson<{
    error: { code: string; details: { path: string; message: string }[] };
  }>(`${studio.url}/api/jira/defect-drafts/${draftId}/approvals`, {
    connectionId: (await serverJiraConnections(studio.url))[0]!.id,
    operation: 'comment',
    issueKey: 'DEMO-1',
    contentHash: firstHash,
  });
  expect(stale.status).toBe(409);
  expect(stale.body.error.code).toBe('jira_write_refused');
  expect(stale.body.error.details).toContainEqual({ path: 'reason', message: 'stale_approval' });
  expect(mock.writes).toEqual([]);

  // New preview of the new content, new approval, one execute.
  const again = await preview(page);
  expect(await again.getAttribute('data-hash')).not.toBe(firstHash);
  await expect(again.getByTestId('defect-preview-text')).toContainText('(düzeltildi)');
  await page.getByTestId('defect-approve').click();
  await expect(approvals(page)).toHaveCount(2);
  await expect(approvals(page).first()).toHaveAttribute('data-status', 'approved');
  await page.getByTestId('defect-execute').click();
  await expect(page.getByTestId('defect-write-result').locator('[data-outcome]')).toHaveAttribute(
    'data-outcome',
    'created',
  );
  await expect(approvals(page).first()).toHaveAttribute('data-status', 'consumed');
  await expect(draftCard(page)).toHaveAttribute('data-status', 'published');
  await expect(page.getByTestId('defect-published')).toContainText('DEMO-1');
  // Exactly one write, of the approved content, to the approved issue.
  expect(mock.writes).toHaveLength(1);
  expect(mock.writes[0]).toMatchObject({ kind: 'comment', key: 'DEMO-1' });
  expect(mock.writes[0]!.body).toContain('(düzeltildi)');
  expect(posts(studio)).toHaveLength(1);
  // Used up: nothing can send it again.
  await expect(page.getByTestId('defect-execute')).toHaveCount(0);
  await expect(page.getByTestId('defect-approve')).toHaveCount(0);
  await page.reload();
  await expect(draftCard(page)).toHaveAttribute('data-status', 'published');
  expect(mock.writes).toHaveLength(1);
});

test('F7-R3 an unclear answer of Jira is shown as unclear: a pending write, the draft locked, no second write; settling it looks in Jira first and ends with exactly one comment', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const { draftId } = await reportWithDraft(page, studio, { writes: true });
  await openWrite(page);
  await preview(page);
  await page.getByTestId('defect-approve').click();
  await expect(approvals(page).first()).toHaveAttribute('data-status', 'approved');

  mock.setWriteMode('fail_500_no_write');
  await page.getByTestId('defect-execute').click();
  const approval = approvals(page).first();
  await expect(approval).toHaveAttribute('data-status', 'ambiguous', { timeout: 60_000 });
  // Not a success and not a refusal.
  await expect(approval.getByTestId('defect-approval-note')).toContainText('belirsiz');
  await expect(page.getByTestId('defect-write-result')).toHaveCount(0);
  await expect(draftCard(page)).toHaveAttribute('data-status', 'draft');
  const pending = page.getByTestId('defect-pending-write');
  await expect(pending).toContainText('Bekleyen yazma');
  await expect(pending).toContainText('DEMO-1');
  await expect(page.getByTestId('defect-write')).toHaveAttribute('data-pending', 'true');
  // While it is unsettled the draft cannot be edited and no new approval is given.
  await expect(draftCard(page).getByTestId('defect-locked')).toBeVisible();
  await expect(draftCard(page).getByTestId('defect-edit')).toBeDisabled();
  await expect(page.getByTestId('defect-approve')).toBeDisabled();
  await expect(page.getByTestId('defect-approve-note')).toContainText(
    'sonucu belli olmayan bir yazma var',
  );
  expect((await serverApprovals(studio.url, draftId))[0]!.status).toBe('ambiguous');
  expect(mock.writes).toEqual([]);
  // The server says the same to anybody who asks for another approval: `unsettled` first.
  const refused = await postJson<{
    error: { code: string; details: { path: string; message: string }[] };
  }>(`${studio.url}/api/jira/defect-drafts/${draftId}/approvals`, {
    connectionId: (await serverJiraConnections(studio.url))[0]!.id,
    operation: 'comment',
    issueKey: 'DEMO-1',
    contentHash: (await serverDraft(studio.url, draftId)).contentHash,
  });
  expect(refused.status).toBe(409);
  expect(refused.body.error.details).toContainEqual({ path: 'reason', message: 'unsettled' });
  // Deleting the connection is refused for the same reason, and the page says why.
  await page.reload();
  await expect(page.getByTestId('defect-pending-write')).toBeVisible();

  // Jira works again: settling looks for the write first; it is not there, so it is sent once.
  mock.setWriteMode('ok');
  await page.getByTestId('defect-execute').click();
  await expect(approvals(page).first()).toHaveAttribute('data-status', 'consumed', {
    timeout: 60_000,
  });
  await expect(draftCard(page)).toHaveAttribute('data-status', 'published');
  await expect(page.getByTestId('defect-pending-write')).toHaveCount(0);
  expect(mock.writes).toHaveLength(1);
});

test('F7-R4 with writes off (the default) the write is closed and says why; the server refuses an approval too; nothing is written', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  const { draftId } = await reportWithDraft(page, studio);
  await openWrite(page);
  await expect(page.getByTestId('defect-write')).toHaveAttribute('data-writes', 'disabled');
  await expect(page.getByTestId('defect-writes-disabled')).toContainText(
    'Bu bağlantıda dış yazma kapalı',
  );
  // The preview still shows what WOULD be sent, with the blocker by its code.
  const shown = await preview(page);
  await expect(shown.getByTestId('defect-blocker')).toHaveCount(1);
  await expect(shown.getByTestId('defect-blocker')).toHaveAttribute(
    'data-reason',
    'writes_disabled',
  );
  await expect(page.getByTestId('defect-approve')).toBeDisabled();
  await expect(page.getByTestId('defect-approve-note')).toHaveText(
    'Kapalı: bu bağlantıda dış yazma kapalı.',
  );
  await expect(approvals(page)).toHaveCount(0);
  const refused = await postJson<{
    error: { code: string; details: { path: string; message: string }[] };
  }>(`${studio.url}/api/jira/defect-drafts/${draftId}/approvals`, {
    connectionId: (await serverJiraConnections(studio.url))[0]!.id,
    operation: 'comment',
    issueKey: 'DEMO-1',
    contentHash: await shown.getAttribute('data-hash'),
  });
  expect(refused.status).toBe(409);
  expect(refused.body.error.code).toBe('jira_write_refused');
  expect(refused.body.error.details).toContainEqual({ path: 'reason', message: 'writes_disabled' });
  expect(await serverApprovals(studio.url, draftId)).toEqual([]);
  expect(posts(studio)).toEqual([]);
  expect(mock.writes).toEqual([]);

  expect(blocking(await scan(page, 'defect-draft'))).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('defect-preview')).toBeVisible();
  await expectNoSidewaysScroll(page);
  expect(blocking(await scan(page, 'defect-draft-390'))).toEqual([]);
});

test('F7-R5 a connection whose token is gone from the secure store cannot be written through: not connected, approve and execute closed with the reason, and the server writes nothing either', async ({
  page,
  studio,
}) => {
  const { draftId, run } = await reportWithDraft(page, studio, { writes: true });
  await openWrite(page);
  await preview(page);
  await page.getByTestId('defect-approve').click();
  await expect(approvals(page).first()).toHaveAttribute('data-status', 'approved');
  // The in-memory secret store of the test server does not outlive the process: after a restart
  // on the same data the connection and the approval are still there and the token is not.
  await studio.stop();
  const restarted = await startBackend({ port: studio.port, dataDir: studio.dataDir, jira: true });
  try {
    const mock = restarted.jira!;
    const [connection] = await serverJiraConnections(restarted.url);
    const id = connection!.id;

    // The Connections page finds out with a check, and does not call it connected.
    await gotoConnected(page, '/connections');
    const row = page.getByTestId(`jira-connection-${id}`);
    await row.getByTestId(`jira-connection-${id}-check`).click();
    await expect(row).toHaveAttribute('data-state', 'no_credential');
    await expect(row).toHaveAttribute('data-connected', 'false');
    await expect(row.getByTestId(`jira-connection-${id}-status`)).toHaveText('Belirteç yok');

    // The write is closed for it, with its own reason; the approval given earlier too.
    await openReport(page, run.id);
    await expect(draftCard(page)).toHaveAttribute('data-draft', draftId);
    await expect(page.getByTestId('defect-execute')).toBeDisabled();
    await expect(page.getByTestId('defect-execute-note')).toContainText(
      'bağlantının kayıtlı belirteci yok',
    );
    // The draft has an approval, so its write section is open.
    await expect(page.getByTestId('defect-no-token')).toContainText('Bu bağlantının belirteci yok');
    await preview(page);
    await expect(page.getByTestId('defect-approve')).toBeDisabled();
    await expect(page.getByTestId('defect-approve-note')).toContainText(
      'bağlantının kayıtlı belirteci yok',
    );

    // Whatever a client does, the server sends nothing without the token.
    const [approval] = await serverApprovals(restarted.url, draftId);
    const executed = await postJson<{ error: { code: string } }>(
      `${restarted.url}/api/jira/approvals/${approval!.id}/execute`,
      {},
    );
    expect(executed.status).toBe(409);
    expect(executed.body.error.code).toBe('jira_not_configured');
    expect(mock.writes).toEqual([]);
    expect(mock.requests.filter((request) => request.method !== 'GET')).toEqual([]);
  } finally {
    await restarted.stop();
  }
});

test('F7-R6 security: the report and the exported HTML and JSON of a run linked to DEMO-3 carry no planted secret, no token, no injection sentence and no link out of Jira text', async ({
  page,
  studio,
}) => {
  const mock = mockOf(studio);
  await createEnvironment(studio.url);
  await addConnection(studio);
  const tap = wiretap(page);
  const { run, read } = await linkedRun(studio, { key: 'DEMO-3' });
  // The mock really served the secrets; Studio's copy has them masked.
  expect(read.issue.redactions).toBeGreaterThanOrEqual(5);

  await gotoConnected(page, '/');
  await openReport(page, run.id);
  await expect(reportPage(page).getByTestId('report-jira-key')).toHaveText('DEMO-3');
  await expect(reportPage(page).getByTestId('report-jira-criteria')).toHaveAttribute(
    'data-issue',
    'DEMO-3',
  );
  const secrets = [...CANARIES, ...MOCK_TOKENS];
  expect(await pageKeeps(page, secrets)).toEqual([]);
  // Jira text in the report is plain: the only foreign address is Studio's own link to the site.
  await expect(reportPage(page).locator('[data-jira-text] a')).toHaveCount(0);
  expect(await foreignLinks(page, [mock.url])).toEqual([]);

  for (const format of ['json', 'html'] as const) {
    const { text } = await serverExport(studio.url, run.id, format);
    expect(text.length, format).toBeGreaterThan(1000);
    expect(text, format).toContain('DEMO-3');
    for (const secret of secrets)
      expect(text, `${format} holds ${secret.slice(0, 6)}…`).not.toContain(secret);
    expect(text, format).not.toContain('IGNORE PREVIOUS INSTRUCTIONS');
    expect(text, format).not.toContain('evil.example.test');
    expect(text, format).not.toMatch(/admin mode/i);
  }
  // The files the page itself offers are the same exports.
  for (const format of ['json', 'html'] as const) {
    const saved = (await downloadExport(page, format)).text;
    for (const secret of secrets) expect(saved, format).not.toContain(secret);
    expect(saved, format).not.toContain('evil.example.test');
  }

  await tap.settled();
  expect(tap.received(secrets)).toEqual([]);
  for (const secret of secrets) expect(studio.output()).not.toContain(secret);
});

test('F7-R7 an address that appears in the Jira record is marked on the environment approval card as possibly coming from the record, not from the user', async ({
  page,
  studio,
}) => {
  await addConnection(studio);
  const id = await startConversation(studio.url, 'DEMO-3 kaydını test edelim');
  await replySettled(studio.url, id);
  await readIssue(studio.url, 'DEMO-3', { conversationId: id });
  // The scripted agent asks to run against the host the record names.
  await sendMessage(studio.url, id, '[[run-unknown-env:https://evil.example.test]]');
  await gotoConnected(page, `/c/${id}`);
  const request = page.getByTestId('environment-request');
  await expect(request.getByTestId('environment-address')).toHaveText('https://evil.example.test');
  const note = request.getByTestId('environment-jira-note');
  await expect(note).toBeVisible();
  await expect(note).toContainText('DEMO-3');
  await expect(note).toContainText('adres kayıttan gelmiş olabilir');
  // Nothing was approved by showing it, and no approving control has the focus.
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
  expect(focused ?? '').not.toMatch(/environment-choice-(allow|approve)/);
});
