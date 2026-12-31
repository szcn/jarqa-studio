import { expect, type Locator, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import {
  RerunPlan,
  RerunResponse,
  RunComparison,
  RunNarrative,
  RunReport,
  RunSnapshot,
  TestRunFacets,
  TestRunListResponse,
  type TestRun,
} from '../../../packages/contracts/src/index.ts';
import { startTargetApp, type TargetApp } from '../../fixtures/target-app/server.ts';
import { postJson } from './faz3.ts';
import { isTerminal, TARGET_PORT, TARGET_URL, waitForRunState } from './faz4.ts';
import { getJson } from './fixtures.ts';
import { isListening } from './server.ts';

/**
 * Helpers of the FAZ 6 specs (run history, reports, evidence, export, rerun, comparison). As in
 * FAZ 4/5 the server is the scripted one with the REAL execution engine and the target is the
 * fixture application "Pazar"; here it is started with its fault controls, so a test can make
 * the product really fail (`api_500`, `api_timeout`) and really recover. What a test compares
 * the page with is always the server's own answer.
 */

/** "Pazar" on TARGET_PORT with `/__control` open (faults on and off during a test). */
export async function startFaultTarget(): Promise<TargetApp> {
  if (await isListening(TARGET_PORT)) {
    throw new Error(`Port ${TARGET_PORT} is already in use; refusing to start the target app`);
  }
  return startTargetApp({ port: TARGET_PORT, faults: true });
}

/** Makes every request below `path` of the target fail the given way until `clearFaults`. */
export async function fault(kind: 'api_500' | 'api_timeout', path: string): Promise<void> {
  const { status } = await postJson(`${TARGET_URL}/__control/fault`, { kind, path });
  expect(status, 'target fault').toBe(200);
}
export async function clearFaults(): Promise<void> {
  const response = await fetch(`${TARGET_URL}/__control/clear`, { method: 'POST' });
  await response.arrayBuffer();
  expect(response.status, 'target clear').toBe(200);
}

/* ---- What the server holds ---- */

async function read<T>(url: string, schema: { parse(value: unknown): T }): Promise<T> {
  const { status, body } = await getJson(url);
  expect(status, `GET ${new URL(url).pathname}`).toBe(200);
  return schema.parse(body);
}
const run = (baseUrl: string, runId: string) =>
  `${baseUrl}/api/test-runs/${encodeURIComponent(runId)}`;

export const serverReport = (baseUrl: string, runId: string) =>
  read(`${run(baseUrl, runId)}/report`, RunReport);
export const serverSnapshot = (baseUrl: string, runId: string) =>
  read(`${run(baseUrl, runId)}/snapshot`, RunSnapshot);
export const serverNarrative = (baseUrl: string, runId: string) =>
  read(`${run(baseUrl, runId)}/report/narrative`, RunNarrative);
export const serverComparison = (baseUrl: string, runId: string, otherId: string) =>
  read(`${run(baseUrl, runId)}/compare/${encodeURIComponent(otherId)}`, RunComparison);
export const serverRerunPlan = (baseUrl: string, runId: string, query = '') =>
  read(`${run(baseUrl, runId)}/rerun-plan${query}`, RerunPlan);
export const serverFacets = (baseUrl: string) =>
  read(`${baseUrl}/api/test-runs/facets`, TestRunFacets);
/** The list endpoint with the given query string (`?q=…&result=…`), as the page asks for it. */
export const serverList = (baseUrl: string, query = '') =>
  read(`${baseUrl}/api/test-runs${query}`, TestRunListResponse);

/** The export as the server sends it (not through the page). */
export async function serverExport(
  baseUrl: string,
  runId: string,
  format: 'json' | 'html',
): Promise<{ text: string; headers: Headers }> {
  const response = await fetch(`${run(baseUrl, runId)}/report.${format}`);
  expect(response.status, `GET report.${format}`).toBe(200);
  return { text: await response.text(), headers: response.headers };
}

/** Starts a rerun over the API (test setup) and waits until the new run has ended. */
export async function rerunAndWait(
  baseUrl: string,
  runId: string,
  body: { scope: 'all' | 'failed'; caseIds?: string[]; allowSideEffects?: boolean } = {
    scope: 'all',
  },
): Promise<TestRun> {
  const answer = await postJson(`${run(baseUrl, runId)}/rerun`, body);
  expect(answer.status, `POST rerun ${JSON.stringify(answer.body)}`).toBe(202);
  const started = RerunResponse.parse(answer.body).run;
  expect(started.rerunOf).toBe(runId);
  return waitForRunState(baseUrl, started.id, isTerminal);
}

/**
 * The parts of a report that a later rerun must NOT change. The server adds two things to the
 * source run's report on purpose: the link to the new run (`run.reruns`) and, per test, the
 * rerun's execution as a further attempt (`attempts[]` with the rerun's `runId`). Everything
 * else (verdict, counts, metrics, every recorded test, step, assertion and evidence, the start
 * snapshot, and the attempts the run itself made) is compared as it is.
 */
export function ownRecord(report: RunReport) {
  const { generatedAt: _generatedAt, run: source, cases, ...rest } = report;
  const { reruns: _reruns, ...ownRun } = source;
  return {
    ...rest,
    run: ownRun,
    cases: cases.map((testCase) => ({
      ...testCase,
      attempts: testCase.attempts.filter((attempt) => attempt.runId === null),
    })),
  };
}

/* ---- The report page ---- */

export const reportPage = (page: Page): Locator => page.getByTestId('report-page');

/** Opens the complete record under the reader's part (K-386); it starts closed. */
export async function openRecord(page: Page): Promise<void> {
  const toggle = page.getByTestId('report-record-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(page.getByTestId('report-record')).toBeVisible();
}

/** The report of a finished run with its complete record open. */
export async function openReport(page: Page, runId: string): Promise<void> {
  await page.goto(`/runs/${runId}/report`);
  await expect(reportPage(page)).toHaveAttribute('data-run-id', runId);
  await expect(reportPage(page)).toHaveAttribute('data-final', 'true');
  await openRecord(page);
}

const COUNT_KEYS = [
  'passed',
  'failed',
  'blocked',
  'skipped',
  'inconclusive',
  'error',
  'cancelled',
  'open',
] as const;
export type CountKey = (typeof COUNT_KEYS)[number] | 'total';
export type Counts = Record<CountKey, number>;

/** The eight result counts and the total, as the report page shows them. */
export async function uiCounts(page: Page): Promise<Counts> {
  const box = page.getByTestId('report-counts');
  const out: Partial<Counts> = { total: Number(await box.getAttribute('data-total')) };
  for (const key of COUNT_KEYS) {
    const tile = box.getByTestId(`report-count-${key}`);
    out[key] = Number(await tile.getAttribute('data-count'));
    // The denominator beside every count is the same total.
    expect(await tile.getAttribute('data-total'), `denominator of ${key}`).toBe(String(out.total));
    await expect(tile).toContainText(`${out[key]}`);
  }
  return out as Counts;
}

/** Every metric on the page as `numerator/denominator` by id. */
export async function uiMetrics(page: Page): Promise<Record<string, string>> {
  return page
    .getByTestId('report-metrics')
    .locator('[data-numerator]')
    .evaluateAll((nodes) =>
      Object.fromEntries(
        nodes.map((node) => [
          node.getAttribute('data-testid')!.replace('report-metric-', ''),
          `${node.getAttribute('data-numerator')}/${node.getAttribute('data-denominator')}`,
        ]),
      ),
    );
}
export const metricsOf = (report: Pick<RunReport, 'metrics'>): Record<string, string> =>
  Object.fromEntries(
    report.metrics.map((metric) => [metric.id, `${metric.numerator}/${metric.denominator ?? ''}`]),
  );

/** The counts of the exported HTML (`#counts td[data-count]`), its verdict and technical state. */
export function htmlFacts(html: string): {
  counts: Record<string, number>;
  metrics: Record<string, string>;
  verdict: string | null;
  technical: string | null;
} {
  const counts: Record<string, number> = {};
  for (const match of html.matchAll(/<td[^>]*data-count="([a-z]+)"[^>]*>(\d+)<\/td>/g))
    counts[match[1]!] = Number(match[2]);
  const metrics: Record<string, string> = {};
  for (const match of html.matchAll(/data-metric="([a-z_]+)"[^>]*>([^<]*)</g))
    metrics[match[1]!] = match[2]!.replaceAll(' ', '');
  return {
    counts,
    metrics,
    verdict: /id="verdict" data-verdict="([a-z_]+)"/.exec(html)?.[1] ?? null,
    technical: /id="technical" data-state="([a-z_]+)"/.exec(html)?.[1] ?? null,
  };
}

/** Clicks the export bar's download of `format` and returns the file the browser received. */
export async function downloadExport(
  page: Page,
  format: 'json' | 'html',
): Promise<{ text: string; path: string; name: string }> {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId(`report-export-${format}-download`).click(),
  ]);
  const path = await download.path();
  return { text: await readFile(path, 'utf8'), path, name: download.suggestedFilename() };
}
