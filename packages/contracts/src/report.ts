/**
 * FAZ 6: koşum geçmişi, rapor, dışa aktarım, anlatım ve karşılaştırma. Kurallar: `docs/REPORTS.md`.
 *
 * Değişmez kurallar:
 *  - Rapor her okumada kayıtlı doğrulamalardan TÜRETİLİR; hiçbir şey yazmaz. Sayılar ve karar
 *    modelden gelmez. Model yalnız ayrı saklanan, kanıta başvuran anlatımı üretir.
 *  - Koşunun teknik bitiş durumu (`technical`) ile test kararı (`verdict`) ayrıdır.
 *  - Koşu başında alınan anlık görüntü (`RunSnapshot`) sonradan değişmez: skill ya da ajan
 *    tanımı düzenlense de silinse de eski rapor özgün sürümü gösterir.
 */
import { z } from 'zod';

import { Id, Json, Timestamp } from './common.ts';
import { DefinitionName } from './definition.ts';
import {
  AgentRunVerdict,
  AssertionStatus,
  BrowserConfig,
  DefectReport,
  EvidenceType,
  FailureVerification,
  RecordedAction,
  RunCounts,
  RunEnvironment,
  RunLimits,
  RunState,
  RunStep,
  TestCase,
  TestResult,
  TestRun,
  VerdictSource,
} from './execution.ts';
import { TestPlan } from './orchestration.ts';

const Count = z.number().int().nonnegative();
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/* ------------------------------------------------------------ anlık görüntü */

/**
 * Koşuda kullanılan bir ajan ya da skill tanımı, koşu anındaki hâliyle.
 *
 * `source`:
 *  - `recorded`: içerik koşu anında saklandı (özet + tam metin); sonradan değişmez.
 *  - `current`: kayıt anında içerik saklanmamıştı (FAZ 6 öncesi koşu); gösterilen bilgi GÜNCEL
 *    tanımdan gelir ve öyle etiketlenir ("güncel tanımdan, kayıt anında saklanmamıştı").
 *  - `unavailable`: içerik saklanmamıştı ve tanım artık yok.
 */
export const SnapshotDefinition = z.object({
  kind: z.enum(['agent', 'skill']),
  name: DefinitionName,
  /** Ajanın görünen adı; skill'de null. */
  title: z.string().max(200).nullable(),
  version: z.string().nullable(),
  /** Koşu anındaki revizyon; bilinmiyorsa (eski koşunun ajan kaydı) null. */
  revision: z.number().int().nullable(),
  /** Skill'i taşıyan ajan. Koşuya özel skill'de ve ajan kayıtlarında null. */
  agentId: DefinitionName.nullable(),
  /** Tanım dosyasının (SKILL.md / AGENT.md) koşu anındaki içerik özeti. */
  sha256: Sha256.nullable(),
  sizeBytes: Count.nullable(),
  source: z.enum(['recorded', 'current', 'unavailable']),
  /** Kullanıcıya gösterilecek açıklama (`current` ve `unavailable` için dolu). */
  note: z.string().nullable(),
  capturedAt: Timestamp.nullable(),
  /**
   * Güncel tanımla karşılaştırma (rapor okunduğu andaki durum; kaydı değiştirmez).
   * `same`: güncel içerik kayıttakiyle aynı. `changed`: tanım sonradan değişti.
   * `deleted`: tanım artık yok. `unknown`: kayıtta özet yok, karşılaştırılamaz.
   */
  drift: z.enum(['same', 'changed', 'deleted', 'unknown']),
  currentRevision: z.number().int().nullable(),
  currentVersion: z.string().nullable(),
});
export type SnapshotDefinition = z.infer<typeof SnapshotDefinition>;

/**
 * `GET /api/test-runs/:id/snapshot/definitions/:kind/:name` → tanımın koşu anındaki tam metni.
 * `markdown` null: içerik yok (`source: 'unavailable'`). 404: koşuda böyle bir tanım yok.
 */
export const SnapshotDefinitionContent = z.object({
  definition: SnapshotDefinition,
  markdown: z.string().nullable(),
});
export type SnapshotDefinitionContent = z.infer<typeof SnapshotDefinitionContent>;

export const SNAPSHOT_ABSENT_NOTE = 'anlık görüntü yok (FAZ 6 öncesi koşu)';
export const SNAPSHOT_CURRENT_NOTE = 'güncel tanımdan, kayıt anında saklanmamıştı';
/** FAZ 6 (ek): koşu FAZ 6 sonrası ama başlangıç kaydı yazılamadı. */
export const SNAPSHOT_CAPTURE_FAILED_NOTE =
  'anlık görüntü kaydedilemedi (koşu başlarken yazım başarısız oldu); ajan ve skill adları koşu kaydından';

/** `GET /api/test-runs/:id/snapshot` → koşunun değişmez başlangıç kaydı. */
export const RunSnapshot = z.object({
  runId: Id,
  /** `absent`: FAZ 6 öncesi koşu; alanlar koşu kaydından ve güncel tanımlardan doldurulur. */
  status: z.enum(['recorded', 'absent']),
  /** `absent` iken `SNAPSHOT_ABSENT_NOTE` ya da `SNAPSHOT_CAPTURE_FAILED_NOTE`. */
  note: z.string().nullable(),
  /**
   * FAZ 6 (ek): `absent` neden. `before_faz6`: koşu anlık görüntüden önce kaydedildi.
   * `capture_failed`: FAZ 6 sonrası koşu, başlangıç kaydı yazılamadı. `recorded` iken null.
   */
  absentReason: z.enum(['before_faz6', 'capture_failed']).nullable().optional(),
  capturedAt: Timestamp.nullable(),
  /** Koşuyu başlatan görev metni (maskeli). */
  task: z.string(),
  title: z.string(),
  /** Ortamın koşu ANINDAKİ adı, adresi, türü ve yazma izni. */
  environment: RunEnvironment,
  browser: BrowserConfig,
  limits: RunLimits,
  /** Koşuyu süren modelin sağlayıcısı ve kimliği; modelsiz yeniden koşuda ikisi de null. */
  provider: z.object({ kind: z.string().nullable(), model: z.string().nullable() }),
  agents: z.array(SnapshotDefinition),
  skills: z.array(SnapshotDefinition),
  /** Koşunun konuşmasında gönderilmiş test planı (`plan.submit`); yoksa null. */
  plan: z
    .object({
      draftId: Id,
      /** Planın saklandığı andaki taslak sürümü. */
      iteration: z.number().int().positive(),
      /** `at_start`: koşu açılırken vardı. `at_finish`: koşu sürerken gönderildi. */
      capturedAt: Timestamp,
      phase: z.enum(['at_start', 'at_finish']),
      plan: TestPlan,
    })
    .nullable(),
  /** Planın kapsamı; plan yoksa null. */
  scope: z.object({ inScope: z.array(z.string()), outOfScope: z.array(z.string()) }).nullable(),
  /** Yeniden koşuda: tanım kayıtlarının alındığı kaynak koşu. */
  inheritedFrom: Id.nullable(),
});
export type RunSnapshot = z.infer<typeof RunSnapshot>;

/* ------------------------------------------------------------ karar, ölçüt */

/**
 * Raporun genel kararı. Kural sırası (`docs/REPORTS.md`, "Karar kuralları"):
 *  1. Koşu bitmediyse `in_progress`.
 *  2. Herhangi bir test `failed` ise `failed` (ölçülmüş başarısızlık her şeyin önündedir).
 *  3. Koşu durdurulduysa (`cancelled`) `cancelled`.
 *  4. Koşu teknik nedenle bittiyse (`failed`, `error`) `technical_error`.
 *  5. Hiç test yoksa `no_tests`.
 *  6. Herhangi bir test `error` ise `technical_error`.
 *  7. Bütün testler `passed` ise ve her biri zorunlu kontrol + kanıt koşulunu sağlıyorsa `passed`;
 *     sağlamayan varsa `inconclusive`.
 *  8. Testlerin yarısından fazlası `blocked` ise `blocked`.
 *  9. Aksi `inconclusive`.
 */
export const ReportVerdict = z.enum([
  'in_progress',
  'passed',
  'failed',
  'blocked',
  'inconclusive',
  'technical_error',
  'cancelled',
  'no_tests',
]);
export type ReportVerdict = z.infer<typeof ReportVerdict>;

export const ReportReasonCode = z.enum([
  'run_in_progress',
  'failed_tests',
  'run_cancelled',
  'run_technical_end',
  'no_tests',
  'technical_error_tests',
  'all_passed',
  'missing_required_check',
  'insufficient_evidence',
  // K-388: ajanın "geçti" dediği koşuda eksik doğrulama sonucu düşürmez, uyarı olur.
  'agent_pass_unmeasured',
  'blocked_majority',
  'not_all_passed',
  // K-390 (madde 12): ajanın `partial` dediği, başarısızı olmayan koşu ("Kısmen geçti"); gerçek sayılarla.
  'agent_partial_pass',
  'open_tests',
]);
export type ReportReasonCode = z.infer<typeof ReportReasonCode>;

/**
 * Bir ölçüt: ne sayıldığı (`explanation`), pay ve payda. `denominator` null ise oran yoktur
 * (yalnız sayım). Yüzde istemci tarafında `numerator / denominator` ile hesaplanır; payda 0
 * ise yüzde gösterilmez.
 */
export const ReportMetric = z.object({
  id: z.string().max(60),
  label: z.string(),
  numerator: Count,
  denominator: Count.nullable(),
  unit: z.enum(['test', 'assertion', 'evidence', 'requirement', 'attempt', 'step']),
  /** Tek satır Türkçe açıklama: payda ve payda ne sayılıyor. */
  explanation: z.string(),
});
export type ReportMetric = z.infer<typeof ReportMetric>;

/* ----------------------------------------------------------------- kayıtlar */

export const EvidenceExportMode = z.enum([
  /** HTML'e veri adresi olarak gömülür (yalnız hassas olmayan, sınır altındaki ekran görüntüsü). */
  'embedded',
  /** Yalnız üst verisi (ad, tür, boyut, özet) listelenir. */
  'referenced',
  /** "hassas kanıt dışa aktarılmadı" */
  'omitted_sensitive',
  /** "büyük kanıt dışa aktarılmadı" */
  'omitted_large',
  /** Dosya artık yok (saklama süresi doldu). */
  'omitted_missing',
]);
export type EvidenceExportMode = z.infer<typeof EvidenceExportMode>;

export const ReportEvidence = z.object({
  id: Id,
  type: EvidenceType,
  title: z.string(),
  mediaType: z.string(),
  sizeBytes: Count,
  sha256: Sha256,
  caseId: Id.nullable(),
  stepId: Id.nullable(),
  missing: z.boolean(),
  sensitive: z.boolean(),
  /** HTML dışa aktarımında bu kanıta ne olur. */
  export: EvidenceExportMode,
  createdAt: Timestamp,
});
export type ReportEvidence = z.infer<typeof ReportEvidence>;

export const ReportAssertion = z.object({
  id: Id,
  caseId: Id,
  stepId: Id,
  type: z.string(),
  description: z.string(),
  expected: Json,
  actual: Json,
  status: AssertionStatus,
  source: z.enum(['deterministic', 'ai_judgement']),
  failureReason: z.string().nullable(),
  evidenceIds: z.array(Id),
  /** `evidenceIds` içinden kaydı bulunmayan ya da dosyası artık olmayanlar. */
  missingEvidenceIds: z.array(Id),
  createdAt: Timestamp,
});
export type ReportAssertion = z.infer<typeof ReportAssertion>;

export const ReportStep = z.object({
  id: Id,
  caseId: Id.nullable(),
  index: Count,
  kind: RunStep.shape.kind,
  tool: z.string(),
  title: z.string(),
  agentId: DefinitionName.nullable(),
  status: RunStep.shape.status,
  /** Teknik hata; ürün hatası değildir. */
  error: z.string().nullable(),
  brittle: z.boolean(),
  /** Yeniden yürütülebilir kayıt (maskeli). */
  action: RecordedAction.nullable(),
  startedAt: Timestamp,
  durationMs: Count.nullable(),
  evidenceIds: z.array(Id),
});
export type ReportStep = z.infer<typeof ReportStep>;

/** Bir testin sonucunun değiştiği an. İlk kayıt testin kapanışıdır (`fromResult: null`). */
export const CaseResultChange = z.object({
  id: z.string(),
  caseId: Id,
  at: Timestamp,
  /**
   * `closed`: test kapandı, ilk sonuç. `verified`: `test.verify` yinelemeleri. `retracted`:
   * test geri çekildi. `defect_reported`: hata kaydı yazıldı. `updated`: başka bir düzeltme.
   */
  cause: z.enum(['closed', 'verified', 'retracted', 'defect_reported', 'updated']),
  fromResult: TestResult.nullable(),
  toResult: TestResult.nullable(),
  fromReason: z.string().nullable(),
  toReason: z.string().nullable(),
  fromClassification: FailureVerification.shape.classification.nullable(),
  toClassification: FailureVerification.shape.classification.nullable(),
  /** Bu değişiklikte silinen hata kaydı (geri çekme); silinmediyse null. */
  removedDefect: DefectReport.nullable(),
});
export type CaseResultChange = z.infer<typeof CaseResultChange>;

/**
 * Testin rapordaki sınıfı. Teknik arıza (`technical`) hiçbir zaman ürün hatası sayılmaz.
 *  - `product_defect`: `failed` ve yinelemelerde tutarlı (`test.verify` → `product_defect`).
 *  - `unverified_failure`: `failed`, yinelenmedi ya da yineleme karar veremedi.
 *  - `flaky`: aralıklı. `test_error`: test geri çekildi (tanım hatalıydı).
 *  - `technical`: sonuç `error` (araç/ortam arızası).
 */
export const ReportCaseCategory = z.enum([
  'passed',
  'product_defect',
  'unverified_failure',
  'flaky',
  'test_error',
  'technical',
  'blocked',
  'skipped',
  'inconclusive',
  'cancelled',
  'open',
]);
export type ReportCaseCategory = z.infer<typeof ReportCaseCategory>;

/**
 * Testin bir yürütülüşü. Test sayılmaz: bir testin kaç kez yürütüldüğünü gösterir.
 *  - `first`: testin koşudaki ilk (asıl) yürütülüşü; `result` o andaki sonuçtur.
 *  - `verification`: `test.verify` yinelemesi (modelsiz). `outcome`: `reproduced` (aynı
 *    doğrulama aynı gözlemle yine başarısız), `not_reproduced`, `technical` (yineleme teknik
 *    nedenle tamamlanamadı ya da farklı biçimde başarısız oldu), `unknown` (yineleme kaydı
 *    okunamadı; yalnız toplam sayılar biliniyor).
 *  - `rerun`: bu testin başka bir koşuda (yeniden koşu) yürütülüşü; `runId`/`caseId` o koşuyu
 *    gösterir, `result` oradaki sonuçtur.
 */
export const ReportAttempt = z.object({
  kind: z.enum(['first', 'verification', 'rerun']),
  /** Tür içinde 1'den başlayan sıra. */
  ordinal: z.number().int().positive(),
  at: Timestamp.nullable(),
  result: TestResult.nullable(),
  outcome: z.enum(['reproduced', 'not_reproduced', 'technical', 'unknown']).nullable(),
  /** Gözlenen (maskeli): başarısız doğrulamanın gerçek değeri ya da yineleme kaydının satırı. */
  actual: z.string().nullable(),
  assertionIds: z.array(Id),
  evidenceIds: z.array(Id),
  /** `rerun` için hedef koşu ve test. */
  runId: Id.nullable(),
  caseId: Id.nullable(),
});
export type ReportAttempt = z.infer<typeof ReportAttempt>;

export const ReportCase = z.object({
  id: Id,
  index: Count,
  title: z.string(),
  kind: TestCase.shape.kind,
  technique: TestCase.shape.technique,
  /** K-364 (eklemeli): testin etiketleri. */
  tags: TestCase.shape.tags,
  /**
   * K-385 (eklemeli): testin rapor alanları (`TestCase`). Raporda üçünün yedeği vardır; o da
   * yoksa alan yoktur. `summary`: geçmeyen testte gerekçenin ilk cümlesi. `actual`: kalan testte
   * hata kaydındaki ya da doğrulamadaki gerçek değer. `steps`: kalan testte yeniden üretim
   * adımları (`ReportFailure.reproduction`; ajanın cümlelerinden uzun olabilir).
   */
  platform: TestCase.shape.platform,
  testType: TestCase.shape.testType,
  summary: z.string().optional(),
  actual: z.string().optional(),
  steps: z.array(z.string()).optional(),
  productQuestion: z.string().optional(),
  /** Beklenen sonucun dayanağı (serbest metin). */
  requirement: z.string().nullable(),
  expected: z.string(),
  agentId: DefinitionName.nullable(),
  state: TestCase.shape.state,
  result: TestResult.nullable(),
  resultReason: z.string().nullable(),
  category: ReportCaseCategory,
  /** Plan senaryosu ve gereksinim bağlantıları (`run.case` `begin` girdisi). */
  scenarioId: z.string().nullable(),
  requirementIds: z.array(z.string()),
  /** Yeniden koşuda: kaynak koşudaki test. */
  sourceCaseId: Id.nullable(),
  hasSideEffects: z.boolean(),
  /** Test geri çekildi; başarısız doğrulamalar ve kanıt kayıtta durur. */
  retracted: z.boolean(),
  checks: z.object({
    /** Deterministik doğrulama sayıları. */
    deterministic: Count,
    passed: Count,
    failed: Count,
    error: Count,
    /** Model değerlendirmesi; sonuca tek başına etki etmez. */
    aiJudgements: Count,
    /** En az bir deterministik doğrulama var (zorunlu kontrol). */
    hasRequiredCheck: z.boolean(),
    /** Geçen her deterministik doğrulamanın kayıtlı kanıtı var. */
    evidenceLinked: z.boolean(),
    /** O kanıtların dosyaları hâlâ duruyor. */
    evidenceAvailable: z.boolean(),
  }),
  /**
   * Yeniden doğrulama (yinelemeler). Test sayılmaz: `attempts` ayrı bir test değildir.
   * İlk başarısızlık `firstFailure`, yinelemenin sonucu burada korunur.
   */
  verification: FailureVerification.nullable(),
  /** Yürütülüşler: önce `first`, sonra `verification` yinelemeleri, sonra `rerun` kayıtları. */
  attempts: z.array(ReportAttempt),
  /** İlk kapanıştaki sonuç `failed` idiyse o an: sonradan değişse de korunur. */
  firstFailure: z
    .object({
      at: Timestamp.nullable(),
      reason: z.string().nullable(),
      assertionIds: z.array(Id),
    })
    .nullable(),
  defect: DefectReport.nullable(),
  /** Sonuç geçmişi, eskiden yeniye. FAZ 6 öncesi kapanmış testte boş. */
  history: z.array(CaseResultChange),
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  durationMs: Count.nullable(),
  stepIds: z.array(Id),
  assertionIds: z.array(Id),
  evidenceIds: z.array(Id),
});
export type ReportCase = z.infer<typeof ReportCase>;

/* ------------------------------------------------------------- izlenebilirlik */

/**
 * Gereksinimin durumu.
 *  - `verified`: bağlı testlerden en az biri `passed`, hiçbiri `failed` değil.
 *  - `failed`: bağlı testlerden en az biri `failed`.
 *  - `executed_unverified`: bağlı test koşuldu ama geçen yok (engelli, belirsiz, teknik hata…).
 *  - `planned_not_run`: planda senaryosu var, koşuda testi yok.
 *  - `not_covered`: hiçbir senaryo ya da test bu gereksinime bağlı değil.
 */
export const RequirementStatus = z.enum([
  'verified',
  'failed',
  'executed_unverified',
  'planned_not_run',
  'not_covered',
]);
export type RequirementStatus = z.infer<typeof RequirementStatus>;

export const ReportTraceability = z.object({
  /**
   * `plan`: gereksinimler ve senaryolar koşunun planından. `jira` (gerçek koşu düzeltmesi,
   * eklemeli): plan yok, koşu bir Jira kaydına bağlı; gereksinimler kaydın koşuya bağlanan
   * kriterleridir (`AC-…`, önerilenler dahil), testler `requirementIds` ile bağlanır ve kapsam
   * hesaplanır. `case_requirements`: plan da Jira bağı da yok; testlerin verdiği gereksinim
   * kimlikleri ve serbest metin dayanakları yalnız listelenir. `none`: hiçbiri yok.
   */
  source: z.enum(['plan', 'jira', 'case_requirements', 'none']),
  note: z.string().nullable(),
  requirements: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      testable: z.boolean(),
      status: RequirementStatus,
      scenarioIds: z.array(z.string()),
      caseIds: z.array(Id),
      /** Zincirin sonu: bağlı testlerin doğrulamaları ve kanıtları. */
      assertionIds: z.array(Id),
      evidenceIds: z.array(Id),
    }),
  ),
  scenarios: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      covers: z.array(z.string()),
      plannedState: z.string(),
      status: z.enum(['executed', 'not_run']),
      caseIds: z.array(Id),
    }),
  ),
  /** Plan varken hiçbir senaryoya ya da gereksinime bağlanmamış testler. */
  unlinkedCaseIds: z.array(Id),
  /** Planda olmayan bir senaryo/gereksinim kimliği veren testler. */
  unknownReferences: z.array(z.object({ caseId: Id, reference: z.string() })),
  /**
   * Kapsam: doğrulanan gereksinim / sınanabilir gereksinim. Gereksinim (kabul kriteri) kaydı
   * yoksa null: yüzde uydurulmaz, `coverageReason` nedenini söyler.
   */
  coverage: z.object({ numerator: Count, denominator: Count }).nullable(),
  coverageReason: z.string().nullable(),
});
export type ReportTraceability = z.infer<typeof ReportTraceability>;

/* ------------------------------------------------------------ türe göre bölüm */

/** Maskeli HTTP alışverişi (kanıt dosyasından okunur; gövdeler kesilir). */
export const ReportExchange = z.object({
  evidenceId: Id,
  caseId: Id.nullable(),
  stepId: Id.nullable(),
  title: z.string(),
  /** Okunamadıysa neden; o zaman öteki alanlar null. */
  unavailable: z.enum(['missing', 'sensitive', 'oversized', 'unreadable']).nullable(),
  method: z.string().nullable(),
  url: z.string().nullable(),
  status: z.number().int().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  requestHeaders: z.record(z.string(), z.string()).nullable(),
  requestBody: z.string().nullable(),
  responseHeaders: z.record(z.string(), z.string()).nullable(),
  responseBody: z.string().nullable(),
  /** Gövde rapor sınırında kesildi (kanıt dosyası tamdır). */
  bodyTruncated: z.boolean(),
  /** Yanıt gelmediyse neden (teknik). */
  failure: z.string().nullable(),
});
export type ReportExchange = z.infer<typeof ReportExchange>;

export const ReportSections = z.object({
  /** UI testleri: adımlar ve ekran görüntüsü kanıtları. UI testi yoksa null. */
  ui: z
    .object({
      caseIds: z.array(Id),
      stepIds: z.array(Id),
      screenshotIds: z.array(Id),
    })
    .nullable(),
  /** API testleri: maskeli alışverişler ve sözleşme (OpenAPI / şema) farkları. */
  api: z
    .object({
      caseIds: z.array(Id),
      exchanges: z.array(ReportExchange),
      contractDifferences: z.array(
        z.object({
          assertionId: Id,
          caseId: Id,
          /** `api.openapi` ya da `api.schema`. */
          type: z.string(),
          description: z.string(),
          status: AssertionStatus,
          /** Sunucunun yazdığı fark açıklaması. */
          difference: z.string().nullable(),
          evidenceIds: z.array(Id),
          /* FAZ 6 (ek): farkın yeri. Hepsi isteğe bağlı; bilinmiyorsa null. */
          /** Doğrulamayı üreten `http.request` adımı. */
          stepId: Id.nullable().optional(),
          method: z.string().nullable().optional(),
          /** İsteğin adresi (maskeli) ve yol kısmı. */
          url: z.string().nullable().optional(),
          path: z.string().nullable().optional(),
          /** Yanıtın durum kodu. */
          responseStatus: z.number().int().nullable().optional(),
          /** Sözleşmedeki işlem, ör. `GET /api/listings`. */
          operation: z.string().nullable().optional(),
          /**
           * Şema hataları: `location` yanıt gövdesindeki JSON işaretçisi (`/items/0/price`; kök
           * `/`), `message` doğrulayıcının iletisi. Durum kodu ya da içerik türü farkında boş.
           */
          errors: z.array(z.object({ location: z.string(), message: z.string() })).optional(),
          expected: Json.optional(),
          actual: Json.optional(),
        }),
      ),
      /** Sözleşme doğrulaması hiç yapılmadıysa false ("sözleşme karşılaştırılmadı"). */
      contractChecked: z.boolean(),
    })
    .nullable(),
  /** Karma testler: `test.compare` tutarlılık sonuçları. */
  mixed: z
    .object({
      caseIds: z.array(Id),
      comparisons: z.array(
        z.object({
          assertionId: Id,
          caseId: Id,
          description: z.string(),
          status: AssertionStatus,
          match: z.string(),
          uiValue: Json,
          apiValue: Json,
          reason: z.string().nullable(),
          evidenceIds: z.array(Id),
        }),
      ),
    })
    .nullable(),
});
export type ReportSections = z.infer<typeof ReportSections>;

/** Hata ayrıntısı: `failed` (geri çekilmişler dahil) ve `error` testler için. */
export const ReportFailure = z.object({
  caseId: Id,
  index: Count,
  title: z.string(),
  category: z.enum(['product_defect', 'unverified_failure', 'flaky', 'test_error', 'technical']),
  /** Yalnız `product_defect` için true. Teknik arıza asla ürün hatası değildir. */
  productDefect: z.boolean(),
  /** Sınıfın Türkçe etiketi. */
  label: z.string(),
  expected: z.string(),
  actual: z.string(),
  /** Yeniden üretim adımları. */
  reproduction: z.array(z.string()),
  /** `defect_report`: ajanın yazdığı hata kaydından. `recorded_steps`: kayıtlı adımlardan. */
  reproductionSource: z.enum(['defect_report', 'recorded_steps']),
  failedAssertionIds: z.array(Id),
  /** Yinelemeler; hiç yinelenmediyse null. */
  attempts: z
    .object({
      count: Count,
      failures: Count,
      reproducibility: FailureVerification.shape.reproducibility,
      note: z.string(),
    })
    .nullable(),
  evidenceIds: z.array(Id),
  retracted: z.boolean(),
  reason: z.string().nullable(),
});
export type ReportFailure = z.infer<typeof ReportFailure>;

export const ReportWarning = z.object({
  code: z.enum([
    /** Koşuda hiç test yok. */
    'no_tests',
    /** Kapanmamış (sonucu olmayan) test var. */
    'unfinished_tests',
    'snapshot_absent',
    'definition_not_recorded',
    /** Kayıt anında saklanmamış ve artık var olmayan tanım. */
    'definition_unavailable',
    'definition_changed',
    'plan_absent',
    'evidence_missing',
    'evidence_sensitive',
    'evidence_oversized',
    'missing_required_check',
    'insufficient_evidence',
    'unlinked_cases',
    'unknown_plan_reference',
    'run_not_final',
  ]),
  message: z.string(),
  caseId: Id.nullable(),
  evidenceId: Id.nullable(),
});
export type ReportWarning = z.infer<typeof ReportWarning>;

/* -------------------------------------------------------------------- rapor */

/**
 * K-396: tek bir ortam nedeni birden çok senaryonun koşulmasını engellediyse rapor bunu en üstte
 * BİR KEZ söyler. Sunucu türetir (`apps/server/src/reports/environment-issue.ts`); arayüz ve
 * indirilen HTML yalnız gösterir. Sayıları ve kararı değiştirmez; `caseIds` raporda durur,
 * yalnız kapalı başlar.
 */
export const ReportEnvironmentIssue = z.object({
  /**
   * `browser_unavailable`: test tarayıcısı başlatılamadı (K-396).
   * `environment_unreachable`: Studio sunucusu test sitesine ulaşamadı (K-399); kaynağı koşunun
   * kayıtlı bitiş nedenidir, ajanın metni değil.
   * `usage_limit`: koşu, Claude kullanım sınırı dolduğu için bitti (#653); kaynağı yine koşunun
   * kayıtlı bitiş nedenidir.
   */
  code: z.enum(['browser_unavailable', 'environment_unreachable', 'usage_limit']),
  /**
   * Koşulmayan testler, rapor sırasıyla. `browser_unavailable` için en az iki;
   * `environment_unreachable` için boş olabilir (koşu hiç test açmadan bitti). `usage_limit`
   * için sonuç üretmeden kapanan testler (boş olabilir).
   */
  caseIds: z.array(Id),
  /** Raporun en üstündeki tek satır (Türkçe, sunucunun metni). */
  text: z.string(),
});
export type ReportEnvironmentIssue = z.infer<typeof ReportEnvironmentIssue>;

export const RUN_REPORT_SCHEMA_VERSION = 1;

/** K-387: hata özeti metninin üst sınırı; sığmayan testler "raporda" diye sayıyla bildirilir. */
export const FAILURE_SUMMARY_MAX = 20_000;

/**
 * `GET /api/test-runs/:id/report` → `RunReport`. Her çağrıda kayıtlardan türetilir; yazmaz.
 * `GET /api/test-runs/:id/report.json` aynı modeldir (indirilebilir, yeniden maskelenmiş).
 * `GET /api/test-runs/:id/report.html` tek dosyalık, çevrimdışı açılan HTML'dir.
 * İkisi de `?download=1` ile `Content-Disposition: attachment` alır. Koşu yoksa 404.
 */
export const RunReport = z.object({
  schemaVersion: z.literal(RUN_REPORT_SCHEMA_VERSION),
  generatedAt: Timestamp,
  run: z.object({
    id: Id,
    title: z.string(),
    mode: TestRun.shape.mode,
    conversationId: Id.nullable(),
    /**
     * Koşunun türü, testlerinden türetilir: yalnız arayüz → `ui`, yalnız API → `api`, ikisi
     * birlikte ya da tutarlılık karşılaştırması varsa → `mixed`, test yoksa `none`.
     */
    kind: z.enum(['ui', 'api', 'mixed', 'none']),
    rerunOf: Id.nullable(),
    /** Kaynak koşunun adı; kaynak yoksa null. */
    rerunOfTitle: z.string().nullable(),
    /** Bu koşudan türeyen yeniden koşular, eskiden yeniye. */
    reruns: z.array(
      z.object({
        id: Id,
        title: z.string(),
        createdAt: Timestamp,
        state: RunState,
        result: TestResult.nullable(),
      }),
    ),
    /** Ajanın yazdığı özet metni. Sayı ve karar kaynağı DEĞİLDİR. */
    agentSummary: z.string().nullable(),
    /** K-385 (eklemeli): denenen uygulamanın sürümleri, platform başına. */
    appVersions: TestRun.shape.appVersions,
    /** K-390 (eklemeli): koşunun cihazları, platform başına. */
    devices: TestRun.shape.devices,
    jiraKey: z.string().nullable(),
    /** Mobil Bitrise (eklemeli): koşuda kurulan build'ler (`TestRun.appBuilds`). */
    appBuilds: TestRun.shape.appBuilds,
    /** K-441 (eklemeli): koşunun işi için okunan ve okunamayan kaynaklar (`TestRun.sources`). */
    sources: TestRun.shape.sources,
    /** K-441 (eklemeli): iş düzeyindeki kaynak notları (`TestRun.sourceNotes`). */
    sourceNotes: TestRun.shape.sourceNotes,
    createdAt: Timestamp,
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    durationMs: Count.nullable(),
  }),
  snapshot: RunSnapshot,
  /** Koşunun TEKNİK bitiş durumu; test kararı değildir. */
  technical: z.object({
    state: RunState,
    final: z.boolean(),
    /** `completed`: koşu işini bitirdi (testler geçti demek değildir). */
    endedNormally: z.boolean(),
    reason: z.string().nullable(),
    label: z.string(),
  }),
  verdict: z.object({
    overall: ReportVerdict,
    label: z.string(),
    /** Koşu kaydındaki sonuç (`TestRun.result`); yalnız `completed` koşuda dolu. */
    result: TestResult.nullable(),
    reasons: z.array(z.object({ code: ReportReasonCode, message: z.string() })),
    /**
     * #504 (eklemeli): `result`'ın kaynağı (`TestRun.verdictSource`). `agent`: ajanın kendi kararı
     * (skill kipi), sunucu doğrulamadı; `engine` ya da yok: sunucu türetti.
     */
    source: VerdictSource.nullable().optional(),
    /** #504 (eklemeli): ajanın kararı ve notları (`TestRun.agentVerdict`); yalnız `agent` iken. */
    agent: AgentRunVerdict.nullable().optional(),
  }),
  /** `TestRun.counts` ve `RunSummary.counts` ile aynı sayılar. */
  counts: RunCounts,
  metrics: z.array(ReportMetric),
  traceability: ReportTraceability,
  cases: z.array(ReportCase),
  steps: z.array(ReportStep),
  assertions: z.array(ReportAssertion),
  evidence: z.array(ReportEvidence),
  sections: ReportSections,
  failures: z.array(ReportFailure),
  /**
   * K-387 (eklemeli): kalan testlerin ve ürüne sorulacakların düz metin özeti. Sunucuda tek yerde
   * üretilir (temizlenmiş rapordan): ekrandaki kopyala düğmesi, indirilen HTML ve MCP
   * `get_report` aynı metni verir. Yoksa eski bir JSON dışa aktarımıdır.
   */
  failureSummaryText: z.string().max(FAILURE_SUMMARY_MAX).optional(),
  warnings: z.array(ReportWarning),
  /**
   * K-396 (eklemeli): birden çok senaryoyu koşturmayan tek ortam nedeni; yoksa null. Alan yoksa
   * (eski kayıt ya da eski JSON dışa aktarımı) null sayılır.
   */
  environmentIssue: ReportEnvironmentIssue.nullable().default(null),
  /** Dışa aktarım sınırları (bayt). */
  limits: z.object({
    embedMaxBytes: Count,
    embedTotalMaxBytes: Count,
    exchangeBodyMaxChars: Count,
    /** Rapor bu sayıdan fazla adım/doğrulama/kanıt taşımaz; fazlası `truncated` ile bildirilir. */
    maxItems: Count,
  }),
  truncated: z.object({ steps: z.boolean(), assertions: z.boolean(), evidence: z.boolean() }),
  /**
   * FAZ 6 (ek): dışa aktarımda kanıtlara ne olduğu, sunucunun saydığı toplamlar
   * (`evidence[].export` başına; listede olmayan kip 0). FAZ 6 sunucusu her zaman doldurur;
   * alan yoksa (eski JSON dışa aktarımı) `evidence[]` üzerinden sayın.
   */
  export: z
    .object({
      counts: z.object({
        embedded: Count,
        referenced: Count,
        omitted_sensitive: Count,
        omitted_large: Count,
        omitted_missing: Count,
      }),
      /** Sayılan kanıt kaydı (`evidence` listesinin uzunluğu; `truncated.evidence` ise fazlası sayılmadı). */
      total: Count,
    })
    .optional(),
});
export type RunReport = z.infer<typeof RunReport>;

/* ------------------------------------------------------------------ anlatım */

export const NarrativeStatus = z.enum([
  /** Hiç üretilmedi. */
  'none',
  'generating',
  'ready',
  'failed',
  /** Sağlayıcı bağlı değil; üretilemez. Temel rapor bundan etkilenmez. */
  'provider_unavailable',
]);
export type NarrativeStatus = z.infer<typeof NarrativeStatus>;

export const NarrativeCitation = z.object({
  kind: z.enum(['case', 'assertion', 'evidence', 'requirement']),
  /** Raporda var olan kimlik; sunucu doğrular. */
  id: z.string(),
  /** Sunucunun rapordan yazdığı kısa ad (test adı, doğrulama açıklaması, kanıt adı). */
  label: z.string(),
});
export type NarrativeCitation = z.infer<typeof NarrativeCitation>;

/** Kanıta başvuran tek cümle/paragraf. Başvurusu doğrulanamayan ifade saklanmaz. */
export const NarrativeStatement = z.object({
  text: z.string().max(1200),
  citations: z.array(NarrativeCitation).min(1),
  /** Modelin verdiği ama raporda bulunmayan başvuru sayısı (atıldı). */
  droppedCitations: Count,
});
export type NarrativeStatement = z.infer<typeof NarrativeStatement>;

/**
 * `GET /api/test-runs/:id/report/narrative` → `RunNarrative` (her zaman 200; `status` söyler).
 * `POST /api/test-runs/:id/report/narrative` (`GenerateNarrativeRequest`) → 202 `RunNarrative`
 * (`generating`). Sağlayıcı bağlı değilse 200 ve `status: 'provider_unavailable'` (hata değil:
 * temel rapor eksiksizdir). Koşu bitmediyse 409 `conflict`. Üretim sürerken yinelenen istek
 * aynı `generating` kaydını döner (202).
 */
export const RunNarrative = z.object({
  runId: Id,
  status: NarrativeStatus,
  providerKind: z.string().nullable(),
  model: z.string().nullable(),
  /** Üretimin bittiği an (`ready`/`failed`). */
  generatedAt: Timestamp.nullable(),
  /** Anlatım: yalnız geçerli başvurusu olan ifadeler. */
  summary: z.array(NarrativeStatement),
  recommendations: z.array(NarrativeStatement),
  /** Geçerli başvurusu olmadığı için atılan ifade sayısı. */
  droppedStatements: Count,
  /** Sonuçlar anlatım üretildikten sonra değişti (ör. test geri çekildi): yeniden üretin. */
  stale: z.boolean(),
  error: z.string().nullable(),
  /**
   * FAZ 6 (ek): anlatımın doğrudan başvurduğu kanıtlar, tekil, ilk geçtiği sırayla
   * (`summary` sonra `recommendations`); `label` kanıtın rapordaki adıdır. FAZ 6 sunucusu her
   * zaman doldurur (anlatım yoksa boş dizi); alan yoksa boş kabul edin.
   */
  references: z.array(z.object({ evidenceId: Id, label: z.string() })).optional(),
});
export type RunNarrative = z.infer<typeof RunNarrative>;

export const GenerateNarrativeRequest = z.strictObject({
  /** Sağlayıcının model değeri; verilmezse sağlayıcının varsayılanı. */
  model: z.string().max(200).optional(),
});
export type GenerateNarrativeRequest = z.infer<typeof GenerateNarrativeRequest>;

/* ------------------------------------------------------------ yeniden koşu */

export const RerunDefinitionStatus = z.object({
  kind: z.enum(['agent', 'skill']),
  name: DefinitionName,
  recordedVersion: z.string().nullable(),
  recordedRevision: z.number().int().nullable(),
  /**
   * `recorded_available`: kayıtlı sürümün içeriği duruyor (anlık görüntüde).
   * `recorded_missing`: kayıtlı sürüm ne anlık görüntüde ne de tanım geçmişinde var.
   * `not_recorded`: koşu anında içerik saklanmamıştı (FAZ 6 öncesi).
   */
  status: z.enum(['recorded_available', 'recorded_missing', 'not_recorded']),
  /** Güncel tanım kayıttakinden farklı mı (`SnapshotDefinition.drift`). */
  drift: SnapshotDefinition.shape.drift,
  currentRevision: z.number().int().nullable(),
  message: z.string(),
});
export type RerunDefinitionStatus = z.infer<typeof RerunDefinitionStatus>;

/**
 * FAZ 6 (ek): kayıtlı tanım sürümü artık yoksa (`recorded_missing`) yeniden koşunun ne yapacağı.
 * `replay_recorded` (varsayılan): kayıtlı adımlar modelsiz yinelenir; tanım okunmadığı için
 * eksik sürüm sonucu etkilemez. `exclude_cases`: eksik sürümlü ajanın (ya da onun skill'inin)
 * yürüttüğü testler yeniden koşuya alınmaz. "Güncel sürümle yeniden koş" bu sürümde YOKTUR:
 * yeniden koşu modelsizdir; güncel tanımlarla koşmak sohbetten yeni bir koşudur.
 */
export const RerunMissingVersionMode = z.enum(['replay_recorded', 'exclude_cases']);
export type RerunMissingVersionMode = z.infer<typeof RerunMissingVersionMode>;

/**
 * FAZ 6 (ek): yeniden koşuda bir testin neden yürütülmeyeceği. Motorun yeniden koşuda
 * uyguladığı kuralların aynısıyla, başlatmadan önce hesaplanır.
 *  - `no_steps`: testin yinelenebilir kayıtlı adımı yok.
 *  - `side_effects`: veri değiştiren adım var, yan etki izni (güncel ortamla) yok.
 *  - `openapi_missing`: doğrulandığı OpenAPI belgesi kayıtta yok.
 *  - `masked_value`: adım kayıtta maskeli bir değer kullanıyor (ör. parola alanına düz yazılmış
 *    değer); ad taşımadığı için yeniden istenemez.
 *  - `secret_missing`: adım `{{secret:AD}}` kullanıyor; yeniden koşunun kasasında yok
 *    (`secretNames`).
 *  - `setup_blocked`: test önceki bir testin bıraktığı oturumda başlıyor ve o test kurulum
 *    olarak yinelenemiyor (`setupCaseId`, `setupReason`).
 *  - `source_missing`: kaynak test kaydı yok.
 *  - `definition_missing`: `exclude_cases` seçildi ve testin ajan/skill sürümü eksik (test
 *    yeniden koşuya hiç alınmaz; `outcome: 'excluded'`).
 */
export const RerunBlockCode = z.enum([
  'no_steps',
  'side_effects',
  'openapi_missing',
  'masked_value',
  'secret_missing',
  'setup_blocked',
  'source_missing',
  'definition_missing',
]);
export type RerunBlockCode = z.infer<typeof RerunBlockCode>;

/** FAZ 6 (ek): seçilen bir testin yeniden koşuda başına gelecek olan (kaynak test kimliğiyle). */
export const RerunCasePrediction = z.object({
  caseId: Id,
  index: Count,
  title: z.string(),
  /**
   * `will_run`: yürütülür; sonucu ölçüm verir (çalışma anındaki teknik arıza ya da ortamın
   * yanıt vermemesi öngörülemez). `will_be_blocked`: `blocked` kaydedilir. `excluded`:
   * yeniden koşuya alınmaz.
   */
  outcome: z.enum(['will_run', 'will_be_blocked', 'excluded']),
  code: RerunBlockCode.nullable(),
  /** Motorun yazacağı gerekçe (Türkçe); `will_run` ise null. */
  reason: z.string().nullable(),
  /** Önce kurulum olarak (kaydedilmeden) yinelenecek kaynak testler. */
  setupCaseIds: z.array(Id),
  setupCaseId: Id.nullable(),
  /**
   * FAZ 6 (ek): `setup_blocked` iken kurulum testinin KENDİ engel kodu (örn. parola alanına
   * yazılmış maskeli değer → `masked_value`, izinsiz yazma → `side_effects`); öteki durumlarda
   * null. Kural: maskeli değeri testin kendi adımı yazıyorsa kod `masked_value`; test, maskeli
   * değer yüzünden yinelenemeyen bir kurulumun oturumunda başlıyorsa kod `setup_blocked`,
   * `setupCode` `masked_value`. Yeniden koşunun bir yeniden koşusunda kimlikler kaynak zincirin
   * başındaki (ajanın kaydettiği) testlerindir.
   */
  setupCode: RerunBlockCode.nullable().optional(),
  /** Gereken ve yeniden koşuda bulunmayan gizli girdi ADLARI (değer asla). */
  secretNames: z.array(z.string()),
});
export type RerunCasePrediction = z.infer<typeof RerunCasePrediction>;

/**
 * Yeniden koşunun nasıl yürüyeceği. `GET /api/test-runs/:id/rerun-plan?scope=&caseIds=a,b&allowSideEffects=0|1`
 * başlatmadan aynı bilgiyi verir; `POST …/rerun` yanıtında `rerun` alanında döner.
 */
export const RerunPlan = z.object({
  /** Bu sürümde yeniden koşu her zaman modelsizdir: kayıtlı adımlar aynen yürütülür. */
  mode: z.literal('replay'),
  usesModel: z.literal(false),
  /** Türkçe açıklama: hangi kip, tanımlar neden gerekmiyor / hangi sürüm kayıtlı. */
  note: z.string(),
  definitions: z.array(RerunDefinitionStatus),
  /** Kayıtlı sürümü artık bulunmayan tanım var. */
  hasMissingDefinitions: z.boolean(),
  sideEffects: z.object({
    requested: z.boolean(),
    /** GÜNCEL ortamın yazma izni ve türü (kayıttaki değil). */
    environmentAllowsWrites: z.boolean(),
    environmentKind: RunEnvironment.shape.kind.nullable(),
    recordedAllowsWrites: z.boolean(),
    /** İstendi VE güncel ortam izin veriyor. */
    effective: z.boolean(),
    note: z.string(),
  }),
  cases: z.object({
    selected: Count,
    withSideEffects: Count,
    /**
     * `blocked` kaydedilecek test sayısı (FAZ 6 ek: yalnız yan etki değil, `predictions`
     * içindeki bütün nedenler; `predictions` ile tutarlı).
     */
    willBeBlocked: Count,
    /** FAZ 6 (ek): `exclude_cases` ile yeniden koşuya alınmayacak test sayısı. */
    excluded: Count.optional(),
  }),
  /** FAZ 6 (ek): seçilen her test için öngörü, kaynak sırasıyla. */
  predictions: z.array(RerunCasePrediction).optional(),
  /**
   * FAZ 6 (ek): yeniden koşunun gerektirdiği ve kendisinde bulunmayan gizli girdi adları
   * (tekil). Yeniden koşu gizli girdi SORMAZ (modelsizdir ve konuşmaya ileti yazmaz); bu
   * adlarla adım `blocked` olur.
   */
  needsSecrets: z.array(z.string()).optional(),
  /** FAZ 6 (ek): eksik tanım sürümü seçenekleri ve uygulanan seçenek. */
  missingVersion: z
    .object({
      applied: RerunMissingVersionMode,
      options: z.array(
        z.object({
          value: RerunMissingVersionMode,
          label: z.string(),
          /** Bu seçenekle yeniden koşuya alınmayacak test kimlikleri. */
          excludesCaseIds: z.array(Id),
          note: z.string(),
        }),
      ),
    })
    .optional(),
  /** Ortam artık kayıtlı değilse ya da test seçilemiyorsa neden; o zaman koşu başlatılamaz. */
  blocker: z.string().nullable(),
});
export type RerunPlan = z.infer<typeof RerunPlan>;

/* ------------------------------------------------------------ karşılaştırma */

export const ComparisonClass = z.enum([
  /** Önce geçti, sonra kaldı. */
  'new_failure',
  /** Önce kaldı, sonra geçti. */
  'fixed',
  'unchanged_pass',
  'unchanged_fail',
  /** Karşılaştırılamaz: `reason` nedenini söyler. */
  'not_comparable',
]);
export type ComparisonClass = z.infer<typeof ComparisonClass>;

export const ComparisonSide = z.object({
  caseId: Id,
  index: Count,
  title: z.string(),
  kind: TestCase.shape.kind,
  technique: TestCase.shape.technique,
  result: TestResult.nullable(),
  resultReason: z.string().nullable(),
  category: ReportCaseCategory,
  failedAssertionIds: z.array(Id),
  evidenceIds: z.array(Id),
  /**
   * FAZ 6 (ek): `evidenceIds` ile aynı sırada kanıt başvuruları (`kind` kanıt türü, `title`
   * rapordaki adı). Rapor listesinde olmayan (`truncated`) kanıt burada yer almaz. Alan yoksa
   * yalnız kimlikler vardır.
   */
  evidence: z.array(z.object({ evidenceId: Id, kind: EvidenceType, title: z.string() })).optional(),
});
export type ComparisonSide = z.infer<typeof ComparisonSide>;

/**
 * `GET /api/test-runs/:a/compare/:b` → `RunComparison`. `:a` taban (önce), `:b` hedef (sonra).
 * Eşleştirme: biri ötekinin yeniden koşusuysa kaynak test kimliğiyle (`source_case`); değilse
 * normalleştirilmiş ad + tür + teknik ile (`title_technique`). Koşulardan biri yoksa 404,
 * `:a` = `:b` ise 400.
 */
export const RunComparison = z.object({
  base: z.object({
    runId: Id,
    title: z.string(),
    createdAt: Timestamp,
    state: RunState,
    verdict: ReportVerdict,
    counts: RunCounts,
  }),
  target: z.object({
    runId: Id,
    title: z.string(),
    createdAt: Timestamp,
    state: RunState,
    verdict: ReportVerdict,
    counts: RunCounts,
  }),
  relation: z.enum(['rerun', 'unrelated']),
  matchedBy: z.enum(['source_case', 'title_technique']),
  items: z.array(
    z.object({
      key: z.string(),
      classification: ComparisonClass,
      /** `not_comparable` için neden (Türkçe); ötekilerde null. */
      reason: z.string().nullable(),
      base: ComparisonSide.nullable(),
      target: ComparisonSide.nullable(),
    }),
  ),
  counts: z.object({
    new_failure: Count,
    fixed: Count,
    unchanged_pass: Count,
    unchanged_fail: Count,
    not_comparable: Count,
  }),
});
export type RunComparison = z.infer<typeof RunComparison>;

/* ------------------------------------------------------------- koşu listesi */

/**
 * `GET /api/test-runs` sorgusu (hepsi isteğe bağlı; parametresiz çağrı eskisi gibi çalışır).
 *
 *  - `conversationId`, `environmentId`, `agentId`, `skill`, `jira`, `rerunOf`: tam eşleşme.
 *    `agentId` koşuyu açan ve koşuda adım yürüten ajanları, `skill` koşuya verilen skill'leri kapsar.
 *  - `q`: koşu adı, görev metni ve test adlarında arar; ayrıca koşu kimliğinin tamamı ya da
 *    başı ile eşleşir (kimlik başı en az 4 karakter: `[0-9a-z-]`). Büyük/küçük harf ve Türkçe harf duyarsızdır: `İ/I/ı/i` tek harfe,
 *    `ç/ğ/ö/ş/ü` aksansız karşılığına katlanır ("İLAN", "ilan", "ılan" aynı sonucu verir).
 *  - `from`, `to`: ISO-8601 UTC an; yarı açık aralık `[from, to)`, `startedAt ?? createdAt`
 *    üzerinde. Yerel günü ana çevirmek istemcinin işidir.
 *  - `state`: bir ya da çok `RunState` (virgülle ya da parametre yinelenerek). `phase` kısaltmadır:
 *    `live` = bitmemiş durumlar, `ended` = `completed|cancelled|failed|error`. İkisi birlikte
 *    verilirse kesişim alınır.
 *  - `result`: bir ya da çok `TestResult` ya da `none` (sonucu olmayan koşu: bitmemiş ya da
 *    `completed` dışında bitmiş).
 *  - `cursor`, `limit` (1–200, varsayılan 50): sıra `createdAt` yeniden eskiye, eşitlikte ekleme
 *    sırası (kararlı). `cursor` opaktır: yalnız önceki yanıtın `nextCursor` değeri; bozuksa 400.
 *  - `includeTotal=1`: yanıta süzgeçle eşleşen toplam koşu sayısı (`total`) eklenir.
 */
export const TEST_RUN_LIST_MAX = 200;
export const TEST_RUN_LIST_DEFAULT = 50;

const splitList = (value: string | string[]): string[] =>
  (Array.isArray(value) ? value : [value])
    .flatMap((text) => text.split(','))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const listOf = <T extends z.ZodType<unknown, string>>(item: T, max: number) =>
  z
    .union([z.string().max(30_000), z.array(z.string().max(400)).max(max)])
    .transform(splitList)
    .pipe(z.array(item).min(1).max(max));

/** Sorgu dizgesi şeması: istemci ve sunucu aynı şemayla doğrular. */
export const TestRunListQuery = z.object({
  conversationId: Id.optional(),
  q: z.string().trim().min(1).max(200).optional(),
  from: Timestamp.optional(),
  to: Timestamp.optional(),
  state: listOf(RunState, 12).optional(),
  phase: z.enum(['live', 'ended']).optional(),
  result: listOf(z.union([TestResult, z.literal('none')]), 12).optional(),
  agentId: DefinitionName.optional(),
  skill: DefinitionName.optional(),
  environmentId: Id.optional(),
  jira: z.string().trim().min(1).max(40).optional(),
  rerunOf: Id.optional(),
  cursor: z.string().min(1).max(300).optional(),
  limit: z.coerce.number().int().min(1).max(TEST_RUN_LIST_MAX).default(TEST_RUN_LIST_DEFAULT),
  includeTotal: z.enum(['0', '1']).optional(),
});
export type TestRunListQuery = z.infer<typeof TestRunListQuery>;

/**
 * `GET /api/test-runs/facets` → koşularda GERÇEKTEN geçen ortam, ajan ve skill'ler, koşu
 * sayılarıyla (süzgeç seçenekleri). Sıra: sayıya göre azalan, sonra ada göre.
 */
export const TestRunFacets = z.object({
  environments: z.array(z.object({ id: Id, name: z.string(), count: Count })),
  agents: z.array(z.object({ id: DefinitionName, name: z.string(), count: Count })),
  skills: z.array(z.object({ name: DefinitionName, count: Count })),
  /** Süzgeçsiz toplam koşu sayısı. */
  totalRuns: Count,
});
export type TestRunFacets = z.infer<typeof TestRunFacets>;

/** `GET …/rerun-plan` sorgusu. */
export const RerunPlanQuery = z.object({
  scope: z.enum(['all', 'failed']).default('all'),
  /** Virgülle ayrılmış test kimlikleri. */
  caseIds: listOf(Id, 200).optional(),
  allowSideEffects: z.enum(['0', '1']).default('0'),
  /** FAZ 6 (ek): `RerunMissingVersionMode`; varsayılan `replay_recorded`. */
  onMissingVersion: RerunMissingVersionMode.optional(),
});
export type RerunPlanQuery = z.infer<typeof RerunPlanQuery>;
