import { z } from 'zod';
import { GraphTaskId, Id, Timestamp, Version } from './common.ts';
import {
  DefinitionIssue,
  DefinitionName,
  DefinitionRevision,
  DefinitionSource,
} from './definition.ts';
import { MessageError, MessageUsage } from './conversation.ts';
import { ProviderKind } from './provider.ts';
import { ToolCallOutcome } from './account.ts';

/**
 * Ajanın kullanabileceği Studio araçları. Kapalı bir katalogdur: ajan tanımı yalnız buradan
 * seçer, platform bunun dışına çıkılmasına teknik olarak izin vermez (araç modele hiç
 * sunulmaz; yine de istenirse çağrı reddedilir ve kaydedilir).
 *
 * `browser.*` ve `http.*` FAZ 4'te gelir: tanımda yer alabilir ama `available: false` görünür
 * ve çalışma anında sunulmaz.
 */
export const StudioTool = z.enum([
  'skill.list',
  'skill.read',
  'skill.draft',
  'skill.save',
  'agent.list',
  'agent.read',
  'agent.draft',
  'agent.save',
  'agent.run',
  'conversation.handoff',
  'plan.submit',
  'user.ask',
  /* FAZ 4: gerçek yürütme (`docs/EXECUTION.md`) */
  'run.start',
  'run.case',
  'run.finish',
  'browser.open',
  'browser.observe',
  'browser.act',
  'browser.assert',
  'browser.screenshot',
  'browser.close',
  'http.request',
  'http.openapi',
  'test.compare',
  'test.verify',
  'test.judgement',
  /* FAZ 7: Jira, salt okunur (`docs/JIRA.md`) */
  'jira.issue.get',
  'jira.issue.related',
  'jira.criteria.propose',
  /* FAZ 7.4: şirket bilgisi, salt okunur, bilgi geçidinden (`docs/KNOWLEDGE.md`, K-223) */
  'knowledge.recall',
  'knowledge.source',
  /*
   * FAZ 8 (C0, K-245 – K-248). Her biri bir `ToolModule` (K-162) ile gelir; modülü bağlanana
   * dek "Modülü bağlı değil (henüz yok)" görünür ve hiçbir ajana sunulmaz.
   *  - `graph.submit`: görev grafiğini bir kez yazar (`TaskGraphSpec`, graph.ts); paket A.
   *  - `task.needs_input`: YALNIZ alt ajana sunulur; kullanıcıdan bilgi ister, çalıştırma biter,
   *    soruyu zamanlayıcı göreve bağlı açar (`DelegateNeedsInput`, K-246); paket A.
   *  - `skill.compose`: göreve özel skill bileşimini gönderir (`ComposeSkillSubmission`); paket C.
   *  - `run.read`: koşunun salt okunur özeti (`RunReadRequest`); paket F.
   *  - `review.submit`, `review.reverify`: bağımsız inceleme (`ReviewSubmission`,
   *    `ReviewReverifyInput`); paket F.
   */
  'graph.submit',
  'task.needs_input',
  'skill.compose',
  'run.read',
  'review.submit',
  'review.reverify',
  /*
   * K-333 (22.12.2026): test sitesinde hesap edinme (`account.acquire`). `ToolModule` ile gelir;
   * tanım dosyası (`STUDIO_ACCOUNT_ACQUISITION_FILE`) yoksa "bu sunucuda kapalı" görünür.
   */
  'account.acquire',
  /*
   * Mobil Bitrise (P1): Jira işinin test build'ini bulup cihaza kurar (`AppAcquireToolRequest`,
   * app-build.ts). `ToolModule` ile gelir (P4); modülü bağlanana dek "Modülü bağlı değil" görünür.
   */
  'app.acquire',
  /* K-390: köprülü mobil koşuda öteki platformun cihazına geçiş (cihaz köprüsü modülü) */
  'device.use',
]);
export type StudioTool = z.infer<typeof StudioTool>;

/**
 * Bir ajan tanımının listeleyebileceği en çok araç (FAZ 7.1 §6, E-09, K-162): kataloğun
 * tamamı. Liste tekilleştirilir (`agent-file.ts`), yani tavan yalnız "katalogda olmayan
 * araç yok" demektir; ajanın gerçek yetkisi tanımdaki listedir, çalışma anında yalnız
 * çalışan ve bağlama uygun olanlar sunulur. Önceki sabit 15, ui-test-expert'i tam doldurmuştu
 * ve gelecekteki bir bilgi aracı (`knowledge.search`) eklenemiyordu.
 */
export const AGENT_TOOLS_MAX = StudioTool.options.length;

export const ToolInfo = z.object({
  id: StudioTool,
  title: z.string(),
  description: z.string(),
  /** Bu sürümde gerçekten çalışıyor mu. */
  available: z.boolean(),
  /** Kalıcı değişiklik yapar (dosya yazar, dış sisteme dokunur). */
  mutating: z.boolean(),
  /** Hangi fazda geliyor; `available` ise null. */
  plannedPhase: z.number().int().nullable(),
  /**
   * Araç bu sürümde var ama bu sunucuda kapalı: modülü kayıtlı, yapılandırması açılmamış
   * (ör. `STUDIO_KNOWLEDGE_ENABLED` kapalıyken `knowledge.*`). Yalnız `available: false` ile
   * anlamlıdır; yoksa ya da false ise kullanılamayan araç "bu sürümde yok" demektir (K-314).
   */
  turnedOff: z.boolean().optional(),
});
export type ToolInfo = z.infer<typeof ToolInfo>;

/** Ajanın yapabildikleri; skill uyumu ve otomatik seçim bunlara bakar. */
export const AgentCapability = z.enum([
  'task_understanding',
  'orchestration',
  'requirement_analysis',
  'acceptance_criteria',
  'risk_analysis',
  'test_design',
  'test_planning',
  'ui_testing',
  'mobile_testing',
  'api_testing',
  'accessibility_review',
  'responsive_review',
  'security_review',
  'skill_authoring',
  'agent_authoring',
  'independent_review',
  'evidence_analysis',
  'reporting',
  'domain_knowledge',
  /* FAZ 8 (eklemeli): Historical Defect Analyst ve Impact Analysis Agent rolleri (§5). */
  'defect_history_analysis',
  'impact_analysis',
]);
export type AgentCapability = z.infer<typeof AgentCapability>;

export const TaskType = z.enum([
  'general',
  'requirement_analysis',
  'test_scenario_generation',
  'test_plan_generation',
  'ui_test',
  'mobile_test',
  'api_test',
  'ui_api_consistency',
  'security_review',
  'accessibility_review',
  'skill_generation',
  'skill_improvement',
  'skill_review',
  'agent_creation',
  'qa_review',
  'evidence_analysis',
  'reporting',
  /* FAZ 8 (eklemeli): yeni uzman rollerinin görevleri (§5). */
  'business_rule_analysis',
  'regression_analysis',
  'impact_analysis',
]);
export type TaskType = z.infer<typeof TaskType>;

/**
 * FAZ 8 §5 (K-249): ürünün uzman rolleri ve her rolün nasıl karşılandığı. Rol "ayrı süreç ya
 * da model çağrısı" demek değildir:
 *  - `model_agent`: kendi `AGENT.md`'si olan model ajanı;
 *  - `shared_agent`: başka bir rolle aynı ajan tanımını paylaşır (`agentId` aynıdır);
 *  - `deterministic_module`: model çağırmaz; sunucu ya da arayüz kodudur (`agentId` null).
 * `agentId` yerleşik kütüphanedeki kimliktir; kullanıcı kopyası aynı kimliği taşır. Yeni üç ajanı
 * (`business-domain-expert`, `historical-defect-analyst`, `impact-analysis-agent`) paket F yazar;
 * o dek seçim onları "bulunamadı" sayar.
 */
export const ExpertRole = z.enum([
  'qa_orchestrator',
  'requirement_analyst',
  'skill_architect',
  'ui_test_expert',
  'api_test_expert',
  'security_qa_expert',
  'business_domain_expert',
  'historical_defect_analyst',
  'impact_analysis_agent',
  'qa_reviewer',
  'evidence_analyst',
  'report_agent',
  'workspace_agent',
]);
export type ExpertRole = z.infer<typeof ExpertRole>;

export const ExpertRealization = z.enum(['model_agent', 'shared_agent', 'deterministic_module']);
export type ExpertRealization = z.infer<typeof ExpertRealization>;

export interface ExpertRoleInfo {
  readonly agentId: string | null;
  readonly realization: ExpertRealization;
  /** Rolün seçimde aranan ana yetenekleri (`AgentCapability`). */
  readonly capabilities: readonly AgentCapability[];
}

export const EXPERT_ROLES = {
  qa_orchestrator: {
    agentId: 'qa-orchestrator',
    realization: 'model_agent',
    capabilities: ['orchestration', 'task_understanding', 'test_planning'],
  },
  requirement_analyst: {
    agentId: 'requirement-analyst',
    realization: 'model_agent',
    capabilities: ['requirement_analysis', 'acceptance_criteria'],
  },
  skill_architect: {
    agentId: 'skill-architect',
    realization: 'model_agent',
    capabilities: ['skill_authoring'],
  },
  ui_test_expert: {
    agentId: 'ui-test-expert',
    realization: 'model_agent',
    capabilities: ['ui_testing', 'responsive_review', 'accessibility_review'],
  },
  api_test_expert: {
    agentId: 'api-test-expert',
    realization: 'model_agent',
    capabilities: ['api_testing'],
  },
  security_qa_expert: {
    agentId: 'security-qa-expert',
    realization: 'model_agent',
    capabilities: ['security_review'],
  },
  business_domain_expert: {
    agentId: 'business-domain-expert',
    realization: 'model_agent',
    capabilities: ['domain_knowledge', 'requirement_analysis'],
  },
  historical_defect_analyst: {
    agentId: 'historical-defect-analyst',
    realization: 'model_agent',
    capabilities: ['defect_history_analysis', 'risk_analysis'],
  },
  impact_analysis_agent: {
    agentId: 'impact-analysis-agent',
    realization: 'model_agent',
    capabilities: ['impact_analysis', 'risk_analysis'],
  },
  qa_reviewer: {
    agentId: 'qa-reviewer',
    realization: 'model_agent',
    capabilities: ['independent_review'],
  },
  evidence_analyst: {
    agentId: 'evidence-report-analyst',
    realization: 'shared_agent',
    capabilities: ['evidence_analysis'],
  },
  report_agent: {
    agentId: 'evidence-report-analyst',
    realization: 'shared_agent',
    capabilities: ['reporting'],
  },
  workspace_agent: { agentId: null, realization: 'deterministic_module', capabilities: [] },
} as const satisfies Record<ExpertRole, ExpertRoleInfo>;

export const AgentStatus = z.enum(['enabled', 'disabled', 'archived']);
export type AgentStatus = z.infer<typeof AgentStatus>;

export const AgentLimits = z.object({
  /**
   * Bir çalıştırmada modelin en çok kaç tur atabileceği (araç çağrıları dahil). Test yürüten
   * ajan her adım için bir tur harcar; bu yüzden üst sınır tasarım ajanlarınkinden yüksektir.
   */
  maxTurns: z.number().int().min(1).max(200),
  maxDurationMs: z.number().int().min(10_000).max(3_600_000),
});
export type AgentLimits = z.infer<typeof AgentLimits>;

export const AGENT_DEFAULT_LIMITS: AgentLimits = { maxTurns: 20, maxDurationMs: 600_000 };

/**
 * Ajan tanımı. Diskte `AGENT.md`: ön bilgi (bu alanlar) + gövde (`instructions`).
 * Uzmanlık yalnız addan gelmez: yönerge (alan bilgisi, yöntem, denetim listeleri, doğrulama
 * kuralları), atanmış skill'ler, izinli araçlar, çıktı biçimi ve kanıt gereksinimleri birlikte
 * ajanın gerçek davranışını belirler; çalışma zamanı bunların hepsini kullanır.
 */
export const AgentDefinition = z.object({
  id: DefinitionName,
  name: z.string().min(1).max(80),
  description: z.string().min(1).max(600),
  role: z.string().min(1).max(200),
  expertise: z.array(z.string().max(120)).max(30),
  /** `AGENT.md` gövdesi: yöntem, alan bilgisi, denetim listeleri, doğrulama kuralları. */
  instructions: z.string().max(60_000),
  /** Tavan kümenin boyudur (FAZ 8'de 18/16'dan büyüdü; eski tanımlar geçerli kalır). */
  capabilities: z.array(AgentCapability).max(AgentCapability.options.length),
  supportedTasks: z.array(TaskType).max(TaskType.options.length),
  /** İzin tavanı. Çalışma anında yalnız bunlardan `available` olanlar sunulur. */
  allowedTools: z.array(StudioTool).max(AGENT_TOOLS_MAX),
  /** Atanmış skill adları. Çalıştırmada içerikleri (güncel revizyon) ajana verilir. */
  skills: z.array(DefinitionName).max(20),
  provider: ProviderKind.nullable(),
  /** Model yeğlemesi; null ise sağlayıcının varsayılanı. */
  model: z.string().max(200).nullable(),
  /** Girdi beklentisi, serbest metin (kullanıcıya ve yönlendiriciye gösterilir). */
  inputs: z.array(z.string().max(300)).max(20),
  /** Çıktı biçimi: ajanın yanıtının taşıması gereken bölümler. */
  outputFormat: z.array(z.string().max(300)).max(20),
  qualityCriteria: z.array(z.string().max(300)).max(30),
  evidenceRequirements: z.array(z.string().max(300)).max(20),
  limits: AgentLimits,
  version: Version,
  status: AgentStatus,
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;

export const AgentSummary = AgentDefinition.omit({ instructions: true }).extend({
  source: DefinitionSource,
  valid: z.boolean(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
  /** Tanımdaki araçlardan bu sürümde çalışmayanlar (FAZ 4+). Arayüz bunu açıkça gösterir. */
  unavailableTools: z.array(StudioTool),
  /** Atanmış ama bulunamayan ya da geçersiz skill'ler; çalıştırmada kullanılmaz. */
  missingSkills: z.array(z.string()),
  updatedAt: Timestamp,
});
export type AgentSummary = z.infer<typeof AgentSummary>;

export const AgentDetail = z.object({
  agent: AgentSummary,
  definition: AgentDefinition,
  /** `AGENT.md` dosyasının tam metni. */
  markdown: z.string(),
  issues: z.array(DefinitionIssue),
  revisions: z.array(DefinitionRevision),
});
export type AgentDetail = z.infer<typeof AgentDetail>;

/* ---------------- çalıştırma ---------------- */

export const AgentRunStatus = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatus>;

/** Araç hatasının makine okunur kodu: küçük harf, rakam, alt çizgi (en çok 64). */
export const ToolErrorCode = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/);
export type ToolErrorCode = z.infer<typeof ToolErrorCode>;

export const ToolCallRecord = z.object({
  id: Id,
  tool: z.string().max(120),
  /** `denied`: ajanın izni yoktu ya da araç bu sürümde yok; çağrı ÇALIŞTIRILMADI. */
  status: z.enum(['running', 'completed', 'failed', 'denied']),
  /** Girdinin kısa, sır içermeyen özeti. */
  summary: z.string().max(300),
  detail: z.string().max(600).nullable(),
  /**
   * Gerçek koşu düzeltmesi (eklemeli). Başarısız çağrının makine okunur nedeni (ör.
   * `jira_forbidden`, `jira_auth_invalid`, `jira_rate_limited`, `jira_unavailable`). Yalnız
   * küçük harf, rakam ve alt çizgi: hiçbir dış metin ya da gizli değer taşımaz. Araç kod
   * vermediyse yok.
   */
  code: ToolErrorCode.optional(),
  /**
   * K-333 (eklemeli): aracın kayda yazdığı yapılandırılmış sonuç (ör. hesap edinmenin kodu ve
   * kullanıcı adı). Yalnız sunucunun kendi alanları; gizli değer yok. Vermeyen araçta yok.
   */
  outcome: ToolCallOutcome.optional(),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecord>;

/**
 * Bir ajanın bir görevi çalıştırması. Sohbet içindeki bir yanıtla (`messageId`) ya da başka
 * bir ajanın devriyle (`parentRunId`) ilişkili olabilir; bağımsız çalıştırmada ikisi de null.
 * Ajan kendi bağlamıyla çalışır: başka ajanların konuşma geçmişini taşımaz.
 */
export const AgentRun = z.object({
  id: Id,
  agentId: DefinitionName,
  agentName: z.string(),
  agentRevision: z.number().int().positive(),
  conversationId: Id.nullable(),
  messageId: Id.nullable(),
  parentRunId: Id.nullable(),
  taskType: TaskType,
  /** Görev metni (kullanıcının ya da devreden ajanın verdiği). */
  input: z.string(),
  status: AgentRunStatus,
  /** Çalıştırmada içeriği ajana verilen skill'ler; "seçili görünmek" değil, gerçekten verilen. */
  skills: z.array(z.object({ name: DefinitionName, revision: z.number().int().positive() })),
  /**
   * Atanmış olduğu hâlde bu çalıştırmada içeriği VERİLMEYEN skill'ler ve nedeni: bulunamadı,
   * geçersiz, arşivde ya da istem boyut sınırını aştı. Boşsa atananların hepsi verilmiştir.
   */
  skippedSkills: z
    .array(
      z.object({
        name: z.string().max(64),
        reason: z.enum(['missing', 'invalid', 'archived', 'too_large']),
      }),
    )
    .optional(),
  /** Sunulan araçlar (izin tavanı ∩ bu sürümde çalışanlar). */
  tools: z.array(StudioTool),
  providerKind: ProviderKind,
  model: z.string().nullable(),
  output: z.string().nullable(),
  /** Yapılandırılmış çıktı istenen çalıştırmalarda şemayla doğrulanmış sonuç. */
  structuredOutput: z.unknown().nullable(),
  error: MessageError.nullable(),
  toolCalls: z.array(ToolCallRecord),
  usage: MessageUsage.nullable(),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  /**
   * FAZ 8 (eklemeli, paket A yazar): çalıştırmanın ait olduğu görev grafiği ve görev
   * (`TaskGraph.id`, `GraphTask.id`). Grafik dışı çalıştırmada ve FAZ 8 öncesi kayıtlarda yok.
   */
  graphId: Id.nullable().optional(),
  graphTaskId: GraphTaskId.nullable().optional(),
});
export type AgentRun = z.infer<typeof AgentRun>;
