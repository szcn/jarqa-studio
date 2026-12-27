/**
 * Result derivation (`docs/EXECUTION.md`, "Sonuç türetme"). Pure functions: the only place a
 * test or run result is decided. The model contributes at most `blocked`, `skipped` or
 * `inconclusive` (with a reason); `passed` and `failed` come from deterministic assertions only.
 */
import type {
  Assertion,
  FailureVerification,
  Reproducibility,
  RunCounts,
  StepStatus,
  TestCase,
  TestResult,
} from '@studio/contracts';

export type AgentOutcome = 'blocked' | 'skipped' | 'inconclusive';

export interface CaseFacts {
  /** What the agent reported when it closed the case, if anything. */
  outcome?: AgentOutcome | undefined;
  reason?: string | undefined;
  /** The case's steps, in execution order. */
  steps: readonly { id: string; index: number; status: StepStatus; error?: string | null }[];
  assertions: readonly Pick<Assertion, 'stepId' | 'status' | 'source' | 'evidenceIds'>[];
}

export interface Derived {
  result: TestResult;
  reason: string | null;
}

export function deriveCaseResult(facts: CaseFacts): Derived {
  const deterministic = facts.assertions.filter((a) => a.source === 'deterministic');
  const failed = deterministic.filter((a) => a.status === 'failed').length;
  const reason = facts.reason?.trim() ? facts.reason.trim() : null;

  // 1–2. A failed deterministic assertion wins over anything the agent reports.
  if (failed > 0)
    return {
      result: 'failed',
      reason:
        facts.outcome !== undefined
          ? `Ajan "${facts.outcome}" bildirdi, ancak ${failed} deterministik doğrulama başarısız.`
          : null,
    };
  if (facts.outcome !== undefined) return { result: facts.outcome, reason };

  // 3. A measurement that could not be taken, or a technical failure nothing later made up for.
  if (deterministic.some((a) => a.status === 'error'))
    return { result: 'error', reason: 'Bir doğrulama teknik hata nedeniyle ölçülemedi.' };
  const indexOf = new Map(facts.steps.map((step) => [step.id, step.index]));
  const lastPass = Math.max(
    -1,
    ...deterministic.filter((a) => a.status === 'passed').map((a) => indexOf.get(a.stepId) ?? -1),
  );
  const broken = facts.steps.find((step) => step.status === 'failed' && step.index > lastPass);
  if (broken)
    return {
      result: 'error',
      reason: `Adım teknik hatayla bitti ve sonrasında başarılı doğrulama yok${broken.error ? `: ${broken.error}` : '.'}`,
    };

  // 4. Passed needs at least one passed deterministic assertion, each of them with evidence.
  //    A technical step failure that a later passed check made up for stays visible (K-136).
  const passed = deterministic.filter((a) => a.status === 'passed');
  if (passed.length > 0) {
    if (passed.every((a) => a.evidenceIds.length > 0)) {
      const madeUp = facts.steps.filter((s) => s.status === 'failed').length;
      return {
        result: 'passed',
        reason:
          madeUp > 0
            ? `${madeUp} adım teknik hatayla bitti; sonraki başarılı doğrulama sonucu belirledi.`
            : null,
      };
    }
    return { result: 'inconclusive', reason: 'Başarılı doğrulamanın kanıtı yok.' };
  }

  // 5. Nothing was measured.
  return {
    result: 'inconclusive',
    reason: facts.assertions.some((a) => a.source === 'ai_judgement')
      ? 'Yalnız model değerlendirmesi var; deterministik doğrulama yok.'
      : 'Deterministik doğrulama yok.',
  };
}

/**
 * A case that was still open when its run ended without `run.finish`: whatever was measured
 * counts, but an unfinished case is never `passed`.
 */
export function deriveUnfinishedCase(facts: CaseFacts, why: string): Derived {
  const derived = deriveCaseResult({ ...facts, outcome: undefined, reason: undefined });
  if (derived.result === 'passed' || derived.result === 'inconclusive')
    return { result: 'inconclusive', reason: why };
  return { result: derived.result, reason: derived.reason ?? why };
}

export interface AttemptOutcome {
  /** The originally failed assertion failed again. */
  reproduced: boolean;
  /** The replay itself broke (locator, network, environment) before it could tell. */
  technical: string | null;
}

/**
 * Classification of a failed case from its model-free replays. A replay that broke technically
 * (or failed in a different way) says nothing about the product: `technical` only when NO
 * attempt reproduced the failure; with at least one reproduction the broken attempts are left
 * out and the rest decide between consistent and intermittent.
 */
export function classifyAttempts(attempts: readonly AttemptOutcome[]): Pick<
  FailureVerification,
  'attempts' | 'failures' | 'reproducibility' | 'classification'
> & {
  /** Attempts that broke before they could tell. */
  technical: number;
} {
  const failures = attempts.filter((a) => a.reproduced).length;
  const technical = attempts.filter((a) => !a.reproduced && a.technical !== null).length;
  let reproducibility: Reproducibility;
  let classification: FailureVerification['classification'];
  if (attempts.length === 0) {
    reproducibility = 'not_verified';
    classification = 'inconclusive';
  } else if (failures === attempts.length) {
    reproducibility = 'consistent';
    classification = 'product_defect';
  } else if (failures > 0) {
    // Not every attempt reproduced it (some passed, some broke): intermittent at best.
    reproducibility = 'intermittent';
    classification = 'flaky';
  } else if (technical > 0) {
    reproducibility = 'not_verified';
    classification = 'technical';
  } else {
    reproducibility = 'not_reproduced';
    classification = 'inconclusive';
  }
  return { attempts: attempts.length, failures, reproducibility, classification, technical };
}

/**
 * The adjustment `test.verify` makes to a `failed` case. Other results are left alone. A
 * measured failure is never turned into `error` by a replay that could not run: the case stays
 * `failed`, marked unverified. Only a clean intermittent result (every attempt ran, some did
 * not fail) makes it `inconclusive`.
 */
export function applyVerification(
  current: Derived,
  verification: FailureVerification,
  technicalAttempts = 0,
): Derived {
  if (current.result !== 'failed') return current;
  switch (verification.classification) {
    case 'flaky':
      if (technicalAttempts > 0)
        return {
          result: 'failed',
          reason: `Kısmen doğrulandı: ${verification.failures}/${verification.attempts} yinelemede başarısız, ${technicalAttempts} yineleme teknik nedenle tamamlanamadı.`,
        };
      return {
        result: 'inconclusive',
        reason: `Aralıklı: ${verification.failures}/${verification.attempts} yinelemede başarısız.`,
      };
    case 'technical':
      return { result: 'failed', reason: `Doğrulanmadı (teknik): ${verification.note}` };
    case 'product_defect':
    case 'test_error': // set by a retraction only, never by a replay
      return current;
    case 'inconclusive':
      return { result: 'failed', reason: `Doğrulanmadı: ${verification.note}` };
  }
}

export function deriveRunResult(results: readonly (TestResult | null)[]): TestResult {
  if (results.length === 0) return 'inconclusive';
  if (results.includes('failed')) return 'failed';
  if (results.includes('error')) return 'error';
  if (results.every((r) => r === 'passed')) return 'passed';
  const blocked = results.filter((r) => r === 'blocked').length;
  return blocked * 2 > results.length ? 'blocked' : 'inconclusive';
}

export function countCases(cases: readonly Pick<TestCase, 'state' | 'result'>[]): RunCounts {
  const counts: RunCounts = {
    total: cases.length,
    passed: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    inconclusive: 0,
    error: 0,
    cancelled: 0,
    open: 0,
  };
  for (const c of cases) {
    if (c.state !== 'finished' || c.result === null) counts.open += 1;
    else counts[c.result] += 1;
  }
  return counts;
}
