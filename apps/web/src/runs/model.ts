import {
  isRunTerminal,
  type Assertion,
  type AssertionStatus,
  type RunState,
  type TestCase,
  type TestResult,
  type TestRun,
} from '@studio/contracts';
import { ApiClientError } from '../api/client';
import { isConflict } from '../api/conflict';
import { readFailureLine } from '../api/readFailure';
import { t } from '../i18n';
import { RESULT_ORDER, RUN_STATE } from './status';

/**
 * Pure helpers of the run pages: nothing here renders or fetches. Every number is counted from
 * what the server returned; nothing is estimated.
 */

/* ---------------- time ---------------- */

/**
 * How long the run has taken. An ended run has the server's own `durationMs`. A live run is
 * measured from `startedAt` to `now` (wall clock, pauses included); a run that has not started
 * has no duration at all.
 */
export function elapsedMs(
  run: Pick<TestRun, 'state' | 'startedAt' | 'finishedAt' | 'durationMs'>,
  now: number,
): number | null {
  if (run.durationMs !== null) return run.durationMs;
  if (run.startedAt === null) return null;
  const start = Date.parse(run.startedAt);
  if (Number.isNaN(start)) return null;
  const end = run.finishedAt !== null ? Date.parse(run.finishedAt) : now;
  return Math.max(0, end - start);
}

/* ---------------- progress ---------------- */

export interface RunProgress {
  done: number;
  total: number;
  /** Null when the total is not known in advance: no percentage may be shown. */
  percent: number | null;
}

/**
 * Tests finished out of the tests the run has. A percentage exists only for a replay: its
 * tests are all recorded before it starts, so the total is measured. An agent adds tests as it
 * goes, so "3 of 3" would say nothing about what is left; there the counts are shown bare.
 */
export function runProgress(run: Pick<TestRun, 'mode' | 'counts'>): RunProgress | null {
  const { total, open } = run.counts;
  if (total === 0) return null;
  const done = Math.max(0, total - open);
  return {
    done,
    total,
    percent: run.mode === 'replay' ? Math.round((done / total) * 100) : null,
  };
}

/* ---------------- agent ---------------- */

export interface ActiveAgent {
  id: string;
  name: string;
  version: string | null;
  /** The skills placed in this agent's prompt when the run started. */
  skills: TestRun['skills'];
}

/** The agent calling tools right now (`currentAgentId`) with its skills; null when none is. */
export function activeAgent(
  run: Pick<TestRun, 'agents' | 'skills' | 'currentAgentId'>,
): ActiveAgent | null {
  if (run.currentAgentId === null) return null;
  const known = run.agents.find((agent) => agent.id === run.currentAgentId);
  return {
    id: run.currentAgentId,
    name: known?.name ?? run.currentAgentId,
    version: known?.version ?? null,
    skills: run.skills.filter((skill) => skill.agentId === run.currentAgentId),
  };
}

/**
 * The skills given to this run alone (`agentId` null): no agent carries them as a lasting
 * assignment; the specialists the run hands work to receive them.
 */
export function runScopedSkills(run: Pick<TestRun, 'skills'>): TestRun['skills'] {
  return run.skills.filter((skill) => skill.agentId === null);
}

/* ---------------- results ---------------- */

/** Result counts that are not zero, failures first (`RESULT_ORDER`). */
export function resultCounts(counts: TestRun['counts']): { result: TestResult; count: number }[] {
  return RESULT_ORDER.map((result) => ({ result, count: counts[result] })).filter(
    (entry) => entry.count > 0,
  );
}

/** What a `scope: 'failed'` rerun takes: failed and errored tests. */
export const failedCases = (cases: readonly TestCase[]) =>
  cases.filter((testCase) => testCase.result === 'failed' || testCase.result === 'error');

/** Tests a replay could not execute; each carries the server's reason. Not failures. */
export const blockedCases = (cases: readonly TestCase[]) =>
  cases.filter((testCase) => testCase.result === 'blocked');

export type AssertionCounts = Record<AssertionStatus, number> & { total: number };

export interface AssertionSummary {
  /** Measured by the server. Only these decide a test's result. */
  deterministic: AssertionCounts;
  /** The model's opinion; counted apart and never part of "passed". */
  ai: AssertionCounts;
  /** Deterministic assertions that did not hold, oldest first. */
  failed: Assertion[];
}

const noCounts = (): AssertionCounts => ({
  total: 0,
  passed: 0,
  failed: 0,
  inconclusive: 0,
  error: 0,
});

export function summarizeAssertions(assertions: readonly Assertion[]): AssertionSummary {
  const summary: AssertionSummary = { deterministic: noCounts(), ai: noCounts(), failed: [] };
  for (const assertion of assertions) {
    const counts = assertion.source === 'ai_judgement' ? summary.ai : summary.deterministic;
    counts.total += 1;
    counts[assertion.status] += 1;
    if (assertion.source === 'deterministic' && assertion.status === 'failed')
      summary.failed.push(assertion);
  }
  return summary;
}

/* ---------------- list filter ---------------- */

export type PhaseFilter = 'all' | 'live' | 'ended';
export type ResultFilter = 'all' | 'none' | TestResult;

export const PHASE_FILTERS: readonly PhaseFilter[] = ['all', 'live', 'ended'];
export const RESULT_FILTERS: readonly ResultFilter[] = ['all', ...RESULT_ORDER, 'none'];

export const isLiveState = (state: RunState) => RUN_STATE[state].phase === 'live';

export function filterRuns(
  runs: readonly TestRun[],
  filter: { phase: PhaseFilter; result: ResultFilter },
): TestRun[] {
  return runs.filter((run) => {
    if (filter.phase === 'live' && isRunTerminal(run.state)) return false;
    if (filter.phase === 'ended' && !isRunTerminal(run.state)) return false;
    if (filter.result === 'none') return run.result === null;
    if (filter.result !== 'all') return run.result === filter.result;
    return true;
  });
}

/* ---------------- failures ---------------- */

export interface ControlFailure {
  /** The server refused (409): not an error of the system, the run's state does not allow it. */
  refused: boolean;
  message: string;
  detail: string | null;
}

/**
 * A control, instruction or rerun that did not go through. A 409 carries the server's reason
 * in its own words and is shown as that reason; anything else is a failed request, told the
 * shared way (#211, K-175 `readFailureText`): what happened, then the technical lines.
 */
export function describeControlFailure(error: unknown): ControlFailure {
  if (isConflict(error))
    return {
      refused: true,
      message: t('run.controls.refused', { reason: error.message }),
      detail: null,
    };
  return { refused: false, message: t('run.controls.failed'), detail: readFailureLine(error) };
}

export const isNotFound = (error: unknown) =>
  error instanceof ApiClientError && (error.status === 404 || error.code === 'not_found');
