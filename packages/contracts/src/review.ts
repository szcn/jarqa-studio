/**
 * FAZ 8 §12 bağımsız QA incelemesi (K-248). Paket F uygular; göç 0018.
 *
 * İnceleyici (`qa-reviewer`) testi yürüten ajanın sonuçlarını koşu verisinden (`run.read`, salt
 * okunur) inceler ve raporunu `review.submit` ile verir. Değişmezler (sunucu uygular):
 *  - Motorun test sonucu (`TestCase.result`, K-052) incelemeyle DEĞİŞMEZ; inceleme kararı ayrıdır.
 *  - Görünen "incelenmiş sonuç" `deriveReviewedResult` ile türetilir: `failed` asla `passed`
 *    olmaz; kanıtsız `passed` yoktur; itiraz edilen ya da belirsiz `passed` `inconclusive` görünür.
 *  - Başarısızlığın geri çekilmesi yalnız K-057 yolundandır (kullanıcı ya da koşu sahibi ajan);
 *    inceleyici yalnız önerir.
 *  - Yeniden doğrulama (`review.reverify`) motorun modelsiz `test.verify` yolunu kullanır; koşu
 *    başına en çok `REVIEW_MAX_ROUNDS` tur ve tur başına `REVIEW_MAX_REVERIFY_CASES` test. Sonsuz
 *    inceleme / yürütme döngüsü kurulamaz.
 */
import { z } from 'zod';
import { GraphTaskId, Id, Timestamp } from './common.ts';
import { DefinitionName } from './definition.ts';
import { Reproducibility, TestResult } from './execution.ts';
import { KnowledgeRefLabel } from './knowledge-refs.ts';

export const REVIEW_MAX_ROUNDS = 2;
export const REVIEW_MAX_REVERIFY_CASES = 5;

/** §12 denetim listesi. */
export const ReviewCheck = z.enum([
  'acceptance_coverage',
  'missing_scenarios',
  'requirement_consistency',
  'assertion_validity',
  'evidence_completeness',
  'false_positive',
  'unverified_assumption',
  'ui_api_consistency',
  'regression_coverage',
]);
export type ReviewCheck = z.infer<typeof ReviewCheck>;

export const ReviewSeverity = z.enum(['critical', 'high', 'medium', 'low', 'info']);
export type ReviewSeverity = z.infer<typeof ReviewSeverity>;

export const ReviewFindingId = z.string().regex(/^F[1-9]\d{0,2}$/);
export type ReviewFindingId = z.infer<typeof ReviewFindingId>;

export const ReviewFinding = z.object({
  id: ReviewFindingId,
  check: ReviewCheck,
  severity: ReviewSeverity,
  title: z.string().min(1).max(200),
  detail: z.string().max(2000),
  /** Bulgunun dayandığı koşu kayıtları (kimlik; içerik yok). Sunucu koşuya ait olduklarını denetler. */
  caseIds: z.array(Id).max(50),
  assertionIds: z.array(Id).max(50),
  evidenceIds: z.array(Id).max(50),
  requirementIds: z.array(z.string().max(40)).max(50),
  knowledgeRefs: z.array(KnowledgeRefLabel).max(20),
  recommendation: z.string().max(600).nullable(),
  status: z.enum([
    'open',
    'reverify_requested',
    'confirmed_by_reverify',
    'refuted_by_reverify',
    'dismissed',
  ]),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/** İnceleyicinin test başına kararı. */
export const CaseReviewVerdict = z.enum(['confirmed', 'disputed', 'inconclusive']);
export type CaseReviewVerdict = z.infer<typeof CaseReviewVerdict>;

/**
 * İncelemeden sonra GÖSTERİLEN sonuç. Motorun sonucu değişmez; bu yalnız inceleme görünümüdür.
 *  - `failed` her zaman `failed` kalır (model yorumuyla başarılıya çevrilmez);
 *  - `passed` yalnız inceleyici `confirmed` dedi ve kanıt varsa `passed` kalır, yoksa `inconclusive`;
 *  - öteki sonuçlar olduğu gibi kalır.
 */
export function deriveReviewedResult(
  engineResult: TestResult | null,
  verdict: CaseReviewVerdict,
  evidenceCount: number,
): TestResult | null {
  if (engineResult !== 'passed') return engineResult;
  if (evidenceCount <= 0) return 'inconclusive';
  return verdict === 'confirmed' ? 'passed' : 'inconclusive';
}

export const CaseReview = z.object({
  caseId: Id,
  /** Motorun sonucu (salt okunur kopya). */
  engineResult: TestResult.nullable(),
  verdict: CaseReviewVerdict,
  reason: z.string().max(600),
  evidenceCount: z.number().int().nonnegative(),
  /** `deriveReviewedResult` ile sunucu yazar. */
  reviewedResult: TestResult.nullable(),
  /** İnceleyici geri çekmeyi önerir (K-057); uygulamaz. */
  suggestRetract: z.boolean(),
});
export type CaseReview = z.infer<typeof CaseReview>;

/** Kapsam: kabul kriteri, regresyon ve UI/API tutarlılığı. Sayılar sunucu tarafından türetilir. */
export const ReviewCoverage = z.object({
  criteria: z
    .array(
      z.object({
        requirementId: z.string().max(40),
        status: z.enum(['covered', 'partial', 'uncovered']),
        caseIds: z.array(Id).max(50),
      }),
    )
    .max(200),
  criteriaCounts: z.object({
    total: z.number().int().nonnegative(),
    covered: z.number().int().nonnegative(),
    partial: z.number().int().nonnegative(),
    uncovered: z.number().int().nonnegative(),
  }),
  regression: z.object({
    /** Geçmiş hatalardan (bilgi rolü `historical_defect`) çıkan regresyon adayları. */
    candidates: z.number().int().nonnegative(),
    covered: z.number().int().nonnegative(),
  }),
  uiApi: z.object({
    pairs: z.number().int().nonnegative(),
    consistent: z.number().int().nonnegative(),
    inconsistent: z.number().int().nonnegative(),
    unchecked: z.number().int().nonnegative(),
  }),
});
export type ReviewCoverage = z.infer<typeof ReviewCoverage>;

/** Kontrollü yeniden doğrulama isteği ve sonucu. */
export const ReviewReverify = z.object({
  id: Id,
  round: z.number().int().min(1).max(REVIEW_MAX_ROUNDS),
  caseIds: z.array(Id).min(1).max(REVIEW_MAX_REVERIFY_CASES),
  findingIds: z.array(ReviewFindingId).max(50),
  reason: z.string().max(600),
  /**
   * `interrupted` (#428, eklemeli): sunucu yeniden doğrulama sürerken yeniden başladı; sonuç
   * yok, bulgu `open` kalır. Tur sayılır (yürütülmüş olabilir).
   */
  status: z.enum(['requested', 'running', 'done', 'refused', 'interrupted']),
  /** `refused` nedeni. */
  refusedCode: z
    .enum(['round_limit', 'case_limit', 'side_effects', 'run_live', 'case_not_finished'])
    .nullable(),
  results: z
    .array(z.object({ caseId: Id, reproducibility: Reproducibility, attempts: z.number().int() }))
    .max(REVIEW_MAX_REVERIFY_CASES),
  requestedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  /**
   * #390 (K-295, eklemeli): isteği kim açtı. `server`: inceleyici raporu gönderirken sunucu
   * kuralının açtığı yeniden doğrulama (itiraz edilen geçti, UI/API tutarsızlığı, doğrulanan
   * başarısızlık). Yoksa inceleyici (`review.reverify`).
   */
  requestedBy: z.enum(['reviewer', 'server']).optional(),
});
export type ReviewReverify = z.infer<typeof ReviewReverify>;

/** İncelemenin genel kararı (sunucu `deriveReviewVerdict` ile türetir). */
export const ReviewVerdict = z.enum([
  'accepted',
  'accepted_with_findings',
  'rejected',
  'inconclusive',
]);
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

/**
 * Genel karar: denetlenmemiş zorunlu denetim ya da belirsiz test varsa `inconclusive`; açık
 * `critical`/`high` bulgu ya da itiraz edilen test varsa `rejected`; başka açık bulgu varsa
 * `accepted_with_findings`; yoksa `accepted`. Model genel kararı yazamaz.
 */
export function deriveReviewVerdict(input: {
  findings: ReadonlyArray<Pick<ReviewFinding, 'severity' | 'status'>>;
  cases: ReadonlyArray<Pick<CaseReview, 'verdict'>>;
  checks: ReadonlyArray<{ status: 'checked' | 'not_checked' }>;
}): ReviewVerdict {
  const open = input.findings.filter(
    (finding) => finding.status !== 'dismissed' && finding.status !== 'refuted_by_reverify',
  );
  if (
    open.some((finding) => finding.severity === 'critical' || finding.severity === 'high') ||
    input.cases.some((item) => item.verdict === 'disputed')
  )
    return 'rejected';
  if (
    input.checks.some((check) => check.status === 'not_checked') ||
    input.cases.some((item) => item.verdict === 'inconclusive')
  )
    return 'inconclusive';
  return open.some((finding) => finding.severity !== 'info')
    ? 'accepted_with_findings'
    : 'accepted';
}

export const ReviewStatus = z.enum(['running', 'submitted', 'failed', 'cancelled']);
export type ReviewStatus = z.infer<typeof ReviewStatus>;

export const ReviewReport = z.object({
  id: Id,
  testRunId: Id,
  conversationId: Id.nullable(),
  graphId: Id.nullable(),
  graphTaskId: GraphTaskId.nullable(),
  reviewerAgentId: DefinitionName,
  reviewerAgentRunId: Id.nullable(),
  /** İnceleme turu (1 tabanlı); yeniden doğrulamadan sonraki tur 2'dir. */
  round: z.number().int().min(1).max(REVIEW_MAX_ROUNDS),
  status: ReviewStatus,
  verdict: ReviewVerdict.nullable(),
  checks: z
    .array(
      z.object({
        check: ReviewCheck,
        status: z.enum(['checked', 'not_checked']),
        findingCount: z.number().int().nonnegative(),
      }),
    )
    .max(ReviewCheck.options.length),
  findings: z.array(ReviewFinding).max(200),
  cases: z.array(CaseReview).max(500),
  coverage: ReviewCoverage.nullable(),
  reverify: z.array(ReviewReverify).max(REVIEW_MAX_ROUNDS),
  summary: z.string().max(4000).nullable(),
  createdAt: Timestamp,
  submittedAt: Timestamp.nullable(),
});
export type ReviewReport = z.infer<typeof ReviewReport>;

/* --------------------------------------------------------- araçlar */

/**
 * `run.read` girdisi: koşunun salt okunur özeti (doğrulama ve kanıt ÜST verisi; içerik yok).
 * FAZ 8 F (K-257): `steps` eklendi (adım başlığı, araç, durum, kanıt kimlikleri; eylem girdisi yok).
 */
export const RunReadRequest = z.strictObject({
  runId: Id,
  caseId: Id.optional(),
  include: z
    .array(z.enum(['summary', 'cases', 'assertions', 'evidence', 'plan', 'knowledge', 'steps']))
    .min(1)
    .max(7)
    .default(['summary', 'cases']),
});
export type RunReadRequest = z.infer<typeof RunReadRequest>;

/** `review.submit` girdisi. Sunucu kimliklerin koşuya ait olduğunu denetler, kapsamı ve kararı türetir. */
export const ReviewSubmission = z.strictObject({
  testRunId: Id,
  checked: z.array(ReviewCheck).max(ReviewCheck.options.length),
  findings: z
    .array(
      z.strictObject({
        ...ReviewFinding.omit({ status: true }).shape,
        caseIds: z.array(Id).max(50).default([]),
        assertionIds: z.array(Id).max(50).default([]),
        evidenceIds: z.array(Id).max(50).default([]),
        requirementIds: z.array(z.string().max(40)).max(50).default([]),
        knowledgeRefs: z.array(KnowledgeRefLabel).max(20).default([]),
        recommendation: z.string().max(600).nullable().default(null),
      }),
    )
    .max(200),
  cases: z
    .array(
      z.strictObject({
        caseId: Id,
        verdict: CaseReviewVerdict,
        reason: z.string().max(600),
        suggestRetract: z.boolean().default(false),
      }),
    )
    .max(500),
  /** Kriter → test eşlemesi; sayıları sunucu türetir. */
  criteria: ReviewCoverage.shape.criteria.default([]),
  summary: z.string().max(4000),
});
export type ReviewSubmission = z.infer<typeof ReviewSubmission>;

/** `review.reverify` girdisi. Sınır aşılırsa istek `refused` kaydedilir; döngü kurulmaz. */
export const ReviewReverifyInput = z.strictObject({
  testRunId: Id,
  caseIds: z.array(Id).min(1).max(REVIEW_MAX_REVERIFY_CASES),
  findingIds: z.array(ReviewFindingId).max(50).default([]),
  reason: z.string().min(1).max(600),
});
export type ReviewReverifyInput = z.infer<typeof ReviewReverifyInput>;

/**
 * Uçlar (paket F):
 * - `POST /api/test-runs/:id/reviews` (`StartReviewRequest`) → 202 `ReviewReport` (`running`).
 *   Koşu bitmemişse 409; tur sınırı dolmuşsa 409 `review_round_limit`.
 * - `GET /api/test-runs/:id/reviews` → `ReviewListResponse` (yeniden eskiye).
 * - `GET /api/reviews/:id` → `ReviewReport`.
 */
export const StartReviewRequest = z.strictObject({
  agentId: DefinitionName.optional(),
  clientRequestId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .optional(),
});
export type StartReviewRequest = z.infer<typeof StartReviewRequest>;

export const ReviewListResponse = z.object({ items: z.array(ReviewReport) });
export type ReviewListResponse = z.infer<typeof ReviewListResponse>;
