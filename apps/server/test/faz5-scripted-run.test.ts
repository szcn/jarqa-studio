import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  AssertionListResponse,
  EvidenceListResponse,
  JiraDefectDraft,
  RunStepListResponse,
  RunSummary,
  TestRunDetailResponse,
  TestRunListResponse,
} from '@studio/contracts';
import type { TestRun } from '@studio/contracts';
import { REPO_ROOT } from '../src/paths.ts';
import { onCleanup, tempDir } from './helpers.ts';

/**
 * The scripted run markers of the E2E server (`tests/e2e/helpers/test-server.ts`), proven here
 * without a page: the real server process, the real execution engine and browser, the fixture
 * application "Pazar"; only the model is scripted. The server listens on 8907; the target
 * application takes a free port (an address in Studio's own range cannot be an environment).
 */
/**
 * The port is fixed so that a failure names it; `STUDIO_TEST_FAZ5_PORT` moves it when two working copies run
 * their unit tests on one machine at the same time (both would listen on 8907).
 */
const PORT = /^\d{4,5}$/.test(process.env.STUDIO_TEST_FAZ5_PORT ?? '')
  ? process.env.STUDIO_TEST_FAZ5_PORT!
  : '8907';
const SERVER = `http://127.0.0.1:${PORT}`;
let TARGET = '';

interface Started {
  child: ChildProcess;
  output(): string;
}

function start(entry: string, env: Record<string, string>): Started {
  const child = spawn(process.execPath, [entry], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout!.on('data', (chunk) => (log += String(chunk)));
  child.stderr!.on('data', (chunk) => (log += String(chunk)));
  onCleanup(async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const forced = setTimeout(() => child.kill('SIGKILL'), 5000);
    await gone;
    clearTimeout(forced);
  });
  child.once('exit', (code) => {
    if (code !== null && code !== 0) process.stderr.write(`${entry} exited ${code}\n${log}\n`);
  });
  return { child, output: () => log };
}

async function until(condition: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function up(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1000) })).status < 500;
  } catch {
    return false;
  }
}

async function json<T>(url: string, schema: { parse(value: unknown): T }): Promise<T> {
  const res = await fetch(`${SERVER}${url}`);
  if (res.status !== 200) throw new Error(`GET ${url}: ${res.status} ${await res.text()}`);
  return schema.parse(await res.json());
}

const post = (url: string, body: unknown) =>
  fetch(`${SERVER}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function boot(): Promise<void> {
  if (await up(SERVER)) throw new Error(`${SERVER} is already in use; refusing to start`);
  const target = start('tests/fixtures/target-app/server.ts', { TARGET_APP_PORT: '0' });
  await until(async () => /http:\/\/127\.0\.0\.1:\d+/.test(target.output()), 20_000);
  TARGET = /http:\/\/127\.0\.0\.1:\d+/.exec(target.output())![0];
  start('tests/e2e/helpers/test-server.ts', {
    STUDIO_HOST: '127.0.0.1',
    STUDIO_PORT: PORT,
    STUDIO_DATA_DIR: tempDir(),
    STUDIO_LOG_LEVEL: 'warn',
    // K-330: this suite asserts the guards (server verdict, write gates).
    STUDIO_GUARDS: 'on',
  });
  await until(
    async () => (await up(`${SERVER}/api/health`)) && (await up(`${TARGET}/login`)),
    20_000,
  );
  const created = await post('/api/environments', {
    name: 'Pazar (yerel)',
    baseUrl: TARGET,
    extraOrigins: [],
    kind: 'local',
    allowWrites: true,
  });
  expect(created.status, await created.text()).toBe(201);
}

/** Sends the marker to `ui-test-expert` and waits for the run it opens to end. */
async function runMarker(marker: string): Promise<TestRun> {
  const res = await post('/api/conversations', {
    text: `[[${marker}:${TARGET}]]`,
    clientRequestId: crypto.randomUUID(),
    agentId: 'ui-test-expert',
  });
  expect(res.status).toBeLessThan(300);
  const conversationId = ((await res.json()) as { conversation: { id: string } }).conversation.id;
  let run: TestRun | undefined;
  await until(async () => {
    const { items } = await json(
      `/api/test-runs?conversationId=${conversationId}`,
      TestRunListResponse,
    );
    run = items[0];
    return run !== undefined && run.finishedAt !== null;
  }, 60_000);
  // The agent's turn (and with it a verification) has ended too.
  await until(async () => {
    const res = await fetch(`${SERVER}/api/conversations/${conversationId}/messages`);
    const body = (await res.json()) as { items: Array<{ role: string; status: string }> };
    const last = body.items.at(-1);
    return last?.role === 'assistant' && last.status !== 'streaming';
  }, 60_000);
  return (await json(`/api/test-runs/${run!.id}`, TestRunDetailResponse)).run;
}

describe('scripted run markers with a failing browser assertion', () => {
  it(
    '[[run-login-fail]] leaves one passed and one failed test; the failure has its evidence',
    { timeout: 120_000 },
    async () => {
      await boot();
      const run = await runMarker('run-login-fail');
      expect(run).toMatchObject({ state: 'completed', result: 'failed' });
      expect(run.counts).toMatchObject({ total: 2, passed: 1, failed: 1, open: 0 });

      const detail = await json(`/api/test-runs/${run.id}`, TestRunDetailResponse);
      expect(detail.cases.map((c) => [c.title, c.kind, c.result])).toEqual([
        ['Geçerli giriş', 'ui', 'passed'],
        ['İlan sayfası başlığı', 'ui', 'failed'],
      ]);
      const failedCase = detail.cases[1]!;
      // Not verified: no class, no defect record.
      expect(failedCase).toMatchObject({ verification: null, defect: null });

      const assertions = (
        await json(`/api/test-runs/${run.id}/assertions?limit=200`, AssertionListResponse)
      ).items;
      const failed = assertions.filter((a) => a.status === 'failed');
      expect(failed).toHaveLength(1);
      const assertion = failed[0]!;
      // Decided by the browser, not by the model: what was expected and what the page had.
      expect(assertion).toMatchObject({
        caseId: failedCase.id,
        source: 'deterministic',
        expected: 'Vitrin',
        actual: 'İlanlar',
      });
      expect(assertions.filter((a) => a.caseId !== failedCase.id).map((a) => a.status)).toEqual([
        'passed',
      ]);

      // The step of the assertion is a real browser step. It ran (`succeeded`): the failure is
      // the assertion's, not the tool's. The screenshot the engine took is linked to that same
      // step, that test and that assertion.
      const steps = (await json(`/api/test-runs/${run.id}/steps?limit=200`, RunStepListResponse))
        .items;
      const step = steps.find((s) => s.id === assertion.stepId)!;
      expect(step).toMatchObject({
        tool: 'browser.assert',
        kind: 'assertion',
        status: 'succeeded',
        caseId: failedCase.id,
      });
      const evidence = (await json(`/api/test-runs/${run.id}/evidence`, EvidenceListResponse))
        .items;
      const shots = evidence.filter((e) => e.stepId === step.id && e.type === 'screenshot');
      expect(shots).toHaveLength(1);
      expect(shots[0]).toMatchObject({ caseId: failedCase.id, mediaType: 'image/png' });
      expect(step.evidenceIds).toContain(shots[0]!.id);
      expect(assertion.evidenceIds).toContain(shots[0]!.id);
      const image = await fetch(`${SERVER}/api/evidence/${shots[0]!.id}/content`);
      expect(image.status).toBe(200);
      const bytes = Buffer.from(await image.arrayBuffer());
      expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
      expect(bytes.length).toBe(shots[0]!.sizeBytes);

      // The password was typed earlier in the run: the screenshot is sensitive, and a defect
      // draft of the failure offers nothing for sharing (contrast: [[run-public-fail]]).
      expect(shots[0]!.sensitive).toBe(true);
      const draft = await post('/api/jira/defect-drafts', { runId: run.id, caseId: failedCase.id });
      expect(draft.status, await draft.clone().text()).toBe(201);
      expect(JiraDefectDraft.parse(await draft.json()).evidence).toEqual([]);

      const summary = await json(`/api/test-runs/${run.id}/summary`, RunSummary);
      expect(summary).toMatchObject({ final: true, assertions: { failed: 1 } });
      expect(summary.cases[1]).toMatchObject({
        result: 'failed',
        classification: null,
        hasDefect: false,
      });

      // The verified variant: the failure is re-executed and recorded as a product defect.
      const verified = await runMarker('run-login-fail-verified');
      expect(verified.counts).toMatchObject({ total: 2, passed: 1, failed: 1 });
      const verifiedDetail = await json(`/api/test-runs/${verified.id}`, TestRunDetailResponse);
      const verifiedCase = verifiedDetail.cases[1]!;
      expect(verifiedCase.verification).toMatchObject({
        classification: 'product_defect',
        reproducibility: 'consistent',
      });
      expect(verifiedCase.defect).toMatchObject({ reproducibility: 'consistent' });
      expect(verifiedCase.defect!.evidenceIds.length).toBeGreaterThan(0);
      const verifiedSummary = await json(`/api/test-runs/${verified.id}/summary`, RunSummary);
      expect(verifiedSummary.cases[1]).toMatchObject({
        classification: 'product_defect',
        reproducibility: 'consistent',
        hasDefect: true,
      });
    },
  );
});

describe('scripted run marker with shareable evidence', () => {
  it(
    '[[run-public-fail]] fails on a public page with nothing typed; the defect draft carries the screenshot as shareable evidence',
    { timeout: 120_000 },
    async () => {
      await boot();
      const run = await runMarker('run-public-fail');
      expect(run).toMatchObject({ state: 'completed', result: 'failed' });
      expect(run.counts).toMatchObject({ total: 1, passed: 0, failed: 1, open: 0 });
      const detail = await json(`/api/test-runs/${run.id}`, TestRunDetailResponse);
      expect(detail.cases.map((c) => [c.title, c.kind, c.result])).toEqual([
        ['Herkese açık ilan başlığı', 'ui', 'failed'],
      ]);
      const failedCase = detail.cases[0]!;

      const assertions = (
        await json(`/api/test-runs/${run.id}/assertions?limit=200`, AssertionListResponse)
      ).items;
      expect(assertions).toHaveLength(1);
      const assertion = assertions[0]!;
      expect(assertion).toMatchObject({
        caseId: failedCase.id,
        source: 'deterministic',
        status: 'failed',
        expected: 'Vitrin',
        actual: 'İlanlar',
      });
      const evidence = (await json(`/api/test-runs/${run.id}/evidence`, EvidenceListResponse))
        .items;
      const shot = evidence.find(
        (e) => e.type === 'screenshot' && assertion.evidenceIds.includes(e.id),
      );
      expect(shot).toMatchObject({
        caseId: failedCase.id,
        mediaType: 'image/png',
        sensitive: false,
        missing: false,
      });
      // Nothing in the run is sensitive.
      expect(evidence.filter((e) => e.sensitive)).toEqual([]);

      const created = await post('/api/jira/defect-drafts', {
        runId: run.id,
        caseId: failedCase.id,
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const draft = JiraDefectDraft.parse(await created.json());
      expect(draft.evidence).toContainEqual({
        evidenceId: shot!.id,
        type: 'screenshot',
        sha256: shot!.sha256,
        shareable: true,
      });
      expect(draft.actual).toContain('Vitrin');
    },
  );
});
