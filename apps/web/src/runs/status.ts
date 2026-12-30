import {
  isRunTerminal,
  type Assertion,
  type AssertionStatus,
  type FailureVerification,
  type Reproducibility,
  type RunState,
  type StepStatus,
  type TestCase,
  type TestResult,
  type TestRun,
} from '@studio/contracts';
import type { Tone } from '../ds/Badge';
import type { MessageKey } from '../i18n';

/**
 * The ONE place that turns FAZ 4 states into a tone and a label. Every badge, row and summary
 * reads these tables; no component picks a colour or a word for a state by itself.
 *
 * Two axes that are never merged:
 * - lifecycle (`RunState`, `TestCase.state`, `StepStatus`): where the work is. `completed`
 *   only says the run ended in order; it is neutral, never green.
 * - result (`TestResult`, `AssertionStatus`): what was measured. Only the server derives it.
 *
 * The same contract word means different things on the two axes, so the labels differ:
 * `RunState.failed` is "Koşu hata verdi" (the run could not do its job), `TestResult.failed`
 * is "Test başarısız" (a deterministic assertion did not hold).
 */

export interface StatusInfo {
  tone: Tone;
  labelKey: MessageKey;
}

/* ---------------- lifecycle ---------------- */

export interface RunStateInfo extends StatusInfo {
  /** One sentence on what the state means for the user (tooltip, status bar). */
  hintKey: MessageKey;
  /** `live`: the run is doing or awaiting work. `ended`: nothing more will happen. */
  phase: 'live' | 'ended';
  /** The server accepts `pause` here (it answers 409 in `created`, `preparing`, `waiting_for_input`). */
  canPause: boolean;
}

export const RUN_STATE: Record<RunState, RunStateInfo> = {
  created: live('neutral', 'created', false),
  planning: live('running', 'planning', true),
  preparing: live('running', 'preparing', false),
  running: live('running', 'running', true),
  waiting_for_input: live('warning', 'waiting_for_input', false),
  paused: live('warning', 'paused', false),
  verifying: live('running', 'verifying', true),
  completed: ended('neutral', 'completed'),
  cancelled: ended('neutral', 'cancelled'),
  failed: ended('failure', 'failed'),
  error: ended('failure', 'error'),
};

function live(tone: Tone, state: RunState, canPause: boolean): RunStateInfo {
  return {
    tone,
    labelKey: `run.state.${state}`,
    hintKey: `run.stateHint.${state}`,
    phase: 'live',
    canPause,
  };
}
function ended(tone: Tone, state: RunState): RunStateInfo {
  return {
    tone,
    labelKey: `run.state.${state}`,
    hintKey: `run.stateHint.${state}`,
    phase: 'ended',
    canPause: false,
  };
}

/** A pause was asked for while a step is running; it takes effect when the step ends. */
export const PAUSE_PENDING: StatusInfo = { tone: 'warning', labelKey: 'run.state.pausePending' };

/** The lifecycle badge of a run: its state, or "pause pending" while the pause has not landed. */
export function runStateInfo(run: Pick<TestRun, 'state' | 'pausePending'>): StatusInfo {
  if (run.pausePending && run.state !== 'paused' && !isRunTerminal(run.state)) return PAUSE_PENDING;
  return RUN_STATE[run.state];
}

/** Which controls make sense now. The server decides in the end (409 with its reason). */
export function runControls(
  run: Pick<TestRun, 'state' | 'pausePending'> & Partial<Pick<TestRun, 'mode'>>,
) {
  const info = RUN_STATE[run.state];
  const isLive = info.phase === 'live';
  return {
    pause: info.canPause && !run.pausePending,
    /**
     * Also while a pause is pending: `resume` then withdraws the request (the state stays,
     * `pausePending` becomes false).
     */
    resume: run.state === 'paused' || (isLive && run.pausePending),
    stop: isLive,
    /**
     * Only an agent reads instructions: a replay run executes recorded steps without one, and
     * the server answers 409 to every instruction sent to it.
     */
    instruct: isLive && run.mode !== 'replay',
    /** A rerun replays recorded steps of a run that has ended. */
    rerun: !isLive,
  };
}

export const CASE_STATE: Record<TestCase['state'], StatusInfo> = {
  pending: { tone: 'neutral', labelKey: 'run.caseState.pending' },
  running: { tone: 'running', labelKey: 'run.caseState.running' },
  finished: { tone: 'neutral', labelKey: 'run.caseState.finished' },
};

/** A failed step is a TECHNICAL failure (element not found, timeout), not a product defect. */
export const STEP_STATUS: Record<StepStatus, StatusInfo> = {
  running: { tone: 'running', labelKey: 'timeline.stepStatus.running' },
  succeeded: { tone: 'neutral', labelKey: 'timeline.stepStatus.succeeded' },
  failed: { tone: 'warning', labelKey: 'timeline.stepStatus.failed' },
  cancelled: { tone: 'neutral', labelKey: 'timeline.stepStatus.cancelled' },
};

/* ---------------- result ---------------- */

export const TEST_RESULT: Record<TestResult, StatusInfo> = {
  passed: { tone: 'success', labelKey: 'run.result.passed' },
  failed: { tone: 'failure', labelKey: 'run.result.failed' },
  blocked: { tone: 'warning', labelKey: 'run.result.blocked' },
  skipped: { tone: 'neutral', labelKey: 'run.result.skipped' },
  inconclusive: { tone: 'warning', labelKey: 'run.result.inconclusive' },
  error: { tone: 'warning', labelKey: 'run.result.error' },
  cancelled: { tone: 'neutral', labelKey: 'run.result.cancelled' },
};

/** Shown where a result would be, while there is none yet (never "passed" by default). */
export const NO_RESULT: StatusInfo = { tone: 'neutral', labelKey: 'run.result.none' };

/**
 * K-390 (item 12): the one name of a run the agent closed as `partial` with no failed test and at
 * least one passed (`isPartialPass` in the contracts decides; this only words it). The tone is the
 * one `inconclusive` has: not failed, not clean.
 */
export const PARTIAL_PASS: StatusInfo = { tone: 'warning', labelKey: 'run.result.partialPass' };

export const resultInfo = (result: TestResult | null, partialPass = false): StatusInfo =>
  partialPass ? PARTIAL_PASS : result === null ? NO_RESULT : TEST_RESULT[result];

/** The result badge of a test: its result once finished, otherwise its lifecycle. */
export function caseInfo(testCase: Pick<TestCase, 'state' | 'result'>): StatusInfo {
  if (testCase.state === 'finished') return resultInfo(testCase.result);
  return CASE_STATE[testCase.state];
}

/** Order in which result counts are listed (`RunCounts` keys); failures first. */
export const RESULT_ORDER = [
  'failed',
  'error',
  'blocked',
  'inconclusive',
  'passed',
  'skipped',
  'cancelled',
] as const satisfies readonly TestResult[];

/**
 * `error`: the assertion could not be evaluated, or it checked nothing; it is not a failure of
 * the product and never counts as passed.
 */
export const ASSERTION_STATUS: Record<AssertionStatus, StatusInfo> = {
  passed: { tone: 'success', labelKey: 'matrix.status.passed' },
  failed: { tone: 'failure', labelKey: 'matrix.status.failed' },
  inconclusive: { tone: 'warning', labelKey: 'matrix.status.inconclusive' },
  error: { tone: 'warning', labelKey: 'matrix.status.error' },
};

/**
 * Who says so. `deterministic`: the server measured it. `ai_judgement`: the model's opinion;
 * it is always marked apart (the `ai` tone) and can never make a test pass.
 */
export const ASSERTION_SOURCE: Record<Assertion['source'], StatusInfo> = {
  deterministic: { tone: 'neutral', labelKey: 'matrix.source.deterministic' },
  ai_judgement: { tone: 'ai', labelKey: 'matrix.source.ai_judgement' },
};

/**
 * An AI judgement is drawn with the `ai` tone whatever it says: its "passed" must not look
 * like a measured pass. Deterministic assertions use the result tones.
 */
export function assertionInfo(assertion: Pick<Assertion, 'status' | 'source'>): StatusInfo {
  const info = ASSERTION_STATUS[assertion.status];
  return assertion.source === 'ai_judgement' ? { tone: 'ai', labelKey: info.labelKey } : info;
}

/* ---------------- re-verification of a failure ---------------- */

/**
 * How a failed test's replays ended. Only `product_defect` is a confirmed defect. With `flaky`
 * the test may stay `failed` ("kısmen doğrulandı") or become `inconclusive`; with `technical`
 * and `inconclusive` it stays `failed` but unconfirmed. The server's own sentence is
 * `FailureVerification.note`: show it beside the label.
 */
export const VERIFICATION_CLASS: Record<FailureVerification['classification'], StatusInfo> = {
  product_defect: { tone: 'failure', labelKey: 'matrix.verification.product_defect' },
  flaky: { tone: 'warning', labelKey: 'matrix.verification.flaky' },
  technical: { tone: 'warning', labelKey: 'matrix.verification.technical' },
  inconclusive: { tone: 'neutral', labelKey: 'matrix.verification.inconclusive' },
  // The failure was withdrawn: the test was wrong, not the product.
  test_error: { tone: 'neutral', labelKey: 'matrix.verification.test_error' },
};

export const REPRODUCIBILITY: Record<Reproducibility, MessageKey> = {
  consistent: 'matrix.reproducibility.consistent',
  intermittent: 'matrix.reproducibility.intermittent',
  not_reproduced: 'matrix.reproducibility.not_reproduced',
  not_verified: 'matrix.reproducibility.not_verified',
};
