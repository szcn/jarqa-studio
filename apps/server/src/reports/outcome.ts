/**
 * Result computation of the report (`docs/REPORTS.md`, "Karar kuralları" and "Ölçütler"). Pure:
 * no store, no clock. Test and run results are NOT decided here a second time: the counts come
 * from `countCases`, the stored result is checked with `deriveRunResult`, and a stored `passed`
 * is re-checked with `deriveCaseResult` (`execution/verdict.ts`). What this module adds is the
 * report's own view: the technical end state kept apart from the verdict, the categories, and
 * metrics that each say what their numerator and denominator count.
 */
import { isPartialPass, isRunTerminal } from '@studio/contracts';
import type {
  AgentRunVerdictValue,
  Assertion,
  ReportCase,
  ReportCaseCategory,
  ReportMetric,
  ReportReasonCode,
  ReportVerdict,
  RunCounts,
  RunState,
  StepStatus,
  TestCase,
  TestResult,
} from '@studio/contracts';
import { countCases, deriveCaseResult, deriveRunResult } from '../execution/verdict.ts';
import {
  PARTIAL_PASS_LABEL,
  REASON_TEXT,
  STATE_LABEL,
  T as T_REPORT,
  VERDICT_LABEL,
} from './strings.ts';

export interface OutcomeCase {
  testCase: Pick<TestCase, 'id' | 'state' | 'result' | 'verification'>;
  steps: readonly { id: string; index: number; status: StepStatus; error: string | null }[];
  assertions: readonly Pick<Assertion, 'id' | 'stepId' | 'status' | 'source' | 'evidenceIds'>[];
}

export interface OutcomeInput {
  run: {
    state: RunState;
    stateReason: string | null;
    result: TestResult | null;
    /** K-388: who gave `result`; `agent` in skill mode when the agent closed the run. */
    verdictSource?: 'agent' | 'engine' | null | undefined;
    /** K-390 (item 12): the agent's own verdict (`partial` has no stored result of its own). */
    agentVerdict?: { verdict: AgentRunVerdictValue } | null | undefined;
  };
  cases: readonly OutcomeCase[];
  /** Every evidence RECORD of the run: id → is its file gone. */
  evidence: ReadonlyMap<string, { missing: boolean }>;
  totals: { steps: number; failedSteps: number };
}

export type CaseChecks = ReportCase['checks'];

export interface CaseOutcome {
  id: string;
  category: ReportCaseCategory;
  checks: CaseChecks;
  /** A stored `passed` that the recorded facts do not support, and why. */
  unsound: 'missing_required_check' | 'insufficient_evidence' | null;
}

export interface Outcome {
  counts: RunCounts;
  technical: {
    state: RunState;
    final: boolean;
    endedNormally: boolean;
    reason: string | null;
    label: string;
  };
  verdict: {
    overall: ReportVerdict;
    label: string;
    result: TestResult | null;
    reasons: { code: ReportReasonCode; message: string }[];
  };
  /** What `deriveRunResult` gives for the cases as they are now (completed runs: = `result`). */
  derivedResult: TestResult;
  cases: CaseOutcome[];
  metrics: ReportMetric[];
}

export function categoryOf(
  testCase: Pick<TestCase, 'state' | 'result' | 'verification'>,
): ReportCaseCategory {
  if (testCase.state !== 'finished' || testCase.result === null) return 'open';
  const classification = testCase.verification?.classification ?? null;
  switch (testCase.result) {
    case 'passed':
      return 'passed';
    case 'failed':
      if (classification === 'product_defect') return 'product_defect';
      return classification === 'flaky' ? 'flaky' : 'unverified_failure';
    case 'error':
      // A technical failure is never a product defect, whatever else is recorded on the case.
      return 'technical';
    case 'inconclusive':
      if (classification === 'test_error') return 'test_error';
      return classification === 'flaky' ? 'flaky' : 'inconclusive';
    case 'blocked':
    case 'skipped':
    case 'cancelled':
      return testCase.result;
  }
}

/**
 * Is a stored `passed` supported by what is recorded today? The rule that made it `passed`
 * (`deriveCaseResult`), plus: at least one deterministic check, and every passed check linked
 * to evidence records that exist. Whether the FILES are still there does not matter here (a
 * file removed later does not take a pass back; it is `evidenceAvailable` and a warning).
 */
export function unsoundPass(
  item: {
    testCase: Pick<TestCase, 'state' | 'result'>;
    steps: OutcomeCase['steps'];
    assertions: readonly Pick<Assertion, 'stepId' | 'status' | 'source' | 'evidenceIds'>[];
  },
  evidence: { has(id: string): boolean },
): CaseOutcome['unsound'] {
  if (item.testCase.state !== 'finished' || item.testCase.result !== 'passed') return null;
  const deterministic = item.assertions.filter((a) => a.source === 'deterministic');
  const passed = deterministic.filter((a) => a.status === 'passed');
  if (deterministic.length === 0) return 'missing_required_check';
  const linked =
    passed.length > 0 &&
    passed.every((a) => a.evidenceIds.length > 0 && a.evidenceIds.every((id) => evidence.has(id)));
  if (!linked) return 'insufficient_evidence';
  const again = deriveCaseResult({ steps: item.steps, assertions: item.assertions });
  return again.result === 'passed' ? null : 'missing_required_check';
}

/**
 * K-388: a stored `passed` that a measurement of its own speaks against (a deterministic check
 * that failed or could not be measured). Unlike a pass with nothing measured, this one is never
 * only a warning.
 */
export function contradictedPass(item: {
  testCase: Pick<TestCase, 'state' | 'result'>;
  assertions: readonly Pick<Assertion, 'status' | 'source'>[];
}): boolean {
  if (item.testCase.state !== 'finished' || item.testCase.result !== 'passed') return false;
  return item.assertions.some(
    (a) => a.source === 'deterministic' && (a.status === 'failed' || a.status === 'error'),
  );
}

/**
 * Rule 7 ("every test passed") is the only one whose answer depends on more than the run's
 * state and its case counts: only then are the cases' checks needed (`unsoundPass`).
 */
export function needsCaseChecks(state: RunState, counts: RunCounts): boolean {
  return (
    state === 'completed' &&
    counts.failed === 0 &&
    counts.total > 0 &&
    counts.error === 0 &&
    counts.passed === counts.total
  );
}

export interface VerdictDecision {
  overall: ReportVerdict;
  label: string;
  reasons: { code: ReportReasonCode; message: string }[];
}

/**
 * The verdict rules (`docs/REPORTS.md`, "Karar kuralları"), first match wins. The ONE place
 * the overall verdict is decided: the report and the run list both call it. `unsound` counts
 * the stored `passed` cases `unsoundPass` rejects; it is read only when `needsCaseChecks`.
 */
export function decideVerdict(input: {
  state: RunState;
  counts: RunCounts;
  unsound: {
    missingRequiredCheck: number;
    insufficientEvidence: number;
    /** Of those, the passes a failed or unmeasured check of their own speaks against. */
    contradicted?: number;
  };
  /**
   * K-388 (guards off): the agent closed the run and called it passed. Then a test without a
   * measured check or without evidence does not lower the verdict; it is said below it.
   */
  agentPassed?: boolean;
  /**
   * K-390 (item 12): `isPartialPass` of the run (the contracts' one rule). The NAME becomes
   * "Kısmen geçti" and the reason says the real numbers; `overall` is decided as before.
   */
  partialPass?: boolean;
  /** K-399: the run's recorded reason; a technical end says it instead of the general sentence. */
  stateReason?: string | null;
}): VerdictDecision {
  const { state, counts } = input;
  const total = counts.total;
  const reasons: VerdictDecision['reasons'] = [];
  const because = (code: ReportReasonCode, n = 0): void => {
    const recorded = code === 'run_technical_end' ? (input.stateReason ?? '').trim() : '';
    reasons.push({
      code,
      message:
        recorded === ''
          ? REASON_TEXT[code](n, total, counts)
          : T_REPORT.technicalEndBecause(/[.!?…]$/.test(recorded) ? recorded : `${recorded}.`),
    });
  };
  const missingCheck = input.unsound.missingRequiredCheck;
  const noEvidence = input.unsound.insufficientEvidence;
  let overall: ReportVerdict;
  if (!isRunTerminal(state)) {
    overall = 'in_progress';
    because('run_in_progress');
  } else if (counts.failed > 0) {
    overall = 'failed';
    because('failed_tests', counts.failed);
    if (state === 'cancelled') because('run_cancelled');
    else if (state !== 'completed') because('run_technical_end');
  } else if (state === 'cancelled') {
    overall = 'cancelled';
    because('run_cancelled');
  } else if (state !== 'completed') {
    overall = 'technical_error';
    because('run_technical_end');
  } else if (total === 0) {
    overall = 'no_tests';
    because('no_tests');
  } else if (counts.error > 0) {
    overall = 'technical_error';
    because('technical_error_tests', counts.error);
  } else if (counts.passed === total) {
    if (missingCheck + noEvidence === 0) {
      overall = 'passed';
      because('all_passed', total);
    } else if (input.agentPassed === true && (input.unsound.contradicted ?? 0) === 0) {
      overall = 'passed';
      because('agent_pass_unmeasured', missingCheck + noEvidence);
    } else {
      overall = 'inconclusive';
      if (missingCheck > 0) because('missing_required_check', missingCheck);
      if (noEvidence > 0) because('insufficient_evidence', noEvidence);
    }
  } else if (counts.blocked * 2 > total) {
    overall = 'blocked';
    if (input.partialPass === true) because('agent_partial_pass', counts.passed);
    else because('blocked_majority', counts.blocked);
  } else {
    overall = 'inconclusive';
    if (input.partialPass === true) because('agent_partial_pass', counts.passed);
    else because('not_all_passed', counts.passed);
    if (counts.open > 0) because('open_tests', counts.open);
  }
  const label = input.partialPass === true ? PARTIAL_PASS_LABEL : VERDICT_LABEL[overall];
  return { overall, label, reasons };
}

function checkCase(item: OutcomeCase, evidence: OutcomeInput['evidence']): CaseOutcome {
  const deterministic = item.assertions.filter((a) => a.source === 'deterministic');
  const passed = deterministic.filter((a) => a.status === 'passed');
  const evidenceLinked =
    passed.length > 0 &&
    passed.every((a) => a.evidenceIds.length > 0 && a.evidenceIds.every((id) => evidence.has(id)));
  const evidenceAvailable =
    evidenceLinked &&
    passed.every((a) => a.evidenceIds.some((id) => evidence.get(id)?.missing === false));
  const checks: CaseChecks = {
    deterministic: deterministic.length,
    passed: passed.length,
    failed: deterministic.filter((a) => a.status === 'failed').length,
    error: deterministic.filter((a) => a.status === 'error').length,
    aiJudgements: item.assertions.filter((a) => a.source === 'ai_judgement').length,
    hasRequiredCheck: deterministic.length > 0,
    evidenceLinked,
    evidenceAvailable,
  };
  return {
    id: item.testCase.id,
    category: categoryOf(item.testCase),
    checks,
    unsound: unsoundPass(item, evidence),
  };
}

export function computeOutcome(input: OutcomeInput): Outcome {
  const { run } = input;
  const counts = countCases(input.cases.map((item) => item.testCase));
  const cases = input.cases.map((item) => checkCase(item, input.evidence));
  const final = isRunTerminal(run.state);
  const derivedResult = deriveRunResult(input.cases.map((item) => item.testCase.result));
  const total = counts.total;

  const decision = decideVerdict({
    state: run.state,
    counts,
    unsound: {
      missingRequiredCheck: cases.filter((c) => c.unsound === 'missing_required_check').length,
      insufficientEvidence: cases.filter((c) => c.unsound === 'insufficient_evidence').length,
      contradicted: input.cases.filter(contradictedPass).length,
    },
    agentPassed: run.verdictSource === 'agent' && run.result === 'passed',
    stateReason: run.stateReason,
    partialPass: isPartialPass({
      source: run.verdictSource,
      agentVerdict: run.agentVerdict?.verdict,
      counts,
    }),
  });

  const assertions = input.cases.flatMap((item) => item.assertions);
  const deterministic = assertions.filter((a) => a.source === 'deterministic');
  const verified = input.cases.filter((item) => item.testCase.verification !== null);
  const attempts = verified.reduce((n, item) => n + (item.testCase.verification?.attempts ?? 0), 0);
  const reproduced = verified.reduce(
    (n, item) => n + (item.testCase.verification?.failures ?? 0),
    0,
  );
  const sound = cases.filter((c) => c.category === 'passed' && c.unsound === null).length;
  const evidenceTotal = input.evidence.size;
  const evidencePresent = [...input.evidence.values()].filter((e) => !e.missing).length;

  const test = (
    id: string,
    label: string,
    numerator: number,
    explanation: string,
  ): ReportMetric => ({
    id,
    label,
    numerator,
    denominator: total,
    unit: 'test',
    explanation,
  });
  const suffix = 'Payda: koşudaki toplam test. Yeniden doğrulama yinelemeleri test sayılmaz.';
  const metrics: ReportMetric[] = [
    test('tests_passed', 'Geçen test', counts.passed, `Pay: sonucu "geçti" olan test. ${suffix}`),
    test(
      'tests_failed',
      'Başarısız test',
      counts.failed,
      `Pay: en az bir deterministik doğrulaması başarısız olan test. ${suffix}`,
    ),
    test(
      'tests_blocked',
      'Engelli test',
      counts.blocked,
      `Pay: yürütülemediği için gerekçesiyle "engelli" kapanan test. ${suffix}`,
    ),
    test(
      'tests_skipped',
      'Atlanan test',
      counts.skipped,
      `Pay: gerekçesiyle atlanan test. ${suffix}`,
    ),
    test(
      'tests_inconclusive',
      'Belirsiz test',
      counts.inconclusive,
      `Pay: deterministik doğrulaması ya da kanıtı yetmeyen, aralıklı çıkan ya da geri çekilen test. ${suffix}`,
    ),
    test(
      'tests_error',
      'Teknik hatalı test',
      counts.error,
      `Pay: araç ya da ortam arızasıyla biten test; ürün hatası değildir. ${suffix}`,
    ),
    test(
      'tests_cancelled',
      'İptal edilen test',
      counts.cancelled,
      `Pay: koşu durdurulduğunda bitmemiş olan test. ${suffix}`,
    ),
    test('tests_open', 'Kapanmamış test', counts.open, `Pay: henüz sonucu olmayan test. ${suffix}`),
    test(
      'tests_with_required_check',
      'Zorunlu kontrolü olan test',
      cases.filter((c) => c.checks.hasRequiredCheck).length,
      'Pay: en az bir deterministik doğrulaması olan test. Payda: koşudaki toplam test.',
    ),
    {
      id: 'passed_with_evidence',
      label: 'Kanıtı tam geçen test',
      numerator: sound,
      denominator: counts.passed,
      unit: 'test',
      explanation:
        'Pay: geçen ve her geçen doğrulamasının kayıtlı kanıtı olan test. Payda: geçen test.',
    },
    {
      id: 'failures_verified',
      label: 'Yinelemeyle doğrulanan başarısızlık',
      numerator: cases.filter((c) => c.category === 'product_defect').length,
      denominator: counts.failed,
      unit: 'test',
      explanation:
        'Pay: yinelemelerin hepsinde aynı biçimde yinelenen başarısız test. Payda: başarısız test.',
    },
    {
      id: 'verification_attempts',
      label: 'Yeniden doğrulama yinelemesi',
      numerator: reproduced,
      denominator: attempts,
      unit: 'attempt',
      explanation:
        'Pay: başarısızlığın yinelendiği yineleme. Payda: yürütülen yineleme. Test sayılarına dahil değildir.',
    },
    {
      id: 'assertions_passed',
      label: 'Geçen doğrulama',
      numerator: deterministic.filter((a) => a.status === 'passed').length,
      denominator: deterministic.length,
      unit: 'assertion',
      explanation:
        'Pay: sunucunun ölçtüğü ve geçen doğrulama. Payda: deterministik doğrulamaların tümü (model değerlendirmesi hariç).',
    },
    {
      id: 'assertions_failed',
      label: 'Başarısız doğrulama',
      numerator: deterministic.filter((a) => a.status === 'failed').length,
      denominator: deterministic.length,
      unit: 'assertion',
      explanation:
        'Pay: başarısız deterministik doğrulama. Payda: deterministik doğrulamaların tümü.',
    },
    {
      id: 'assertions_unmeasured',
      label: 'Ölçülemeyen doğrulama',
      numerator: deterministic.filter((a) => a.status === 'error').length,
      denominator: deterministic.length,
      unit: 'assertion',
      explanation:
        'Pay: teknik nedenle ölçülemeyen deterministik doğrulama. Payda: deterministik doğrulamaların tümü.',
    },
    {
      id: 'ai_judgements',
      label: 'Model değerlendirmesi',
      numerator: assertions.length - deterministic.length,
      denominator: null,
      unit: 'assertion',
      explanation:
        'Modelin yazdığı değerlendirme sayısı. Oranı yoktur: test sonucunu belirlemez, hiçbir orana girmez.',
    },
    {
      id: 'steps_failed',
      label: 'Teknik hatalı adım',
      numerator: input.totals.failedSteps,
      denominator: input.totals.steps,
      unit: 'step',
      explanation: 'Pay: teknik hatayla biten adım. Payda: koşunun tüm adımları.',
    },
    {
      id: 'evidence_available',
      label: 'Erişilebilir kanıt',
      numerator: evidencePresent,
      denominator: evidenceTotal,
      unit: 'evidence',
      explanation: 'Pay: dosyası hâlâ duran kanıt kaydı. Payda: koşunun tüm kanıt kayıtları.',
    },
  ];

  return {
    counts,
    technical: {
      state: run.state,
      final,
      endedNormally: run.state === 'completed',
      reason: run.stateReason,
      label: STATE_LABEL[run.state],
    },
    verdict: {
      overall: decision.overall,
      label: decision.label,
      result: run.result,
      reasons: decision.reasons,
    },
    derivedResult,
    cases,
    metrics,
  };
}
