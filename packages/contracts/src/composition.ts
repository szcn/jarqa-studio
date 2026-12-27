/**
 * FAZ 8 §7 skill bileşimi ve §8 birlikte skill yazımı (K-247, K-248). Paket C uygular; göç 0017.
 *
 * Bileşim AYRI bir kayıttır (`ComposedSkill`); ürettiği `SKILL.md` sıradan bir skill taslağıdır
 * (`WorkspaceDraft`, `kind: 'skill'`, `compositionId` dolu). Böylece düzenleyici, fark, iş akışı ve
 * kayıt onayı (K-146, K-179) olduğu gibi çalışır; yeni `DraftKind` yoktur. Bileşim kalıcı
 * kütüphaneye KENDİLİĞİNDEN yazılmaz: kullanıcı isterse taslağı kaydeder. Koşu, skill'i başlarken
 * sabitler (`PinnedSkill`, sha256 ile).
 *
 * Her kuralın kaynağı saklanır (`RuleProvenance`, en az bir); tekrarlanan kurallar birleştirilir
 * (`mergedFrom`); çelişkiler kullanıcıya gösterilir (`RuleConflict`); uygulanamayan adımlar
 * işaretlenir; zorunlu kurallar düşürülemez (`mandatory_rule_protected`).
 */
import { z } from 'zod';
import { GraphTaskId, Id, Timestamp } from './common.ts';
import { DefinitionMarkdown, DefinitionName, DefinitionSource, DiffLine } from './definition.ts';
import { SkillSectionKind } from './skill.ts';
import { AgentCapability } from './agent.ts';
import { MatchSignal, WorkspaceDraft } from './orchestration.ts';
import {
  KnowledgeLogicalArea,
  KnowledgePlanSource,
  KnowledgeRefLabel,
  KnowledgeSourceRole,
} from './knowledge-refs.ts';

/* --------------------------------------------------------- sabitleme */

/**
 * Bir koşunun ya da grafik görevinin kullandığı skill'in SABİT sürümü. Kütüphane skill'i ad +
 * revizyonla, taslak (bileşim) taslak kimliği + yinelemeyle tutulur; ikisinde de içerik özeti
 * vardır. Koşu sırasında taslak değişse de koşu sabitlenen metinle sürer.
 */
export const PinnedSkill = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('library'),
    name: DefinitionName,
    revision: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.object({
    source: z.literal('draft'),
    name: DefinitionName,
    draftId: Id,
    iteration: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
]);
export type PinnedSkill = z.infer<typeof PinnedSkill>;

/** Kısa başvuru: `ad@rev` ya da `draft:<taslak>@<yineleme>` (log, rapor, arayüz rozeti). */
export function pinnedSkillRef(pin: PinnedSkill): string {
  return pin.source === 'library'
    ? `${pin.name}@${pin.revision}`
    : `draft:${pin.draftId}@${pin.iteration}`;
}

/* ------------------------------------------------------ aşamalar */

/** §7 adımları 1–9 (10, yürütme, grafiktedir). */
export const CompositionStage = z.enum([
  'discovery',
  'capability_match',
  'standards',
  'defects',
  'gap_analysis',
  'composition',
  'conflict_detection',
  'customization',
  'qa_review',
]);
export type CompositionStage = z.infer<typeof CompositionStage>;

export const CompositionStatus = z.enum([
  'running',
  /** Taslak hazır ama çözülmemiş çelişki ya da düşmüş zorunlu kural var. */
  'needs_resolution',
  'ready',
  'failed',
  'cancelled',
]);
export type CompositionStatus = z.infer<typeof CompositionStatus>;

/**
 * Aşamanın GERÇEK kaydı (K-231 gibi): yapılmayan aşama `skipped` ya da `pending` kalır; sahte
 * ilerleme yok. `code`: atlanma ya da hata nedeni (`knowledge_disabled`, `knowledge_unavailable`,
 * `no_documents`, `provider_error` …).
 */
export const CompositionStageRecord = z.object({
  stage: CompositionStage,
  status: z.enum(['pending', 'running', 'done', 'skipped', 'failed']),
  code: z
    .string()
    .regex(/^[a-z][a-z0-9_]{1,63}$/)
    .nullable(),
  count: z.number().int().nonnegative().nullable(),
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
});
export type CompositionStageRecord = z.infer<typeof CompositionStageRecord>;

/* ------------------------------------------- keşif, eşleme, bilgi */

/** §7.1 kütüphane keşfinde bulunan skill ve kararı. */
export const SkillCandidate = z.object({
  name: DefinitionName,
  revision: z.number().int().positive(),
  title: z.string().max(120),
  source: DefinitionSource,
  signals: z.array(MatchSignal).max(20),
  decision: z.enum(['used', 'partially_used', 'rejected']),
  reason: z.string().max(300),
});
export type SkillCandidate = z.infer<typeof SkillCandidate>;

/** §7.2 yetenek eşlemesi. */
export const CapabilityMatch = z.object({
  capability: z.union([AgentCapability, z.string().max(80)]),
  required: z.boolean(),
  status: z.enum(['covered', 'partial', 'missing']),
  coveredBy: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('skill'), name: DefinitionName }),
        z.object({ kind: z.literal('agent'), agentId: DefinitionName }),
      ]),
    )
    .max(20),
});
export type CapabilityMatch = z.infer<typeof CapabilityMatch>;

/** §7.3–7.4 şirket standardı ve geçmiş hata kaynakları: plan kaynağı + rol + alan. */
export const CompositionKnowledgeRef = KnowledgePlanSource.extend({
  role: KnowledgeSourceRole,
  area: KnowledgeLogicalArea.nullable(),
});
export type CompositionKnowledgeRef = z.infer<typeof CompositionKnowledgeRef>;

/** §7.5 boşluk çözümlemesi. */
export const CompositionGaps = z.object({
  missingCapabilities: z
    .array(z.object({ capability: z.string().max(80), impact: z.string().max(400) }))
    .max(20),
  missingKnowledge: z
    .array(
      z.object({
        area: KnowledgeLogicalArea,
        reason: z.enum([
          'no_documents',
          'knowledge_disabled',
          'knowledge_unavailable',
          'not_permitted',
        ]),
      }),
    )
    .max(KnowledgeLogicalArea.options.length),
  /** Kuralla karşılanmayan kabul kriteri kimlikleri. */
  uncoveredCriteria: z.array(z.string().max(40)).max(50),
});
export type CompositionGaps = z.infer<typeof CompositionGaps>;

/* --------------------------------------------------------- kurallar */

export const RuleId = z.string().regex(/^R[1-9]\d{0,2}$/);
export type RuleId = z.infer<typeof RuleId>;
export const ConflictId = z.string().regex(/^C[1-9]\d{0,2}$/);
export type ConflictId = z.infer<typeof ConflictId>;

/**
 * Kuralın kaynağı (sunucu çözer ve doğrular; model yalnız `RuleSourceInput` verir).
 * Bilgi kaynağı rolüyle gelir: `historical_defect` bir regresyon adayıdır, beklenen davranış değil.
 */
export const RuleProvenance = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('skill'),
    name: DefinitionName,
    revision: z.number().int().positive(),
    /** Kaynak skill'deki iş akışı adımı; bölüm kuralıysa null. */
    stepIndex: z.number().int().nonnegative().nullable(),
    sectionId: z.string().max(120).nullable(),
    /** Kaynakta "(zorunlu)" işaretli mi. */
    required: z.boolean(),
  }),
  z.object({
    kind: z.literal('knowledge'),
    label: KnowledgeRefLabel,
    documentId: KnowledgePlanSource.shape.documentId,
    role: KnowledgeSourceRole,
    verification: KnowledgePlanSource.shape.verification,
  }),
  /** Konuşmanın odak Jira okumasındaki kabul kriteri. */
  z.object({ kind: z.literal('jira'), readId: Id, criterionId: z.string().max(40) }),
  /** Kullanıcının sohbetteki ya da düzenleyicideki talimatı. */
  z.object({ kind: z.literal('user'), messageId: Id.nullable() }),
  /** Model önerisi (en zayıf kaynak, rol `ai_suggestion`). */
  z.object({ kind: z.literal('agent'), agentId: DefinitionName }),
]);
export type RuleProvenance = z.infer<typeof RuleProvenance>;

/** Modelin verdiği kaynak; sunucu `RuleProvenance`'a çevirir, çözülemeyen kaynak reddedilir. */
export const RuleSourceInput = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('skill'),
    name: DefinitionName,
    stepIndex: z.number().int().nonnegative().nullable().default(null),
  }),
  z.strictObject({ kind: z.literal('knowledge'), label: KnowledgeRefLabel }),
  z.strictObject({ kind: z.literal('jira'), criterionId: z.string().max(40) }),
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('agent') }),
]);
export type RuleSourceInput = z.infer<typeof RuleSourceInput>;

/** Kuralın uygulanamama nedeni (§7 "uygulanamayan adımları belirle"). */
export const NotApplicableCode = z.enum([
  'tool_unavailable',
  'environment_missing',
  'platform_unsupported',
  'permission_missing',
  'data_missing',
  'other',
]);
export type NotApplicableCode = z.infer<typeof NotApplicableCode>;

/** Bileşik skill'in bir kuralı (iş akışı adımı, kural, kalite kapısı, kanıt gereksinimi …). */
export const ComposedRule = z.object({
  id: RuleId,
  text: z.string().min(1).max(600),
  section: SkillSectionKind,
  /** Zorunlu kural kaldırılamaz ve gevşetilemez; kaynakta zorunluysa burada da zorunludur. */
  mandatory: z.boolean(),
  provenance: z.array(RuleProvenance).min(1).max(20),
  /** Bu kurala birleştirilen yinelenen kurallar (artık ayrı satır değiller). */
  mergedFrom: z.array(RuleId).max(20),
  applicability: z.discriminatedUnion('status', [
    z.object({ status: z.literal('applicable') }),
    z.object({
      status: z.literal('not_applicable'),
      code: NotApplicableCode,
      detail: z.string().max(300),
    }),
  ]),
  conflictIds: z.array(ConflictId).max(20),
});
export type ComposedRule = z.infer<typeof ComposedRule>;

/**
 * Çelişki: iki ya da daha çok kural birbirini tutmuyor. Kullanıcıya gösterilir. `suggested`,
 * kaynak önceliğine göre (`KNOWLEDGE_SOURCE_ROLE_PRIORITY`) önerilen kuraldır; karar kullanıcınındır.
 */
export const RuleConflict = z.object({
  id: ConflictId,
  ruleIds: z.array(RuleId).min(2).max(10),
  kind: z.enum(['contradiction', 'value_mismatch', 'scope_mismatch', 'priority']),
  summary: z.string().max(400),
  suggestedRuleId: RuleId.nullable(),
  resolution: z.discriminatedUnion('status', [
    z.object({ status: z.literal('unresolved') }),
    z.object({
      status: z.literal('resolved'),
      choice: z.enum(['keep_one', 'keep_all', 'drop_all']),
      keptRuleId: RuleId.nullable(),
      by: z.enum(['user', 'agent']),
      note: z.string().max(300).nullable(),
      at: Timestamp,
    }),
  ]),
});
export type RuleConflict = z.infer<typeof RuleConflict>;

/** §7.8 göreve özel özelleştirme işlemi (kullanıcı ya da ajan). */
export const CustomizationOp = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('add_rule'),
    text: z.string().min(1).max(600),
    section: SkillSectionKind,
    mandatory: z.boolean().default(false),
    sources: z.array(RuleSourceInput).min(1).max(10),
  }),
  z.strictObject({ op: z.literal('edit_rule'), ruleId: RuleId, text: z.string().min(1).max(600) }),
  /** Zorunlu kuralda 409 `mandatory_rule_protected`. */
  z.strictObject({ op: z.literal('remove_rule'), ruleId: RuleId }),
  z.strictObject({
    op: z.literal('mark_not_applicable'),
    ruleId: RuleId,
    code: NotApplicableCode,
    detail: z.string().max(300),
  }),
  z.strictObject({ op: z.literal('mark_applicable'), ruleId: RuleId }),
  /** Yalnız yükseltir; kaynakta zorunlu kuralı `false` yapmak 409 `mandatory_rule_protected`. */
  z.strictObject({ op: z.literal('set_mandatory'), ruleId: RuleId, mandatory: z.boolean() }),
]);
export type CustomizationOp = z.infer<typeof CustomizationOp>;

/** Özelleştirme kaydı: kim, ne, neden (§7 "task-specific customization record"). */
export const CustomizationRecord = z.object({
  id: Id,
  op: z.enum([
    'add_rule',
    'edit_rule',
    'remove_rule',
    'mark_not_applicable',
    'mark_applicable',
    'set_mandatory',
    'resolve_conflict',
    /**
     * #437 (K-311): kullanıcı taslağı kaydederken bu zorunlu olmayan çelişkiyi çözmeden kabul etti
     * (`SaveWorkspaceDraftRequest.acceptUnresolvedConflictIds`). Çelişki `unresolved` kalır.
     */
    'accept_unresolved_conflict',
  ]),
  ruleId: RuleId.nullable(),
  /** #437: `accept_unresolved_conflict` kaydının çelişkisi; öteki işlemlerde yok. */
  conflictId: ConflictId.nullable().optional(),
  by: z.enum(['user', 'agent']),
  reason: z.string().max(300).nullable(),
  at: Timestamp,
});
export type CustomizationRecord = z.infer<typeof CustomizationRecord>;

/**
 * §7.9 bileşimin deterministik denetimi (sunucu): taslak geçerli mi, zorunlu kurallar korundu
 * mu, her kuralın kaynağı var mı, çözülmemiş çelişki kaldı mı.
 */
export const CompositionQualityCheck = z.object({
  draftValid: z.boolean(),
  issueCount: z.number().int().nonnegative(),
  mandatory: z.object({
    total: z.number().int().nonnegative(),
    preserved: z.number().int().nonnegative(),
    /** Kaynak skill'lerde zorunlu olup bileşimde karşılığı olmayan adımlar. */
    missing: z
      .array(
        z.object({
          name: DefinitionName,
          revision: z.number().int().positive(),
          stepIndex: z.number().int().nonnegative(),
          title: z.string().max(200),
        }),
      )
      .max(50),
    /**
     * #422 (K-289): metni taslakta (`SKILL.md`) bulunmayan zorunlu kurallar. Denetim her zaman
     * taslağın güncel metniyle yapılır; dolu olduğu sürece bileşim `needs_resolution` olur ve
     * sabitlenemez (409 `mandatory_rule_protected`). Eski kayıtlarda yok.
     */
    missingRules: z.array(RuleId).max(200).optional(),
  }),
  unsourcedRules: z.number().int().nonnegative(),
  unresolvedConflicts: z.number().int().nonnegative(),
  notApplicable: z.number().int().nonnegative(),
});
export type CompositionQualityCheck = z.infer<typeof CompositionQualityCheck>;

export const CompositionCounts = z.object({
  candidates: z.number().int().nonnegative(),
  rules: z.number().int().nonnegative(),
  merged: z.number().int().nonnegative(),
  mandatory: z.number().int().nonnegative(),
  notApplicable: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  unresolvedConflicts: z.number().int().nonnegative(),
  knowledgeRefs: z.number().int().nonnegative(),
});
export type CompositionCounts = z.infer<typeof CompositionCounts>;

export const ComposedSkill = z.object({
  id: Id,
  conversationId: Id,
  graphId: Id.nullable(),
  graphTaskId: GraphTaskId.nullable(),
  /** Bileşimi yürüten ajan çalıştırması (genelde skill-architect). */
  agentRunId: Id.nullable(),
  /** Görev metni (REST'te; olaya girmez). */
  task: z.string().max(20_000),
  /** Önerilen skill adı; kaydedilirse bu adla (kullanıcı değiştirebilir). */
  targetName: DefinitionName,
  status: CompositionStatus,
  stages: z.array(CompositionStageRecord).max(CompositionStage.options.length),
  candidates: z.array(SkillCandidate).max(50),
  capabilities: z.array(CapabilityMatch).max(40),
  knowledge: z.array(CompositionKnowledgeRef).max(100),
  gaps: CompositionGaps,
  rules: z.array(ComposedRule).max(200),
  conflicts: z.array(RuleConflict).max(100),
  customizations: z.array(CustomizationRecord).max(200),
  quality: CompositionQualityCheck.nullable(),
  /** `SKILL.md`'yi taşıyan skill taslağı ve son yinelemesi; taslak yazılmadan null. */
  draftId: Id.nullable(),
  draftIteration: z.number().int().positive().nullable(),
  /** Taslak kütüphaneye kaydedildiyse oluşan revizyon (K-146 onayıyla). */
  savedRevision: z.number().int().positive().nullable(),
  counts: CompositionCounts,
  /**
   * #421 (K-290): kullanıcının düzenlediği taslağa gelen `skill.compose` gönderimi taslağı
   * değiştirmez, öneri olur (`DraftProposal`, K-248). Ajanın kuralları, çelişkileri ve aday
   * kararları öneriyle burada bekler; `rules`/`conflicts`/`quality` taslağın güncel metnini
   * anlatmayı sürdürür. Öneri kabul edilince (tamamı ya da bir kısmı) bunlar bileşime geçer ve
   * denetim birleşen metinle yeniden yapılır; reddedilir ya da yerine yenisi gelirse düşer. Öneri
   * açıkken bileşim `needs_resolution`'dır. Yoksa null; eski kayıtlarda alan yok.
   */
  proposed: z
    .object({
      proposalId: Id,
      targetName: DefinitionName,
      rules: z.array(ComposedRule).max(200),
      conflicts: z.array(RuleConflict).max(100),
      candidates: z.array(SkillCandidate).max(50),
    })
    .nullable()
    .optional(),
  revision: z.number().int().positive(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ComposedSkill = z.infer<typeof ComposedSkill>;

/** Kurallardan ve çelişkilerden sayılar (sunucu ve arayüz aynı işlevi kullanır). */
export function countComposition(
  composition: Pick<ComposedSkill, 'candidates' | 'rules' | 'conflicts' | 'knowledge'>,
): CompositionCounts {
  const rules = composition.rules;
  return {
    candidates: composition.candidates.length,
    rules: rules.length,
    merged: rules.reduce((sum, rule) => sum + rule.mergedFrom.length, 0),
    mandatory: rules.filter((rule) => rule.mandatory).length,
    notApplicable: rules.filter((rule) => rule.applicability.status === 'not_applicable').length,
    conflicts: composition.conflicts.length,
    unresolvedConflicts: composition.conflicts.filter(
      (conflict) => conflict.resolution.status === 'unresolved',
    ).length,
    knowledgeRefs: composition.knowledge.length,
  };
}

/**
 * #437 (K-311): çözülmemiş çelişkiler ve zorunlu olanları. Bir çelişki, kurallarından biri zorunluysa
 * zorunludur: zorunlu kuralı bırakan bir kayıt kullanıcının "çözmeden kabul" onayıyla geçmez.
 * Sunucu kayıt engelinde, arayüz "Kaydet" düğmesinde aynı işlevi kullanır.
 */
export function unresolvedConflicts(composition: Pick<ComposedSkill, 'rules' | 'conflicts'>): {
  ids: ConflictId[];
  mandatoryIds: ConflictId[];
} {
  const mandatory = new Set(composition.rules.filter((r) => r.mandatory).map((r) => r.id));
  const open = composition.conflicts.filter((c) => c.resolution.status === 'unresolved');
  return {
    ids: open.map((c) => c.id),
    mandatoryIds: open.filter((c) => c.ruleIds.some((rid) => mandatory.has(rid))).map((c) => c.id),
  };
}

/**
 * #437 (K-311): bileşimin taslağı çözülmemiş çelişkiyle kaydedilmek istendi. 409
 * `composition_unresolved_conflicts`; ayrıntılar (`ApiError.error.details`):
 * - `{ path: 'compositionId', message: <kimlik> }`
 * - `{ path: 'conflictIds', message: 'C1,C2' }`: onaylanmamış çözülmemiş çelişkiler;
 * - `{ path: 'mandatoryConflictIds', message: 'C1' }` (boş olabilir) ve
 *   `{ path: 'mandatoryCount', message: '1' }`: hiçbir onayla geçmeyenler.
 * Zorunlu olmayan çelişki, kullanıcı onu `acceptUnresolvedConflictIds` içinde TEK TEK adlandırırsa
 * kaydı engellemez; onay bileşimde `accept_unresolved_conflict` kaydı ve skill revizyonunun
 * notunda tutulur. Zorunlu çelişki hiçbir zaman onayla geçmez; önce çözülür.
 */
export const UnresolvedConflictsDetail = z.object({
  compositionId: Id,
  conflictIds: z.array(ConflictId),
  mandatoryConflictIds: z.array(ConflictId),
});
export type UnresolvedConflictsDetail = z.infer<typeof UnresolvedConflictsDetail>;

/** 409 ayrıntılarını okur; biçim uymazsa null. */
export function parseUnresolvedConflictsDetail(
  details: ReadonlyArray<{ path: string; message: string }> | undefined,
): UnresolvedConflictsDetail | null {
  const get = (path: string): string | undefined => details?.find((d) => d.path === path)?.message;
  const list = (value: string | undefined): string[] =>
    value === undefined || value === '' ? [] : value.split(',');
  const parsed = UnresolvedConflictsDetail.safeParse({
    compositionId: get('compositionId'),
    conflictIds: list(get('conflictIds')),
    mandatoryConflictIds: list(get('mandatoryConflictIds')),
  });
  return parsed.success ? parsed.data : null;
}

/* ------------------------------------------------- araç ve uçlar */

/**
 * `skill.compose` aracının girdisi: modelin tek yapılandırılmış bileşim yanıtı. Sunucu kaynakları
 * çözer (`RuleSourceInput` → `RuleProvenance`), kaynağı çözülemeyen kuralı reddeder, kaynak
 * skill'lerin zorunlu adımlarının korunduğunu denetler ve `markdown`'ı skill taslağına yazar.
 */
export const ComposeSkillSubmission = z.strictObject({
  compositionId: Id,
  targetName: DefinitionName,
  rules: z
    .array(
      z.strictObject({
        id: RuleId,
        text: z.string().min(1).max(600),
        section: SkillSectionKind,
        mandatory: z.boolean(),
        sources: z.array(RuleSourceInput).min(1).max(10),
        mergedFrom: z.array(RuleId).max(20).default([]),
      }),
    )
    .min(1)
    .max(200),
  conflicts: z
    .array(
      z.strictObject({
        id: ConflictId,
        ruleIds: z.array(RuleId).min(2).max(10),
        kind: RuleConflict.shape.kind,
        summary: z.string().max(400),
      }),
    )
    .max(100)
    .default([]),
  notApplicable: z
    .array(z.strictObject({ ruleId: RuleId, code: NotApplicableCode, detail: z.string().max(300) }))
    .max(200)
    .default([]),
  markdown: DefinitionMarkdown,
});
export type ComposeSkillSubmission = z.infer<typeof ComposeSkillSubmission>;

/**
 * Uçlar (paket C):
 * - `POST /api/compositions` (`ComposeSkillRequest`) → 202 `ComposedSkill` (`running`). Konuşma
 *   yoksa 404; konuşmada süren bileşim varsa 409 `conversation_busy`.
 * - `GET /api/compositions/:id` → `ComposedSkill`.
 * - `GET /api/conversations/:id/compositions` → `CompositionListResponse` (yeniden eskiye).
 * - `POST /api/compositions/:id/conflicts/:conflictId/resolve` (`ResolveConflictRequest`) →
 *   `ComposedSkill`.
 * - `POST /api/compositions/:id/customize` (`CustomizeCompositionRequest`) → `ComposedSkill`;
 *   zorunlu kural ihlalinde 409 `mandatory_rule_protected`.
 * - `POST /api/compositions/:id/cancel` → `ComposedSkill` (yinelenebilir).
 * Kalıcı kayıt yalnız `POST /api/workspace-drafts/:draftId/save` ile (K-146); çözülmemiş çelişki
 * varken 409 `composition_unresolved_conflicts` (#437, `UnresolvedConflictsDetail`).
 * `baseRevision` eskiyse 409 `stale_revision` (`currentRevision` ayrıntıda).
 */
export const ComposeSkillRequest = z.strictObject({
  conversationId: Id,
  task: z.string().trim().min(1).max(20_000),
  targetName: DefinitionName.optional(),
  /** Keşfe ek olarak mutlaka değerlendirilecek skill'ler. */
  baseSkills: z.array(DefinitionName).max(10).optional(),
  graphId: Id.optional(),
  graphTaskId: GraphTaskId.optional(),
});
export type ComposeSkillRequest = z.infer<typeof ComposeSkillRequest>;

export const CompositionListResponse = z.object({ items: z.array(ComposedSkill) });
export type CompositionListResponse = z.infer<typeof CompositionListResponse>;

export const ResolveConflictRequest = z.strictObject({
  choice: z.enum(['keep_one', 'keep_all', 'drop_all']),
  /** `keep_one`'da zorunlu; çelişkinin kurallarından biri. */
  keptRuleId: RuleId.optional(),
  note: z.string().max(300).optional(),
  baseRevision: z.number().int().positive(),
});
export type ResolveConflictRequest = z.infer<typeof ResolveConflictRequest>;

export const CustomizeCompositionRequest = z.strictObject({
  ops: z.array(CustomizationOp).min(1).max(50),
  reason: z.string().max(300).optional(),
  baseRevision: z.number().int().positive(),
});
export type CustomizeCompositionRequest = z.infer<typeof CustomizeCompositionRequest>;

/* ======================== §8 birlikte skill yazımı ======================== */

/**
 * Kullanıcının eşzamanlı düzenlemesi kontrolsüz ezilmez (K-248):
 * - Kullanıcı yazımı (`PUT /api/workspace-drafts/:id`) `baseIteration` taşır; taslak o yinelemeden
 *   ilerlediyse 409 `stale_iteration` (`currentIteration` ayrıntıda), içerik değişmez.
 * - Ajan yazımı (`skill.draft`), taslağın son yazanı kullanıcıysa ve ajanın gördüğü yineleme
 *   eskiyse içeriği DEĞİŞTİRMEZ: ajanın metni bir `DraftProposal` olur, kullanıcı hunk bazında
 *   kabul ya da reddeder.
 */
export const DraftProposalStatus = z.enum([
  'open',
  'accepted',
  'partially_accepted',
  'rejected',
  /** Taslak öneriden sonra değişti ve hunk'lar artık uygulanamıyor. */
  'conflicted',
  /** Aynı yazarın daha yeni önerisi geldi. */
  'superseded',
]);
export type DraftProposalStatus = z.infer<typeof DraftProposalStatus>;

export const ProposalHunk = z.object({
  id: z.string().regex(/^h[1-9]\d{0,3}$/),
  /** Önerinin temel aldığı yinelemedeki satır aralığı (1 tabanlı; ekleme için `oldLines` 0). */
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
  lines: z.array(DiffLine).max(2000),
  /** Hunk'ın düştüğü skill bölümü (`SkillSection.id`); bulunamazsa null. */
  sectionId: z.string().max(120).nullable(),
  status: z.enum(['pending', 'accepted', 'rejected', 'conflict']),
});
export type ProposalHunk = z.infer<typeof ProposalHunk>;

export const DraftProposal = z.object({
  id: Id,
  draftId: Id,
  conversationId: Id,
  author: z.enum(['agent', 'user']),
  agentId: DefinitionName.nullable(),
  /** Öneriyi yazan araç çağrısının asistan iletisi. */
  messageId: Id.nullable(),
  /** Önerinin temel aldığı taslak yinelemesi. */
  baseIteration: z.number().int().positive(),
  status: DraftProposalStatus,
  summary: z.string().max(400),
  hunks: z.array(ProposalHunk).min(1).max(200),
  /** Önerilen tam metin (kabul edilen hunk'lar bu metinden uygulanır). */
  content: z.string().max(200_000),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});
export type DraftProposal = z.infer<typeof DraftProposal>;

/**
 * Uçlar (paket C):
 * - `GET /api/workspace-drafts/:id/proposals` → `DraftProposalListResponse` (yeniden eskiye).
 * - `POST /api/workspace-drafts/:id/proposals/:proposalId/decide` (`DecideProposalRequest`) →
 *   `DraftMergeResult`. Öneri `open` değilse 409; `baseIteration` eskiyse 409 `stale_iteration`.
 */
export const DraftProposalListResponse = z.object({ items: z.array(DraftProposal) });
export type DraftProposalListResponse = z.infer<typeof DraftProposalListResponse>;

export const DecideProposalRequest = z.strictObject({
  /** Verilmeyen hunk `pending` kalır (öneri açık kalır). */
  decisions: z
    .array(
      z.strictObject({ hunkId: ProposalHunk.shape.id, decision: z.enum(['accept', 'reject']) }),
    )
    .min(1)
    .max(200),
  /** Kullanıcının gördüğü taslak yinelemesi. */
  baseIteration: z.number().int().positive(),
});
export type DecideProposalRequest = z.infer<typeof DecideProposalRequest>;

/** Kararın sonucu: birleşti, çakıştı ya da değişiklik olmadı. */
export const DraftMergeResult = z.object({
  outcome: z.enum(['merged', 'conflict', 'no_change']),
  draft: WorkspaceDraft,
  proposal: DraftProposal,
  conflicts: z
    .array(
      z.object({
        hunkId: ProposalHunk.shape.id,
        reason: z.enum(['overlapping_user_edit', 'base_changed']),
      }),
    )
    .max(200),
});
export type DraftMergeResult = z.infer<typeof DraftMergeResult>;

/**
 * §8 "bu kontrolleri tüm QA skill'lerimiz için önerilen standart yap" (paket C):
 * `POST /api/skills/standard-proposals` (`StandardProposalRequest`) → 202
 * `StandardProposalResponse`. Her skill için AYRI bir skill taslağı açılır; kalıcı yazım yine
 * kullanıcı onayıyla, skill başına (K-146). Hiçbir kayıtlı skill doğrudan değişmez.
 */
export const StandardProposalRequest = z.strictObject({
  conversationId: Id,
  skills: z.array(DefinitionName).min(1).max(20),
  instruction: z.string().trim().min(1).max(4000),
  /** Kaynak bileşim (kuralları buradan alınır); yoksa yalnız talimat. */
  compositionId: Id.optional(),
});
export type StandardProposalRequest = z.infer<typeof StandardProposalRequest>;

export const StandardProposalResponse = z.object({
  items: z
    .array(
      z.object({
        skill: DefinitionName,
        /** Açılan taslak; skill bulunamadı ya da yerleşik/geçersizse null ve `reason` dolu. */
        draftId: Id.nullable(),
        reason: z.enum(['missing', 'invalid', 'archived']).nullable(),
      }),
    )
    .max(20),
});
export type StandardProposalResponse = z.infer<typeof StandardProposalResponse>;
