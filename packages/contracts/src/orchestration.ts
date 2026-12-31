import { z } from 'zod';
import { GraphTaskId, Id, Timestamp } from './common.ts';
import { DefinitionIssue, DefinitionName } from './definition.ts';
import { AgentCapability, StudioTool, TaskType } from './agent.ts';
import { ProviderKind } from './provider.ts';
import {
  KnowledgeBasis,
  KnowledgePlanSource,
  KnowledgeRefLabel,
  KnowledgeUncertainty,
} from './knowledge-refs.ts';

/**
 * Otomatik ajan ve skill seçimi. İki adım, ikisi de açıklanabilir:
 *  1. `signals`: tanımlardaki üst veriyle (görev türü, alan, etiket, yetenek, araç) yapılan
 *     kural tabanlı eşleşme. Sayısal "başarı puanı" DEĞİLDİR; eşleşen ölçütlerin listesidir.
 *  2. Yönlendirici ajan (gerçek model çağrısı) bu adaylardan seçer ve gerekçesini yazar;
 *     seçim katalogla doğrulanır (var olmayan ajan/skill reddedilir).
 */
export const MatchSignal = z.object({
  criterion: z.enum([
    'task_type',
    'domain',
    'tag',
    'capability',
    'tool',
    'supported_agent',
    'keyword',
  ]),
  value: z.string().max(120),
});
export type MatchSignal = z.infer<typeof MatchSignal>;

/**
 * FAZ 8 §6 (K-249): bir ajanın DOĞRULANMIŞ geçmiş başarımı. Yalnız sayılardır, puan değildir
 * (K-045 sürer): sunucu `agent_runs`, test sonuçları, geri çekmeler (K-057) ve bağımsız inceleme
 * kararlarından sayar (paket B). Pencere içinde hiç çalıştırma yoksa `runs` 0'dır; arayüz
 * "henüz veri yok" gösterir, tahmin üretmez.
 */
export const AgentPerformance = z.object({
  agentId: DefinitionName,
  window: z.object({ from: Timestamp.nullable(), to: Timestamp }),
  runs: z.object({
    total: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    interrupted: z.number().int().nonnegative(),
  }),
  /** Ajanın yürüttüğü testlerin sunucu sonuçları. */
  cases: z.object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    inconclusive: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
    /** Geri çekilen (`test_error`) başarısızlıklar: ajanın kendi yanlış beklentisi. */
    retracted: z.number().int().nonnegative(),
  }),
  /** Bağımsız incelemenin (§12) bu ajanın testleri için kararları. */
  reviews: z.object({
    confirmed: z.number().int().nonnegative(),
    disputed: z.number().int().nonnegative(),
    inconclusive: z.number().int().nonnegative(),
  }),
  medianDurationMs: z.number().int().nonnegative().nullable(),
});
export type AgentPerformance = z.infer<typeof AgentPerformance>;

/**
 * FAZ 8 §6 (K-249): seçim gerekçesinin yapılandırılmış hâli. `summary` arayüzde gösterilen kısa,
 * anlaşılır tek cümledir; diğer alanlar ölçüt başına ayrıntıdır. Sayısal puan yoktur.
 */
export const AgentSelectionRationale = z.object({
  summary: z.string().max(200),
  taskTypes: z.array(TaskType).max(TaskType.options.length),
  domain: z.string().max(80).nullable(),
  capabilities: z.object({
    matched: z.array(AgentCapability).max(AgentCapability.options.length),
    missing: z.array(AgentCapability).max(AgentCapability.options.length),
  }),
  model: z.object({
    provider: ProviderKind.nullable(),
    model: z.string().max(200).nullable(),
    /** `preferred`: tanımın yeğlediği model; `default`: sağlayıcının varsayılanı; `unsupported`: sağlayıcı ajanın araçlarını veremiyor. */
    fit: z.enum(['preferred', 'default', 'unsupported']),
  }),
  tools: z.object({
    /** Görevin gerektirdiği ve ajanın kullanabileceği araçlar (tanım ∩ çalışan). */
    granted: z.array(StudioTool).max(StudioTool.options.length),
    /** Görevin gerektirdiği ama ajanın tanımında olmayan ya da bu sunucuda çalışmayan araçlar. */
    missing: z.array(StudioTool).max(StudioTool.options.length),
  }),
  environment: z.object({
    status: z.enum(['not_needed', 'ready', 'needs_approval', 'missing']),
    environmentId: Id.nullable(),
  }),
  permissions: z.object({
    /** Ajan veri değiştirebilecek araç taşıyor ve ortam yazmaya izin veriyor. */
    writes: z.boolean(),
    /** Kayıt ya da yazma için kullanıcı onayı gerekecek (K-146). */
    needsApproval: z.boolean(),
    /**
     * FAZ 8 (eklemeli, paket B, K-252): ajan şirket bilgisini okuyabilir: tanımında
     * `knowledge.recall` var ve bilgi geçidi bu sunucuda çalışıyor. Eski kayıtlarda yok.
     */
    knowledge: z.boolean().optional(),
  }),
  skills: z.object({
    compatible: z.array(DefinitionName).max(20),
    incompatible: z
      .array(
        z.object({
          name: DefinitionName,
          reason: z.enum(['missing', 'invalid', 'archived', 'unsupported_agent', 'capability_gap']),
        }),
      )
      .max(20),
  }),
  /** Doğrulanmış geçmiş başarım; veri yoksa null. */
  performance: AgentPerformance.nullable(),
});
export type AgentSelectionRationale = z.infer<typeof AgentSelectionRationale>;

export const SelectedAgent = z.object({
  agentId: DefinitionName,
  name: z.string(),
  reason: z.string().max(600),
  signals: z.array(MatchSignal),
  /** Bu görev için ajana düşen iş. */
  responsibility: z.string().max(400),
  /** FAZ 8 (eklemeli, paket B yazar): yapılandırılmış gerekçe. FAZ 8 öncesi seçimlerde yok. */
  rationale: AgentSelectionRationale.optional(),
  /**
   * FAZ 8 (eklemeli): kullanıcı bu ajanı elle seçti (önerilenin yerine). `previousAgentId`
   * önerilen ajandır. Kullanıcı değiştirmediyse yok.
   */
  override: z.object({ previousAgentId: DefinitionName, at: Timestamp }).nullable().optional(),
});
export type SelectedAgent = z.infer<typeof SelectedAgent>;

/**
 * FAZ 8 §6: görevin yürütme biçimi. `single_agent`: basit görev, tek ajan, grafik kurulmaz.
 * `task_graph`: karmaşık görev, uzmanlara dağıtılır (`TaskGraph`, graph.ts).
 */
export const SelectionMode = z.enum(['single_agent', 'task_graph']);
export type SelectionMode = z.infer<typeof SelectionMode>;

export const SelectedSkill = z.object({
  skill: DefinitionName,
  title: z.string(),
  reason: z.string().max(600),
  signals: z.array(MatchSignal),
  /** Skill'i kullanacak ajanlar. */
  agents: z.array(DefinitionName),
});
export type SelectedSkill = z.infer<typeof SelectedSkill>;

export const StepExecutability = z.enum([
  /** Bu sürümde gerçekten çalıştırılabilir (analiz, tasarım, yazım, inceleme). */
  'ready',
  /** Kullanıcıdan bilgi bekliyor. */
  'pending',
  /** Gereken araç bu sürümde yok (tarayıcı ve HTTP yürütmesi FAZ 4). */
  'blocked',
]);
export type StepExecutability = z.infer<typeof StepExecutability>;

export const TaskSelection = z.object({
  id: Id,
  conversationId: Id.nullable(),
  task: z.string(),
  taskType: TaskType,
  domain: z.string().max(80).nullable(),
  summary: z.string().max(1200),
  agents: z.array(SelectedAgent),
  skills: z.array(SelectedSkill),
  /** Görevin gerektirdiği ama hiçbir ajanda/araçta bulunmayan yetenekler. */
  missingCapabilities: z.array(
    z.object({
      capability: z.union([AgentCapability, z.string().max(80)]),
      impact: z.string().max(400),
    }),
  ),
  /** Kütüphanede karşılığı olmayan, görev için taslağı önerilen skill'ler. */
  missingSkills: z.array(
    z.object({ name: DefinitionName, purpose: z.string().max(400), draftId: Id.nullable() }),
  ),
  steps: z.array(
    z.object({
      title: z.string().max(200),
      agentId: DefinitionName.nullable(),
      executability: StepExecutability,
      note: z.string().max(400).nullable(),
    }),
  ),
  requiredInformation: z.array(z.string().max(300)),
  createdAt: Timestamp,
  /** FAZ 8 (eklemeli, paket B yazar): yürütme biçimi; FAZ 8 öncesi seçimlerde yok. */
  mode: SelectionMode.optional(),
  /** FAZ 8 (eklemeli): `task_graph` seçiminde kurulan grafik; kurulmadıysa null ya da yok. */
  graphId: Id.nullable().optional(),
});
export type TaskSelection = z.infer<typeof TaskSelection>;

/* ---------------- test planı ---------------- */

/** Senaryonun durumu. Çalıştırılmamış test asla `passed` olmaz: bu fazda hiçbir senaryo yürütülmez. */
export const ScenarioState = z.enum(['designed', 'pending', 'blocked']);
export type ScenarioState = z.infer<typeof ScenarioState>;

export const PlanScenario = z.object({
  id: z.string().max(40),
  title: z.string().max(300),
  type: z.enum(['positive', 'negative', 'boundary', 'security', 'accessibility', 'regression']),
  priority: z.enum(['critical', 'high', 'medium', 'low']),
  /** Karşıladığı gereksinim/kabul ölçütü kimlikleri. */
  covers: z.array(z.string().max(40)),
  preconditions: z.array(z.string().max(300)),
  steps: z.array(z.string().max(400)).min(1),
  expectedResult: z.string().max(600),
  state: ScenarioState,
  /** `blocked` ya da `pending` ise neden. */
  stateReason: z.string().max(300).nullable(),
  /**
   * Senaryoyu yürütmesi öngörülen ajan (FAZ 5). Verilmezse null: planın `selectedAgents`
   * listesi geçerlidir. `plan.submit` katalogla doğrular (var, geçerli, arşivde değil).
   */
  agentId: DefinitionName.nullable().default(null),
  /**
   * Senaryonun dayandığı skill ve revizyonu (FAZ 5). Verilmezse null. `plan.submit` skill'in
   * varlığını, geçerliliğini ve revizyonun bulunduğunu doğrular.
   */
  skillRef: z
    .object({ name: DefinitionName, revision: z.number().int().positive() })
    .nullable()
    .default(null),
  /**
   * FAZ 7.4 (eklemeli): senaryonun dayandığı şirket bilgisi kaynakları, bağlamdaki etiketlerle
   * (`K1`, `K2` …); yoksa atıf yok. `plan.submit` etiketleri konuşmanın kaynak defteriyle doğrular ve çözer
   * (`TestPlan.knowledgeSources`).
   */
  knowledgeRefs: z.array(KnowledgeRefLabel).max(20).optional(),
  /**
   * FAZ 7.4 (eklemeli, SUNUCU yazar; ajanın verdiği yok sayılır): atıfların dayanağı (K-226); yoksa `none`.
   * `none` ve `source` dışındaki senaryo `designed` olamaz.
   */
  knowledgeBasis: KnowledgeBasis.optional(),
});
export type PlanScenario = z.infer<typeof PlanScenario>;

export const TestPlan = z.object({
  taskUnderstanding: z.string().max(2000),
  requirements: z
    .array(
      z.object({
        id: z.string().max(40),
        text: z.string().max(600),
        testable: z.boolean(),
        /** Belirsizse ne sorulmalı. */
        ambiguity: z.string().max(400).nullable(),
      }),
    )
    .min(1),
  scope: z.object({
    inScope: z.array(z.string().max(300)),
    outOfScope: z.array(z.string().max(300)),
  }),
  /** Doğrulanmamış kabuller; gerçek bulgu değildir. */
  assumptions: z.array(z.string().max(400)),
  requiredInformation: z.array(z.string().max(400)),
  selectedAgents: z.array(DefinitionName),
  selectedSkills: z.array(DefinitionName),
  scenarios: z.array(PlanScenario).min(1),
  preconditions: z.array(z.string().max(400)),
  dependencies: z.array(z.string().max(400)),
  verificationStrategy: z.string().max(2000),
  evidenceRequirements: z.array(z.string().max(400)),
  risks: z.array(
    z.object({
      text: z.string().max(400),
      level: z.enum(['high', 'medium', 'low']),
    }),
  ),
  /**
   * FAZ 7.4 (eklemeli, SUNUCU yazar): senaryoların atıf yaptığı bilgi kaynakları, çözülmüş.
   * Ajanın verdiği değer yok sayılır; bilgi kullanılmadıysa yok.
   */
  knowledgeSources: z.array(KnowledgePlanSource).max(100).optional(),
  /**
   * FAZ 8 §9 (eklemeli, SUNUCU yazar, paket D): kaynaklar arası belirsizlikler (çelişki, yalnız
   * geçmiş hata, yalnız kod …). K-255: ajanın bildirdiği `conflict` kayıtları etiketleri doğrulanarak
   * tutulur; diğer türleri sunucu türetir, ajanın verdiği yok sayılır. Bilgi kapalıysa ya da
   * belirsizlik yoksa alan yok.
   */
  knowledgeUncertainties: z.array(KnowledgeUncertainty).max(50).optional(),
});
export type TestPlan = z.infer<typeof TestPlan>;

/* ---------------- sohbetten yazım: taslaklar ve sorular ---------------- */

export const DraftKind = z.enum(['skill', 'agent', 'plan', 'selection']);
export type DraftKind = z.infer<typeof DraftKind>;

/**
 * Sohbet sırasında ajanın ürettiği, henüz kalıcı olmayan çalışma. Sağ çalışma alanında canlı
 * gösterilir. Taslak, kayıtlı tanıma DOKUNMAZ: geçersiz bir yapay zekâ çıktısı var olan geçerli
 * dosyayı bozamaz. Kaydetme ayrı ve atomik bir adımdır.
 */
export const WorkspaceDraft = z.object({
  id: Id,
  conversationId: Id,
  kind: DraftKind,
  /** skill/agent taslağında hedef ad; plan ve seçimde null. */
  name: DefinitionName.nullable(),
  title: z.string().max(200),
  /** skill/agent: Markdown dosya metni. plan/selection: JSON metni (`TestPlan`/`TaskSelection`). */
  content: z.string(),
  /** Bir önceki taslak içeriği: "ne değişti" görünümü için. İlk taslakta null. */
  previousContent: z.string().nullable(),
  /** Var olan bir tanım düzenleniyorsa temel alınan revizyon; yeni tanımda null. */
  baseRevision: z.number().int().positive().nullable(),
  issues: z.array(DefinitionIssue),
  valid: z.boolean(),
  status: z.enum(['draft', 'saved', 'discarded']),
  /** Kaç kez güncellendi. */
  iteration: z.number().int().positive(),
  /** Kaydedildiyse oluşan revizyon. */
  savedRevision: z.number().int().positive().nullable(),
  /**
   * Taslağı en son YAZAN araç çağrısının asistan iletisi (skill/ajan/plan taslakları). Seçim
   * (`POST /api/orchestration/select`) ve REST ile oluşan taslakta null. Kullanıcının elle
   * düzenlemesi, kaydetme ve atma bu değeri değiştirmez.
   */
  messageId: Id.nullable().default(null),
  updatedAt: Timestamp,
  /**
   * FAZ 8 §8 (eklemeli, paket C yazar; K-248). Son içerik yazımını kim yaptı: ajanın aracı
   * (`agent`) ya da kullanıcının elle düzenlemesi (`user`). FAZ 8 öncesi kayıtlarda yok.
   */
  lastEditor: z.enum(['agent', 'user']).optional(),
  /** FAZ 8 (eklemeli): karar bekleyen öneri sayısı (`DraftProposal.status = 'open'`). */
  openProposals: z.number().int().nonnegative().optional(),
  /** FAZ 8 (eklemeli): bu skill taslağını üreten bileşim (`ComposedSkill.id`); yoksa null/yok. */
  compositionId: Id.nullable().optional(),
});
export type WorkspaceDraft = z.infer<typeof WorkspaceDraft>;

/** Bir taslağın tutulan en çok sürüm sayısı; daha eskisi düşer. */
export const WORKSPACE_DRAFT_REVISIONS_MAX = 20;

/**
 * Taslağın bir sürümü (FAZ 5). İçeriği değiştiren her yazım (ajanın aracı, kullanıcının elle
 * düzenlemesi) bir sürümdür; aynı içeriğin yeniden yazılması sürüm oluşturmaz.
 */
export const WorkspaceDraftRevision = z.object({
  draftId: Id,
  /** `WorkspaceDraft.iteration` değeri; taslak içinde artan ve tekildir. */
  iteration: z.number().int().positive(),
  content: z.string(),
  valid: z.boolean(),
  /** O sürümdeki doğrulama bulgularının sayısı (her önem düzeyi). */
  issueCount: z.number().int().nonnegative(),
  updatedAt: Timestamp,
  /** FAZ 8 (eklemeli): sürümü yazan; FAZ 8 öncesi sürümlerde yok. */
  author: z.enum(['agent', 'user']).optional(),
});
export type WorkspaceDraftRevision = z.infer<typeof WorkspaceDraftRevision>;

/** Ajanın kullanıcıya sorduğu yapılandırılmış soru (`user.ask`).
 * Yanıt `POST /api/questions/:id/answer` ile verilir (her tür için geçerli; `secret` ve
 * `environment` yalnız bu yolla). Yalnız `text` sorulardan oluşan soru, eskisi gibi
 * `questionId` taşıyan bir kullanıcı iletisiyle de yanıtlanabilir.
 */
export const AgentQuestion = z.object({
  id: Id,
  conversationId: Id,
  messageId: Id,
  agentId: DefinitionName,
  questions: z
    .array(
      z.object({
        id: z.string().max(40),
        text: z.string().max(400),
        /** Boşsa serbest metin. */
        options: z.array(z.string().max(200)).max(8),
        multiple: z.boolean(),
        /**
         * FAZ 4. `secret`: yanıt gizli girdidir; sohbete, olaya ve loga yazılmaz, koşunun
         * bellekteki kasasına `secretName` adıyla konur. `environment`: ortam onayı; yanıt
         * `environment` alanındaki adres için izin (ve yazma izni) verir.
         */
        kind: z.enum(['text', 'secret', 'environment']).default('text'),
        secretName: z
          .string()
          .regex(/^[A-Z][A-Z0-9_]{0,39}$/)
          .optional(),
        /**
         * K-369 (eklemeli). `oneTime`: tek kullanımlık kod (SSO / e-posta kodu); kasaya hiç
         * yazılmaz, her seferinde sorulur. `rejected`: ajan, kasadaki değerle giriş reddedildiği
         * için aynı adı yeniden soruyor. `vault`: sunucunun yazdığı hedef; yanıt bu ortamın
         * kasasına `entry` adıyla da yazılır (`overwrites`: o ad kasada var, üzerine yazılır).
         * Alan yoksa değer yalnız koşuya gider.
         */
        oneTime: z.boolean().optional(),
        rejected: z.boolean().optional(),
        vault: z
          .object({
            environmentId: z.string().max(100),
            environmentName: z.string().max(200),
            entry: z.string().max(64),
            overwrites: z.boolean(),
          })
          .optional(),
        /**
         * Yalnız yanıtlanmış `secret` maddesinde: kullanıcı bu bilginin kendisinde olmadığını
         * söyledi (`AnswerQuestionRequest.answers[].declined`). Sunucu soruyu kapatırken yazar;
         * değer taşımaz. Alan yoksa gizli girdi verilmiştir.
         */
        declined: z.literal(true).optional(),
        environment: z
          .object({
            baseUrl: z.url().max(300),
            wantsWrites: z.boolean(),
            /**
             * FAZ 7 (eklemeli). Onayı istenen adresin sunucusu konuşmanın Jira kaydının metninde
             * (özet, açıklama, kriter, okunan yorum ya da ilişkili kayıt özeti) geçiyor: adres
             * kullanıcıdan değil kayıttan gelmiş olabilir. Arayüz kartta `jiraNote` ile uyarır.
             */
            fromJiraText: z.boolean().optional(),
            jiraNote: z.string().max(300).optional(),
          })
          .optional(),
        /**
         * FAZ 7.1 E-04 (eklemeli). Kayıt onayı sorusu: ajan `user.ask` ile bir taslağın
         * kaydına onay istedi. Seçenekleri sunucu koyar (`Kaydet` / `Kaydetme`); `Kaydet`
         * yanıtı yalnız bu taslağın bu yinelemesini (`iteration`) kaydetmeye izin verir.
         * FAZ 7.2'den (K-179) beri onay sorusu `user.ask` çağrısının tek sorusudur.
         */
        approval: z
          .object({
            kind: z.enum(['skill', 'agent']),
            draftId: Id,
            name: DefinitionName,
            iteration: z.number().int().positive(),
            /**
             * FAZ 7.2 (K-179, eklemeli). Kayıt sorulduğu anda yapılsaydı oluşacak revizyon
             * (yeni tanımda 1). Arada başka bir kayıt olursa kayıt "tanım değişti" diye
             * reddedilir; bu değer o zaman bayattır. FAZ 7.2 öncesi sorularda yok.
             */
            targetRevision: z.number().int().positive().optional(),
            /**
             * FAZ 7.2 (K-179, eklemeli). Kaydın yerini alacağı kayıtlı revizyon; yeni tanımda
             * null ("yeni"). Arayüz "eski → yeni" gösterir. FAZ 7.2 öncesi sorularda yok.
             */
            currentRevision: z.number().int().positive().nullable().optional(),
            /**
             * FAZ 7.2 (K-179, eklemeli). Taslağın araç ve skill adları (yalnız ad, içerik
             * yok). Skill taslağında `tools` = `allowed-tools`, `skills` boş; ajan taslağında
             * `tools` = `allowedTools`, `skills` = atanmış skill'ler.
             */
            tools: z.array(z.string().max(80)).max(40).optional(),
            skills: z.array(DefinitionName).max(20).optional(),
            /**
             * FAZ 7.2 (K-179, eklemeli). Soru yanıtlanınca sunucunun seçilen seçenekten
             * yazdığı karar: `Kaydet` → `approve`, `Kaydetme` → `reject`. İleti metni
             * yorumlanmaz. Açık ya da kapatılmış soruda ve FAZ 7.2 öncesi yanıtlarda yok.
             * `skill.save` / `agent.save` onayı yalnız bu alandan okur.
             */
            decision: z.enum(['approve', 'reject']).optional(),
            /**
             * FAZ 7.3 (eklemeli; K-180 ile aynı kural). Kararı taşıyan yanıt iletisi sonradan
             * düzenlenip yerine yenisi gönderildiyse (K-144) sunucunun bunu gördüğü an. Dolu
             * olan karar artık hiçbir şeyi onaylamaz ya da reddetmez: kayıt kapısı onu yok sayar,
             * arayüz kartta "geçersiz kaldı" gösterir. Hiç geçersiz kalmamışsa yok ya da null.
             */
            decisionSupersededAt: Timestamp.nullable().optional(),
          })
          .optional(),
      }),
    )
    .min(1)
    .max(6),
  status: z.enum(['open', 'answered', 'dismissed']),
  /** Yanıt olarak gönderilen kullanıcı iletisi. */
  answerMessageId: Id.nullable(),
  /** FAZ 4: soruyu soran test koşusu; yanıt gelince koşu kaldığı yerden sürer. */
  testRunId: Id.nullable().default(null),
  createdAt: Timestamp,
  /**
   * FAZ 8 §4 (eklemeli, paket A yazar; K-246). Soruyu bir alt ajan `task.needs_input` ile
   * sordu: soru grafiğin bu görevine bağlıdır, `agentId` soran alt ajandır, `askedByAgentRunId`
   * onun (bitmiş) çalıştırmasıdır. Yanıt gelince YALNIZ bu görev yeniden yürür; öteki görevler
   * beklemez. Doğrudan `user.ask` sorusunda üçü de yok ya da null.
   */
  graphId: Id.nullable().optional(),
  graphTaskId: GraphTaskId.nullable().optional(),
  askedByAgentRunId: Id.nullable().optional(),
  /**
   * K-352: the asking run waits for the answer inside its tool call (skill mode). The answer then
   * goes through `POST /api/questions/:id/answer` even while the conversation is busy and does not
   * become a chat message (`userMessageId: null`). Live state, never stored; absent = false.
   */
  waiting: z.boolean().optional(),
  /**
   * K-354: soran çalıştırma yanıtı araç çağrısının içinde bekliyorsa beklemenin kendiliğinden
   * biteceği an (sohbet yolunda `waiting` ile birlikte; grafik görevinin sorusunda da dolar).
   * Canlı durum, saklanmaz; yoksa bekleyen yok.
   */
  waitingUntil: Timestamp.optional(),
});
export type AgentQuestion = z.infer<typeof AgentQuestion>;

/**
 * FAZ 8 §4 (K-246): alt ajanın kullanıcıdan istediği bilgi (`task.needs_input` aracının girdisi).
 * Yalnız `text`, `secret` ve `environment` soruları; kayıt onayı (`approval`) alt ajandan
 * sorulamaz. Sunucu bunu `AgentQuestion`'a çevirir (seçenekler, gizli girdi ve ortam kuralları
 * `user.ask` ile aynı). Çalıştırma bu araçla BİTER; yanıt geldiğinde görev, yanıtlar ve
 * `partialOutput` ile yeni bir denemede yeniden başlar.
 */
export const DelegateNeedsInput = z.strictObject({
  reason: z.string().min(1).max(400),
  questions: z
    .array(
      z.strictObject({
        id: z.string().max(40),
        text: z.string().min(1).max(400),
        options: z.array(z.string().max(200)).max(8).default([]),
        multiple: z.boolean().default(false),
        kind: z.enum(['text', 'secret', 'environment']).default('text'),
        secretName: z
          .string()
          .regex(/^[A-Z][A-Z0-9_]{0,39}$/)
          .optional(),
        /** K-369: tek kullanımlık kod (kasaya yazılmaz) / kasadaki değer reddedildi. */
        oneTime: z.boolean().optional(),
        rejected: z.boolean().optional(),
        environment: z
          .strictObject({ baseUrl: z.url().max(300), wantsWrites: z.boolean() })
          .optional(),
      }),
    )
    .min(1)
    .max(6),
  /** O ana dek yapılanın kısa özeti; yeniden başlayan denemeye verilir. */
  partialOutput: z.string().max(4000).nullable().default(null),
});
export type DelegateNeedsInput = z.infer<typeof DelegateNeedsInput>;
