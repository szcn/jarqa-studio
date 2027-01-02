import { z } from 'zod';
import {
  Assertion,
  Environment,
  EnvironmentProxy,
  Evidence,
  EvidenceType,
  ExecutionPolicy,
  FailureVerification,
  LiveFrame,
  RunCounts,
  RunInstruction,
  RunState,
  RunStep,
  TestCase,
  TestPlatform,
  TestRun,
} from './execution.ts';
import { Id, Json, Timestamp } from './common.ts';
import { RerunMissingVersionMode, RerunPlan, ReportReasonCode, ReportVerdict } from './report.ts';
import { Conversation, CONVERSATION_TITLE_MAX, Message, MESSAGE_TEXT_MAX } from './conversation.ts';
import { ProviderKind, ProviderStatus } from './provider.ts';
import { UpdateKnowledgeSettingsRequest } from './knowledge-gateway.ts';
import { DefinitionIssue, DefinitionMarkdown, DefinitionName } from './definition.ts';
import { SkillBundle, SkillDocument, SkillEditOp, SkillSummary } from './skill.ts';
import {
  AgentDefinition,
  AgentDetail,
  AgentRun,
  AgentStatus,
  AgentSummary,
  TaskType,
  ToolInfo,
} from './agent.ts';
import { AgentQuestion, WorkspaceDraft, WorkspaceDraftRevision } from './orchestration.ts';
import { ConflictId } from './composition.ts';

export const API_PREFIX = '/api';

/* ---- Hata ---- */
export const ErrorCode = z.enum([
  'bad_request',
  'validation_failed',
  'forbidden',
  'not_found',
  'conflict',
  'payload_too_large',
  'unsupported_media_type',
  'not_ready',
  /** Konuşmada süren bir yanıt var; aynı konuşmaya ikinci model çağrısı başlatılmaz. */
  'conversation_busy',
  /** Sağlayıcı bağlı değil; `message` gerçek nedeni taşır. */
  'provider_unavailable',
  /** K-342 (pod): istek şirket girişinden geçmeden geldi (kimlik başlığı yok). 401. */
  'identity_required',
  /** K-375: yönetici anahtarının hız sınırı ya da çok sayıda yanlış anahtar. 429. */
  'too_many_requests',
  /** Adres test ortamı olamaz (Studio'nun kendi adresi, yasak şema); `message` nedeni taşır. */
  'environment_forbidden',
  /**
   * K-429 (ortak kurulum, `STUDIO_DEFAULT_ROLE=tester`): işlem kişinin rolüne kapalı; yalnız
   * yönetici yapar. 403; `message`: `ROLE_FORBIDDEN_MESSAGE`.
   */
  'role_forbidden',
  /** K-436: dış sistemin adını verdiği kişi bu Studio'ya hiç giriş yapmamış. */
  'person_unknown',
  /* FAZ 7: Jira (`JiraErrorCode`, `docs/JIRA.md`) */
  'jira_not_configured',
  'jira_site_not_allowed',
  'jira_site_ambiguous',
  'jira_issue_not_found',
  'jira_forbidden',
  'jira_auth_invalid',
  'jira_rate_limited',
  'jira_unavailable',
  'jira_bad_response',
  'jira_write_refused',
  'jira_scope_missing',
  'jira_cloud_id_unresolved',
  'jira_issue_not_read',
  /* FAZ 7.3: şirket bilgisi (`docs/KNOWLEDGE.md`) */
  /** `STUDIO_KNOWLEDGE_ENABLED` kapalı. */
  'knowledge_disabled',
  'device_bridge_unavailable',
  /** Bilgi servisine (Hindsight) ulaşılamadı ya da hatalı yanıt verdi. */
  'knowledge_unavailable',
  /** `local_only` / koddan türetilen içerik: Hindsight profili doğrulanmış `local` değil. */
  'knowledge_profile_refused',
  /** Konum yetkili köklerin dışında ya da türle uyumsuz. */
  'knowledge_location_forbidden',
  /** Bu kaynak türünün bağdaştırıcısı bu sunucuda henüz yok. */
  'knowledge_adapter_missing',
  /**
   * Konum türü sözleşmede var ama bu sunucunun bağdaştırıcısı okumuyor (ör. Jira
   * `jira_connection`; yalnız `dump`). 400 (K-213).
   */
  'knowledge_location_unsupported',
  /** Kaynağa ulaşılamadı; hiçbir belge silinmiş sayılmadı. */
  'knowledge_source_unavailable',
  /** Bir eşitleme koşusu sürüyor. */
  'knowledge_run_active',
  /* FAZ 7.4: bilgi geçidi */
  /** Gizlilik kipi, profil ya da yetki bu isteğe izin vermiyor (ör. `local_only` bankada yansıtma). */
  'knowledge_refused',
  /** Banka izinli değil ya da belge izinli bir bankada değil. */
  'knowledge_not_permitted',
  /* FAZ 8 (C0): görev grafiği, bileşim, inceleme (`docs/FAZ8-CONTRACT.md`) */
  /** Grafik şekil ya da katalog denetiminden geçmedi; `details` bulguları taşır (`GraphIssue`). 400. */
  'graph_invalid',
  /** Bileşim gönderimi doğrulanamadı (kaynağı çözülemeyen kural, bilinmeyen kural kimliği). 400. */
  'composition_invalid',
  /** Zorunlu kural kaldırılamaz ya da gevşetilemez. 409. */
  'mandatory_rule_protected',
  /**
   * #437 (K-311): bileşimin taslağı çözülmemiş çelişkiyle kaydedilemez. 409; ayrıntılar
   * `UnresolvedConflictsDetail` (`composition.ts`).
   */
  'composition_unresolved_conflicts',
  'internal_error',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/**
 * 409 `conflict` yanıtında çakışmanın türü: `error.details[0] = { path: 'kind', message: <tür> }`.
 * `stale_revision` ayrıca `{ path: 'currentRevision', message: '<n>' }` taşır; içe aktarmadaki
 * `name_conflict` / `version_conflict` ayrıca `name`, `existingVersion`, `importedVersion`.
 */
export const ConflictKind = z.enum([
  'stale_revision',
  'name_conflict',
  'version_conflict',
  'builtin_read_only',
  /** Ajan çalıştırması başlatılamadı: eşzamanlı çalıştırma tavanı dolu. */
  'run_limit',
  /** Ajan çalıştırılamaz: yok, geçersiz, devre dışı, arşivde ya da sağlayıcı araçlarını veremiyor. */
  'agent_unusable',
  /**
   * FAZ 8 (K-248): taslak, yazımın temel aldığı yinelemeden ilerledi (eşzamanlı düzenleme).
   * Ayrıca `{ path: 'currentIteration', message: '<n>' }`. İçerik değişmedi.
   */
  'stale_iteration',
  /** FAZ 8: grafik ya da görev başladı; ajanı artık değiştirilemez. */
  'graph_started',
  /** FAZ 8: koşunun inceleme turu sınırı (`REVIEW_MAX_ROUNDS`) doldu. */
  'review_round_limit',
]);
export type ConflictKind = z.infer<typeof ConflictKind>;

export const ApiError = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    requestId: z.string(),
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;

/* ---- Sağlık ---- */
export const HealthResponse = z.object({
  status: z.literal('ok'),
  name: z.literal('jarqa-studio'),
  version: z.string(),
  bootId: z.string(),
  uptimeMs: z.number().nonnegative(),
  time: Timestamp,
  /** K-330 (eklemeli): uygulanan yürütme politikası (`STUDIO_GUARDS`). */
  policy: ExecutionPolicy.optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

export const ReadinessResponse = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.object({
    database: z.object({
      ok: z.boolean(),
      schemaVersion: z.number().int().nonnegative().nullable(),
      detail: z.string().optional(),
    }),
  }),
});
export type ReadinessResponse = z.infer<typeof ReadinessResponse>;

export const MetaResponse = z.object({
  version: z.string(),
  schemaVersion: z.number().int().nonnegative(),
  installedAt: Timestamp,
  installId: z.string(),
});
export type MetaResponse = z.infer<typeof MetaResponse>;

/* ---- Marka (rapor başlığı) ---- */
/** Kurum logosu dosyasının üst sınırı (bayt). Sunucu daha büyüğünü okumaz. */
export const BRAND_LOGO_MAX_BYTES = 256 * 1024;
/** Kurumun adı (logonun ekran okuyucu metni) en çok bu kadar karakterdir. */
export const BRAND_NAME_MAX = 120;
/**
 * Logonun kendisi: sunucunun açılışta doğruladığı PNG ya da SVG, `data:` adresi olarak. Dosyanın
 * yolu hiçbir yanıtta yer almaz.
 */
export const BrandLogoDataUri = z
  .string()
  .max(64 + Math.ceil(BRAND_LOGO_MAX_BYTES / 3) * 4)
  .regex(/^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/);
export type BrandLogoDataUri = z.infer<typeof BrandLogoDataUri>;

export const BrandOrganisation = z.object({
  /** `STUDIO_BRAND_NAME`; null: verilmedi (arayüz genel bir metin okur). */
  name: z.string().min(1).max(BRAND_NAME_MAX).nullable(),
  logo: BrandLogoDataUri,
});
export type BrandOrganisation = z.infer<typeof BrandOrganisation>;

/**
 * `GET /api/brand`: test raporunun başlığında sağda duran kurum logosu. `organisation: null`:
 * `STUDIO_BRAND_LOGO` verilmedi ya da dosya kabul edilmedi; başlığın sağı boş kalır.
 */
export const BrandResponse = z.object({ organisation: BrandOrganisation.nullable() });
export type BrandResponse = z.infer<typeof BrandResponse>;

/**
 * `GET /api/system/capacity` (K-419): sunucunun çalıştığı kabın belleği ve içinde süren iş,
 * yalnız sayı olarak. `memory: null`: kabın bellek sınırı bilinmiyor (yerel kurulum, sınırsız
 * kap); o zaman yalnız sayı ayarları geçerlidir. `workingSetBytes` = `currentBytes` −
 * `inactiveFileBytes` (kümenin gösterdiği değer). `processes`: süreç türüne göre adet ve bellek;
 * komut satırı, bağımsız değişken ya da ortam değişkeni içermez.
 */
const Bytes = z.number().nonnegative();
export const CapacityResponse = z.object({
  time: z.string(),
  memory: z
    .object({
      limitBytes: Bytes,
      currentBytes: Bytes,
      inactiveFileBytes: Bytes,
      shmemBytes: Bytes,
      workingSetBytes: Bytes,
      /** Kapının saydığı değer: kimsenin eşlemediği sayfa önbelleği dışında her şey. */
      inUseBytes: Bytes,
    })
    .nullable(),
  admitPercent: z.number().int().min(0).max(100),
  budgetBytes: Bytes.nullable(),
  reservedBytes: Bytes,
  runEstimateBytes: Bytes,
  agentEstimateBytes: Bytes,
  cpuPressureAvg10: z.number().nonnegative().nullable(),
  cpuCount: z.number().positive().nullable(),
  runs: z.object({
    live: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
  }),
  agentRuns: z.object({
    active: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
  }),
  /** Sunucunun okuduğu etkin ayarlar: kurulumda ayarın yerine ulaşıp ulaşmadığı buradan görülür. */
  limits: z.object({
    maxTestRuns: z.number().int().positive(),
    maxAgentRuns: z.number().int().positive(),
    concurrentExecutors: z.number().int().positive(),
    liveRunsPerConversation: z.number().int().positive(),
    askWaitChat: z.boolean(),
    memoryAdmitPercent: z.number().int().min(0).max(100),
  }),
  processes: z
    .record(z.string(), z.object({ count: z.number().int().nonnegative(), bytes: Bytes }))
    .nullable(),
});
export type CapacityResponse = z.infer<typeof CapacityResponse>;

/* ---- Tercihler ---- */
/** `app`, `workspace` (genel) ve FAZ 5'ten beri konuşmaya özel `workspace:<konuşma kimliği>`. */
export const GlobalPreferenceScope = z.enum(['app', 'workspace']);
export type GlobalPreferenceScope = z.infer<typeof GlobalPreferenceScope>;

const WORKSPACE_SCOPE_PATTERN = /^workspace:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/**
 * Konuşmanın çalışma alanı tercihleri: `workspace:<Conversation.id>`. Yalnız
 * `WorkspacePreferenceKey` anahtarlarını kabul eder; konuşma silinince tercihleri de silinir.
 */
export const WorkspacePreferenceScope = z.custom<`workspace:${string}`>(
  (value) => typeof value === 'string' && WORKSPACE_SCOPE_PATTERN.test(value),
  { message: 'workspace:<konuşma kimliği> biçiminde olmalı' },
);
export type WorkspacePreferenceScope = z.infer<typeof WorkspacePreferenceScope>;

export function workspacePreferenceScope(conversationId: string): WorkspacePreferenceScope {
  return `workspace:${conversationId}`;
}
/** Kapsam konuşmaya özelse konuşma kimliği, değilse null. */
export function conversationOfPreferenceScope(scope: string): string | null {
  return WORKSPACE_SCOPE_PATTERN.test(scope) ? scope.slice('workspace:'.length) : null;
}

export const PreferenceScope = z.union([GlobalPreferenceScope, WorkspacePreferenceScope]);
export type PreferenceScope = z.infer<typeof PreferenceScope>;

export const PreferenceKey = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/)
  .max(100);

export const PreferencesResponse = z.object({
  scope: PreferenceScope,
  values: z.record(z.string(), Json),
});
export type PreferencesResponse = z.infer<typeof PreferencesResponse>;

export const PutPreferenceRequest = z.object({ value: Json });
export type PutPreferenceRequest = z.infer<typeof PutPreferenceRequest>;

export const PreferenceResponse = z.object({
  scope: PreferenceScope,
  key: z.string(),
  value: Json,
  updatedAt: Timestamp,
});
export type PreferenceResponse = z.infer<typeof PreferenceResponse>;

/** Bilinen tercih anahtarları (tek doğruluk kaynağı). */
export const PREFERENCE_KEYS = {
  sidebarCollapsed: { scope: 'app', key: 'sidebar.collapsed' },
  workspaceLayout: { scope: 'workspace', key: 'layout' },
} as const;

/* ---- FAZ 5: konuşmaya özel çalışma alanı tercihleri ---- */

/** `layout` tercihinin JSON olarak en büyük boyutu (UTF-8 bayt). Aşılırsa 413. */
export const WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES = 8 * 1024;

/**
 * `GET /api/preferences/workspace:<konuşma>` → `PreferencesResponse` (yalnız yazılmış anahtarlar).
 * `PUT /api/preferences/workspace:<konuşma>/<anahtar>` gövde `{ value }` → `PreferenceResponse`.
 * `DELETE …/<anahtar>` → 204 (anahtar varsayılana döner).
 * Konuşma yoksa 404; anahtar bu kümede değilse ya da değer şemaya uymuyorsa 400
 * `validation_failed`; `layout` 8 kB'ı aşarsa 413 `payload_too_large`. Her yazma
 * `preferences.updated { scope, key }` yayınlar (zarfın `sessionId` alanı konuşmadır).
 */
export const WORKSPACE_PREFERENCE_VALUES = {
  /** `auto`: ana panel etkin adımı izler. `manual`: kullanıcı seçti; olaylar paneli değiştirmez. */
  followMode: z.enum(['auto', 'manual']),
  /** Sabitlenen panelin kimliği; null: sabit panel yok. */
  pinnedPanel: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/)
    .nullable(),
  /** Panel düzeni: arayüzün kendi biçimi (JSON nesnesi, en çok 8 kB). Sunucu yorumlamaz. */
  layout: z.record(z.string(), Json),
  /** Paralel ajanlarda izlenen ajan çalıştırması (`AgentRun.id`); null: otomatik. */
  watchedAgentRunId: Id.nullable(),
} as const;

export const WorkspacePreferenceKey = z.enum([
  'followMode',
  'pinnedPanel',
  'layout',
  'watchedAgentRunId',
]);
export type WorkspacePreferenceKey = z.infer<typeof WorkspacePreferenceKey>;

/** `PreferencesResponse.values` bu kapsamda bu biçimdedir (yazılmamış anahtar yoktur). */
export const WorkspacePreferences = z.strictObject({
  followMode: WORKSPACE_PREFERENCE_VALUES.followMode.optional(),
  pinnedPanel: WORKSPACE_PREFERENCE_VALUES.pinnedPanel.optional(),
  layout: WORKSPACE_PREFERENCE_VALUES.layout.optional(),
  watchedAgentRunId: WORKSPACE_PREFERENCE_VALUES.watchedAgentRunId.optional(),
});
export type WorkspacePreferences = z.infer<typeof WorkspacePreferences>;

/* ---- FAZ 7.1 (B71-02, K-170): kayıtlı çalışma alanı düzenleri ---- */

/**
 * `GET /api/workspace-layouts` → `WorkspaceLayoutsSummary`: sunucuda kayıtlı düzenlerin özeti
 * (Ayarlar › "Düzeni sıfırla" düğmesinin etkin olup olmadığı buradan okunur).
 * `DELETE /api/workspace-layouts` → `WorkspaceLayoutsReset`: genel düzeni (`workspace/layout`)
 * ve her konuşmanın düzen kaydını (`workspace:<konuşma>` içindeki `layout`, `followMode`,
 * `pinnedPanel`) siler; `watchedAgentRunId` kalır. Silinen her anahtar için
 * `preferences.updated { scope, key }` yayınlanır. Kayıt yoksa da 200 (sayılar 0).
 */
export const WORKSPACE_LAYOUT_RESET_KEYS = ['layout', 'followMode', 'pinnedPanel'] as const;

export const WorkspaceLayoutsSummary = z.object({
  /** Genel düzen kayıtlı ve `DEFAULT_WORKSPACE_LAYOUT`'tan farklı. */
  globalCustomised: z.boolean(),
  /**
   * Düzen kaydının `layout` alanı varsayılandan farklı olan konuşma sayısı (okunamayan kayıt
   * da farklı sayılır).
   */
  conversationsCustomised: z.number().int().nonnegative(),
  /** Düzen kaydı olan konuşma sayısı (varsayılana eşit olanlar dahil). */
  conversationsStored: z.number().int().nonnegative(),
});
export type WorkspaceLayoutsSummary = z.infer<typeof WorkspaceLayoutsSummary>;

export const WorkspaceLayoutsReset = z.object({
  /** Genel düzen kaydı vardı ve silindi. */
  global: z.boolean(),
  /** Düzen kaydı silinen konuşma sayısı. */
  conversations: z.number().int().nonnegative(),
});
export type WorkspaceLayoutsReset = z.infer<typeof WorkspaceLayoutsReset>;

/* ---- Taslaklar ---- */
export const DraftId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const DRAFT_MAX_LENGTH = 20_000;
/** Yeni konuşma için oluşturucu taslağının kimliği. */
export const NEW_CONVERSATION_DRAFT_ID = 'new-conversation';
/** Var olan konuşmanın oluşturucu taslağı. Konuşma silinince taslağı da silinir. */
export function conversationDraftId(conversationId: string): string {
  return `conv-${conversationId}`;
}

/**
 * Kayıtlı olmayan taslak hata değildir: `text` boş ve `updatedAt` null döner.
 * Boş metin yazmak taslağı siler.
 */
export const Draft = z.object({
  id: DraftId,
  text: z.string().max(DRAFT_MAX_LENGTH),
  updatedAt: Timestamp.nullable(),
});
export type Draft = z.infer<typeof Draft>;

export const PutDraftRequest = z.object({ text: z.string().max(DRAFT_MAX_LENGTH) });
export type PutDraftRequest = z.infer<typeof PutDraftRequest>;

/* ---- Sağlayıcılar ---- */
export const ProvidersResponse = z.object({
  providers: z.array(ProviderStatus),
  /** Yeni konuşmaların varsayılan sağlayıcısı. */
  defaultKind: ProviderKind,
});
export type ProvidersResponse = z.infer<typeof ProvidersResponse>;

/**
 * `GET /api/providers` → `ProvidersResponse`.
 * `POST /api/providers/:kind/check` → `ProviderStatus` (model çağrısı yok; en çok ~75 sn sürer).
 * `POST /api/providers/:kind/test` → `ProviderTestResult` (gerçek çağrı; en çok ~150 sn).
 * `PUT | DELETE /api/providers/anthropic-api/credential` → `ProviderStatus`.
 *
 * Anahtar yalnız işletim sistemi anahtar zincirine yazılır; hiçbir parçası (maskeli ipucu
 * dahil) geri dönmez.
 */
export const PutCredentialRequest = z.object({ apiKey: z.string().min(20).max(500) });
export type PutCredentialRequest = z.infer<typeof PutCredentialRequest>;

/** `POST /api/providers/:kind/test`. Gerçek model çağrısı yapar; kullanım kotasından düşer. */
export const ProviderTestRequest = z.object({ model: z.string().max(200).optional() });
export type ProviderTestRequest = z.infer<typeof ProviderTestRequest>;

/* ---- Konuşmalar ---- */
export const CONVERSATION_PAGE_MAX = 100;
export const MESSAGE_PAGE_MAX = 200;

/** K-450: `q` aramasının en uzun hali (karakter, kırpıldıktan sonra). */
export const CONVERSATION_SEARCH_MAX = 200;

/**
 * K-450: sohbet listesinin durum süzgeci (`status`) ve sayaç anahtarları. K-458: koşuya bağlı
 * dokuz değer `summary.result` ile aynı yerden okunur: kişinin son İSTEĞİNİN sayılan bütün
 * koşuları, en kötüsü kazanır (`ConversationResult`). Önceki isteklerin koşuları hiçbir değeri
 * etkilemez (eski isteği başarısız, son isteği geçmiş konuşma `passed`'dir); aynı isteğin biri
 * kalmış biri geçmiş iki koşusu `failed`'dir.
 *
 *  - `waiting`: konuşmanın yanıt bekleyen (açık) en az bir ajan sorusu var. Koşudan bağımsızdır:
 *    aşağıdaki değerlerden biriyle AYNI ANDA doğru olabilir (soru soran süren koşu hem `waiting`
 *    hem `running`'dir).
 *  - `running`: son isteğin sayılan koşularından en az biri bitmemiş (`isRunTerminal` değil:
 *    `created … verifying`, duraklatılmış ve girdi bekleyen dahil; karar `in_progress`).
 *  - `passed`, `failed`, `blocked`, `inconclusive`, `technical_error`, `cancelled`, `no_tests`: son
 *    isteğin sayılan koşularının hepsi bitmiş ve isteğin kararı (`ReportVerdict`; koşu başına
 *    karar koşu listesi ve raporla AYNI işlev, `decideVerdict`) bu. `inconclusive` "Kısmen geçti"
 *    adını taşıyan koşuyu da kapsar (ad `verdictLabel`'dadır).
 *  - `no_run`: sayılan koşu yok (`summary.result` null): konuşmanın hiç koşusu yok ya da
 *    koşularının hepsi elle yinelenen koşu (`replay`).
 *
 * `waiting` dışındaki dokuz değer birbirini dışlar ve her konuşma tam birine düşer. Arşiv bir durum
 * değildir: `archived=true` ile ayrı sorulur ve bütün süzgeçlerle birlikte çalışır.
 */
export const ConversationListStatus = z.enum([
  'waiting',
  'running',
  'passed',
  'failed',
  'blocked',
  'inconclusive',
  'technical_error',
  'cancelled',
  'no_tests',
  'no_run',
]);
export type ConversationListStatus = z.infer<typeof ConversationListStatus>;

/**
 * `GET /api/conversations?archived=false&limit=50&cursor=…` — `updatedAt` azalan sırada.
 *
 * K-450 (hepsi eklemeli ve isteğe bağlı; hiçbiri verilmezse yanıt eskisiyle aynıdır):
 *
 *  - `q`: başlıkta ve Jira anahtarında (`summary.jiraKey` ile aynı değer) arar; yöneticide ayrıca
 *    sahibin gösterilen adında. Kırpılır; boşsa arama yoktur. Büyük/küçük harf duyarsızdır ve
 *    Türkçe İ/ı doğru katlanır ("İLAN" → "ilan", "ISI" → "ısı"); ASCII yazılmış "I" de "i" ile
 *    eşleşir ("KLM" anahtarı "klm" ile bulunur). Yönetici olmayanda sahip araması UYGULANMAZ.
 *  - `scope`: `mine` yöneticiyi kendi konuşmalarına daraltır. `all` ve yokluğu bugünkü kuraldır
 *    (yönetici herkesinkini, başkası yalnız kendininkini görür); yönetici olmayanda `all` hata
 *    değildir, yine yalnız kendi konuşmalarıdır. Kimliksiz (yerel) kurulumda etkisizdir.
 *  - `status`: `ConversationListStatus` değerlerinden biri.
 *  - `includeTotal=1`: yanıta `total` eklenir. `includeCounts=1`: yanıta `counts` eklenir; bunun
 *    için görünen bütün konuşmaların sonucu çıkarılır, yalnız sayıları gösteren yer ister.
 *  - `include=summary`: her satıra `summary` eklenir.
 *  - `cursor` opaktır ve bütün süzgeçlerle birlikte geçerlidir: sıradaki sayfa aynı süzgeçlerle
 *    ve önceki yanıtın `nextCursor` değeriyle okunur.
 */
export const ListConversationsQuery = z.object({
  archived: z.enum(['true', 'false']).default('false'),
  limit: z.coerce.number().int().min(1).max(CONVERSATION_PAGE_MAX).default(50),
  cursor: z.string().max(200).optional(),
  q: z
    .string()
    .trim()
    .max(CONVERSATION_SEARCH_MAX)
    .transform((value) => (value === '' ? undefined : value))
    .optional(),
  scope: z.enum(['mine', 'all']).optional(),
  status: ConversationListStatus.optional(),
  includeTotal: z.enum(['0', '1']).optional(),
  includeCounts: z.enum(['0', '1']).optional(),
  include: z.enum(['summary']).optional(),
});
export type ListConversationsQuery = z.infer<typeof ListConversationsQuery>;

/**
 * K-458: konuşmanın son isteğinin sonucu. Kişinin son isteğinin sayılan BÜTÜN koşularından
 * çıkar ve en kötüsü kazanır: `GET /api/conversations/:id/outcome` ile aynı kural (K-453),
 * iki farkla: yeni istek kendi koşusunu açana dek önceki isteğin sonucu durur (satır boşalmaz;
 * "neden kaldı?" hiç açmaz) ve yanıt bekleyen soru sonucu saklamaz (`openQuestion` ayrıca söyler).
 *
 *  - `id`, `state`: kararı veren koşu (en kötüsü; eşitlikte en yenisi).
 *  - `verdict`, `verdictLabel`: isteğin kararı ve adı. İstek üzerinde hâlâ çalışılıyorsa
 *    `in_progress`: sayılan koşulardan biri sürüyor, yanıt yazılıyor, bir uzman ya da görev
 *    grafiği çalışıyor ya da düzeltmenin yeniden testi kapanmadı.
 *  - `verdictReason`: kararın ilk gerekçesi (koşu listesindeki gibi; örneğin K-388'in "sonucu ajan
 *    verdi" uyarısı); `in_progress` iken null.
 *  - `at`: sayılan koşuların en geç anı; koşunun anı bittiği, bitmediyse başladığı,
 *    başlamadıysa açıldığı andır (`finishedAt ?? startedAt ?? createdAt`).
 *  - `runs`: sayılan koşu sayısı (en az 1).
 */
export const ConversationResult = z.object({
  id: Id,
  state: RunState,
  verdict: ReportVerdict,
  verdictLabel: z.string(),
  verdictReason: z.string().nullable().optional(),
  at: Timestamp,
  runs: z.number().int().positive(),
});
export type ConversationResult = z.infer<typeof ConversationResult>;

/**
 * K-450: liste satırının özeti (yalnız `include=summary` ile).
 *
 *  - `jiraKey`: EN YENİ koşunun bağlı Jira anahtarı (yanındaki sonuçla aynı iş; K-459); koşu yoksa
 *    ya da bağlı değilse konuşmanın Jira odağı; ikisi de yoksa null.
 *  - `platforms`: konuşmanın BÜTÜN koşularında kayıtlı yüzeyler, yinelenmeden, `TestPlatform`
 *    sırasıyla: koşunun cihazlarının platformu (`TestRun.devices`) ve testlerin rapor alanındaki
 *    platform (`TestCase.platform`: `web`, `mobile_web`, `api` buradan gelir). İkisi de kayıtlı
 *    olmayan koşu listeye bir şey EKLEMEZ: "cihaz yoksa web'dir" diye çıkarım yapılmaz; boş dizi
 *    "bilinmiyor" demektir.
 *  - `result`: son isteğin sonucu (K-458); sayılan koşu yoksa null.
 *  - `openQuestion`: yanıt bekleyen ajan sorusu var (`status=waiting` ile aynı ölçüt).
 */
export const ConversationListSummary = z.object({
  jiraKey: z.string().max(40).nullable(),
  platforms: z.array(TestPlatform).max(TestPlatform.options.length),
  result: ConversationResult.nullable(),
  openQuestion: z.boolean(),
});
export type ConversationListSummary = z.infer<typeof ConversationListSummary>;

/** K-450: liste satırı; `summary` yalnız `include=summary` ile gelir. */
export const ConversationListItem = Conversation.extend({
  summary: ConversationListSummary.optional(),
});
export type ConversationListItem = z.infer<typeof ConversationListItem>;

export const ConversationListResponse = z.object({
  items: z.array(ConversationListItem),
  nextCursor: z.string().nullable(),
  /**
   * K-450, yalnız `includeTotal=1` ile: aynı süzgeçlerle (`archived`, `scope`, `q`, `status`)
   * eşleşen konuşma sayısı; imleç sayılmaz.
   */
  total: z.number().int().nonnegative().optional(),
  /**
   * K-450, yalnız `includeCounts=1` ile: aynı `archived` + `scope` + `q` altında durum başına
   * konuşma sayısı (`status` süzgeci sayılmaz; çipler seçiliyken de bütün sayılar görünür).
   * `waiting` ötekilerle örtüşebilir; öteki dokuz değerin toplamı durum süzgeçsiz toplamdır.
   */
  counts: z.record(ConversationListStatus, z.number().int().nonnegative()).optional(),
});
export type ConversationListResponse = z.infer<typeof ConversationListResponse>;

/**
 * İstemcinin ürettiği yinelenmezlik anahtarı (UUID önerilir). Aynı anahtarla yinelenen istek
 * yeni model çağrısı başlatmaz; ilk isteğin sonucunu (aynı kimliklerle `SendAccepted`) döner.
 * Sayfa yenilemesi ya da ağ tekrarı aynı iletiyi ikinci kez göndermez. Yanıtı kaybolan bir
 * gönderimin akıbeti, isteği AYNI anahtarla yinelemekle öğrenilir.
 */
export const ClientRequestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

const messageText = z.string().trim().min(1).max(MESSAGE_TEXT_MAX);

/**
 * K-391 (2. teslim, elle seçim): mobil testin koşacağı bilgisayar; istenirse o bilgisayardaki
 * cihaz ve Studio'ya yüklenmiş test uygulaması. Verilmeyeni Studio seçer.
 */
export const ConversationDeviceChoice = z.object({
  computerId: z.string().min(1).max(120),
  deviceId: z.string().min(1).max(200).optional(),
  /**
   * Düzeltme 8: seçilen test uygulamaları; platform başına en çok bir (bir Android, bir iPhone
   * sürümü), toplam en çok iki.
   */
  appIds: z.array(z.string().min(1).max(80)).min(1).max(2).optional(),
});
export type ConversationDeviceChoice = z.infer<typeof ConversationDeviceChoice>;

/** `POST /api/conversations` — konuşmayı açar ve ilk iletiyi gönderir. 202 döner. */
export const CreateConversationRequest = z.object({
  text: messageText,
  clientRequestId: ClientRequestId,
  providerKind: ProviderKind.optional(),
  model: z.string().max(200).optional(),
  /** Konuşmayı yürütecek ajan. Verilmezse varsayılan yönlendirici; null ise ajansız düz sohbet. */
  agentId: DefinitionName.nullable().optional(),
  /**
   * K-359: yalnız bu konuşmanın bilgi ayarı (genel ayarla aynı şema, kısmi; en az bir alan).
   * Konuşmayla birlikte, ilk tur başlamadan yazılır; konuşmanın bütün koşuları ve alt ajanları
   * bu ayarla çalışır, genel ayara dokunulmaz. Verilmezse genel ayar geçerlidir. Şirket bilgisi
   * kapalıyken verilirse 409 `knowledge_disabled`.
   */
  knowledge: UpdateKnowledgeSettingsRequest.optional(),
  /**
   * K-391: cihaz köprüsüyle koşacak mobil test için elle seçim. Cihaz köprüsü olmayan kurulumda
   * verilirse 409 `device_bridge_unavailable`.
   */
  device: ConversationDeviceChoice.optional(),
});
export type CreateConversationRequest = z.infer<typeof CreateConversationRequest>;

/** `POST /api/conversations/:id/messages` — 202 döner; yanıt olay yolundan akar. */
export const SendMessageRequest = z.object({
  text: messageText,
  clientRequestId: ClientRequestId,
  /** Verilirse konuşmanın modeli bu gönderimle birlikte değişir. */
  model: z.string().max(200).optional(),
  /**
   * Bu ileti bir ajan sorusunun yanıtıysa: soru `answered` olur, `question.answered` yayınlanır.
   * FAZ 7.2 (K-179): kayıt onayı sorusunda (`approval`) `text` seçeneklerden biri olmalıdır
   * (`Kaydet` | `Kaydetme`; büyük/küçük harf ve baştaki/sondaki boşluk önemsiz), değilse 400;
   * sunucu `approval.decision`'ı seçilen seçenekten yazar.
   */
  questionId: Id.optional(),
  /**
   * FAZ 7.1 (E-02, K-150). Bu ileti konuşmanın odak Jira kaydındaki bir açık sorunun yanıtıysa
   * sorunun kimliği. `text` kullanıcının yanıtıdır; sunucu iletiyi soruyu anan biçimde kurar
   * (soru metni yalnız içerik politikası izin veriyorsa), yanıtı saklar ve
   * `jira.context.changed` yayınlar. Soru yoksa 404; GEÇERLİ bir yanıtı başka bir iletiyle
   * verilmişse 409. FAZ 7.2 (K-180): yanıtı taşıyan ileti düzenlenip yeniden gönderildiyse
   * eski yanıt geçersizdir (`supersededAt`) ve soru yeniden yanıtlanabilir.
   * `questionId` ile birlikte verilemez.
   */
  jiraQuestionId: z.string().min(1).max(40).optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

/**
 * Gönderim kabul edildi. `assistantMessage` `streaming` durumundadır; parçaları `delta`
 * taşıma iletileriyle, bitişi `message.completed | failed | cancelled` olayıyla gelir.
 */
export const SendAccepted = z.object({
  conversation: Conversation,
  userMessage: Message,
  assistantMessage: Message,
});
export type SendAccepted = z.infer<typeof SendAccepted>;

/**
 * `POST /api/conversations/:id/messages/:messageId/retry` — `messageId` bitmiş (tamamlanmış,
 * durdurulmuş, başarısız ya da kesilmiş) SON asistan iletisidir. Onun yerine yenisi geçer;
 * kullanıcı iletisi yinelenmez. 202 `SendAccepted` döner (`userMessage` var olan iletidir).
 */
export const RetryMessageRequest = z.object({
  clientRequestId: ClientRequestId,
  model: z.string().max(200).optional(),
});
export type RetryMessageRequest = z.infer<typeof RetryMessageRequest>;

/**
 * `POST /api/conversations/:id/messages/:messageId/edit` — `messageId` bir kullanıcı
 * iletisidir. O ileti ve sonrasındaki her şeyin yerine yenisi geçer (dal açılmaz); yeni
 * metinle yeni kullanıcı iletisi ve yanıtı oluşur. 202 `SendAccepted` döner.
 */
export const EditMessageRequest = z.object({
  text: messageText,
  clientRequestId: ClientRequestId,
  model: z.string().max(200).optional(),
});
export type EditMessageRequest = z.infer<typeof EditMessageRequest>;

/** `GET /api/conversations/:id?limit=…` — konuşma ve en yeni iletiler (eskiden yeniye). */
export const ConversationDetail = z.object({
  conversation: Conversation,
  messages: z.array(Message),
  /** Daha eski ileti var; `GET …/messages?before=<en eski ileti kimliği>` ile okunur. */
  hasMore: z.boolean(),
  /** K-466: konuşmanın testi yer ya da cihaz bekliyorsa sıradaki yeri; değişince `run.queue`. */
  queue: z.lazy(() => RunQueueState.nullable()).optional(),
});
export type ConversationDetail = z.infer<typeof ConversationDetail>;

/** `GET /api/conversations/:id/messages?before=…&limit=…` */
export const ListMessagesQuery = z.object({
  before: Id.optional(),
  limit: z.coerce.number().int().min(1).max(MESSAGE_PAGE_MAX).default(100),
});
export type ListMessagesQuery = z.infer<typeof ListMessagesQuery>;

export const MessageListResponse = z.object({ items: z.array(Message), hasMore: z.boolean() });
export type MessageListResponse = z.infer<typeof MessageListResponse>;

/**
 * `PATCH /api/conversations/:id` → `Conversation`; `conversation.updated` olayı yayınlanır.
 * Bu olay yalnız başlık, arşiv ya da model değişince gelir; ileti sayısı ve `updatedAt`
 * değişimi ileti olaylarından izlenir.
 */
export const UpdateConversationRequest = z
  .strictObject({
    title: z.string().trim().min(1).max(CONVERSATION_TITLE_MAX).optional(),
    archived: z.boolean().optional(),
    model: z.string().max(200).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'En az bir alan gerekli' });
export type UpdateConversationRequest = z.infer<typeof UpdateConversationRequest>;

/**
 * `POST /api/conversations/:id/cancel` — süren yanıtı durdurur. Yinelenebilir: süren yanıt
 * yoksa konuşmayı olduğu gibi döner.
 */
export const CancelResponse = z.object({ conversation: Conversation, cancelled: z.boolean() });
export type CancelResponse = z.infer<typeof CancelResponse>;

/* ============================ FAZ 3: skill'ler ============================ */

const Revision = z.number().int().positive();

/**
 * `GET /api/skills?archived=true|false` (varsayılan: arşivlenmemişler).
 * `GET /api/skills/:name` → `SkillDetail`.
 * `DELETE /api/skills/:name` → 204: kullanıcı skill'ini ya da yerleşiğin kullanıcı kopyasını siler
 * (kopya silinince yerleşik geri görünür); kopyası olmayan yerleşik skill 409.
 */
export const SkillListResponse = z.object({ items: z.array(SkillSummary) });
export type SkillListResponse = z.infer<typeof SkillListResponse>;

/** `POST /api/skills/validate` — kaydetmeden ayrıştırır ve doğrular. */
export const ValidateSkillRequest = z.object({ markdown: DefinitionMarkdown });
export type ValidateSkillRequest = z.infer<typeof ValidateSkillRequest>;
export const ValidateSkillResponse = z.object({
  document: SkillDocument,
  issues: z.array(DefinitionIssue),
  valid: z.boolean(),
});
export type ValidateSkillResponse = z.infer<typeof ValidateSkillResponse>;

/**
 * `POST /api/skills/preview-edit` — görsel düzenleyici değişikliklerini metne uygular, KAYDETMEZ.
 * Dokunulmayan içerik bayt bayt korunur.
 */
export const PreviewSkillEditRequest = z.object({
  markdown: DefinitionMarkdown,
  ops: z.array(SkillEditOp).min(1).max(100),
});
export type PreviewSkillEditRequest = z.infer<typeof PreviewSkillEditRequest>;
export const PreviewSkillEditResponse = ValidateSkillResponse.extend({ markdown: z.string() });
export type PreviewSkillEditResponse = z.infer<typeof PreviewSkillEditResponse>;

/** `POST /api/skills` → 201 `SkillDetail`. Ad ön bilgiden okunur. Ad varsa 409. */
export const CreateSkillRequest = z.object({
  markdown: DefinitionMarkdown,
  note: z.string().max(300).optional(),
});
export type CreateSkillRequest = z.infer<typeof CreateSkillRequest>;

/**
 * `PUT /api/skills/:name` → `SkillDetail`. Yeni revizyon üretir. `baseRevision` güncel değilse
 * 409 (başkası ya da bir ajan arada kaydetti). Hata düzeyinde sorun varsa 400; dosya değişmez.
 * İçerik değişip sürüm numarası aynı bırakıldıysa sunucu yama numarasını bir artırır.
 * Yerleşik skill düzenlenirse aynı adla kullanıcı kopyası oluşur (yerleşik dosya değişmez).
 */
export const UpdateSkillRequest = z.object({
  markdown: DefinitionMarkdown,
  baseRevision: Revision,
  note: z.string().max(300).optional(),
});
export type UpdateSkillRequest = z.infer<typeof UpdateSkillRequest>;

/** `POST /api/skills/:name/duplicate` → 201 `SkillDetail` */
export const DuplicateDefinitionRequest = z.object({ name: DefinitionName });
export type DuplicateDefinitionRequest = z.infer<typeof DuplicateDefinitionRequest>;

/** `POST /api/skills/:name/archive` → `SkillDetail` */
export const ArchiveDefinitionRequest = z.object({ archived: z.boolean() });
export type ArchiveDefinitionRequest = z.infer<typeof ArchiveDefinitionRequest>;

/** `POST /api/skills/:name/rollback` → `SkillDetail`; eski içerik YENİ revizyon olarak yazılır. */
export const RollbackDefinitionRequest = z.object({ revision: Revision });
export type RollbackDefinitionRequest = z.infer<typeof RollbackDefinitionRequest>;

/** `GET /api/skills/:name/revisions/:revision` */
export const DefinitionRevisionContent = z.object({ revision: Revision, markdown: z.string() });
export type DefinitionRevisionContent = z.infer<typeof DefinitionRevisionContent>;

/** `GET /api/skills/:name/diff?from=1&to=3` → `DefinitionDiff` */
export const DiffQuery = z.object({
  from: z.coerce.number().int().positive(),
  to: z.coerce.number().int().positive(),
});
export type DiffQuery = z.infer<typeof DiffQuery>;

/** `GET /api/skills/:name/file?path=references/x.md` — yalnız metin dosyaları. */
export const SkillFileContent = z.object({
  path: z.string(),
  content: z.string(),
  truncated: z.boolean(),
});
export type SkillFileContent = z.infer<typeof SkillFileContent>;

/**
 * `POST /api/skills/import` → 201 `SkillDetail`. Tek `SKILL.md` metni ya da paket kabul eder.
 * İçe aktarılan içerik GÜVENİLMEZ sayılır: yol kaçışı, simgesel bağ ve boyut denetlenir;
 * betikler asla çalıştırılmaz. Aynı ad varken: `onConflict` verilmezse 409 (`name_conflict`;
 * sürüm de aynıysa `version_conflict`), `rename` ise `newName` ile, `new_revision` ise var olan
 * skill'e yeni revizyon olarak yazılır.
 */
export const ImportSkillRequest = z
  .object({
    markdown: DefinitionMarkdown.optional(),
    bundle: SkillBundle.optional(),
    onConflict: z.enum(['rename', 'new_revision']).optional(),
    newName: DefinitionName.optional(),
  })
  .refine((v) => (v.markdown === undefined) !== (v.bundle === undefined), {
    message: 'markdown ya da bundle alanlarından tam olarak biri verilmeli',
  });
export type ImportSkillRequest = z.infer<typeof ImportSkillRequest>;

/* `GET /api/skills/:name/export` → `SkillBundle` */

/* ============================ FAZ 3: ajanlar ============================ */

/** `GET /api/tools` — Studio araç kataloğu. */
export const ToolListResponse = z.object({ items: z.array(ToolInfo) });
export type ToolListResponse = z.infer<typeof ToolListResponse>;

/**
 * `GET /api/agents?status=…` (varsayılan: arşivlenmemişler). `GET /api/agents/:id` → `AgentDetail`.
 * Skill uçlarının aynıları ajanlarda da vardır ve aynı istek/yanıt şemalarını kullanır:
 * `POST /api/agents/:id/duplicate` (`DuplicateDefinitionRequest`) → 201 `AgentDetail`,
 * `POST /api/agents/:id/rollback` (`RollbackDefinitionRequest`) → `AgentDetail`,
 * `GET /api/agents/:id/revisions/:revision` → `DefinitionRevisionContent`,
 * `GET /api/agents/:id/diff?from&to` → `DefinitionDiff`, `DELETE /api/agents/:id` → 204 (skill ile aynı kural).
 */
export const AgentListResponse = z.object({
  items: z.array(AgentSummary),
  tools: z.array(ToolInfo),
  /**
   * Varsayılan sağlayıcıda ŞU AN açılacak yeni bir konuşmanın alacağı ajan. null: yönlendirici
   * ajan yok, kapalı ya da geçersiz; ya da sağlayıcıda araç kullanımı yok (düz sohbet açılır).
   */
  defaultAgentId: DefinitionName.nullable(),
});
export type AgentListResponse = z.infer<typeof AgentListResponse>;

/** `POST /api/agents/validate` */
export const ValidateAgentRequest = z.object({ markdown: DefinitionMarkdown });
export type ValidateAgentRequest = z.infer<typeof ValidateAgentRequest>;
export const ValidateAgentResponse = z.object({
  /** Ayrıştırılabildiyse tanım; ayrıştırılamadıysa null. */
  definition: AgentDetail.shape.definition.nullable(),
  issues: z.array(DefinitionIssue),
  valid: z.boolean(),
});
export type ValidateAgentResponse = z.infer<typeof ValidateAgentResponse>;

const oneOfMarkdownOrDefinition = (v: { markdown?: unknown; definition?: unknown }): boolean =>
  (v.markdown === undefined) !== (v.definition === undefined);
const oneOfMessage = {
  message: 'markdown ya da definition alanlarından tam olarak biri verilmeli',
};

/**
 * `POST /api/agents/preview` — yapılandırılmış tanımı `AGENT.md` metnine çevirir, KAYDETMEZ.
 * `baseMarkdown` verilirse o dosya temel alınır: gövdedeki ve ön bilgideki tanınmayan içerik
 * korunur, yalnız değişen alanlar yazılır. Görsel ajan düzenleyicisi bunu kullanır; arayüz
 * `AGENT.md` metnini kendisi üretmez.
 */
export const PreviewAgentRequest = z.object({
  definition: AgentDefinition,
  baseMarkdown: DefinitionMarkdown.optional(),
});
export type PreviewAgentRequest = z.infer<typeof PreviewAgentRequest>;
export const PreviewAgentResponse = ValidateAgentResponse.extend({ markdown: z.string() });
export type PreviewAgentResponse = z.infer<typeof PreviewAgentResponse>;

/**
 * `POST /api/agents` → 201 `AgentDetail`. Ham `markdown` ya da yapılandırılmış `definition`
 * kabul eder (tam olarak biri). Kimlik varsa 409.
 */
export const CreateAgentRequest = z
  .object({
    markdown: DefinitionMarkdown.optional(),
    definition: AgentDefinition.optional(),
    note: z.string().max(300).optional(),
  })
  .refine(oneOfMarkdownOrDefinition, oneOfMessage);
export type CreateAgentRequest = z.infer<typeof CreateAgentRequest>;

/**
 * `PUT /api/agents/:id` → `AgentDetail`. Kurallar skill ile aynı (`baseRevision`, 409, 400,
 * sürüm artışı, yerleşiğin kullanıcı kopyası). `definition` verilirse var olan dosya temel
 * alınarak yazılır; tanınmayan içerik korunur.
 */
export const UpdateAgentRequest = z
  .object({
    markdown: DefinitionMarkdown.optional(),
    definition: AgentDefinition.optional(),
    baseRevision: Revision,
    note: z.string().max(300).optional(),
  })
  .refine(oneOfMarkdownOrDefinition, oneOfMessage);
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequest>;

/** `POST /api/agents/:id/status` → `AgentDetail`. Arşivden çıkarmak: `enabled` ya da `disabled`. */
export const SetAgentStatusRequest = z.object({ status: AgentStatus });
export type SetAgentStatusRequest = z.infer<typeof SetAgentStatusRequest>;

/** `PUT /api/agents/:id/skills` → `AgentDetail`. Geçersiz ya da var olmayan skill 400. */
export const AssignSkillsRequest = z.object({
  skills: z.array(DefinitionName).max(20),
  baseRevision: Revision,
});
export type AssignSkillsRequest = z.infer<typeof AssignSkillsRequest>;

/**
 * `POST /api/agents/:id/runs` → 202 `AgentRun`. Ajanı sohbet dışında, kendi bağlamıyla
 * çalıştırır (deneme görevi, bağımsız inceleme). GERÇEK model çağrısıdır.
 */
export const StartAgentRunRequest = z.object({
  input: z.string().trim().min(1).max(MESSAGE_TEXT_MAX),
  taskType: TaskType.optional(),
  /** Verilirse tanımdaki atamanın yerine bu skill'ler kullanılır. */
  skills: z.array(DefinitionName).max(20).optional(),
  model: z.string().max(200).optional(),
  /** Kaydedilmemiş bir tanımı denemek için (`agent` taslağının kimliği). */
  draftId: Id.optional(),
});
export type StartAgentRunRequest = z.infer<typeof StartAgentRunRequest>;

/** `GET /api/agents/:id/runs`, `GET /api/agent-runs?conversationId=…` */
export const AgentRunListResponse = z.object({ items: z.array(AgentRun) });
export type AgentRunListResponse = z.infer<typeof AgentRunListResponse>;
/* `GET /api/agent-runs/:id` → `AgentRun`; `POST /api/agent-runs/:id/cancel` → `AgentRun` */

/* ============================ FAZ 3: seçim, taslak, soru ============================ */

/**
 * `POST /api/orchestration/select` → `TaskSelection`. Görev için ajan ve skill seçer; gerçek
 * model çağrısı yapar (yönlendirici ajan). Hiçbir şeyi çalıştırmaz. `conversationId` verilirse
 * sonuç o konuşmanın `selection` taslağı olarak da saklanır (`TaskSelection.id` = taslak kimliği).
 * Test planı da bir taslaktır (`kind: 'plan'`); kimliği taslak kimliğidir.
 */
export const SelectForTaskRequest = z.object({
  task: z.string().trim().min(1).max(MESSAGE_TEXT_MAX),
  conversationId: Id.optional(),
});
export type SelectForTaskRequest = z.infer<typeof SelectForTaskRequest>;

/**
 * FAZ 8 §6 (paket B, K-252):
 * - `GET /api/agents/:id/performance` → `AgentPerformance`. Yalnız sayılar, saklı kayıtlardan
 *   (ajan çalıştırmaları, ajanın testlerinin motor sonuçları, bağımsız inceleme kararları).
 *   Kayıt yoksa sayılar 0, `window.from` ve `medianDurationMs` null. Ajan yoksa 404.
 * - `PUT /api/selections/:id/agents/:agentId` (`SetSelectedAgentRequest`) → `TaskSelection`.
 *   Kullanıcı seçimdeki `:agentId` ajanının yerine başka bir ajan seçer (`:id` = seçim taslağı
 *   kimliği = `TaskSelection.id`). Yeni ajan `override` (`previousAgentId` = önerilen ajan) ve
 *   yeniden hesaplanmış `rationale` taşır; adımlar ve skill'ler yeni ajana geçer, `mode` yeniden
 *   türetilir. Önerilen ajana geri dönmek `override`'ı kaldırır. Ajan yok ya da çalıştırılamazsa
 *   409 `agent_unusable`; yeni ajan seçimde zaten varsa 400; seçimden grafik kurulduysa 409
 *   `graph_started` (değişiklik grafik görevinden yapılır: `SetGraphTaskAgentRequest`).
 */
export const SetSelectedAgentRequest = z.strictObject({ agentId: DefinitionName });
export type SetSelectedAgentRequest = z.infer<typeof SetSelectedAgentRequest>;

/**
 * `GET /api/conversations/:id/workspace` — konuşmanın taslakları, TÜM soruları (açık, yanıtlanmış,
 * kapatılmış) ve ajan çalıştırmaları. `GET /api/questions/:id` → `AgentQuestion`.
 */
export const ConversationWorkspace = z.object({
  drafts: z.array(WorkspaceDraft),
  questions: z.array(AgentQuestion),
  runs: z.array(AgentRun),
});
export type ConversationWorkspace = z.infer<typeof ConversationWorkspace>;

/**
 * `GET /api/workspace-drafts/:id` → `WorkspaceDraft`.
 * `POST /api/workspace-drafts/:id/save` → `WorkspaceDraft` (status `saved`). Skill/ajan taslağını
 * kalıcı tanıma atomik olarak yazar. Taslak geçersizse 400; kayıtlı dosya değişmez.
 * `name` verilirse o adla kaydedilir ("farklı isimle kaydet").
 * #437 (K-311): bileşim taslağında çözülmemiş çelişki varsa 409 `composition_unresolved_conflicts`.
 * `acceptUnresolvedConflictIds`: kullanıcının çözmeden kabul ettiği ZORUNLU OLMAYAN çelişkiler, tek
 * tek. Zorunlu çelişki burada adlandırılsa da kayıt reddedilir. Bileşim taslağı değilse yok sayılır.
 */
export const SaveWorkspaceDraftRequest = z.object({
  name: DefinitionName.optional(),
  acceptUnresolvedConflictIds: z.array(ConflictId).max(100).optional(),
});
export type SaveWorkspaceDraftRequest = z.infer<typeof SaveWorkspaceDraftRequest>;
/**
 * `PUT /api/workspace-drafts/:id` — kullanıcı taslağı elle düzenledi.
 * FAZ 8 (K-248, eklemeli): `baseIteration` kullanıcının düzenlemeye başladığı yinelemedir. Verilir
 * ve taslak o yinelemeden ilerlemişse 409 `stale_iteration`; içerik değişmez, arayüz birleştirme
 * sunar. Verilmezse önceki davranış (son yazan kazanır) sürer.
 */
export const UpdateWorkspaceDraftRequest = z.object({
  content: z.string().max(200_000),
  baseIteration: z.number().int().positive().optional(),
});
export type UpdateWorkspaceDraftRequest = z.infer<typeof UpdateWorkspaceDraftRequest>;

/**
 * `GET /api/workspace-drafts/:id/revisions` → taslağın tutulan sürümleri, en yenisi önce
 * (en çok `WORKSPACE_DRAFT_REVISIONS_MAX`). Bilinmeyen taslak 404.
 */
export const WorkspaceDraftRevisionsResponse = z.object({
  items: z.array(WorkspaceDraftRevision),
});
export type WorkspaceDraftRevisionsResponse = z.infer<typeof WorkspaceDraftRevisionsResponse>;
/* `POST /api/workspace-drafts/:id/discard` → `WorkspaceDraft` */

/** `PUT /api/conversations/:id/agent` (yanıt sürerken 409 `conversation_busy`) → `Conversation`. Süren yanıt varken 409. */
export const SetConversationAgentRequest = z.object({ agentId: DefinitionName.nullable() });
export type SetConversationAgentRequest = z.infer<typeof SetConversationAgentRequest>;

/* `POST /api/questions/:id/dismiss` → `AgentQuestion`. Yanıt, `questionId` taşıyan bir ileti olarak gönderilir. */

/* ============================ FAZ 4: test koşusu ============================ */

/** `GET /api/environments` */
export const EnvironmentListResponse = z.object({ items: z.array(Environment) });
export type EnvironmentListResponse = z.infer<typeof EnvironmentListResponse>;

/** `POST /api/environments` (201) · `PUT /api/environments/:id` · `DELETE` (204) */
export const SaveEnvironmentRequest = z.strictObject({
  name: z.string().min(1).max(80),
  baseUrl: z.url().max(300),
  extraOrigins: z.array(z.url().max(300)).max(10).default([]),
  kind: z.enum(['local', 'test', 'staging', 'production']),
  allowWrites: z.boolean(),
  /**
   * K-316: ağ vekili. Kayıt bütündür: verilmezse null (vekil kaldırılır), `extraOrigins` gibi.
   * Vekil sunucusu yalnız bu makinede olabilir (`PROXY_LOOPBACK_HOSTS`).
   */
  proxy: EnvironmentProxy.nullable().default(null),
  /**
   * K-321: kimlik sağlayıcı kökenleri; her biri `baseUrl` ya da `extraOrigins` içinde olmalı.
   * Kayıt bütündür: verilmezse boş.
   */
  authOrigins: z.array(z.url().max(300)).max(5).default([]),
});
export type SaveEnvironmentRequest = z.infer<typeof SaveEnvironmentRequest>;

/**
 * K-320 (FAZ 8 S11, eklemeli): ortam kasasındaki bir gizli girdinin adı. Araç girdilerinde
 * `{{secret:AD}}` olarak kullanılır. Küçük harf de olabilir (`portal_admin`): ad gizli değildir,
 * test verisi belgesindeki başvurularla aynı yazılır. K-327: `_user` ile biten ad bir test hesabının
 * kullanıcı adıdır, gizli değildir; değeri ajanlara açık gösterilir (`portal_admin_user` ↔ `portal_admin`).
 */
export const EnvironmentSecretName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

/**
 * K-327 kuralının tek yeri (K-425, #657: Ortamlar ekranının "Kasa" bölümü de bunu okur): adı bu
 * sonekle biten girdi bir test hesabının kullanıcı adıdır, gizli değildir; değeri ajanlara açık
 * gösterilir ve raporda görünür.
 */
export const ENVIRONMENT_SECRET_PUBLIC_SUFFIX = '_user';

/** Girdi açık mı (`<ad>_user`)? Yalnız sonekten oluşan ad açık sayılmaz. */
export const isPublicEnvironmentSecret = (name: string): boolean =>
  name.length > ENVIRONMENT_SECRET_PUBLIC_SUFFIX.length &&
  name.endsWith(ENVIRONMENT_SECRET_PUBLIC_SUFFIX);

/** Bir gizli girdinin değeri en çok bu kadar karakterdir (K-425: form alanı da bunu kullanır). */
export const ENVIRONMENT_SECRET_VALUE_MAX = 500;

/**
 * `PUT /api/environments/:id/secrets/:name` (204). Değer ortamın kasasına (işletim sisteminin
 * anahtar zinciri) yazılır; hiçbir yanıtta, olayda, logda ya da veritabanında görünmez.
 * `DELETE /api/environments/:id/secrets/:name` (204).
 */
export const SetEnvironmentSecretRequest = z.strictObject({
  value: z.string().min(1).max(ENVIRONMENT_SECRET_VALUE_MAX),
});
export type SetEnvironmentSecretRequest = z.infer<typeof SetEnvironmentSecretRequest>;

/** `GET /api/environments/:id/secrets`: yalnız adlar (değer asla). */
export const EnvironmentSecretsResponse = z.object({
  names: z.array(EnvironmentSecretName).max(50),
});
export type EnvironmentSecretsResponse = z.infer<typeof EnvironmentSecretsResponse>;

/**
 * `GET /api/test-runs` (yeniden eskiye). FAZ 6: arama, süzme ve imleçli sayfalama; sorgu
 * parametreleri `report.ts` içinde (`TEST_RUN_LIST_MAX` üstünde) belgelidir. `hasMore` iken
 * sıradaki sayfa `cursor=<nextCursor>` ile okunur. FAZ 6 öncesi sunucuda iki alan da yoktur.
 */
/**
 * FAZ 6 (ek): koşu listesinin satırı. `TestRun.result` motorun koşu kaydına yazdığı sonuçtur
 * (`deriveRunResult`: test yoksa `inconclusive`, yalnız `completed` koşuda dolu). Listede
 * gösterilecek karar `verdict`'tir: raporun `verdict.overall` alanıyla AYNI işlevle
 * (`decideVerdict`) koşu durumu, test sayıları ve gerektiğinde (bütün testler geçtiyse)
 * zorunlu kontrol + kanıt koşuluyla hesaplanır; iki ekran aynı kararı gösterir (örn. testsiz
 * koşu `no_tests`, kontrolsüz "geçti" `inconclusive`). `verdictLabel` Türkçe ad,
 * `verdictReason` / `verdictReasonCode` raporun ilk gerekçesi. FAZ 6 düzeltmesi öncesi sunucuda
 * yoktur; sunucu artık her satırda yazar.
 */
export const TestRunListItem = TestRun.extend({
  verdict: ReportVerdict.optional(),
  verdictLabel: z.string().optional(),
  verdictReasonCode: ReportReasonCode.nullable().optional(),
  verdictReason: z.string().nullable().optional(),
});
export type TestRunListItem = z.infer<typeof TestRunListItem>;

/**
 * K-415 (#647): bir konuşmanın koşusu boş yer beklerken sıradaki yeri. `ahead`: önündeki
 * konuşma sayısı (0: sıradaki ilk o), `running`: dolu yer sayısı, `limit`: aynı anda yürüyebilen
 * koşu sayısı, `since`: sıraya girdiği an. Süre tahmini yoktur: sunucu bunu bilemez.
 */
export const RunQueueState = z.object({
  ahead: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  since: z.string(),
  /**
   * K-419: neden bekliyor. `slots`: koşu sayısı dolu; `memory`: sayı dolu değil ama sunucunun
   * belleği yeni bir koşuya yetmiyor. K-466: `device`: kişinin kendi bilgisayarındaki cihazda
   * başka bir testi sürüyor (`ahead`, `running` ve `limit` o cihazın sırasıdır).
   */
  reason: z.enum(['slots', 'memory', 'device']).optional(),
  /**
   * K-466: yalnız `device` nedeninde ve yalnız sohbetin sahibine: kişinin bilgisayarı ve cihazı
   * süren öteki sohbeti. Başkası (yönetici, imzalı bağlantıyı açan) bu alanı almaz.
   */
  device: z
    .object({
      /** Beklenen cihazın platformu; istek platform adı vermediyse ve cihaz bilinmiyorsa null. */
      platform: z.enum(['android', 'ios']).nullable(),
      computer: z.string(),
      /** Cihazı o an süren test (kişinin kendi sohbeti); durdurulduysa ya da bilinmiyorsa null. */
      holder: z.object({ conversationId: Id, title: z.string() }).nullable(),
    })
    .optional(),
  /**
   * K-466: aynen gösterilecek cümle; web, Claude (MCP), Slack ve izleme sayfası aynısını yazar.
   * İçinde ad yoktur: kim okursa okusun kişinin öteki işini ele vermez.
   */
  message: z.string().optional(),
});
export type RunQueueState = z.infer<typeof RunQueueState>;
/**
 * K-466: boş koşu yeri ya da bellek bekleyen testin cümlesi (K-415, K-419). Cihaz bekleyenin
 * cümlesi `deviceQueueText`.
 */
export function runQueueText(
  queue: Pick<RunQueueState, 'ahead' | 'running' | 'limit' | 'reason'>,
): string {
  const why =
    queue.reason === 'memory'
      ? `sunucunun belleği şu an yeni bir koşuya yetmiyor (${queue.running} koşu sürüyor)`
      : `aynı anda en çok ${queue.limit} koşu yürür ve hepsi dolu`;
  const place = queue.ahead === 0 ? 'Sıradaki ilk test bu.' : `Önünde ${queue.ahead} test var.`;
  return `Test sırada: ${why}. ${place} Süren koşulardan biri bitince kendiliğinden başlar.`;
}

export const TestRunListResponse = z.object({
  items: z.array(TestRunListItem),
  /** K-415: yalnız `conversationId` ile sorulduğunda; konuşmanın koşusu sırada değilse null. */
  queue: RunQueueState.nullable().optional(),
  nextCursor: z.string().nullable().optional(),
  hasMore: z.boolean().optional(),
  /** Yalnız `includeTotal=1` ile: süzgeçle eşleşen toplam koşu sayısı. */
  total: z.number().int().nonnegative().optional(),
});
export type TestRunListResponse = z.infer<typeof TestRunListResponse>;

/**
 * K-462: koşunun ait olduğu isteğin sonucu (`GET /api/conversations/:id/outcome` kuralı, K-453).
 * Bir istek birden çok koşu açabilir, yarıda kesilmiş ya da durdurulmuş olabilir; geçen tek koşu
 * isteği geçirmez.
 */
export const RunRequestResult = z.object({
  verdict: ReportVerdict,
  verdictLabel: z.string(),
  verdictReason: z.string().nullable(),
  /** Kararı veren koşu, soruşulan koşudan başkasıysa; değilse null. */
  run: z.object({ id: Id, title: z.string() }).nullable(),
});
export type RunRequestResult = z.infer<typeof RunRequestResult>;

/** `GET /api/test-runs/:id` */
export const TestRunDetailResponse = z.object({
  run: TestRun,
  cases: z.array(TestCase),
  /** Açık soru (koşu `waiting_for_input` iken). */
  questionId: Id.nullable(),
  frame: LiveFrame.nullable(),
  /**
   * K-462 (eklemeli): isteğin bütünü, yalnız bu koşunun kendi sonucundan AYRILIYORSA. Koşu ya da
   * istek sürüyorsa, koşu isteğin sayılan koşusu değilse (yeniden denendi, elle yinelendi) null.
   */
  request: RunRequestResult.nullable().optional(),
  /** K-466 (eklemeli): başlamış koşu öteki platformu beklerken neyi beklediği; beklemiyorsa null. */
  queue: RunQueueState.nullable().optional(),
});
export type TestRunDetailResponse = z.infer<typeof TestRunDetailResponse>;

/** `GET /api/test-runs/:id/steps?caseId=&after=<index>&limit=` */
export const RunStepListResponse = z.object({ items: z.array(RunStep), hasMore: z.boolean() });
export type RunStepListResponse = z.infer<typeof RunStepListResponse>;

/** `GET /api/test-runs/:id/assertions?caseId=&status=&after=<kimlik>&limit=` (eskiden yeniye) */
export const AssertionListResponse = z.object({ items: z.array(Assertion), hasMore: z.boolean() });
export type AssertionListResponse = z.infer<typeof AssertionListResponse>;

export const EVIDENCE_PAGE_MAX = 1000;
/**
 * `GET /api/test-runs/:id/evidence?caseId=&stepId=&type=&after=<kanıt kimliği>&limit=<1..1000>`
 * (eskiden yeniye). `limit` verilmezse 1000: sayfalamayı bilmeyen istemci eskisi gibi çalışır.
 * `hasMore` iken sıradaki sayfa `after=<nextCursor>` ile okunur (`nextCursor` = son öğenin
 * kimliği). `after` bu koşunun kanıtı değilse 400. FAZ 5 öncesi sunucuda iki alan da yoktur.
 */
export const EvidenceListResponse = z.object({
  items: z.array(Evidence),
  hasMore: z.boolean().optional(),
  nextCursor: Id.nullable().optional(),
});
export type EvidenceListResponse = z.infer<typeof EvidenceListResponse>;

/** Tek dilimde en çok bu kadar bayt döner. */
export const EVIDENCE_SLICE_MAX_BYTES = 256 * 1024;
export const EVIDENCE_SLICE_DEFAULT_BYTES = 64 * 1024;

/**
 * `GET /api/evidence/:id/content?offset=<bayt>&limit=<1..262144>` → `EvidenceContentSlice`
 * (application/json). `offset` ya da `limit` verildiğinde dilim kipi çalışır; ikisi de yoksa uç
 * eskisi gibi ham baytları döner. Yalnız metin türleri (`application/json`, `text/*`) ve
 * `sensitive` olmayan kanıt dilimlenir; öbürleri 415 `unsupported_media_type`.
 *
 * Konumlar dosyadaki UTF-8 BAYT konumudur. Dilim saklanan (zaten maskeli) içerikten kesilir;
 * sunucu sınırları bir UTF-8 karakterini, bir `{{secret:AD}}` / `{{var:ad}}` başvurusunu ya da
 * bir `•` maske dizisini bölmeyecek biçimde kaydırır: `offset` geriye, bitiş ileriye. Bu yüzden
 * dönen `offset` istenenden küçük, `length` `limit`ten biraz büyük olabilir. Sıradaki dilim her
 * zaman `nextOffset` ile istenir. `offset > totalBytes` 400. Dosya yoksa 410.
 */
export const EvidenceContentSlice = z.object({
  evidenceId: Id,
  mediaType: z.string(),
  /** Dilimin gerçek başlangıcı (bayt). */
  offset: z.number().int().nonnegative(),
  /** Dilimin bayt uzunluğu. */
  length: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  /** Sıradaki dilimin başlangıcı; içerik bittiyse null. */
  nextOffset: z.number().int().nonnegative().nullable(),
  hasMore: z.boolean(),
  text: z.string(),
});
export type EvidenceContentSlice = z.infer<typeof EvidenceContentSlice>;

/**
 * `GET /api/test-runs/:id/summary` → `RunSummary`. Koşunun türetilmiş, yan etkisiz özeti: sonuç
 * paneli ve FAZ 6 raporu aynı okuma modelini kullanır. Her çağrıda veritabanından yeniden
 * türetilir; süren koşuda o anki durumu verir (`final: false`). Koşu yoksa 404.
 */
export const RunSummary = z.object({
  run: TestRun,
  /** Koşu bitti (`completed`, `cancelled`, `failed`, `error`): sayılar artık değişmez. */
  final: z.boolean(),
  counts: RunCounts,
  /**
   * K-453 (eklemeli): raporun kararı, listedekiyle aynı kuralla (`decideVerdict`). `run.result`
   * ajanın beyanı olabilir; koşunun sonucu budur.
   */
  verdict: ReportVerdict.optional(),
  verdictLabel: z.string().optional(),
  verdictReason: z.string().nullable().optional(),
  /** Bitmemiş koşuda null. */
  durationMs: z.number().int().nonnegative().nullable(),
  environmentName: z.string(),
  cases: z.array(
    z.object({
      id: Id,
      index: z.number().int().nonnegative(),
      title: z.string(),
      kind: TestCase.shape.kind,
      technique: TestCase.shape.technique,
      /** K-364 (eklemeli): testin etiketleri. */
      tags: TestCase.shape.tags,
      agentId: DefinitionName.nullable(),
      state: TestCase.shape.state,
      result: TestCase.shape.result,
      /** Sonucun gerekçesi (engel, eksik doğrulama, teknik hata, geri çekme). */
      reason: z.string().nullable(),
      /** Yeniden doğrulamanın sınıfı; doğrulanmamış testte null. */
      classification: FailureVerification.shape.classification.nullable(),
      reproducibility: FailureVerification.shape.reproducibility.nullable(),
      hasDefect: z.boolean(),
      hasSideEffects: z.boolean(),
      counts: TestCase.shape.counts,
      evidenceCount: z.number().int().nonnegative(),
      durationMs: z.number().int().nonnegative().nullable(),
    }),
  ),
  steps: z.object({
    total: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  assertions: z.object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    inconclusive: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
    /** Model değerlendirmesi (`ai_judgement`); sonucu tek başına `passed` yapmaz. */
    aiJudgements: z.number().int().nonnegative(),
  }),
  evidence: z.object({
    total: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    sensitive: z.number().int().nonnegative(),
    /** Yalnız en az bir kanıtı olan türler. */
    byType: z.partialRecord(EvidenceType, z.number().int().positive()),
  }),
  skills: TestRun.shape.skills,
  /** Koşuda görev alan ajanlar: koşunun kaydettikleri ve adım ya da test yürütmüş olanlar. */
  agents: z.array(
    z.object({
      id: DefinitionName,
      name: z.string(),
      version: z.string().nullable(),
      cases: z.number().int().nonnegative(),
      steps: z.number().int().nonnegative(),
    }),
  ),
});
export type RunSummary = z.infer<typeof RunSummary>;

/**
 * `GET /api/conversations/:id/outcome` (K-453): konuşmanın son test isteği ne sonuç verdi?
 * Bir istek birden çok koşu açabilir (arayüz ile API, web ile mobil); sonuç hepsinindir.
 */
export const ConversationOutcome = z.object({
  /**
   * Sonucu oluşturan koşular, yeniden eskiye; koşu daha açılmadıysa ya da yanıt koşu açamadan
   * yarıda kesildiyse boş. Hiçbir testi sonuca varmadan kapanıp aynı adla, aynı uzman ajanla
   * yeniden denenen koşu burada değil, `otherRunIds` içindedir.
   */
  runs: z.array(TestRunListItem),
  /** Konuşmanın öteki koşuları, yeniden eskiye: önceki isteklerinki, elle yinelenenler. */
  otherRunIds: z.array(Id),
  /**
   * İstek sonuçlandı: koşuların hepsi bitti, ajan sustu, yanıt bekleyen soru yok. Yalnız o zaman
   * `verdict` doludur; daha önce açılacak bir koşu ya da verilecek bir yanıt sonucu değiştirebilir.
   */
  settled: z.boolean(),
  /**
   * Koşuların en kötüsü: bir test kaldıysa `failed`; `passed` yalnız hepsi geçtiyse ve isteğin
   * son yanıtı yarıda kesilmediyse (kesildiyse yürütülmemiş test kalmış olabilir:
   * `inconclusive`, nedeni `verdictReason`).
   */
  verdict: ReportVerdict.nullable(),
  verdictLabel: z.string().nullable(),
  verdictReason: z.string().nullable(),
  /** Kararı veren koşu (en yenisi). */
  decidingRunId: Id.nullable(),
  counts: RunCounts,
  /** Koşusu boş yer bekliyorsa sıradaki yeri. */
  queue: RunQueueState.nullable(),
});
export type ConversationOutcome = z.infer<typeof ConversationOutcome>;

/**
 * Kanıt üst verisi: `GET /api/evidence/:id` → `Evidence`.
 * Kanıt içeriği: `GET /api/evidence/:id/content` (ham bayt, `Content-Type` kanıtın türü;
 * `?download=1` ek olarak indirir). Dosya yoksa 410. Canlı kare:
 * `GET /api/test-runs/:id/frame` (image/jpeg; `X-Frame-Sequence`, `X-Frame-Captured-At`;
 * kare yoksa 404).
 * İçerik yanıtları `X-Content-Type-Options: nosniff` taşır; image/png, image/jpeg,
 * application/json ve text/plain dışındaki her tür ve `sensitive` kanıtın tamamı
 * `Content-Disposition: attachment` ile gelir (tarayıcıda çizilmez).
 */

/** `POST /api/test-runs/:id/pause|resume|stop` → güncel koşu. Uygulanamazsa 409. */
export const RunControlResponse = z.object({ run: TestRun });
export type RunControlResponse = z.infer<typeof RunControlResponse>;

/**
 * `POST /api/test-runs/:id/rerun` (202 → `RunControlResponse`, yeni koşu): kayıtlı adımları modelsiz yeniden yürüten yeni koşu.
 * `scope: 'failed'` yalnız başarısız ve hatalı testleri alır. Yan etkili test yalnız
 * `allowSideEffects` ile yinelenir; yoksa `blocked` olarak kaydedilir.
 * "Testi yeniden dene" = `caseIds: [<test>]`. Süren koşuda tek adımı yerinde yineleme
 * bu sürümde yok (kullanıcı talimatla ajandan isteyebilir).
 */
export const RerunRequest = z.strictObject({
  scope: z.enum(['all', 'failed']).default('all'),
  caseIds: z.array(Id).max(200).optional(),
  allowSideEffects: z.boolean().default(false),
  /**
   * FAZ 6 (ek): kayıtlı tanım sürümü eksikse ne yapılacağı (`RerunMissingVersionMode`);
   * varsayılan `replay_recorded`. `exclude_cases` bütün seçilen testleri dışarıda bırakırsa 409.
   */
  onMissingVersion: RerunMissingVersionMode.optional(),
  /**
   * FAZ 7.1 (C-05): yinelenmezlik. Aynı kimlikle tekrarlanan istek (çift tıklama, ağ yeniden
   * denemesi) yeni koşu açmaz, ilk isteğin koşusunu döndürür (202). Kimlik başka bir kaynak
   * koşu için kullanılmışsa 409. Kimliksiz istekte de aynı kaynak için kurulmakta ya da
   * sürmekte olan yeniden yürütme varken ikincisi 409 alır.
   */
  clientRequestId: ClientRequestId.optional(),
});
export type RerunRequest = z.infer<typeof RerunRequest>;
/**
 * FAZ 6: `POST …/rerun` yanıtı. `run` yeni koşudur (ayrı kimlik, `rerunOf` = kaynak). `rerun`
 * hangi kipin kullanıldığını, kayıtlı tanım sürümlerinin durumunu ve yan etki izninin GÜNCEL
 * ortama göre nasıl değerlendirildiğini söyler. Kaynak koşunun kayıtları değişmez.
 */
export const RerunResponse = RunControlResponse.extend({ rerun: RerunPlan.optional() });
export type RerunResponse = z.infer<typeof RerunResponse>;

/**
 * `POST /api/test-runs/:id/cases/:caseId/retract` → `RetractCaseResponse`: yanlış kurulmuş
 * testin başarısızlığını geri çeker (test tanımı hatalıydı, ürün değil). Yalnız bitmiş ve
 * sonucu `failed` olan test için; sonuç `inconclusive`, `resultReason` "Geri çekildi: …",
 * `verification.classification` `test_error` olur, varsa `defect` kaldırılır. Başarısız
 * doğrulamalar ve kanıt değişmez. Koşu bittikten sonra da uygulanır. 404 koşu/test yok,
 * 409 test `failed` değil (bir test en çok bir kez geri çekilir).
 */
export const RetractCaseRequest = z.strictObject({ reason: z.string().trim().min(20).max(1000) });
export type RetractCaseRequest = z.infer<typeof RetractCaseRequest>;
export const RetractCaseResponse = z.object({ run: TestRun, case: TestCase });
export type RetractCaseResponse = z.infer<typeof RetractCaseResponse>;

/**
 * `POST /api/test-runs/:id/instructions` (201 → `RunInstruction`): koşu sürerken talimat.
 * Bitmiş koşuda 409. `GET /api/test-runs/:id/instructions` → `RunInstructionListResponse`.
 */
export const RunInstructionRequest = z.strictObject({ text: z.string().min(1).max(2000) });
export type RunInstructionRequest = z.infer<typeof RunInstructionRequest>;
export const RunInstructionListResponse = z.object({ items: z.array(RunInstruction) });
export type RunInstructionListResponse = z.infer<typeof RunInstructionListResponse>;

/**
 * `POST /api/questions/:id/answer` → `AnswerQuestionResponse`: her tür sorunun yanıtı.
 * Gizli değerler sohbete yazılmaz; sohbete yalnız "gizli girdi verildi" bilgisi düşer.
 * Yanıt bir kullanıcı iletisi olarak konuşmayı sürdürür (ajanın sıradaki yanıtı başlar).
 * Soru açık değilse 409 (yanıtlanmış ya da kapatılmış soru yeniden açılmaz); tek istisna aynı
 * `clientRequestId` ile yinelenen aynı istektir (200, ilk yanıt).
 */
export const AnswerQuestionRequest = z.strictObject({
  answers: z
    .array(
      z.strictObject({
        id: z.string().max(40),
        /**
         * `text` ve `secret` için değer; `environment` için `'allow' | 'allow_read_only' | 'deny'`.
         * Kayıt onayı maddesinde (`approval`, K-179) yalnız `Kaydet` | `Kaydetme`; başkası 400.
         */
        value: z.string().max(4000).default(''),
        /** Çok seçimli soruda seçilenler; verilirse `value` yok sayılır. */
        values: z.array(z.string().max(200)).max(8).optional(),
        /**
         * Yalnız `secret` maddesinde: kullanıcıda bu bilgi yok. `value` boş kalır, kasaya bir şey
         * yazılmaz, ajana verilmediği söylenir. Boş `value` tek başına bu anlama gelmez (400).
         */
        declined: z.literal(true).optional(),
      }),
    )
    .min(1)
    .max(6),
  /**
   * FAZ 5: yinelenmezlik anahtarı (ileti gönderimindeki `ClientRequestId` ile aynı biçim).
   * Aynı anahtar ve aynı yanıtlarla yinelenen istek (ağ tekrarı, çift tıklama, sayfa yenileme)
   * ilk isteğin yanıtını döner; koşu yanıtı yalnız bir kez alır. Anahtarsız, başka anahtarlı ya
   * da aynı anahtarla FARKLI yanıt taşıyan ikinci istek 409 alır.
   */
  clientRequestId: ClientRequestId.optional(),
});
export type AnswerQuestionRequest = z.infer<typeof AnswerQuestionRequest>;
export const AnswerQuestionResponse = z.object({
  question: AgentQuestion,
  /**
   * Yanıtı taşıyan kullanıcı iletisi ve başlayan ajan yanıtı. FAZ 8 (K-246, paket A): görev
   * grafiğindeki alt ajanın sorusunda (`question.graphId` dolu) null: yanıt konuşmaya ileti
   * olarak girmez, yalnız o görevi yeniden başlatır; `assistantMessageId` de null'dır.
   */
  userMessageId: Id.nullable(),
  assistantMessageId: Id.nullable(),
});
export type AnswerQuestionResponse = z.infer<typeof AnswerQuestionResponse>;
