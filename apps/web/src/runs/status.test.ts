import {
  AssertionStatus,
  RUN_TERMINAL_STATES,
  RunState,
  StepStatus,
  TestResult,
} from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { flattenMessages, locales, t } from '../i18n';
import {
  ASSERTION_SOURCE,
  ASSERTION_STATUS,
  assertionInfo,
  CASE_STATE,
  caseInfo,
  NO_RESULT,
  PAUSE_PENDING,
  REPRODUCIBILITY,
  RESULT_ORDER,
  resultInfo,
  RUN_STATE,
  runControls,
  runStateInfo,
  STEP_STATUS,
  TEST_RESULT,
  VERIFICATION_CLASS,
} from './status';

const messages = flattenMessages(locales.tr);

describe('run status tables', () => {
  it('covers every contract value with a tone and a message that exists', () => {
    const tables = [
      [RUN_STATE, RunState.options],
      [TEST_RESULT, TestResult.options],
      [ASSERTION_STATUS, AssertionStatus.options],
      [STEP_STATUS, StepStatus.options],
    ] as const;
    for (const [table, options] of tables) {
      expect(Object.keys(table).sort()).toEqual([...options].sort());
    }
    const infos = [
      ...Object.values(RUN_STATE),
      ...Object.values(TEST_RESULT),
      ...Object.values(ASSERTION_STATUS),
      ...Object.values(ASSERTION_SOURCE),
      ...Object.values(STEP_STATUS),
      ...Object.values(CASE_STATE),
      ...Object.values(VERIFICATION_CLASS),
      NO_RESULT,
      PAUSE_PENDING,
    ];
    for (const info of infos) expect(messages[info.labelKey], info.labelKey).toBeTruthy();
    for (const info of Object.values(RUN_STATE)) expect(messages[info.hintKey]).toBeTruthy();
    for (const key of Object.values(REPRODUCIBILITY)) expect(messages[key], key).toBeTruthy();
    for (const result of TestResult.options) expect(messages[`run.counts.${result}`]).toBeTruthy();
  });

  it('never gives a run that failed and a test that failed the same words', () => {
    expect(t(RUN_STATE.failed.labelKey)).toBe('Koşu hata verdi');
    expect(t(TEST_RESULT.failed.labelKey)).toBe('Test başarısız');
    // No lifecycle label is also a result label: the two axes cannot be confused in a badge.
    const lifecycle = Object.values(RUN_STATE).map((info) => t(info.labelKey));
    const results = [...Object.values(TEST_RESULT), NO_RESULT].map((info) => t(info.labelKey));
    expect(lifecycle.filter((label) => results.includes(label))).toEqual([]);
    expect(new Set(lifecycle).size).toBe(lifecycle.length);
    expect(new Set(results).size).toBe(results.length);
  });

  it('keeps lifecycle apart from result: a completed run is not green', () => {
    expect(RUN_STATE.completed.tone).toBe('neutral');
    const success = Object.entries(RUN_STATE).filter(([, info]) => info.tone === 'success');
    expect(success).toEqual([]);
    expect(Object.entries(TEST_RESULT).filter(([, info]) => info.tone === 'success')).toEqual([
      ['passed', TEST_RESULT.passed],
    ]);
    // Nothing measured is never shown as passed.
    expect(resultInfo(null)).toBe(NO_RESULT);
    expect(NO_RESULT.tone).toBe('neutral');
    // Only a real failed test is red among the results; a technical error is not a defect.
    expect(TEST_RESULT.failed.tone).toBe('failure');
    expect(TEST_RESULT.error.tone).not.toBe('failure');
    expect(STEP_STATUS.failed.tone).not.toBe('failure');
    expect(STEP_STATUS.succeeded.tone).not.toBe('success');
  });

  it('marks the ended states exactly as the contract does', () => {
    const ended = Object.entries(RUN_STATE)
      .filter(([, info]) => info.phase === 'ended')
      .map(([state]) => state);
    expect(ended.sort()).toEqual([...RUN_TERMINAL_STATES].sort());
  });

  it('shows a test by its result once finished, by its lifecycle before', () => {
    expect(caseInfo({ state: 'running', result: null })).toBe(CASE_STATE.running);
    expect(caseInfo({ state: 'pending', result: null })).toBe(CASE_STATE.pending);
    expect(caseInfo({ state: 'finished', result: 'blocked' })).toBe(TEST_RESULT.blocked);
    expect(caseInfo({ state: 'finished', result: null })).toBe(NO_RESULT);
    expect(RESULT_ORDER.slice().sort()).toEqual([...TestResult.options].sort());
  });

  it('marks an AI judgement apart from a measured assertion, whatever it says', () => {
    expect(ASSERTION_SOURCE.ai_judgement.tone).toBe('ai');
    expect(ASSERTION_SOURCE.deterministic.tone).not.toBe('ai');
    expect(t(ASSERTION_SOURCE.ai_judgement.labelKey)).not.toBe(
      t(ASSERTION_SOURCE.deterministic.labelKey),
    );
    for (const status of AssertionStatus.options) {
      expect(assertionInfo({ status, source: 'ai_judgement' })).toEqual({
        tone: 'ai',
        labelKey: ASSERTION_STATUS[status].labelKey,
      });
      expect(assertionInfo({ status, source: 'deterministic' })).toBe(ASSERTION_STATUS[status]);
    }
    expect(assertionInfo({ status: 'passed', source: 'deterministic' }).tone).toBe('success');
    // An assertion that could not be evaluated (or checked nothing) is neither pass nor defect.
    expect(ASSERTION_STATUS.error.tone).toBe('warning');
  });

  it('only calls a consistently reproduced failure a product defect', () => {
    expect(VERIFICATION_CLASS.product_defect.tone).toBe('failure');
    expect(VERIFICATION_CLASS.flaky.tone).toBe('warning');
    expect(VERIFICATION_CLASS.technical.tone).toBe('warning');
    expect(t(VERIFICATION_CLASS.technical.labelKey)).toBe('Doğrulanmadı (teknik)');
    expect(t(VERIFICATION_CLASS.inconclusive.labelKey)).toBe('Doğrulanmadı');
  });
});

describe('run controls', () => {
  const controls = (state: RunState, pausePending = false) => runControls({ state, pausePending });

  it('offers pause only where the server accepts it', () => {
    const pausable = RunState.options.filter((state) => controls(state).pause);
    expect(pausable).toEqual(['planning', 'running', 'verifying']);
    // Refused with 409 by the server: not offered.
    for (const state of ['created', 'preparing', 'waiting_for_input'] as const)
      expect(controls(state).pause).toBe(false);
    expect(controls('running', true).pause).toBe(false);
  });

  it('offers resume on a paused run, stop and instructions while live, rerun once ended', () => {
    expect(RunState.options.filter((state) => controls(state).resume)).toEqual(['paused']);
    // A pending pause is withdrawn with resume; an ended run has nothing to resume.
    expect(controls('running', true).resume).toBe(true);
    expect(controls('verifying', true).resume).toBe(true);
    expect(controls('cancelled', true).resume).toBe(false);
    for (const state of RunState.options) {
      const ended = (RUN_TERMINAL_STATES as readonly RunState[]).includes(state);
      expect(controls(state).stop, state).toBe(!ended);
      expect(controls(state).instruct, state).toBe(!ended);
      expect(controls(state).rerun, state).toBe(ended);
    }
  });

  it('takes instructions only on a live AGENT run: a replay has no agent to read them', () => {
    for (const state of RunState.options) {
      expect(runControls({ state, pausePending: false, mode: 'replay' }).instruct, state).toBe(
        false,
      );
      const live = !(RUN_TERMINAL_STATES as readonly RunState[]).includes(state);
      expect(runControls({ state, pausePending: false, mode: 'agent' }).instruct, state).toBe(live);
    }
    // The other controls of a replay run are unchanged.
    expect(runControls({ state: 'running', pausePending: false, mode: 'replay' })).toMatchObject({
      pause: true,
      stop: true,
      rerun: false,
    });
  });

  it('shows a pending pause until it lands, and never on an ended run', () => {
    expect(runStateInfo({ state: 'running', pausePending: true })).toBe(PAUSE_PENDING);
    expect(runStateInfo({ state: 'running', pausePending: false })).toBe(RUN_STATE.running);
    expect(runStateInfo({ state: 'paused', pausePending: true })).toBe(RUN_STATE.paused);
    expect(runStateInfo({ state: 'cancelled', pausePending: true })).toBe(RUN_STATE.cancelled);
  });
});
