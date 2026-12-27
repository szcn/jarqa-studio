/**
 * FAZ 8 §12 (K-248, K-257): the review rules, pure. The server writes every number, every case's
 * shown result and the overall verdict; the model only gives its findings and per-case verdicts.
 *
 *  - `failed` is never shown as `passed`; a pass without evidence, a disputed pass and an
 *    unreviewed pass are `inconclusive` (`deriveReviewedResult`).
 *  - A pass whose controlled re-verification did not reproduce it cannot be `confirmed`.
 *  - Ids a finding names must belong to the run; a check with findings counts as checked.
 *  - Coverage counts come from the criteria the reviewer mapped (a criterion without a case is
 *    never `covered`), the plan's regression scenarios and the engine's UI/API cases.
 */
import {
  CaseReview,
  deriveReviewedResult,
  deriveReviewVerdict,
  ReviewCheck,
  REVIEW_MAX_REVERIFY_CASES,
  REVIEW_MAX_ROUNDS,
} from '@studio/contracts';
import type {
  Assertion,
  Evidence,
  ReviewCoverage,
  ReviewFinding,
  ReviewReport,
  ReviewReverify,
  ReviewSubmission,
  TestCase,
  TestPlan,
  TestRun,
} from '@studio/contracts';

export { REVIEW_MAX_REVERIFY_CASES, REVIEW_MAX_ROUNDS };

/** What the rules read about the run under review. */
export interface ReviewedRun {
  run: TestRun;
  cases: readonly TestCase[];
  assertions: readonly Pick<Assertion, 'id' | 'caseId'>[];
  evidence: readonly Pick<Evidence, 'id' | 'caseId' | 'missing'>[];
  plan: TestPlan | null;
}

export class ReviewRuleError extends Error {
  override name = 'ReviewRuleError';
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join('; '));
    this.problems = problems;
  }
}

/** Evidence the engine recorded for the case that still exists on disk. */
export function evidenceCountOf(caseId: string, evidence: ReviewedRun['evidence']): number {
  return evidence.filter((item) => item.caseId === caseId && !item.missing).length;
}

/**
 * Did the latest re-verification of the case reproduce the recorded result? `null` when it was
 * not re-verified (or could not be).
 */
export function reverifyReproduced(
  caseId: string,
  reverify: readonly ReviewReverify[],
): boolean | null {
  for (let i = reverify.length - 1; i >= 0; i -= 1) {
    const result = reverify[i]!.results.find((item) => item.caseId === caseId);
    if (!result) continue;
    if (result.reproducibility === 'not_verified') return null;
    return result.reproducibility === 'consistent';
  }
  return null;
}

const UNREVIEWED_PASS =
  'İnceleyici bu testi değerlendirmedi; geçti sonucu incelemeyle doğrulanmadı.';
const NOT_REPRODUCED =
  'Kontrollü yeniden doğrulama kayıtlı sonucu her denemede yinelemedi; "doğrulandı" kabul edilmedi.';
const FAILURE_NOT_REPRODUCED =
  'Kontrollü yeniden doğrulama kayıtlı başarısızlığı her denemede yinelemedi (kararsız olabilir); "doğrulandı" kabul edilmedi.';

/** Checks whose finding on a passed case is a doubt about the pass itself (#390). */
const PASS_DOUBT_CHECKS: ReadonlySet<ReviewCheck> = new Set([
  'false_positive',
  'assertion_validity',
  'evidence_completeness',
]);

/** What the server re-verifies itself before a report is taken (#390, K-295). */
export interface WarrantedReverify {
  caseIds: string[];
  /** Only the findings that doubt a pass: a replay reproducing the pass refutes them. */
  findingIds: string[];
  reason: string;
  counts: { disputedPass: number; uiApiInconsistent: number; confirmedFailure: number };
}

/**
 * #390 (K-295): the cases whose recorded result a controlled replay should settle before the
 * report is taken, strongest reason first, within one round (`REVIEW_MAX_REVERIFY_CASES`):
 *  1. a pass the reviewer disputes, or that a finding doubts (false positive, invalid assertion,
 *     missing evidence);
 *  2. a UI/API inconsistency: a failed consistency case (`ui_api` / `consistency`), or a UI and an
 *     API case of the same scenario (or requirement) with different results;
 *  3. a failure the reviewer confirms as real ("a defect found is verified twice").
 * Only finished cases without side effects, with a pass or a failure, and not already replayed in
 * this run are taken. Null: nothing warrants a replay.
 */
export function warrantedReverify(
  submission: ReviewSubmission,
  cases: readonly TestCase[],
  alreadyReplayed: ReadonlySet<string>,
): WarrantedReverify | null {
  const eligible = (item: TestCase): boolean =>
    item.state === 'finished' &&
    !item.hasSideEffects &&
    (item.result === 'passed' || item.result === 'failed') &&
    !alreadyReplayed.has(item.id);
  const verdictOf = new Map(submission.cases.map((item) => [item.caseId, item.verdict]));
  const pool = cases.filter(eligible);
  const doubtedPasses = new Set(
    submission.findings
      .filter((finding) => PASS_DOUBT_CHECKS.has(finding.check))
      .flatMap((finding) => finding.caseIds),
  );
  const disputedPass = pool.filter(
    (item) =>
      item.result === 'passed' &&
      (verdictOf.get(item.id) === 'disputed' || doubtedPasses.has(item.id)),
  );
  const behaviour = (item: TestCase): string | null => item.scenarioId ?? item.requirement ?? null;
  const finished = cases.filter((item) => item.state === 'finished');
  const pairDiffers = (item: TestCase): boolean => {
    const key = behaviour(item);
    if (key === null || (item.kind !== 'ui' && item.kind !== 'api')) return false;
    return finished.some(
      (other) =>
        other.id !== item.id &&
        behaviour(other) === key &&
        (other.kind === 'ui' || other.kind === 'api') &&
        other.kind !== item.kind &&
        (other.result === 'passed' || other.result === 'failed') &&
        other.result !== item.result,
    );
  };
  const uiApiInconsistent = pool.filter(
    (item) =>
      ((item.kind === 'ui_api' || item.technique === 'consistency') && item.result === 'failed') ||
      pairDiffers(item),
  );
  const confirmedFailure = pool.filter(
    (item) => item.result === 'failed' && verdictOf.get(item.id) === 'confirmed',
  );
  const picked: string[] = [];
  const counts = { disputedPass: 0, uiApiInconsistent: 0, confirmedFailure: 0 };
  for (const [key, group] of [
    ['disputedPass', disputedPass],
    ['uiApiInconsistent', uiApiInconsistent],
    ['confirmedFailure', confirmedFailure],
  ] as const)
    for (const item of group) {
      if (picked.length >= REVIEW_MAX_REVERIFY_CASES || picked.includes(item.id)) continue;
      picked.push(item.id);
      counts[key] += 1;
    }
  if (picked.length === 0) return null;
  const passes = new Set(disputedPass.map((item) => item.id).filter((id) => picked.includes(id)));
  const findingIds = submission.findings
    .filter((finding) => finding.caseIds.some((id) => passes.has(id)))
    .map((finding) => finding.id);
  return {
    caseIds: picked,
    findingIds,
    reason: `Sunucu kuralı (#390): itiraz edilen ya da kuşkulu geçti ${counts.disputedPass}, UI/API tutarsızlığı ${counts.uiApiInconsistent}, inceleyicinin doğruladığı başarısızlık ${counts.confirmedFailure}; rapor alınmadan önce kayıtlı adımlarla yeniden oynatıldı.`,
    counts,
  };
}

/** Checks the submission against the run and returns the problems (empty: acceptable). */
export function submissionProblems(submission: ReviewSubmission, data: ReviewedRun): string[] {
  const problems: string[] = [];
  const caseIds = new Set(data.cases.map((item) => item.id));
  const assertionIds = new Set(data.assertions.map((item) => item.id));
  const evidenceIds = new Set(data.evidence.map((item) => item.id));
  const unknown = (kind: string, ids: readonly string[], known: Set<string>, where: string) => {
    const missing = ids.filter((id) => !known.has(id));
    if (missing.length > 0)
      problems.push(
        `${where}: bu koşuda olmayan ${kind} kimliği (${missing.slice(0, 5).join(', ')})`,
      );
  };
  const seenFindings = new Set<string>();
  for (const finding of submission.findings) {
    if (seenFindings.has(finding.id)) problems.push(`${finding.id}: bulgu kimliği yinelendi`);
    seenFindings.add(finding.id);
    unknown('test', finding.caseIds, caseIds, finding.id);
    unknown('doğrulama', finding.assertionIds, assertionIds, finding.id);
    unknown('kanıt', finding.evidenceIds, evidenceIds, finding.id);
  }
  const seenCases = new Set<string>();
  for (const item of submission.cases) {
    if (seenCases.has(item.caseId)) problems.push(`${item.caseId}: test kararı yinelendi`);
    seenCases.add(item.caseId);
    if (!caseIds.has(item.caseId)) {
      problems.push(`${item.caseId}: bu koşuda böyle bir test yok`);
      continue;
    }
    const testCase = data.cases.find((candidate) => candidate.id === item.caseId)!;
    if (testCase.state !== 'finished')
      problems.push(`${item.caseId}: test bitmedi; bitmemiş test incelenmez`);
  }
  for (const criterion of submission.criteria)
    unknown('test', criterion.caseIds, caseIds, `kriter ${criterion.requirementId}`);
  return problems;
}

/** One case's review, with the shown result derived by the server. */
export function caseReviewOf(
  testCase: TestCase,
  given: { verdict: CaseReview['verdict']; reason: string; suggestRetract: boolean } | null,
  evidenceCount: number,
  reverify: readonly ReviewReverify[],
): CaseReview {
  let verdict = given?.verdict ?? 'inconclusive';
  let reason = given?.reason ?? UNREVIEWED_PASS;
  // A pass the controlled replay could not reproduce is not confirmed by the reviewer's word.
  if (
    verdict === 'confirmed' &&
    testCase.result === 'passed' &&
    reverifyReproduced(testCase.id, reverify) === false
  ) {
    verdict = 'inconclusive';
    reason = `${NOT_REPRODUCED} ${reason}`.slice(0, 600);
  }
  // #390 (K-295): nor is a failure the replay could not reproduce (it may be flaky).
  if (
    verdict === 'confirmed' &&
    testCase.result === 'failed' &&
    reverifyReproduced(testCase.id, reverify) === false
  ) {
    verdict = 'inconclusive';
    reason = `${FAILURE_NOT_REPRODUCED} ${reason}`.slice(0, 600);
  }
  return CaseReview.parse({
    caseId: testCase.id,
    engineResult: testCase.result,
    verdict,
    reason,
    evidenceCount,
    reviewedResult: deriveReviewedResult(testCase.result, verdict, evidenceCount),
    // Only a failure can be withdrawn (K-057); the reviewer only suggests.
    suggestRetract: testCase.result === 'failed' && (given?.suggestRetract ?? false),
  });
}

/**
 * The cases of the report: every case the reviewer judged, plus every finished pass it did not
 * (shown `inconclusive`: a pass nobody reviewed is not a reviewed pass). Unreviewed non-passes
 * are left out: their shown result is the engine's anyway.
 */
export function caseReviewsOf(
  submission: ReviewSubmission,
  data: ReviewedRun,
  reverify: readonly ReviewReverify[],
): CaseReview[] {
  const given = new Map(submission.cases.map((item) => [item.caseId, item]));
  return data.cases
    .filter(
      (testCase) =>
        given.has(testCase.id) || (testCase.state === 'finished' && testCase.result === 'passed'),
    )
    .map((testCase) =>
      caseReviewOf(
        testCase,
        given.get(testCase.id) ?? null,
        evidenceCountOf(testCase.id, data.evidence),
        reverify,
      ),
    );
}

export function checksOf(
  checked: readonly ReviewCheck[],
  findings: readonly Pick<ReviewFinding, 'check'>[],
): ReviewReport['checks'] {
  return ReviewCheck.options.map((check) => {
    const findingCount = findings.filter((finding) => finding.check === check).length;
    return {
      check,
      status: checked.includes(check) || findingCount > 0 ? 'checked' : 'not_checked',
      findingCount,
    };
  });
}

export function coverageOf(submission: ReviewSubmission, data: ReviewedRun): ReviewCoverage {
  const listed = submission.criteria.map((criterion) => ({
    ...criterion,
    // Covered or partial only with at least one case behind it.
    status: criterion.caseIds.length === 0 ? ('uncovered' as const) : criterion.status,
  }));
  // #428 (K-293): where the run has a plan, its testable requirements are the criteria: one the
  // reviewer left out is shown `uncovered` (a skipped criterion is visible, not silently absent).
  const named = new Set(listed.map((criterion) => criterion.requirementId));
  const skipped = (data.plan?.requirements ?? [])
    .filter((requirement) => requirement.testable && !named.has(requirement.id))
    .map((requirement) => ({
      requirementId: requirement.id,
      status: 'uncovered' as const,
      caseIds: [] as string[],
    }));
  const criteria = [...listed, ...skipped].slice(0, 200);
  const count = (status: string) => criteria.filter((item) => item.status === status).length;
  const finished = data.cases.filter((item) => item.state === 'finished');
  const regression = (data.plan?.scenarios ?? []).filter((item) => item.type === 'regression');
  const covered = regression.filter((scenario) =>
    finished.some((item) => item.scenarioId === scenario.id),
  ).length;
  const pairs = data.cases.filter(
    (item) => item.kind === 'ui_api' || item.technique === 'consistency',
  );
  const consistent = pairs.filter((item) => item.result === 'passed').length;
  const inconsistent = pairs.filter((item) => item.result === 'failed').length;
  return {
    criteria,
    criteriaCounts: {
      total: criteria.length,
      covered: count('covered'),
      partial: count('partial'),
      uncovered: count('uncovered'),
    },
    regression: { candidates: regression.length, covered },
    uiApi: {
      pairs: pairs.length,
      consistent,
      inconsistent,
      unchecked: pairs.length - consistent - inconsistent,
    },
  };
}

/**
 * A finding that asked for re-verification, after the results: the replay reproducing the
 * recorded result of every re-verified case refutes the doubt; a replay that did not reproduce
 * it confirms the doubt; a replay that could not run leaves the finding open.
 */
export function findingStatusAfterReverify(
  finding: Pick<ReviewFinding, 'caseIds'>,
  results: ReviewReverify['results'],
): ReviewFinding['status'] {
  const mine = results.filter((result) => finding.caseIds.includes(result.caseId));
  if (mine.length === 0 || mine.some((result) => result.reproducibility === 'not_verified'))
    return 'open';
  return mine.every((result) => result.reproducibility === 'consistent')
    ? 'refuted_by_reverify'
    : 'confirmed_by_reverify';
}

/** A finding's status from the latest re-verification that named it (`open` when none did). */
export function findingStatusOf(
  finding: Pick<ReviewFinding, 'id' | 'caseIds'>,
  reverify: readonly ReviewReverify[],
): ReviewFinding['status'] {
  for (let i = reverify.length - 1; i >= 0; i -= 1) {
    const request = reverify[i]!;
    if (request.status === 'refused' || !request.findingIds.includes(finding.id)) continue;
    // #428: an interrupted replay says nothing (as `not_verified`).
    if (request.status === 'interrupted') return 'open';
    if (request.status !== 'done') return 'reverify_requested';
    return findingStatusAfterReverify(finding, request.results);
  }
  return 'open';
}

/**
 * The submitted report. A finding a re-verification named takes its status from the results;
 * the rest are `open`. The verdict is derived (`deriveReviewVerdict`); the model cannot write it.
 */
export function submittedReport(
  current: ReviewReport,
  submission: ReviewSubmission,
  data: ReviewedRun,
  now: string,
): ReviewReport {
  const problems = submissionProblems(submission, data);
  if (problems.length > 0) throw new ReviewRuleError(problems);
  const findings: ReviewFinding[] = submission.findings.map((finding) => ({
    ...finding,
    status: findingStatusOf(finding, current.reverify),
  }));
  const cases = caseReviewsOf(submission, data, current.reverify);
  const checks = checksOf(submission.checked, findings);
  return {
    ...current,
    status: 'submitted',
    // #428 (K-293): a run with no test case has nothing that could be accepted.
    verdict:
      data.cases.length === 0 ? 'inconclusive' : deriveReviewVerdict({ findings, cases, checks }),
    checks,
    findings,
    cases,
    coverage: coverageOf(submission, data),
    summary: submission.summary,
    submittedAt: now,
  };
}

/** `review.updated` counts. */
export function reviewCounts(report: ReviewReport) {
  return {
    findings: report.findings.length,
    confirmed: report.cases.filter((item) => item.verdict === 'confirmed').length,
    disputed: report.cases.filter((item) => item.verdict === 'disputed').length,
    inconclusive: report.cases.filter((item) => item.verdict === 'inconclusive').length,
    reverifyRequested: report.reverify.filter((item) => item.status !== 'refused').length,
  };
}
