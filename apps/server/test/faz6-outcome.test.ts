import { describe, expect, it } from 'vitest';
import type { Assertion, RunState, TestCase, TestPlan, TestResult } from '@studio/contracts';
import { categoryOf, computeOutcome } from '../src/reports/outcome.ts';
import type { OutcomeCase, OutcomeInput } from '../src/reports/outcome.ts';
import { buildTraceability } from '../src/reports/traceability.ts';
import type { TraceCase } from '../src/reports/traceability.ts';

let n = 0;
type Check = Pick<Assertion, 'id' | 'stepId' | 'status' | 'source' | 'evidenceIds'>;
const check = (
  status: Check['status'],
  evidenceIds: string[] = ['e1'],
  source: Check['source'] = 'deterministic',
): Check => ({ id: `a${++n}`, stepId: 's1', status, source, evidenceIds });

function testCase(
  result: TestResult | null,
  assertions: Check[] = [],
  verification: TestCase['verification'] = null,
): OutcomeCase {
  return {
    testCase: {
      id: `c${++n}`,
      state: result === null ? 'running' : 'finished',
      result,
      verification,
    },
    steps: [{ id: 's1', index: 0, status: 'succeeded', error: null }],
    assertions,
  };
}

function input(
  state: RunState,
  cases: OutcomeCase[],
  result: TestResult | null = null,
  evidence: [string, boolean][] = [['e1', false]],
): OutcomeInput {
  return {
    run: { state, stateReason: null, result },
    cases,
    evidence: new Map(evidence.map(([id, missing]) => [id, { missing }])),
    totals: { steps: cases.length, failedSteps: 0 },
  };
}

const verification = (
  classification: NonNullable<TestCase['verification']>['classification'],
  attempts = 2,
  failures = 2,
): TestCase['verification'] =>
  ({
    classification,
    attempts,
    failures,
    reproducibility: failures === attempts ? 'consistent' : 'intermittent',
    note: 'not',
    verifiedAt: '2026-12-01T00:00:00.000Z',
  }) satisfies TestCase['verification'];

const passed = (): OutcomeCase => testCase('passed', [check('passed')]);
const failed = (): OutcomeCase => testCase('failed', [check('failed')]);

describe('report verdict', () => {
  it('keeps the technical end state apart from the verdict', () => {
    const outcome = computeOutcome(input('completed', [passed(), failed()], 'failed'));
    expect(outcome.technical).toMatchObject({
      state: 'completed',
      final: true,
      endedNormally: true,
    });
    expect(outcome.verdict.overall).toBe('failed');
    expect(outcome.verdict.result).toBe('failed');
    expect(outcome.derivedResult).toBe('failed');
  });

  it('never says "passed" for a run without tests', () => {
    const outcome = computeOutcome(input('completed', [], 'inconclusive'));
    expect(outcome.verdict.overall).toBe('no_tests');
    expect(outcome.verdict.reasons.map((r) => r.code)).toEqual(['no_tests']);
    expect(outcome.counts.total).toBe(0);
  });

  it('says "passed" only when every test passed with a check and its evidence', () => {
    expect(computeOutcome(input('completed', [passed(), passed()], 'passed')).verdict.overall).toBe(
      'passed',
    );
    // A stored "passed" without a deterministic check.
    const noCheck = computeOutcome(
      input('completed', [passed(), testCase('passed', [])], 'passed'),
    );
    expect(noCheck.verdict.overall).toBe('inconclusive');
    expect(noCheck.verdict.reasons.map((r) => r.code)).toEqual(['missing_required_check']);
    expect(noCheck.cases[1]).toMatchObject({ unsound: 'missing_required_check' });
    // Only a model judgement: not a check.
    const judged = computeOutcome(
      input('completed', [testCase('passed', [check('passed', [], 'ai_judgement')])], 'passed'),
    );
    expect(judged.verdict.overall).toBe('inconclusive');
    // A passing check that points at no evidence record.
    const noEvidence = computeOutcome(
      input('completed', [testCase('passed', [check('passed', [])])], 'passed'),
    );
    expect(noEvidence.verdict.overall).toBe('inconclusive');
    expect(noEvidence.verdict.reasons.map((r) => r.code)).toEqual(['insufficient_evidence']);
    // … or at an evidence id that does not exist.
    const dangling = computeOutcome(
      input('completed', [testCase('passed', [check('passed', ['nope'])])], 'passed'),
    );
    expect(dangling.verdict.overall).toBe('inconclusive');
  });

  it('a file removed by retention is flagged, but does not undo a recorded pass', () => {
    const outcome = computeOutcome(input('completed', [passed()], 'passed', [['e1', true]]));
    expect(outcome.verdict.overall).toBe('passed');
    expect(outcome.cases[0]!.checks).toMatchObject({
      evidenceLinked: true,
      evidenceAvailable: false,
    });
    expect(outcome.metrics.find((m) => m.id === 'evidence_available')).toMatchObject({
      numerator: 0,
      denominator: 1,
    });
  });

  it('tells failed, blocked, technical error, cancelled and in-progress apart', () => {
    const blocked = (): OutcomeCase => testCase('blocked');
    const cases: [string, OutcomeInput, string][] = [
      ['failed wins over everything', input('error', [failed(), passed()]), 'failed'],
      ['cancelled', input('cancelled', [passed(), testCase('cancelled')]), 'cancelled'],
      ['run ended technically', input('error', [passed()]), 'technical_error'],
      ['run could not finish', input('failed', [passed()]), 'technical_error'],
      [
        'a test ended technically',
        input('completed', [passed(), testCase('error')]),
        'technical_error',
      ],
      ['mostly blocked', input('completed', [blocked(), blocked(), passed()]), 'blocked'],
      ['some blocked', input('completed', [blocked(), passed(), passed()]), 'inconclusive'],
      ['skipped', input('completed', [testCase('skipped'), passed()]), 'inconclusive'],
      ['still running', input('running', [passed()]), 'in_progress'],
      ['waiting', input('waiting_for_input', []), 'in_progress'],
    ];
    for (const [name, value, expected] of cases)
      expect(computeOutcome(value).verdict.overall, name).toBe(expected);
    // A cancelled run that already measured a failure is still a failure, and says both.
    const both = computeOutcome(input('cancelled', [failed()]));
    expect(both.verdict.reasons.map((r) => r.code)).toEqual(['failed_tests', 'run_cancelled']);
  });

  it('counts every result separately and never counts verification attempts as tests', () => {
    const outcome = computeOutcome(
      input('completed', [
        passed(),
        testCase('failed', [check('failed')], verification('product_defect', 3, 3)),
        testCase('blocked'),
        testCase('skipped'),
        testCase('inconclusive', [check('failed')], verification('flaky', 2, 1)),
        testCase('error'),
        testCase('cancelled'),
        testCase(null),
      ]),
    );
    expect(outcome.counts).toEqual({
      total: 8,
      passed: 1,
      failed: 1,
      blocked: 1,
      skipped: 1,
      inconclusive: 1,
      error: 1,
      cancelled: 1,
      open: 1,
    });
    const metric = (id: string) => outcome.metrics.find((m) => m.id === id)!;
    expect(metric('verification_attempts')).toMatchObject({
      numerator: 4,
      denominator: 5,
      unit: 'attempt',
    });
    expect(metric('tests_failed')).toMatchObject({ numerator: 1, denominator: 8 });
    expect(metric('failures_verified')).toMatchObject({ numerator: 1, denominator: 1 });
    // The sum of the per-result metrics is the total: nothing is counted twice.
    const sum = [
      'tests_passed',
      'tests_failed',
      'tests_blocked',
      'tests_skipped',
      'tests_inconclusive',
      'tests_error',
      'tests_cancelled',
      'tests_open',
    ].reduce((total, id) => total + metric(id).numerator, 0);
    expect(sum).toBe(outcome.counts.total);
  });

  it('every metric says what its numerator and denominator count', () => {
    const outcome = computeOutcome(input('completed', [passed(), failed()]));
    const ids = outcome.metrics.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const metric of outcome.metrics) {
      expect(metric.label.length, metric.id).toBeGreaterThan(3);
      expect(metric.explanation, metric.id).not.toContain('\n');
      if (metric.denominator === null) expect(metric.explanation).toMatch(/Oranı yoktur/);
      else {
        expect(metric.explanation, metric.id).toMatch(/^Pay: .+ Payda: /);
        expect(metric.numerator, metric.id).toBeLessThanOrEqual(metric.denominator);
      }
    }
    // AI judgements never enter a ratio.
    expect(outcome.metrics.find((m) => m.id === 'ai_judgements')!.denominator).toBeNull();
  });

  it('classifies cases; a technical failure is never a product defect', () => {
    const c = (result: TestResult | null, v: TestCase['verification'] = null) =>
      categoryOf({ state: result === null ? 'running' : 'finished', result, verification: v });
    expect(c('failed', verification('product_defect'))).toBe('product_defect');
    expect(c('failed')).toBe('unverified_failure');
    expect(c('failed', verification('technical'))).toBe('unverified_failure');
    expect(c('error', verification('product_defect'))).toBe('technical');
    expect(c('inconclusive', verification('flaky'))).toBe('flaky');
    expect(c('inconclusive', verification('test_error'))).toBe('test_error');
    expect(c('inconclusive')).toBe('inconclusive');
    expect(c('blocked')).toBe('blocked');
    expect(c(null)).toBe('open');
  });
});

/* ------------------------------------------------------------ traceability */

const scenario = (id: string, covers: string[]): TestPlan['scenarios'][number] => ({
  id,
  title: `Senaryo ${id}`,
  type: 'positive',
  priority: 'high',
  covers,
  preconditions: [],
  steps: ['adım'],
  expectedResult: 'olur',
  state: 'designed',
  stateReason: null,
  agentId: null,
  skillRef: null,
});

const plan = (overrides: Partial<TestPlan> = {}): TestPlan =>
  ({
    taskUnderstanding: 'x',
    requirements: [
      { id: 'R1', text: 'Giriş yapılır', testable: true, ambiguity: null },
      { id: 'R2', text: 'Çıkış yapılır', testable: true, ambiguity: null },
      { id: 'R3', text: 'Parola sıfırlanır', testable: true, ambiguity: null },
      { id: 'R4', text: 'Güzel görünür', testable: false, ambiguity: 'öznel' },
    ],
    scope: { inScope: ['giriş'], outOfScope: ['ödeme'] },
    assumptions: [],
    requiredInformation: [],
    selectedAgents: [],
    selectedSkills: [],
    scenarios: [scenario('S1', ['R1']), scenario('S2', ['R2']), scenario('S9', ['R1'])],
    preconditions: [],
    dependencies: [],
    verificationStrategy: 'x',
    evidenceRequirements: [],
    risks: [],
    ...overrides,
  }) as TestPlan;

const trace = (overrides: Partial<TraceCase>): TraceCase => ({
  id: `c${++n}`,
  state: 'finished',
  result: 'passed',
  requirement: null,
  scenarioId: null,
  requirementIds: [],
  assertionIds: ['a1'],
  evidenceIds: ['e1'],
  ...overrides,
});

describe('traceability', () => {
  it('links requirement → scenario → case → assertion → evidence and classifies each requirement', () => {
    const linked = trace({
      id: 'k1',
      scenarioId: 'S1',
      assertionIds: ['a1', 'a2'],
      evidenceIds: ['e1'],
    });
    const result = buildTraceability(plan(), [linked]);
    expect(result.source).toBe('plan');
    expect(result.requirements.map((r) => [r.id, r.status])).toEqual([
      ['R1', 'verified'],
      ['R2', 'planned_not_run'],
      ['R3', 'not_covered'],
      ['R4', 'not_covered'],
    ]);
    expect(result.requirements[0]).toMatchObject({
      scenarioIds: ['S1', 'S9'],
      caseIds: ['k1'],
      assertionIds: ['a1', 'a2'],
      evidenceIds: ['e1'],
    });
    expect(result.scenarios.map((s) => [s.id, s.status])).toEqual([
      ['S1', 'executed'],
      ['S2', 'not_run'],
      ['S9', 'not_run'],
    ]);
    // Only testable requirements are in the denominator.
    expect(result.coverage).toEqual({ numerator: 1, denominator: 3 });
    expect(result.coverageReason).toBeNull();
  });

  it('a failed case makes the requirement failed; an unverified one stays unverified', () => {
    const result = buildTraceability(plan(), [
      trace({ scenarioId: 'S1', result: 'passed' }),
      trace({ requirementIds: ['R1'], result: 'failed' }),
      trace({ scenarioId: 'S2', result: 'blocked' }),
    ]);
    expect(result.requirements.map((r) => r.status).slice(0, 2)).toEqual([
      'failed',
      'executed_unverified',
    ]);
    expect(result.coverage).toEqual({ numerator: 0, denominator: 3 });
  });

  it('reports cases that link to nothing, and references the plan does not have', () => {
    const result = buildTraceability(plan(), [
      trace({ id: 'free' }),
      trace({ id: 'bad', scenarioId: 'S7', requirementIds: ['R1', 'R77'] }),
    ]);
    expect(result.unlinkedCaseIds).toEqual(['free']);
    expect(result.unknownReferences).toEqual([
      { caseId: 'bad', reference: 'senaryo S7' },
      { caseId: 'bad', reference: 'gereksinim R77' },
    ]);
    expect(result.requirements[0]!.caseIds).toEqual(['bad']);
  });

  it('gives no coverage percentage without a list of requirements', () => {
    const none = buildTraceability(null, [trace({})]);
    expect(none).toMatchObject({ source: 'none', coverage: null, requirements: [] });
    expect(none.coverageReason).toMatch(/kapsam yüzdesi hesaplanmadı/);
    // The free-text basis of the cases is listed, but it is not a requirement list.
    const basis = buildTraceability(null, [
      trace({ requirement: 'README: giriş' }),
      trace({ requirement: 'readme:  GİRİŞ', result: 'failed' }),
    ]);
    expect(basis.source).toBe('case_requirements');
    expect(basis.requirements).toHaveLength(1);
    expect(basis.requirements[0]).toMatchObject({ status: 'failed' });
    expect(basis.coverage).toBeNull();
    // A plan whose requirements are all untestable has no denominator either.
    const untestable = buildTraceability(
      plan({ requirements: [{ id: 'R1', text: 'x', testable: false, ambiguity: null }] }),
      [],
    );
    expect(untestable.coverage).toBeNull();
    expect(untestable.coverageReason).toMatch(/sınanabilir gereksinim yok/);
  });

  // Real-Claude run fix: without a plan, the requirement ids a case named are not lost in "D1…".
  it('without a plan or a linked issue, cases are grouped by the requirement ids they named', () => {
    const result = buildTraceability(null, [
      trace({ id: 'k1', requirementIds: ['AC-aaaaaaaaaa'], requirement: 'kriter 1' }),
      trace({ id: 'k2', requirementIds: ['AC-aaaaaaaaaa', 'AC-bbbbbbbbbb'], result: 'failed' }),
      trace({ id: 'k3', requirement: 'serbest dayanak' }),
    ]);
    expect(result.source).toBe('case_requirements');
    expect(result.requirements.map((r) => [r.id, r.status, r.caseIds])).toEqual([
      ['AC-aaaaaaaaaa', 'failed', ['k1', 'k2']],
      ['AC-bbbbbbbbbb', 'failed', ['k2']],
      ['D1', 'verified', ['k3']],
    ]);
    // Still not a requirement list: no percentage.
    expect(result.coverage).toBeNull();
  });

  it('without a plan, a run linked to a Jira issue takes its criteria as the requirement list', () => {
    const issue = {
      issueKey: 'DEMO-1',
      criteria: [
        { id: 'AC-aaaaaaaaaa', text: 'Uyarı görünür' },
        { id: 'AC-bbbbbbbbbb', text: 'Profil açılır' },
        { id: 'AC-cccccccccc', text: 'Parola en az 8' },
      ],
    };
    const result = buildTraceability(
      null,
      [
        trace({ id: 'k1', requirementIds: ['AC-aaaaaaaaaa'], assertionIds: ['a1'] }),
        trace({ id: 'k2', requirementIds: ['AC-bbbbbbbbbb', 'R9'], result: 'failed' }),
        trace({ id: 'k3', requirementIds: ['AC-bbbbbbbbbb'], evidenceIds: ['e9'] }),
        trace({ id: 'k4', requirementIds: ['AC-cccccccccc'], soundPass: false }),
        trace({ id: 'free', requirement: 'dayanak' }),
      ],
      issue,
    );
    expect(result.source).toBe('jira');
    expect(result.note).toContain('DEMO-1');
    expect(result.requirements.map((r) => [r.id, r.text, r.status, r.caseIds])).toEqual([
      ['AC-aaaaaaaaaa', 'Uyarı görünür', 'verified', ['k1']],
      ['AC-bbbbbbbbbb', 'Profil açılır', 'failed', ['k2', 'k3']],
      // An unsound "passed" does not verify.
      ['AC-cccccccccc', 'Parola en az 8', 'executed_unverified', ['k4']],
    ]);
    expect(result.requirements[1]).toMatchObject({ evidenceIds: ['e1', 'e9'] });
    expect(result.unlinkedCaseIds).toEqual(['free']);
    expect(result.unknownReferences).toEqual([{ caseId: 'k2', reference: 'gereksinim R9' }]);
    expect(result.coverage).toEqual({ numerator: 1, denominator: 3 });
    expect(result.coverageReason).toBeNull();
    // A criterion no case named is "not covered"; a plan, when there is one, still wins.
    const none = buildTraceability(null, [], issue);
    expect(none.requirements.map((r) => r.status)).toEqual([
      'not_covered',
      'not_covered',
      'not_covered',
    ]);
    expect(none.coverage).toEqual({ numerator: 0, denominator: 3 });
    expect(buildTraceability(plan(), [], issue).source).toBe('plan');
  });
});
