import type { Page } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { activePanel, workspace } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  openRunPanel,
  runPage,
  serverAssertions,
  serverEvidence,
  serverRun,
  serverSteps,
  startTarget,
  stopTarget,
  TARGET_EMAIL,
  TARGET_PASSWORD,
  TARGET_URL,
} from './helpers/faz4.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * FAZ 4 — from a failed verification to its evidence and its step, the evidence viewer and the
 * API inspector, against what real runs produced. Sensitive evidence is not requested or drawn
 * until asked for; what the API inspector shows is the masked record the server stored.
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

const MASK = '••••••';

async function openRun(page: Page, runId: string): Promise<void> {
  await gotoConnected(page, `/runs/${runId}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', runId);
}

/** Evidence ids whose CONTENT the page has asked the server for. */
function trackContentReads(page: Page): string[] {
  const reads: string[] = [];
  page.on('request', (request) => {
    const match = /^\/api\/evidence\/([^/]+)\/content$/.exec(new URL(request.url()).pathname);
    if (match) reads.push(match[1]!);
  });
  return reads;
}

test('F4 failed verification → evidence → step: the failed check leads to the exchange that failed it and to the step that made it, in one tab per panel', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-api');
  const assertions = await serverAssertions(studio.url, run.id);
  const failed = assertions.find((item) => item.status === 'failed')!;
  expect(failed).toMatchObject({ source: 'deterministic', expected: 404, actual: 200 });
  const steps = await serverSteps(studio.url, run.id);
  const evidence = await serverEvidence(studio.url, run.id);
  const exchange = evidence.find((item) => item.id === failed.evidenceIds[0])!;
  expect(exchange.type).toBe('http_exchange');
  const detail = await serverRun(studio.url, run.id);
  const failedCase = detail.cases.find((item) => item.id === failed.caseId)!;

  await openRun(page, run.id);
  const summary = page.getByTestId(`run-failed-assertion-${failed.id}`);
  await expect(summary).toContainText(failed.description);
  await expect(summary).toContainText(failed.failureReason!);

  // 1) The failed check, in the matrix: what was expected, what was measured, and how.
  await summary.getByTestId('run-failed-assertion-open').click();
  const matrix = activePanel(page).getByTestId('test-matrix');
  await expect(matrix).toBeVisible();
  const item = matrix.locator(`[data-assertion="${failed.id}"]`);
  await expect(item).toHaveAttribute('data-status', 'failed');
  await expect(item).toHaveAttribute('data-source', 'deterministic');
  await expect(item).toContainText(failed.description);
  await expect(item.getByTestId('assertion-expected')).toContainText('404');
  await expect(item.getByTestId('assertion-actual')).toContainText('200');
  await expect(item.getByTestId('assertion-reason')).toContainText(failed.failureReason!);
  // The repeat that confirmed it is the server's record, not a label of the page.
  const verification = matrix.getByTestId('verification');
  await expect(verification).toHaveAttribute('data-class', failedCase.verification!.classification);
  // The passed check of the other test is not mixed into this one.
  const passed = assertions.find((entry) => entry.status === 'passed')!;
  await expect(matrix.locator(`[data-assertion="${passed.id}"]`)).toHaveCount(0);

  // 2) Its evidence: the real exchange, in the API inspector.
  await item.locator(`[data-evidence="${exchange.id}"]`).click();
  const shown = activePanel(page).getByTestId('api-exchange');
  await expect(shown).toHaveAttribute('data-evidence', exchange.id);
  await expect(shown.getByTestId('api-request')).toContainText('GET');
  await expect(shown.getByTestId('api-request')).toContainText(`${TARGET_URL}/api/health`);
  await expect(shown.getByTestId('api-status')).toContainText('200');
  const content = await getJson<{ response: { body: string } }>(
    `${studio.url}/api/evidence/${exchange.id}/content`,
  );
  expect(content.status).toBe(200);
  for (const [key, value] of Object.entries(
    JSON.parse(content.body.response.body) as Record<string, unknown>,
  )) {
    if (typeof value === 'string') {
      await expect(shown.getByTestId('api-response')).toContainText(key);
      await expect(shown.getByTestId('api-response')).toContainText(value);
    }
  }
  // The checks made on this exchange are listed with it: the failed one.
  const own = shown.getByTestId('api-assertions').locator('[data-assertion]');
  await expect(own).toHaveCount(assertions.filter((a) => a.stepId === exchange.stepId).length);
  await expect(shown.locator(`[data-assertion="${failed.id}"]`)).toHaveAttribute(
    'data-status',
    'failed',
  );

  // 3) The same evidence from the summary, in the evidence viewer, and from there its step.
  await summary.getByTestId('run-failed-assertion-evidence').click();
  const viewer = activePanel(page).getByTestId('evidence-viewer');
  const opened = viewer.getByTestId('evidence-detail');
  await expect(opened).toHaveAttribute('data-evidence', exchange.id);
  await expect(opened).toHaveAttribute('data-type', 'http_exchange');
  await expect(opened).toContainText(exchange.title);
  await expect(opened).toContainText(exchange.sha256);
  await expect(viewer.getByTestId('evidence-list').locator('[data-evidence]')).toHaveCount(
    evidence.length,
  );
  await opened.getByTestId('evidence-open-step').click();
  const timeline = activePanel(page).getByTestId('execution-timeline');
  const marked = timeline.locator('[data-testid="timeline-step"][aria-current="step"]');
  await expect(marked).toHaveCount(1);
  await expect(marked).toHaveAttribute('data-step-id', failed.stepId);
  await expect(marked).toBeInViewport();
  const step = steps.find((entry) => entry.id === failed.stepId)!;
  await expect(marked).toContainText(step.title);
  await expect(timeline.getByTestId('timeline-step')).toHaveCount(steps.length);

  // 4) And back from the step to what it checked.
  await marked.getByTestId('timeline-step-assertions').click();
  await expect(
    activePanel(page).getByTestId('test-matrix').locator(`[data-assertion="${failed.id}"]`),
  ).toBeVisible();

  // All of it happened in the run's five tabs: a panel is retargeted, not opened again.
  await expect(workspace(page)).toHaveAttribute('data-panel-count', '5');
  expect(blocking(await scan(page, 'run-matrix-failed'))).toEqual([]);
});

test('F4 sensitive evidence: a screenshot that may show a secret is neither requested nor drawn until asked for, each one separately', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-login');
  const evidence = await serverEvidence(studio.url, run.id);
  const shots = evidence.filter((item) => item.type === 'screenshot');
  expect(shots.length).toBeGreaterThanOrEqual(2);
  expect(shots.every((item) => item.sensitive)).toBe(true);
  const trace = evidence.find((item) => item.type === 'trace')!;
  expect(trace.sensitive).toBe(true);
  const plain = evidence.find((item) => item.type === 'test_definition')!;
  expect(plain.sensitive).toBe(false);
  const reads = trackContentReads(page);
  await openRun(page, run.id);

  // The summary counts the evidence and says how much of it is sensitive.
  await expect(page.getByTestId('run-evidence-count')).toHaveAttribute(
    'data-count',
    String(evidence.length),
  );
  await expect(page.getByTestId('run-evidence-sensitive')).toContainText(
    String(evidence.filter((item) => item.sensitive).length),
  );

  await openRunPanel(page, 'evidence_viewer');
  const viewer = activePanel(page).getByTestId('evidence-viewer');
  const list = viewer.getByTestId('evidence-list');
  await expect(list.locator('[data-evidence]')).toHaveCount(evidence.length);
  // The list is text: no thumbnail of anything.
  await expect(list.locator('img')).toHaveCount(0);

  const [first, second] = shots as [(typeof shots)[0], (typeof shots)[0]];
  await list.locator(`[data-evidence="${first.id}"]`).click();
  const detail = viewer.getByTestId('evidence-detail');
  await expect(detail).toHaveAttribute('data-evidence', first.id);
  await expect(detail.getByTestId('evidence-sensitive-gate')).toBeVisible();
  await expect(detail.locator('img')).toHaveCount(0);
  await expect(detail.getByTestId('evidence-preview')).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(reads.filter((id) => shots.some((shot) => shot.id === id))).toEqual([]);

  await detail.getByTestId('evidence-sensitive-show').click();
  const image = detail.getByTestId('evidence-image');
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(300);
  expect(reads.filter((id) => id === first.id).length).toBeGreaterThan(0);

  // Asking for one does not open the next: every sensitive piece is asked for on its own.
  await list.locator(`[data-evidence="${second.id}"]`).click();
  await expect(detail).toHaveAttribute('data-evidence', second.id);
  await expect(detail.getByTestId('evidence-sensitive-gate')).toBeVisible();
  await expect(detail.locator('img')).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(reads).not.toContain(second.id);
  // Going back to the first one: hidden again.
  await list.locator(`[data-evidence="${first.id}"]`).click();
  await expect(detail).toHaveAttribute('data-evidence', first.id);
  await expect(detail.getByTestId('evidence-sensitive-gate')).toBeVisible();
  await expect(detail.locator('img')).toHaveCount(0);

  // Evidence that is not sensitive opens directly.
  await list.locator(`[data-evidence="${plain.id}"]`).click();
  await expect(detail).toHaveAttribute('data-evidence', plain.id);
  await expect(detail.getByTestId('evidence-sensitive-gate')).toHaveCount(0);
  await expect(detail.getByTestId('evidence-preview')).toContainText('Geçerli giriş');

  // The browser trace is a download only, is marked sensitive and is not read by the page.
  await list.locator(`[data-evidence="${trace.id}"]`).click();
  await expect(detail).toHaveAttribute('data-evidence', trace.id);
  await expect(detail.getByTestId('evidence-download-only')).toBeVisible();
  await expect(detail).toContainText('hassas');
  await expect(detail.getByTestId('evidence-download-only')).toContainText(
    'Dosya gizli bir değer içerebilir',
  );
  await expect(detail.getByTestId('evidence-download')).toHaveAttribute(
    'href',
    new RegExp(`/api/evidence/${trace.id}/content\\?download=1`),
  );
  await page.waitForTimeout(400);
  expect(reads).not.toContain(trace.id);

  // From the timeline, the step's evidence opens the same gate, not the picture.
  const steps = await serverSteps(studio.url, run.id);
  const withShot = steps.find((step) => step.evidenceIds.includes(second.id))!;
  await openRunPanel(page, 'execution_timeline');
  const row = activePanel(page).locator(
    `[data-testid="timeline-step"][data-step-id="${withShot.id}"]`,
  );
  await row.scrollIntoViewIfNeeded();
  // The row of a check opens the check; its evidence has its own button.
  await expect(row.getByTestId('timeline-step-open')).toHaveAttribute('data-opens', 'test_matrix');
  await row.getByTestId('timeline-step-evidence').click();
  const again = activePanel(page).getByTestId('evidence-detail');
  await expect(again).toHaveAttribute('data-evidence', second.id);
  await expect(again.getByTestId('evidence-sensitive-gate')).toBeVisible();
  await expect(again.locator('img')).toHaveCount(0);
  expect(reads).not.toContain(second.id);
  expect(blocking(await scan(page, 'evidence-sensitive-gate'))).toEqual([]);
});

test('F4 API inspector: requests and responses are the stored, masked record; the password, the token and the session cookie are nowhere on the page', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-api-auth');
  const stored = await serverRun(studio.url, run.id);
  expect(stored.run).toMatchObject({ state: 'completed', result: 'passed' });
  const exchanges = (await serverEvidence(studio.url, run.id)).filter(
    (item) => item.type === 'http_exchange',
  );
  expect(exchanges).toHaveLength(2);
  // What the server stored is already masked: that is what the page can show at all.
  const contents: string[] = [];
  for (const item of exchanges) {
    const response = await fetch(`${studio.url}/api/evidence/${item.id}/content`);
    contents.push(await response.text());
  }
  expect(contents.join('\n')).not.toContain(TARGET_PASSWORD);
  expect(contents[0]).toContain(MASK);
  const login = JSON.parse(contents[0]!) as {
    request: { body: string };
    response: { status: number; headers: Record<string, string>; body: string };
  };
  const me = JSON.parse(contents[1]!) as { request: { headers: Record<string, string> } };
  expect(login.response.status).toBe(200);
  const bodies: string[] = [];
  page.on('response', (response) => {
    if (!new URL(response.url()).pathname.startsWith('/api/')) return;
    void response.text().then(
      (text) => bodies.push(text),
      () => undefined,
    );
  });

  await openRun(page, run.id);
  await openRunPanel(page, 'api_inspector');
  const inspector = activePanel(page).getByTestId('api-inspector');
  const rows = inspector.getByTestId('api-list').locator('[data-evidence]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('data-method', 'POST');
  await expect(rows.nth(0)).toHaveAttribute('data-status', '200');
  await expect(rows.nth(1)).toHaveAttribute('data-method', 'GET');

  // The login: the body is shown with the password masked, the e-mail as it was sent.
  await rows.nth(0).click();
  const exchange = inspector.getByTestId('api-exchange');
  await expect(exchange).toHaveAttribute('data-evidence', exchanges[0]!.id);
  await expect(exchange.getByTestId('api-masked-note')).toContainText('maskelenmiştir');
  const request = exchange.getByTestId('api-request');
  await expect(request).toContainText(`${TARGET_URL}/api/login`);
  await expect(request).toContainText(TARGET_EMAIL);
  await expect(request).toContainText(MASK);
  await expect(request).not.toContainText(TARGET_PASSWORD);
  const response = exchange.getByTestId('api-response');
  await expect(response.getByTestId('api-status')).toContainText('200');
  // The token in the answer and the session cookie are masked too.
  await expect(response).toContainText(MASK);
  const setCookie = login.response.headers['set-cookie'];
  expect(setCookie).toBe(MASK);
  expect(JSON.parse(login.response.body)).toMatchObject({ token: MASK });
  // The check made on it is shown with its result.
  await expect(exchange.getByTestId('api-assertions').locator('[data-assertion]')).toHaveCount(1);
  await expect(exchange.getByTestId('api-assertions').locator('[data-assertion]')).toHaveAttribute(
    'data-status',
    'passed',
  );

  // The authenticated request: Authorization is masked, an ordinary header is not.
  await rows.nth(1).click();
  await expect(exchange).toHaveAttribute('data-evidence', exchanges[1]!.id);
  await expect(request).toContainText(`${TARGET_URL}/api/me`);
  const sent = Object.fromEntries(
    Object.entries(me.request.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  expect(sent.authorization).toBe(MASK);
  expect(sent['x-deneme']).toBe('duz-deger');
  await expect(request).toContainText(/authorization/i);
  await expect(request).toContainText(MASK);
  await expect(request).toContainText('duz-deger');
  await expect(request).not.toContainText('Bearer ');
  await expect(response.getByTestId('api-status')).toContainText('200');
  await expect(response).toContainText(TARGET_EMAIL);
  await expect(exchange.getByTestId('api-assertions').locator('[data-assertion]')).toHaveCount(2);

  // The filters are real.
  await inspector.getByTestId('api-method-filter').click();
  await page.getByRole('option', { name: 'POST' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute('data-method', 'POST');

  // Nothing the page holds or was sent carries the password.
  const html = await page.content();
  expect(html).not.toContain(TARGET_PASSWORD);
  expect(html).not.toMatch(/Bearer [A-Za-z0-9._-]{8,}/);
  expect(bodies.length).toBeGreaterThan(5);
  expect(bodies.filter((text) => text.includes(TARGET_PASSWORD))).toEqual([]);
  expect(blocking(await scan(page, 'api-inspector'))).toEqual([]);
});

test('F4 API inspector and evidence: a run without HTTP exchanges says so; no exchange is made up', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-login');
  const evidence = await serverEvidence(studio.url, run.id);
  expect(evidence.filter((item) => item.type === 'http_exchange')).toEqual([]);
  await openRun(page, run.id);
  await openRunPanel(page, 'api_inspector');
  const panel = activePanel(page);
  await expect(panel.getByTestId('api-inspector').or(panel.getByText('HTTP'))).toBeVisible();
  await expect(panel.getByTestId('api-exchange')).toHaveCount(0);
  await expect(panel.locator('[data-evidence]')).toHaveCount(0);
  await expect(panel).toContainText(/yok/i);
});
