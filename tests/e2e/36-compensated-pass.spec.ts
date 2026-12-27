import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import {
  createEnvironment,
  isTerminal,
  runPage,
  serverAssertions,
  serverRun,
  serverSteps,
  startConversation,
  startTarget,
  stopTarget,
  TARGET_URL,
  waitForRun,
} from './helpers/faz4.ts';
import { openReport, serverReport } from './helpers/faz6.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';
import { REPO_ROOT } from './helpers/server.ts';

/**
 * FAZ 7.2 (#193) — K-136 "Geçiş notu", end to end. The run is REAL: the scripted model
 * (`[[run-compensated]]`, see test-server.ts) drives the real execution engine against "Pazar";
 * one click fails technically (its locator is not on the page) and a later deterministic,
 * evidenced assertion passes. The server derives `passed` WITH a reason (verdict.ts, rule 4),
 * and the run screen and the report show that reason, word for word, as the pass note.
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 1440, height: 900 } });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

const SHOT_DIR = path.join(REPO_ROOT, 'test-results/screenshots');
mkdirSync(SHOT_DIR, { recursive: true });
const shot = (name: string) => path.join(SHOT_DIR, `${name}-1440x900.png`);

const REASON = '1 adım teknik hatayla bitti; sonraki başarılı doğrulama sonucu belirledi.';
/** `run.cases.passNote` (tr.ts): the label the note carries before the server's reason. */
const noteText = (reason: string) => `Geçiş notu: ${reason}`;

test('K-136 a pass that made up for a technical step failure carries the server reason as the pass note on the run screen and in the report', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const conversationId = await startConversation(studio.url, `[[run-compensated:${TARGET_URL}]]`);
  const run = await waitForRun(studio.url, conversationId, isTerminal);

  // What the server holds: one test, passed, with the reason of rule 4.
  const detail = await serverRun(studio.url, run.id);
  expect(detail.run.state).toBe('completed');
  expect(detail.run.result).toBe('passed');
  expect(detail.cases).toHaveLength(1);
  const testCase = detail.cases[0]!;
  expect(testCase.title).toBe('Telafi edilen adım');
  expect(testCase.result).toBe('passed');
  expect(testCase.resultReason).toBe(REASON);
  const reason = testCase.resultReason!;

  // The reason is earned: exactly one step failed, and a later evidenced assertion passed.
  const steps = await serverSteps(studio.url, run.id);
  const failedSteps = steps.filter((step) => step.status === 'failed');
  expect(failedSteps).toHaveLength(1);
  const assertions = await serverAssertions(studio.url, run.id);
  expect(assertions).toHaveLength(1);
  const assertion = assertions[0]!;
  expect(assertion.status).toBe('passed');
  expect(assertion.source).toBe('deterministic');
  expect(assertion.evidenceIds.length).toBeGreaterThan(0);
  const passedAt = steps.find((step) => step.id === assertion.stepId);
  expect(passedAt).toBeDefined();
  expect(passedAt!.index).toBeGreaterThan(failedSteps[0]!.index);

  // The run screen.
  await gotoConnected(page, `/runs/${run.id}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', run.id);
  const row = page.getByTestId(`run-case-${testCase.id}`);
  const runNote = row.getByTestId('run-case-pass-note');
  await expect(runNote).toBeVisible();
  await expect(runNote).toHaveText(noteText(reason));
  // It is a note of a pass, not the reason line of a test that did not pass.
  await expect(row.getByTestId('run-case-reason')).toHaveCount(0);
  await runNote.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: shot('k136-run-pass-note') });

  // The report: the same reason, from the server's report as well.
  const report = await serverReport(studio.url, run.id);
  const reported = report.cases.find((item) => item.id === testCase.id);
  expect(reported?.result).toBe('passed');
  expect(reported?.resultReason).toBe(reason);
  await openReport(page, run.id);
  const reportNote = page
    .getByTestId(`report-case-${testCase.id}`)
    .getByTestId('report-case-pass-note');
  await expect(reportNote).toBeVisible();
  await expect(reportNote).toHaveText(noteText(reason));
  await reportNote.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: shot('k136-report-pass-note') });
});
