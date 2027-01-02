import { z } from 'zod';
import { GraphTaskId, Id, JiraIssueKey, Timestamp } from './common.ts';
import { DraftId, PreferenceKey, PreferenceScope, RunQueueState } from './api.ts';
import {
  GraphCounts,
  GraphStatus,
  GraphTaskReasonCode,
  GraphTaskStatus,
  GraphWaitingOn,
} from './graph.ts';
import {
  CompositionCounts,
  CompositionStage,
  CompositionStatus,
  DraftProposalStatus,
} from './composition.ts';
import { ReviewStatus, ReviewVerdict } from './review.ts';
import { WorkspaceViewKind, WorkspaceViewReason, WorkspaceViewSuggestion } from './workspace.ts';
import { Verdict } from './status.ts';
import { MessageError, MessageRole, MessageUsage } from './conversation.ts';
import { DefinitionName } from './definition.ts';
import {
  AssertionStatus,
  EvidenceType,
  RunState,
  RunStep,
  StepStatus,
  TestResult,
} from './execution.ts';
import { KnowledgeSyncStatus } from './knowledge.ts';
import { KnowledgeActivity } from './knowledge-gateway.ts';
import { ToolErrorCode } from './agent.ts';
import { AccountAcquireCode } from './account.ts';
import { AppAcquireCode, AppBuildState } from './app-build.ts';
import { RunSourceReadPayload } from './run-source.ts';
import { ProviderKind } from './provider.ts';
import { NarrativeStatus } from './report.ts';

/** Zarf şemasının sürümü; kalıcı olay günlüğü (FAZ 2) bununla göç ettirilir. */
export const EVENT_SCHEMA_VERSION = 1;

/**
 * FAZ 5'te zarfa eklenen kimlik alanı. Sunucu her yeni olayda doldurur (bilinmiyorsa null);
 * FAZ 5 öncesinde günlüğe yazılmış olaylarda ayrıştırma sırasında null olur.
 */
const envelopeId = Id.nullable().default(null);
/**
 * FAZ 5'te YÜKE eklenen kimlik alanı. Sunucu her yeni olayda doldurur (bilinmiyorsa null).
 * Türü isteğe bağlıdır ki FAZ 5 öncesi kayıtlar ve elle kurulan yükler geçerli kalsın:
 * istemci `undefined` değeri null sayar (`payload.x ?? null`).
 */
const addedId = Id.nullable().optional();
const addedAgent = DefinitionName.nullable().optional();

/**
 * Her olayın ortak zarfı. `sequence` sunucuda, kayıtla aynı işlemde verilir ve kesintisiz artar.
 * `sessionId` olayın ait olduğu konuşmanın (`Conversation.id`) kimliğidir.
 *
 * `runId` ESKİ ve iki anlamlıdır: `agent.run.*`, `tool.*` ve `question.asked` olaylarında ajan
 * çalıştırmasının (`AgentRun.id`), `run.*` olaylarında test koşusunun (`TestRun.id`) kimliğidir.
 * Görünüm modeli bölümlemesi için FAZ 5'in kesin alanları kullanılır: `testRunId`, `agentRunId`,
 * `caseId`, `messageId` (hepsini sunucu yükten türetir; bkz. `docs/EVENTS.md`).
 */
const envelope = {
  v: z.literal(EVENT_SCHEMA_VERSION),
  id: Id,
  timestamp: Timestamp,
  sequence: z.number().int().nonnegative(),
  sessionId: Id.nullable(),
  runId: Id.nullable(),
  agentId: Id.nullable(),
  stepId: Id.nullable(),
  /** Olayın ait olduğu test koşusu (`TestRun.id`). */
  testRunId: envelopeId,
  /** Olayı üreten ajan çalıştırması (`AgentRun.id`). */
  agentRunId: envelopeId,
  /** Olayın ait olduğu test (`TestCase.id`). */
  caseId: envelopeId,
  /** Olayın ait olduğu ileti (`Message.id`). */
  messageId: envelopeId,
};

/**
 * Türü bilinmeyen olayı da okuyabilen gevşek zarf. İstemci tanımadığı türde olay alırsa
 * yükü yok sayar ama sıra numarasını bununla ilerletir (ileri uyumluluk).
 */
export const EventEnvelope = z.object({ ...envelope, type: z.string(), payload: z.unknown() });
export type EventEnvelope = z.infer<typeof EventEnvelope>;

function event<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ ...envelope, type: z.literal(type), payload });
}

const empty = z.object({});
const verdict = z.object({ verdict: Verdict, reason: z.string().optional() });
const failure = z.object({ verdict: z.enum(['failed', 'error']), reason: z.string().optional() });

const messageRef = { conversationId: Id, messageId: Id };
/** Asistan iletisinin ajanı ve ajan çalıştırması (FAZ 5); ajansız sohbette ikisi de null. */
const messageAgentRef = { ...messageRef, agentId: addedAgent, agentRunId: addedId };
/**
 * Araç çağrısı. Sohbet içindeyse `conversationId` + `messageId`, sohbet dışı ajan
 * çalıştırmasında ikisi de null ve `runId` doludur.
 */
const toolRef = {
  conversationId: Id.nullable(),
  messageId: Id.nullable(),
  runId: Id.nullable(),
  toolUseId: Id,
  tool: z.string(),
  /** Çağrının yapıldığı canlı test koşusu (`TestRun.id`); koşu dışında null (FAZ 5). */
  testRunId: addedId,
};
const runRef = {
  runId: Id,
  agentId: DefinitionName,
  conversationId: Id.nullable(),
  messageId: Id.nullable(),
  parentRunId: Id.nullable(),
  /** Ajan çalıştırmasının içinde çalıştığı canlı test koşusu; koşu dışında null (FAZ 5). */
  testRunId: addedId,
};

/**
 * Kesinleşmiş olaylar: `system.*`, `preferences.*`, `draft.*` (FAZ 1) ve `conversation.*`,
 * `message.*`, `runtime.*`, `session.resumed`, `tool.*` (FAZ 2), `skill.changed`, `agent.*`,
 * `workspace.draft.updated`, `question.asked`, `conversation.handoff` (FAZ 3). Kalanı TASLAKTIR: adları
 * istemden gelir, yükleri ilgili fazda kesinleşir.
 *
 * Konuşma olaylarında zarfın `sessionId` alanı konuşma kimliğidir.
 * Kalp atışı ve akış parçası (`message.delta`) olay değildir: sıra numarası tüketmez, günlüğe
 * girmez; bkz. transport.ts. Akışın kalıcı izi `message.started` ile bitiş olayıdır.
 */
export const ExecutionEvent = z.discriminatedUnion('type', [
  event('system.server.started', z.object({ version: z.string() })),
  event('preferences.updated', z.object({ scope: PreferenceScope, key: PreferenceKey })),
  event('draft.updated', z.object({ draftId: DraftId, deleted: z.boolean() })),

  /** Başlık taşımaz (kullanıcı metni olay günlüğüne girmez); istemci konuşmayı REST'ten okur. */
  event('conversation.created', z.object({ conversationId: Id })),
  /** Başlık, arşiv durumu ya da model değişti; istemci konuşmayı yeniden okur. */
  event('conversation.updated', z.object({ conversationId: Id })),
  event('conversation.deleted', z.object({ conversationId: Id })),
  /** Kullanıcı iletisi ya da sistem bildirimi eklendi. */
  event('message.created', z.object({ ...messageRef, role: MessageRole })),
  /** Asistan yanıtı başladı; parçaları `message.delta` taşıma iletileriyle gelir. */
  event(
    'message.started',
    z.object({ ...messageAgentRef, replyTo: Id.nullable(), providerKind: ProviderKind }),
  ),
  event(
    'message.completed',
    z.object({
      ...messageAgentRef,
      stopReason: z.string().nullable(),
      usage: MessageUsage.nullable(),
    }),
  ),
  event('message.failed', z.object({ ...messageAgentRef, error: MessageError })),
  /**
   * #653: sağlayıcı geçici bir hatayı (429/529, bağlantı) kendi içinde yeniden deniyor; yanıt
   * sürüyor. `attempt` / `maxAttempts`: kaçıncı deneme, en çok kaç. `delayMs`: denemeden önceki
   * bekleme. `status`: HTTP durumu (bağlantı hatasında null). Kalıcı izi yoktur: yanıtın sonraki
   * parçası ya da bitişi gelince satır kalkar.
   */
  event(
    'message.retrying',
    z.object({
      ...messageAgentRef,
      attempt: z.number().int().positive(),
      maxAttempts: z.number().int().positive(),
      delayMs: z.number().int().nonnegative(),
      status: z.number().int().nullable(),
    }),
  ),
  event(
    'message.cancelled',
    z.object({ ...messageAgentRef, reason: z.enum(['user', 'timeout', 'shutdown']) }),
  ),
  /** Yeniden deneme ya da düzenleme sonrası iletilerin yerine yenisi geçti. */
  event('message.superseded', z.object({ conversationId: Id, messageIds: z.array(Id) })),
  /** Sağlayıcı durumu değişti; istemci `GET /api/providers` ile yeniden okur. */
  event('runtime.connected', z.object({ providerKind: ProviderKind })),
  event(
    'runtime.disconnected',
    z.object({ providerKind: ProviderKind, reason: z.string().optional() }),
  ),
  event(
    'runtime.rate_limited',
    z.object({ providerKind: ProviderKind, resetsAt: Timestamp.nullable() }),
  ),
  /**
   * Konuşma, sağlayıcı oturumu sürdürülerek devam etti. `native`: sağlayıcının kendi oturumu.
   * `reconstructed`: oturum bulunamadı, bağlam saklı geçmişten yeniden kuruldu.
   */
  event(
    'session.resumed',
    z.object({ conversationId: Id, mode: z.enum(['native', 'reconstructed']) }),
  ),
  event('tool.started', z.object({ ...toolRef, summary: z.string() })),
  event('tool.completed', z.object(toolRef)),
  /** `code` (eklemeli): aracın verdiği makine okunur hata kodu (`ToolCallRecord.code` ile aynı). */
  event(
    'tool.failed',
    z.object({ ...toolRef, message: z.string(), code: ToolErrorCode.optional() }),
  ),
  /** Ajan izni olmayan (ya da bu sürümde bulunmayan) bir araç istedi; çağrı çalıştırılmadı. */
  event('tool.denied', z.object({ ...toolRef, reason: z.string() })),

  /* ---- FAZ 3: ajanlar, skill'ler, taslaklar ---- */
  /** Tanım dosyası değişti (kayıt, geri dönüş, arşiv, silme); istemci REST'ten yeniden okur. */
  event(
    'skill.changed',
    z.object({ name: DefinitionName, revision: z.number().int().positive().nullable() }),
  ),
  event(
    'agent.changed',
    z.object({ agentId: DefinitionName, revision: z.number().int().positive().nullable() }),
  ),
  event('agent.run.started', z.object(runRef)),
  event('agent.run.completed', z.object(runRef)),
  event('agent.run.failed', z.object({ ...runRef, error: MessageError })),
  /** `shutdown`: sunucu kapandı ya da çöktü; kayıt `interrupted` durumundadır. */
  event('agent.run.cancelled', z.object({ ...runRef, reason: z.enum(['user', 'shutdown']) })),
  /** Sohbetteki taslak oluştu ya da değişti; içerik `GET /api/workspace-drafts/:id` ile okunur. */
  event(
    'workspace.draft.updated',
    z.object({
      draftId: Id,
      conversationId: Id,
      kind: z.enum(['skill', 'agent', 'plan', 'selection']),
      iteration: z.number().int().positive(),
      status: z.enum(['draft', 'saved', 'discarded']),
      /** Taslağı en son yazan araç çağrısının asistan iletisi (`WorkspaceDraft.messageId`). */
      messageId: addedId,
    }),
  ),
  /* ---- FAZ 4: test koşusu. Yük yalnız kimlik ve durum taşır; içerik REST'ten okunur. ---- */
  event(
    'run.created',
    z.object({
      runId: Id,
      conversationId: Id.nullable(),
      /** Koşuyu başlatan ajan çalıştırması (`TestRun.agentRunId`); modelsiz yeniden koşuda null. */
      agentRunId: addedId,
    }),
  ),
  event(
    'run.state',
    z.object({
      runId: Id,
      conversationId: Id.nullable(),
      state: RunState,
      pausePending: z.boolean(),
      result: TestResult.nullable(),
      agentRunId: addedId,
      /** K-390: koşunun adı "Kısmen geçti" (`TestRun.partialPass`); yalnız doğruyken yazılır. */
      partialPass: z.boolean().optional(),
    }),
  ),
  /**
   * K-466: konuşmanın testi sıraya girdi, sıradaki yeri değişti ya da bekleme bitti (`queue` null).
   * Başlamayı bekleyen testin koşu kaydı henüz yoktur. İlk okuma `ConversationDetail.queue`.
   */
  event('run.queue', z.object({ conversationId: Id, queue: RunQueueState.nullable() })),
  event(
    'run.case.updated',
    z.object({
      runId: Id,
      caseId: Id,
      state: z.enum(['pending', 'running', 'finished']),
      result: TestResult.nullable(),
      /** Testi yürüten ajan (`TestCase.agentId`). */
      agentId: addedAgent,
    }),
  ),
  event(
    'run.step.updated',
    z.object({
      runId: Id,
      stepId: Id,
      caseId: Id.nullable(),
      index: z.number().int(),
      status: StepStatus,
      /** Adımı yürüten ajan (`RunStep.agentId`). */
      agentId: addedAgent,
      /** Adımın türü ve aracı (`RunStep.kind`, `RunStep.tool`); FAZ 5 öncesi kayıtlarda yok. */
      kind: RunStep.shape.kind.nullable().optional(),
      tool: z.string().max(60).nullable().optional(),
    }),
  ),
  event(
    'run.assertion.recorded',
    z.object({
      runId: Id,
      caseId: Id,
      assertionId: Id,
      status: AssertionStatus,
      /** Doğrulamayı üreten adım (`Assertion.stepId`). */
      stepId: addedId,
    }),
  ),
  event(
    'run.evidence.added',
    z.object({
      runId: Id,
      evidenceId: Id,
      type: EvidenceType,
      /** Kanıtın testi, adımı ve ajanı (`Evidence.caseId | stepId | agentId`). */
      caseId: addedId,
      stepId: addedId,
      agentId: addedAgent,
    }),
  ),
  /** Yeni canlı kare hazır. Kalıcı günlüğe yazılmaz; görüntü `GET /api/test-runs/:id/frame`. */
  event(
    'run.frame',
    z.object({
      runId: Id,
      sequence: z.number().int(),
      capturedAt: Timestamp,
      url: z.string().max(2000),
      title: z.string().max(300),
      /** Oturumda gizli girdi çözüldü: kare gizli değer gösterebilir; arayüz kendiliğinden açmaz. */
      sensitive: z.boolean().default(false),
      /** `false`: tarayıcı bağlamı kapandı; bu bildirim yeni kare değil, son karenin durumudur. */
      browserOpen: z.boolean().default(true),
    }),
  ),
  event(
    'run.instruction',
    z.object({ runId: Id, instructionId: Id, status: z.enum(['queued', 'delivered', 'expired']) }),
  ),
  event('environment.changed', z.object({ environmentId: Id })),
  /** K-332 (FAZ 9 B): dış MCP bağlantısı eklendi, değişti, gizli girdisi yazıldı ya da silindi. */
  event('mcp.connection.changed', z.object({ connectionId: Id, deleted: z.boolean() })),
  /**
   * K-333: test sitesinde hesap edinme başladı (`running`) ya da bitti. Yük yalnız kimlik ve kod
   * taşır: kullanıcı adı, parola ve belirteç olay günlüğüne girmez; istemci kaydı REST'ten okur.
   */
  event(
    'account.acquisition.changed',
    z.object({
      acquisitionId: Id,
      environmentId: Id,
      agentRunId: Id.nullable(),
      conversationId: Id.nullable(),
      state: z.enum(['running', 'finished', 'interrupted']),
      code: AccountAcquireCode.nullable(),
    }),
  ),
  /**
   * Mobil Bitrise: `app.acquire` başladı (`running`) ya da bitti. Yük yalnız kimlik, durum ve kod
   * taşır; build, cihaz ve iş bilgisini istemci REST'ten okur.
   */
  event(
    'app.build.changed',
    z.object({
      appBuildId: Id,
      agentRunId: Id.nullable(),
      conversationId: Id.nullable(),
      state: AppBuildState,
      code: AppAcquireCode.nullable(),
    }),
  ),
  /**
   * K-441: bir Jira işinin bir kaynağı (ek, Figma, Zeplin) okundu ya da okunamadı. Yük ad, adres
   * ve içerik taşımaz: iş anahtarı, tür, boyut, süre, sonuç.
   */
  event('run.source.read', RunSourceReadPayload),

  /*
   * FAZ 7: Jira (`docs/JIRA.md`). Yükler yalnız kimlik taşır: kayıt metni, belirteç ve hesap
   * bilgisi olay günlüğüne girmez; istemci içeriği REST'ten okur.
   */
  event('jira.connection.changed', z.object({ connectionId: Id, deleted: z.boolean() })),
  /** Kayıt okundu (yeni, değişmez okuma kaydı). */
  event(
    'jira.issue.read',
    z.object({
      readId: Id,
      connectionId: Id,
      issueKey: JiraIssueKey,
      conversationId: Id.nullable(),
      changedSincePrevious: z.boolean(),
    }),
  ),
  /** Konuşmanın Jira bağlamı değişti (odak, öneri, soru, ilişkili kayıtlar). */
  event(
    'jira.context.changed',
    z.object({
      conversationId: Id,
      /** Eklemeli: odak başka bir kayda geçtiyse eski ve yeni anahtar (arayüz bildirir). */
      focusChange: z.object({ from: JiraIssueKey, to: JiraIssueKey }).nullable().optional(),
    }),
  ),
  /** Koşu bir kaydın değişmez kopyasına bağlandı. */
  event('jira.run.linked', z.object({ runId: Id, readId: Id, issueKey: JiraIssueKey })),
  event(
    'jira.defect.changed',
    z.object({
      draftId: Id,
      runId: Id,
      status: z.enum(['draft', 'cancelled', 'published']),
    }),
  ),
  event(
    'jira.write.changed',
    z.object({
      approvalId: Id,
      draftId: Id,
      status: z.enum(['approved', 'executing', 'ambiguous', 'consumed', 'invalidated', 'failed']),
    }),
  ),
  /**
   * FAZ 7.3: bilgi kaynağı eklendi, değişti ya da silindi (`deleted`); kaynağın bir belgesi
   * kullanıcı tarafından çıkarıldı ya da geri alındı da bu olayla duyurulur.
   */
  event('knowledge.source.changed', z.object({ sourceId: Id, deleted: z.boolean() })),
  /**
   * FAZ 7.3: sahibin beyan ettiği LLM profili değişti (`PUT /api/knowledge/profile`). Yük boş;
   * güncel durum `GET /api/knowledge/health`. K-244: bir bilgi sorgusu Hindsight'a ulaşılabilirliğin
   * değiştiğini gördüğünde de (bağlantı hatası ya da yeniden yanıt) yayımlanır: sağlık ve geçit
   * durumu (`GET /api/knowledge/gateway/status`) yeniden okunur.
   */
  event('knowledge.profile.changed', z.object({})),
  /**
   * FAZ 7.3: eşitleme koşusunun durumu ya da ilerlemesi değişti. Yalnız sayı ve kimlik; belge
   * içeriği ve başlığı yok. Ayrıntı `GET /api/knowledge/runs/:id`.
   */
  event(
    'knowledge.sync.changed',
    z.object({
      runId: Id,
      sourceId: Id,
      status: KnowledgeSyncStatus,
      done: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
    }),
  ),
  /**
   * FAZ 7.4: görev akışının bilgi aşaması (Bilgi kaynakları paneli). Yalnız kimlik, aşama, kod ve
   * sayı; bilgi metni, başlık, sorgu yok. Zarfın `sessionId` alanı konuşma, `agentRunId` çalıştırma.
   */
  event('knowledge.activity', KnowledgeActivity),
  /**
   * FAZ 7.4: bir konuşmanın (ya da çalıştırmanın) kullandığı kaynaklar ya da planın bilgi bağları
   * değişti. Ayrıntı `GET /api/knowledge/conversations/:id`, `/api/knowledge/usage`,
   * `/api/knowledge/trace/*`.
   */
  event(
    'knowledge.usage.changed',
    z.object({
      conversationId: Id.nullable(),
      agentRunId: Id.nullable(),
      /** Bilgi bağları yazılan plan taslağı; yoksa null. */
      draftId: Id.nullable(),
    }),
  ),
  /** FAZ 7.4: bilgi ayarı değişti: konuşmanınki (`conversationId`) ya da genel varsayılan (null). */
  event('knowledge.settings.changed', z.object({ conversationId: Id.nullable() })),
  event(
    'question.asked',
    z.object({
      questionId: Id,
      conversationId: Id,
      messageId: Id,
      /** Sorunun beklettiği koşu; koşu dışı soruda null. */
      testRunId: Id.nullable().default(null),
      /** FAZ 8 (K-246): alt ajan sorusunun grafiği ve görevi; doğrudan soruda yok. */
      graphId: addedId,
      graphTaskId: GraphTaskId.nullable().optional(),
    }),
  ),
  /** Soru yanıtlandı (kullanıcı iletisiyle) ya da kapatıldı. */
  event(
    'question.answered',
    z.object({
      questionId: Id,
      conversationId: Id,
      status: z.enum(['answered', 'dismissed']),
      testRunId: Id.nullable().default(null),
      /** Sorunun kartını taşıyan asistan iletisi (`AgentQuestion.messageId`). */
      messageId: addedId,
      /** Yanıtı taşıyan kullanıcı iletisi; kapatılan soruda null. */
      answerMessageId: addedId,
    }),
  ),
  /*
   * FAZ 8 (C0, K-245 – K-249). Yükler yalnız kimlik, durum kodu ve sayı taşır: görev metni, çıktı
   * özeti, kural metni, bulgu metni olaya girmez; istemci REST'ten okur (`docs/FAZ8-CONTRACT.md`).
   * `conversationId` zarfın `sessionId`'sine, `agentRunId` / `testRunId` zarfa türetilir.
   */
  /** Grafik oluştu (`graph.submit`). Ayrıntı `GET /api/graphs/:id`. */
  event(
    'graph.created',
    z.object({
      graphId: Id,
      conversationId: Id.nullable(),
      /** Grafiği yazan orkestratör çalıştırması. */
      agentRunId: addedId,
      taskCount: z.number().int().nonnegative(),
      issueCount: z.number().int().nonnegative(),
    }),
  ),
  /** Grafiğin durumu ya da sayıları değişti. */
  event(
    'graph.updated',
    z.object({
      graphId: Id,
      conversationId: Id.nullable(),
      status: GraphStatus,
      revision: z.number().int().positive(),
      counts: GraphCounts,
    }),
  ),
  /** Bir görevin durumu değişti. Canlı ayrıntı `GET /api/graphs/:id/live`. */
  event(
    'graph.task.updated',
    z.object({
      graphId: Id,
      conversationId: Id.nullable(),
      taskId: GraphTaskId,
      status: GraphTaskStatus,
      waitingOn: GraphWaitingOn.nullable(),
      reasonCode: GraphTaskReasonCode.nullable(),
      attempt: z.number().int().nonnegative(),
      agentId: DefinitionName,
      /** Görevin o anki ajan çalıştırması; başlamamış görevde null. */
      agentRunId: Id.nullable(),
      /** Görevin kendi test koşusu; yürütmeyen görevde null. */
      testRunId: Id.nullable(),
      questionId: Id.nullable(),
      verdict: Verdict.nullable(),
      revision: z.number().int().positive(),
    }),
  ),
  /** Skill bileşiminin aşaması, durumu ya da sayıları değişti. Ayrıntı `GET /api/compositions/:id`. */
  event(
    'composition.updated',
    z.object({
      compositionId: Id,
      conversationId: Id,
      draftId: Id.nullable(),
      stage: CompositionStage.nullable(),
      status: CompositionStatus,
      revision: z.number().int().positive(),
      counts: CompositionCounts,
    }),
  ),
  /** Taslağa öneri geldi ya da öneri hakkında karar verildi (§8). */
  event(
    'workspace.draft.proposal.updated',
    z.object({
      draftId: Id,
      conversationId: Id,
      proposalId: Id,
      status: DraftProposalStatus,
      hunks: z.number().int().nonnegative(),
      accepted: z.number().int().nonnegative(),
      rejected: z.number().int().nonnegative(),
      conflicts: z.number().int().nonnegative(),
    }),
  ),
  /** Bağımsız incelemenin durumu, kararı ya da sayıları değişti. Ayrıntı `GET /api/reviews/:id`. */
  event(
    'review.updated',
    z.object({
      reviewId: Id,
      testRunId: Id,
      conversationId: Id.nullable(),
      graphId: Id.nullable(),
      status: ReviewStatus,
      verdict: ReviewVerdict.nullable(),
      round: z.number().int().positive(),
      counts: z.object({
        findings: z.number().int().nonnegative(),
        confirmed: z.number().int().nonnegative(),
        disputed: z.number().int().nonnegative(),
        inconclusive: z.number().int().nonnegative(),
        reverifyRequested: z.number().int().nonnegative(),
      }),
    }),
  ),
  /**
   * Workspace Agent yeni bir görünüm önerdi (§10). Öneri `GET /api/conversations/:id/workspace-view`
   * ile okunur; olay yalnız kimlik ve kod taşır. Kalıcı değildir (yeniden oynatılınca bayattır).
   */
  event(
    'workspace.view.suggested',
    z.object({
      conversationId: Id,
      suggestionId: Id,
      view: WorkspaceViewKind,
      source: WorkspaceViewSuggestion.shape.source,
      reason: WorkspaceViewReason,
      basedOnSequence: z.number().int().nonnegative(),
    }),
  ),
  /** Konuşmayı yürüten ajan değişti. */
  event(
    'conversation.handoff',
    z.object({
      conversationId: Id,
      fromAgentId: DefinitionName.nullable(),
      toAgentId: DefinitionName.nullable(),
      reason: z.string().max(400).nullable(),
    }),
  ),

  /*
   * ESKİ TASLAKLAR — YAYINLANMAZ. Buradan sona kadar olan türleri sunucu hiç yayınlamaz;
   * FAZ 4'ün gerçek olayları yukarıdaki `run.*` ailesidir. Arayüz bunlara abone olmamalı.
   */
  event('task.received', z.object({ text: z.string() })),
  event(
    'task.classified',
    z.object({ category: z.string(), confidence: z.number().min(0).max(1).optional() }),
  ),
  event('plan.created', z.object({ stepCount: z.number().int().nonnegative() })),
  event('step.started', z.object({ title: z.string() })),
  event('step.completed', verdict),
  event('step.failed', failure),
  event('screenshot.captured', z.object({ artifactId: Id })),
  /** `url` maskelenmiş olmalı: sorgu dizgisindeki sırlar olay günlüğüne girmez. */
  event('api.request', z.object({ method: z.string(), url: z.string() })),
  event(
    'api.response',
    z.object({ status: z.number().int(), durationMs: z.number().nonnegative() }),
  ),
  event('assertion.passed', z.object({ evidenceId: Id, summary: z.string() })),
  event('assertion.failed', z.object({ evidenceId: Id, summary: z.string() })),
  event('evidence.created', z.object({ evidenceId: Id })),
  event('user.input.required', z.object({ requestId: Id })),
  event('approval.required', z.object({ requestId: Id })),
  event('run.paused', empty),
  event('run.resumed', empty),
  event('run.cancelled', z.object({ reason: z.string().optional() })),
  event('run.completed', verdict),
  event('report.generated', z.object({ artifactId: Id })),
  /**
   * FAZ 6 (ek): koşunun Claude anlatımının durumu değişti (`generating`, `ready`, `failed`,
   * `provider_unavailable`). Ayrıntı `GET /api/test-runs/:id/report/narrative`. Zarfın
   * `testRunId` alanı koşudur; `sessionId` koşunun konuşması.
   */
  event(
    'report.narrative.updated',
    z.object({
      testRunId: Id,
      status: NarrativeStatus,
      /** Yalnız `ready` iken dolu. */
      generatedAt: Timestamp.nullable().optional(),
      model: z.string().nullable().optional(),
    }),
  ),
]);
export type ExecutionEvent = z.infer<typeof ExecutionEvent>;
export type ExecutionEventType = ExecutionEvent['type'];
export type ExecutionEventOf<T extends ExecutionEventType> = Extract<ExecutionEvent, { type: T }>;

/**
 * FAZ 8 E (eklemeli, K-256): Workspace Agent'ın görünümü yeniden türettiği kalıcı olaylar (zarfın
 * `sessionId`'si konuşma). Arayüz bir öneriyi, bu türlerden `basedOnSequence`'tan büyük sıralı bir
 * olay gördüyse bayat sayar; başka türler (araç, ileti, kare) öneriyi bayatlatmaz. Ayrıca
 * `run.step.updated` koşunun `browser` ↔ `http` adım türü değişince yeniden türetir; sık olduğu
 * için bayatlık ölçütüne girmez.
 */
export const WORKSPACE_VIEW_TRIGGER_EVENTS = [
  'run.created',
  'run.state',
  'run.assertion.recorded',
  'graph.created',
  'graph.updated',
  'graph.task.updated',
  'composition.updated',
  'workspace.draft.updated',
  'review.updated',
  'jira.context.changed',
  'jira.issue.read',
  'knowledge.activity',
  'knowledge.usage.changed',
] as const satisfies readonly ExecutionEventType[];

/**
 * Yayınlayanın verdiği kısım; v, id, timestamp ve sequence'ı olay yolu ekler. Yük, şemanın GİRDİ
 * türüdür: varsayılanı olan alanlar (FAZ 5 kimlikleri) verilmeyebilir. `testRunId`, `agentRunId`,
 * `caseId` ve `messageId` verilmezse olay yolu bunları yükten türetir.
 */
export type ExecutionEventInput = {
  [T in ExecutionEventType]: {
    type: T;
    payload: Extract<z.input<typeof ExecutionEvent>, { type: T }>['payload'];
    sessionId?: Id | null;
    runId?: Id | null;
    agentId?: Id | null;
    stepId?: Id | null;
    testRunId?: Id | null;
    agentRunId?: Id | null;
    caseId?: Id | null;
    messageId?: Id | null;
  };
}[ExecutionEventType];
