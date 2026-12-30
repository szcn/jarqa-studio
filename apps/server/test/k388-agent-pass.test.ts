/**
 * K-388: with guards off the agent closes the run. When it calls the run passed and every test
 * passed, a test without a measured check does not lower the report's verdict; it is said as a
 * warning below it. Everything else is as before. Also: a bridged run's steps name no app
 * (İŞ 24, item 2).
 */
import { describe, expect, it } from 'vitest';
import type { RunCounts } from '@studio/contracts';
import { stepTarget } from '../src/agents/runtime.ts';
import { computeOutcome, contradictedPass, decideVerdict } from '../src/reports/outcome.ts';

const counts = (over: Partial<RunCounts> = {}): RunCounts => ({
  total: 3,
  passed: 3,
  failed: 0,
  error: 0,
  blocked: 0,
  skipped: 0,
  inconclusive: 0,
  cancelled: 0,
  open: 0,
  ...over,
});
const unmeasured = { missingRequiredCheck: 2, insufficientEvidence: 1 };

describe('K-388: the verdict of a run the agent called passed', () => {
  it('1: every test passed, nothing measured: passed, with the warning as its reason', () => {
    const verdict = decideVerdict({
      state: 'completed',
      counts: counts(),
      unsound: { ...unmeasured, contradicted: 0 },
      agentPassed: true,
    });
    expect(verdict.overall).toBe('passed');
    expect(verdict.label).toBe('Geçti');
    expect(verdict.reasons).toEqual([
      {
        code: 'agent_pass_unmeasured',
        message: '3 testte ölçülmüş doğrulama yok; sonucu ajan verdi.',
      },
    ]);
  });

  it('2: the same record with guards on (the engine decided) stays inconclusive', () => {
    const verdict = decideVerdict({ state: 'completed', counts: counts(), unsound: unmeasured });
    expect(verdict.overall).toBe('inconclusive');
    expect(verdict.reasons.map((reason) => reason.code)).toEqual([
      'missing_required_check',
      'insufficient_evidence',
    ]);
  });

  it('3: a measurement that failed still lowers it', () => {
    const verdict = decideVerdict({
      state: 'completed',
      counts: counts(),
      unsound: { missingRequiredCheck: 1, insufficientEvidence: 0, contradicted: 1 },
      agentPassed: true,
    });
    expect(verdict.overall).toBe('inconclusive');
    expect(verdict.reasons[0]?.code).toBe('missing_required_check');
    expect(
      contradictedPass({
        testCase: { state: 'finished', result: 'passed' },
        assertions: [
          { source: 'deterministic', status: 'passed' },
          { source: 'deterministic', status: 'failed' },
        ],
      }),
    ).toBe(true);
    expect(
      contradictedPass({
        testCase: { state: 'finished', result: 'passed' },
        assertions: [{ source: 'ai_judgement', status: 'failed' }],
      }),
    ).toBe(false);
    expect(
      contradictedPass({
        testCase: { state: 'finished', result: 'failed' },
        assertions: [{ source: 'deterministic', status: 'failed' }],
      }),
    ).toBe(false);
  });

  it('4: an agent that called the run inconclusive keeps inconclusive', () => {
    const outcome = computeOutcome({
      run: {
        state: 'completed',
        stateReason: null,
        result: 'inconclusive',
        verdictSource: 'agent',
      },
      cases: [
        {
          testCase: { id: 'c1', state: 'finished', result: 'passed', verification: null },
          steps: [],
          assertions: [],
        },
      ],
      evidence: new Map(),
      totals: { steps: 0, failedSteps: 0 },
    });
    expect(outcome.verdict.overall).toBe('inconclusive');
    expect(outcome.verdict.reasons[0]?.code).toBe('missing_required_check');
  });

  it('5: the other rules are untouched; the whole report follows the same function', () => {
    // A failed test fails the run, whoever decided.
    expect(
      decideVerdict({
        state: 'completed',
        counts: counts({ passed: 2, failed: 1 }),
        unsound: { missingRequiredCheck: 0, insufficientEvidence: 0 },
        agentPassed: true,
      }).overall,
    ).toBe('failed');
    // Not every test passed: inconclusive, as before.
    expect(
      decideVerdict({
        state: 'completed',
        counts: counts({ passed: 2, inconclusive: 1 }),
        unsound: { missingRequiredCheck: 0, insufficientEvidence: 0 },
        agentPassed: true,
      }).overall,
    ).toBe('inconclusive');
    // Fully measured: the old reason, not the warning.
    expect(
      decideVerdict({
        state: 'completed',
        counts: counts(),
        unsound: { missingRequiredCheck: 0, insufficientEvidence: 0 },
        agentPassed: true,
      }).reasons[0]?.code,
    ).toBe('all_passed');
    // Through the report's own computation: an agent's passed run with nothing measured.
    const outcome = computeOutcome({
      run: { state: 'completed', stateReason: null, result: 'passed', verdictSource: 'agent' },
      cases: ['c1', 'c2'].map((id) => ({
        testCase: { id, state: 'finished' as const, result: 'passed' as const, verification: null },
        steps: [],
        assertions: [],
      })),
      evidence: new Map(),
      totals: { steps: 0, failedSteps: 0 },
    });
    expect(outcome.verdict).toMatchObject({ overall: 'passed', label: 'Geçti' });
    expect(outcome.verdict.reasons[0]?.message).toBe(
      '2 testte ölçülmüş doğrulama yok; sonucu ajan verdi.',
    );
    // The per-test warning of the detailed record stays.
    expect(outcome.cases.map((item) => item.unsound)).toEqual([
      'missing_required_check',
      'missing_required_check',
    ]);
    // The same record when the engine decided.
    const engine = computeOutcome({
      run: { state: 'completed', stateReason: null, result: 'passed', verdictSource: 'engine' },
      cases: [
        {
          testCase: { id: 'c1', state: 'finished', result: 'passed', verification: null },
          steps: [],
          assertions: [],
        },
      ],
      evidence: new Map(),
      totals: { steps: 0, failedSteps: 0 },
    });
    expect(engine.verdict.overall).toBe('inconclusive');
  });
});

describe('İŞ 24: a bridged run names no app on its steps', () => {
  it("leaves the app out, so no device beside the server lends its app's version", () => {
    const event = { device: 'emulator-5554', app: 'com.example.app', width: 390 };
    expect(stepTarget(event, false)).toEqual(event);
    expect(stepTarget(event, true)).toEqual({ device: 'emulator-5554', width: 390 });
    expect(stepTarget({}, true)).toEqual({});
  });
});
