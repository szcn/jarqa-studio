/**
 * FAZ 7.4: bilgi geçidi (Knowledge Gateway). Ajanların ve Bilgi ekranının şirket bilgisini
 * (self-hosted Hindsight) yetkileri içinde kullanması. Kurallar ve gerekçe: `docs/KNOWLEDGE.md`
 * ("Bilgi geçidi"), kararlar K-220 – K-244.
 *
 * Değişmez kurallar:
 *  - Her sorgu geçitten geçer; geçit kullanıcı (tek yerel kullanıcı), proje, ajan, izin kapsamı,
 *    izinli kaynaklar, izinli bankalar ve gizlilik kipini denetler. Yetkisiz içerik modele
 *    GİRMEDEN süzülür (süzülenler yalnız nedeniyle sayılır).
 *  - `source_url` Hindsight'tan gelmez: yalnız Studio'nun durum tablosundan (K-181).
 *  - Model kaynakları yalnız `[K1] tür · başlık` olarak görür; etiketler konuşma içinde kararlıdır.
 *  - Bilgi metni hiçbir loga ve olaya girmez; olaylar yalnız kimlik, aşama ve sayı taşır.
 *  - Hindsight'a ulaşılamazsa "bilgi kullanılamıyor" denir, Studio'nun geri kalanı sürer ve
 *    sonuçlar "şirket bilgisiyle doğrulanmadı" diye işaretlenir.
 */
import { z } from 'zod';
import { Id, Timestamp } from './common.ts';
import { DefinitionName } from './definition.ts';
import {
  KnowledgeCodePolicy,
  KnowledgeErrorCode,
  KnowledgeHealthStatus,
  KnowledgeLlmProfile,
} from './knowledge.ts';
import {
  KnowledgeBankId,
  KnowledgeBasis,
  KnowledgeDocKind,
  KnowledgeDocumentId,
  KnowledgeLogicalArea,
  KnowledgePlanSource,
  KnowledgeRecordStatus,
  KnowledgeRefLabel,
  KnowledgeSourceKind,
  KnowledgeSourceRole,
  KnowledgeVerification,
} from './knowledge-refs.ts';
import { SourceContentPolicy } from './source.ts';
import {
  KnowledgeDomainName,
  KnowledgePrivacyMode,
  KnowledgeSettings,
} from './knowledge-settings.ts';

export {
  DEFAULT_KNOWLEDGE_PRIVACY_MODE,
  DEFAULT_KNOWLEDGE_SETTINGS,
  KnowledgeDomainName,
  KnowledgePrivacyMode,
  KnowledgeSettings,
  RunKnowledge,
} from './knowledge-settings.ts';

/** Kısmi güncelleme; en az bir alan. */
export const UpdateKnowledgeSettingsRequest = KnowledgeSettings.partial().refine(
  (value) => Object.keys(value).length > 0,
  { message: 'en az bir alan' },
);
export type UpdateKnowledgeSettingsRequest = z.infer<typeof UpdateKnowledgeSettingsRequest>;

/**
 * Genel varsayılanın güncellemesi (`PUT /api/knowledge/settings`). K-222 düzeltmesi: her kip
 * genel varsayılan olabilir (önceki "yalnız açık seçim" koşulu kaldırıldı).
 */
export const UpdateGlobalKnowledgeSettingsRequest = UpdateKnowledgeSettingsRequest;

/**
 * K-222: skill başına gizlilik kipi (`GET /api/knowledge/skills`, `PUT /api/knowledge/skills/:name`).
 * K-243: `GET` bütün etkin (arşivde olmayan) skill'leri listeler; kip seçmemiş skill
 * `privacyMode: null`, `updatedAt: null` ile gelir (kaydı olan arşivdeki skill de listede kalır).
 * Bir çalıştırmaya verilen skill'lerden biri kip seçtiyse ve konuşma kendi kipini AÇIKÇA
 * seçmediyse en katı olan geçerlidir (K-232): herhangi biri `full_local` ise `full_local`, değilse
 * herhangi biri `company_allowed` ise o, değilse `company_and_code_derived`; hiçbiri seçmediyse
 * varsayılan. `null`: skill kip seçmiyor.
 */
export const KnowledgeSkillSetting = z.object({
  skill: DefinitionName,
  privacyMode: KnowledgePrivacyMode.nullable(),
  /** Kipin kaydedildiği an; kip hiç kaydedilmemişse (`GET` listesinde) null. */
  updatedAt: Timestamp.nullable(),
});
export type KnowledgeSkillSetting = z.infer<typeof KnowledgeSkillSetting>;

export const KnowledgeSkillSettingList = z.object({ items: z.array(KnowledgeSkillSetting) });
export type KnowledgeSkillSettingList = z.infer<typeof KnowledgeSkillSettingList>;

export const PutKnowledgeSkillSettingRequest = z.object({
  privacyMode: KnowledgePrivacyMode.nullable(),
});

/** Etkin kipin nereden geldiği: genel varsayılan, konuşmanın açık seçimi ya da skill(ler). */
export const KnowledgePrivacySource = z.enum(['default', 'conversation', 'skill']);

/**
 * Etkin gizlilik kipi ve görünür işaret (K-222): `codeDerivedActive` iken arayüz bir
 * işaret gösterir ("koddan türetilmiş bilgi açık").
 */
export const KnowledgePrivacyState = z.object({
  mode: KnowledgePrivacyMode,
  source: KnowledgePrivacySource,
  /** Kipi seçen skill'ler (`source: 'skill'`); yoksa boş. */
  skills: z.array(DefinitionName),
  codeDerivedActive: z.boolean(),
});
export type KnowledgePrivacyState = z.infer<typeof KnowledgePrivacyState>;

/**
 * Konuşma ayarı: kısmi güncelleme ya da `{ inherit: true }` (konuşmanın kendi ayarını siler, genel
 * varsayılan geçerli olur).
 */
export const UpdateConversationKnowledgeRequest = z.union([
  z.object({ inherit: z.literal(true) }).strict(),
  UpdateKnowledgeSettingsRequest,
]);
export type UpdateConversationKnowledgeRequest = z.infer<typeof UpdateConversationKnowledgeRequest>;

/* ---------------------------------------------------------------- bankalar */

/**
 * İzinli banka. `source`: bu Studio'nun bir kaynağının bankası. `attached`: başka bir Studio
 * örneğinin içe aldığı, bu örneğe `STUDIO_KNOWLEDGE_ATTACHED_BANKS` ile SALT OKUNUR bağlanmış banka
 * (K-224); politikası adından (`-local` → `local_only`) ve belge metadata'sından okunur, katı olan
 * geçerlidir.
 */
export const KnowledgeBankOrigin = z.enum(['source', 'attached']);
export type KnowledgeBankOrigin = z.infer<typeof KnowledgeBankOrigin>;

/**
 * Bankanın ajanlara açıklığı (verilen gizlilik kipinde): `allowed` hepsi, `code_derived_only`
 * kod bilgisi, kod blokları çıkarılmış olarak (`company_and_code_derived`, `local_only` banka), `denied` hiç.
 */
export const KnowledgeAgentAccess = z.enum(['allowed', 'code_derived_only', 'denied']);
export type KnowledgeAgentAccess = z.infer<typeof KnowledgeAgentAccess>;

/**
 * K-350: kod bilgisinin kaynağı. `studio`: Studio'nun depodan ürettiği kod belgeleri (`git`
 * kaynakları); `kb`: bilgi kartı deposu (kart kipindeki `markdown` kaynağı ya da
 * `STUDIO_KNOWLEDGE_KB_BANKS` bankası).
 */
export const KnowledgeCodeSource = z.enum(['studio', 'kb']);
export type KnowledgeCodeSource = z.infer<typeof KnowledgeCodeSource>;

/** K-350: `STUDIO_KNOWLEDGE_CODE_SOURCE`: hangi kod bilgisi kaynağı okunur (varsayılan `studio`). */
export const KnowledgeCodeSourceMode = z.enum(['studio', 'kb', 'both']);
export type KnowledgeCodeSourceMode = z.infer<typeof KnowledgeCodeSourceMode>;

export const KnowledgePermittedBank = z.object({
  bank: KnowledgeBankId,
  origin: KnowledgeBankOrigin,
  contentPolicy: SourceContentPolicy,
  /** Bu bankaya yazan Studio kaynakları (açık ya da kapalı); bağlı bankada boş. */
  sourceIds: z.array(Id),
  /** Kaynakların türleri; bağlı bankada bilinmiyorsa boş. */
  kinds: z.array(KnowledgeSourceKind),
  /** En az bir AÇIK kaynağı var ya da bağlı. Kapalı kaynağın belgeleri sorgulanmaz (#300). */
  active: z.boolean(),
  agentAccess: KnowledgeAgentAccess,
  /** Studio'nun bildiği belge sayısı; bağlı bankada null. */
  documentCount: z.number().int().nonnegative().nullable(),
  /**
   * K-350 (eklemeli): bankanın TAMAMI tek bir kod bilgisi kaynağıysa o kaynak; karışık ya da kod
   * bankası değilse yok. `codeSourceActive: false`: anahtar bu kaynağı kapattı, banka sorgulanmaz.
   */
  codeSource: KnowledgeCodeSource.nullable().optional(),
  codeSourceActive: z.boolean().optional(),
});
export type KnowledgePermittedBank = z.infer<typeof KnowledgePermittedBank>;

/**
 * `GET /api/knowledge/gateway/banks` sorgusu. `privacyMode` (K-242): kaydedilmemiş bir kipin
 * önizlemesi; verilirse yanıt o kipe göredir. `conversationId` ile birlikte verilirse yalnız kipi
 * değiştirir (konuşma yine doğrulanır; listenin kipten başka konuşmaya bağlı yanı yok: banka ve
 * kaynak seçimi sorguyu daraltır, izinli listeyi değil). Hiçbir şey kaydedilmez.
 */
export const KnowledgeBankListQuery = z.object({
  conversationId: Id.optional(),
  privacyMode: KnowledgePrivacyMode.optional(),
});
export type KnowledgeBankListQuery = z.infer<typeof KnowledgeBankListQuery>;

export const KnowledgeBankListResponse = z.object({
  /** Listenin kipi: `?privacyMode=` verildiyse o, değilse konuşmanın (yoksa genel) etkin kipi. */
  privacyMode: KnowledgePrivacyMode,
  items: z.array(KnowledgePermittedBank),
  /** `STUDIO_KNOWLEDGE_ATTACHED_BANKS` değerleri (`*` sonekli desen olabilir). */
  attachedPatterns: z.array(z.string().max(80)),
});
export type KnowledgeBankListResponse = z.infer<typeof KnowledgeBankListResponse>;

/**
 * Bağlı bir bankanın Hindsight'taki gerçek durumu (anahtarlı `…/documents?limit=1` yanıtından):
 * `filled` belge var, `empty` banka var ama belgesi yok, `missing` banka yok (404), `auth` anahtar
 * kabul edilmedi (401/403), `unreachable` süresinde yanıt gelmedi ya da bağlantı kurulamadı.
 */
export const KnowledgeBankFill = z.enum(['filled', 'empty', 'missing', 'auth', 'unreachable']);
export type KnowledgeBankFill = z.infer<typeof KnowledgeBankFill>;

/**
 * Anahtarı taşıyan bir istek başarılı oldu mu: `accepted` evet, `rejected` 401/403 (ya da kayıtlı
 * anahtar yok), `unreachable` yanıt gelmedi. `/health` ve `/version` anahtarsız gider; bilginin
 * kullanılabilir olduğunu yalnız bu alan söyler.
 */
export const KnowledgeKeyCheck = z.enum(['accepted', 'rejected', 'unreachable']);
export type KnowledgeKeyCheck = z.infer<typeof KnowledgeKeyCheck>;

export const KnowledgeBankState = z.object({
  bank: KnowledgeBankId,
  state: KnowledgeBankFill,
  /** Hindsight'ın bildirdiği belge sayısı; okunamadıysa (`auth`, `unreachable`) null. */
  documents: z.number().int().nonnegative().nullable(),
});
export type KnowledgeBankState = z.infer<typeof KnowledgeBankState>;

/**
 * `GET /api/knowledge/gateway/bank-states`: bağlı (`attached`) bankaların gerçek belge sayıları ve
 * anahtar denetimi. Durum yanıtından (`…/gateway/status`) ayrıdır: o beklemeden yanıtlar, bu
 * Hindsight'a sorar (aynı anda en çok 4 istek, banka başına 5 sn) ve sunucuda 60 sn saklanır.
 * Yalnız banka adı ve sayı taşır; anahtar ya da belge içeriği taşımaz.
 */
export const KnowledgeBankStatesResponse = z.object({
  key: KnowledgeKeyCheck,
  /** Bağlı bankalar, ada göre sıralı. Bağlı banka yoksa boş. */
  items: z.array(KnowledgeBankState),
  /** Sayısı okunabilen bankaların belge toplamı. */
  documents: z.number().int().nonnegative(),
  /** Hindsight'a sorulduğu an (saklanan yanıtta eski olabilir). */
  checkedAt: Timestamp,
});
export type KnowledgeBankStatesResponse = z.infer<typeof KnowledgeBankStatesResponse>;

/* ---------------------------------------------------------------- durum */

export const KnowledgeGatewayLimits = z.object({
  recallTimeoutMs: z.number().int().positive(),
  reflectTimeoutMs: z.number().int().positive(),
  /** Bir görevin (kök ajan çalıştırması) en çok bilgi sorgusu (önbellekten gelenler sayılmaz). */
  queryBudget: z.number().int().positive(),
  cacheTtlMs: z.number().int().nonnegative(),
});
export type KnowledgeGatewayLimits = z.infer<typeof KnowledgeGatewayLimits>;

/** Genel bakış: bağlantı, profil, izinli bankalar, eşitleme durumu (7.4 §2–3). Yalnız sayı. */
export const KnowledgeGatewayStatus = z.object({
  enabled: z.boolean(),
  /** Hindsight ulaşılabilir; değilse ajanlar bilgisiz sürer (`knowledge_unavailable`). */
  available: z.boolean(),
  health: KnowledgeHealthStatus,
  version: z.string().max(40).nullable(),
  profile: KnowledgeLlmProfile,
  /** Etkin profil doğrulanmış yerel (yansıtma `local_only` bankada yalnız bu durumda). */
  profileVerifiedLocal: z.boolean(),
  /**
   * Eklemeli: bu kurulumda dil modeli profili okunabiliyor mu. `false`: ortak kurulum (pod) ya da
   * `STUDIO_KNOWLEDGE_PROFILE_PROBE=off`; profil hiç gözlenmez, bu bir uyarı değildir. Yoksa okunur.
   */
  profileReadable: z.boolean().optional(),
  /** K-317: kod ve kod türevli içerik Claude'a gidebilir mi, kod belgesini kim yazar. */
  codePolicy: KnowledgeCodePolicy.nullable().default(null),
  /** K-350 (eklemeli): hangi kod bilgisi kaynağı okunuyor. */
  codeSource: KnowledgeCodeSourceMode.optional(),
  banks: z.array(KnowledgePermittedBank),
  sync: z.object({
    sources: z.number().int().nonnegative(),
    enabledSources: z.number().int().nonnegative(),
    documents: z.number().int().nonnegative(),
    activeRuns: z.number().int().nonnegative(),
    /** Son koşusu `failed` ya da `interrupted` olan kaynak. */
    failedSources: z.number().int().nonnegative(),
    lastSyncAt: Timestamp.nullable(),
  }),
  defaults: KnowledgeSettings,
  limits: KnowledgeGatewayLimits,
  error: KnowledgeErrorCode.nullable(),
  checkedAt: Timestamp,
});
export type KnowledgeGatewayStatus = z.infer<typeof KnowledgeGatewayStatus>;

/* ------------------------------------------------------------ sorgu bağlamı */

/** Sorgunun kimin için yapıldığı (her sorguda denetlenir ve yanıtta `applied` olarak döner). */
export const KnowledgeQueryContext = z.object({
  agentId: DefinitionName.nullable().default(null),
  conversationId: Id.nullable().default(null),
  agentRunId: Id.nullable().default(null),
  testRunId: Id.nullable().default(null),
  skill: DefinitionName.nullable().default(null),
});
export type KnowledgeQueryContext = z.infer<typeof KnowledgeQueryContext>;

/** Yanıtı kim görür: `user` (Bilgi ekranı, yerelde) ya da `agent` (dış model bağlamı). */
export const KnowledgeAudience = z.enum(['user', 'agent']);
export type KnowledgeAudience = z.infer<typeof KnowledgeAudience>;

/** Geçidin uyguladığı kapsam (yalnız kimlik ve ad). */
export const KnowledgeAppliedScope = z.object({
  /** Tek yerel kullanıcı (Studio kimlik doğrulamasız, yalnız 127.0.0.1). */
  user: z.literal('local'),
  audience: KnowledgeAudience,
  agentId: DefinitionName.nullable(),
  /** Proje süzgeci (`project` metadata'sı); boş = hepsi. */
  projects: z.array(z.string().max(120)),
  areas: z.array(KnowledgeLogicalArea),
  /** Seçili kaynaklar; boş = izinli hepsi. */
  sourceIds: z.array(Id),
  /** Gerçekten sorgulanan bankalar. */
  banks: z.array(KnowledgeBankId),
  privacyMode: KnowledgePrivacyMode,
});
export type KnowledgeAppliedScope = z.infer<typeof KnowledgeAppliedScope>;

/* ---------------------------------------------------------------- recall */

export const KnowledgeRecallBudget = z.enum(['low', 'mid', 'high']);

/**
 * K-241: istemcinin ürettiği sorgu kimliği (Bilgi ekranı). Verilirse yanıtın `queryId`'si odur ve
 * sorgunun gerçek aşamaları `knowledge.activity` olarak bu `queryId` ile, `conversationId`,
 * `agentRunId` null yayımlanır (kaydedilmez; yalnız canlı ilerleme). Verilmezse sunucu üretir ve
 * aşama olayı yayımlanmaz.
 */
export const KnowledgeClientQueryId = Id;

export const KnowledgeRecallRequest = z.object({
  query: z.string().trim().min(2).max(1000),
  areas: z.array(KnowledgeLogicalArea).max(7).optional(),
  /** Sorguyu yönlendirir (sorgu metnine eklenir); süzmez. */
  domains: z.array(KnowledgeDomainName).max(20).optional(),
  /** `project` metadata'sına göre süzer. */
  projects: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  sourceIds: z.array(Id).max(50).optional(),
  banks: z.array(KnowledgeBankId).max(30).optional(),
  budget: KnowledgeRecallBudget.default('mid'),
  maxResults: z.number().int().min(1).max(30).default(10),
  /** Verilmezse konuşmanın (yoksa genel) ayarı. */
  privacyMode: KnowledgePrivacyMode.optional(),
  /** K-241: istemcinin sorgu kimliği (aşama olayları için). */
  queryId: KnowledgeClientQueryId.optional(),
  context: KnowledgeQueryContext.default({
    agentId: null,
    conversationId: null,
    agentRunId: null,
    testRunId: null,
    skill: null,
  }),
});
export type KnowledgeRecallRequest = z.input<typeof KnowledgeRecallRequest>;

/** Bir belgenin Studio'daki bilgisi (içerik yok). */
export const KnowledgeDocumentInfo = z.object({
  documentId: KnowledgeDocumentId,
  bank: KnowledgeBankId,
  /** Studio kaynağı; bağlı bankada metadata'daki kimlik ya da null. */
  sourceId: Id.nullable(),
  sourceType: KnowledgeSourceKind.nullable(),
  docKind: KnowledgeDocKind,
  title: z.string().max(300).nullable(),
  /** Yalnız Studio'nun durum tablosundan (K-181); bilinmiyorsa null. */
  sourceUrl: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .nullable(),
  version: z.string().max(80).nullable(),
  /** Kaynağın güncellenme anı (güncellik). */
  updatedAt: Timestamp.nullable(),
  area: KnowledgeLogicalArea.nullable(),
  project: z.string().max(120).nullable(),
  domain: z.string().max(120).nullable(),
  contentPolicy: SourceContentPolicy,
  verification: KnowledgeVerification,
  codeDerived: z.boolean(),
  /** Belge Studio'nun durum tablosunda `synced` olarak bulundu. */
  known: z.boolean(),
  /**
   * FAZ 8 §9 (eklemeli, K-255): kaynağın rolü; geçit belge türü, alan ve kaynak metadata'sından
   * kural tabanlı yazar (`knowledgeRoleOf`, sunucu). FAZ 8 öncesi etiket kayıtlarında yok.
   */
  role: KnowledgeSourceRole.optional(),
  /** FAZ 8 §9 (eklemeli, K-255): kaydın kaynaktaki durumu; bilinmiyorsa null. */
  recordStatus: KnowledgeRecordStatus.nullable().optional(),
  /** K-350 (eklemeli): kod bilgisiyse hangi kaynaktan; kod bilgisi değilse null / yok. */
  codeSource: KnowledgeCodeSource.nullable().optional(),
});
export type KnowledgeDocumentInfo = z.infer<typeof KnowledgeDocumentInfo>;

/** Yanıtta atıf yapılan belge. */
export const KnowledgeCitedDocument = KnowledgeDocumentInfo.extend({
  label: KnowledgeRefLabel,
  /** İlgili bölüm: git `source_refs`'in ilki ya da Hindsight parçası (`parça N`). */
  section: z.string().max(300).nullable(),
});
export type KnowledgeCitedDocument = z.infer<typeof KnowledgeCitedDocument>;

export const KnowledgeFactType = z.enum(['world', 'experience', 'observation', 'other']);

export const KnowledgeFact = z.object({
  id: z.string().min(1).max(200),
  text: z.string().max(4000),
  type: KnowledgeFactType,
  verification: KnowledgeVerification,
  /** Dayandığı belgelerin etiketleri (`documents[].label`). */
  refs: z.array(KnowledgeRefLabel).max(20),
  /** Hindsight'ın son sıralama puanı (0–1); yoksa null. */
  score: z.number().nullable(),
});
export type KnowledgeFact = z.infer<typeof KnowledgeFact>;

export const KnowledgeBankQueryStatus = z.enum(['ok', 'cached', 'failed', 'timeout', 'skipped']);

export const KnowledgeBankQuery = z.object({
  bank: KnowledgeBankId,
  status: KnowledgeBankQueryStatus,
  code: KnowledgeErrorCode.nullable(),
  durationMs: z.number().int().nonnegative(),
  /** Hindsight'ın döndürdüğü (süzmeden önce). */
  hits: z.number().int().nonnegative(),
  /**
   * K-422 (eklemeli): `durationMs`'in sırada geçen parçası; kalanı Hindsight'ın bu bankayı arama
   * süresi. Önbellekten gelen ve paylaşılan yanıtta yoktur.
   */
  waitedMs: z.number().int().nonnegative().optional(),
});
export type KnowledgeBankQuery = z.infer<typeof KnowledgeBankQuery>;

/** Modele girmeden süzülen bilginin nedeni (yalnız sayılır). */
export const KnowledgeFilterReason = z.enum([
  /** Banka izinli değil ya da seçili değil. */
  'bank_not_permitted',
  /** Gizlilik kipi bu bilgiyi dış modele kapatıyor (`full_local`). */
  'privacy_mode',
  /** `local_only` içerik dış modele gitmez. */
  'local_only',
  /** `-local` metin kod blokları çıkarılınca boş kaldı (K-222 koruması). */
  'code_density',
  /** Kaynağı kapalı ya da kaldırılıyor (#300). */
  'source_disabled',
  /** Kaynak seçili değil. */
  'source_not_selected',
  /** Kullanıcı belgeyi bilgiden çıkardı ya da belge bankada değil. */
  'document_excluded',
  /** Belge bilinmiyor (Studio kaynağı yok, banka bağlı değil). */
  'unknown_document',
  'area_not_selected',
  'project_not_selected',
  /** K-350: kod bilgisinin bu kaynağı anahtarla kapalı (`STUDIO_KNOWLEDGE_CODE_SOURCE`). */
  'code_source_off',
]);
export type KnowledgeFilterReason = z.infer<typeof KnowledgeFilterReason>;

/**
 * Sorgunun sonucu: `ok`; `partial` bazı bankalar yanıt vermedi; `empty` bilgi bulunamadı;
 * `unavailable` Hindsight'a ulaşılamadı (sonuçlar şirket bilgisiyle doğrulanmadı); `disabled`
 * bilgi kapalı (modül ya da ayar); `denied` gizlilik kipi ya da yetki hiçbir bankaya izin
 * vermiyor; `budget_exhausted` görevin sorgu bütçesi doldu.
 */
export const KnowledgeQueryStatus = z.enum([
  'ok',
  'partial',
  'empty',
  'unavailable',
  'disabled',
  'denied',
  'budget_exhausted',
]);
export type KnowledgeQueryStatus = z.infer<typeof KnowledgeQueryStatus>;

export const KnowledgeRecallResponse = z.object({
  queryId: Id,
  status: KnowledgeQueryStatus,
  facts: z.array(KnowledgeFact),
  documents: z.array(KnowledgeCitedDocument),
  banks: z.array(KnowledgeBankQuery),
  /** Süzülen olgu sayıları, nedenine göre. */
  filtered: z.partialRecord(KnowledgeFilterReason, z.number().int().nonnegative()),
  /** Bütün bankalar önbellekten geldi. */
  cached: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  applied: KnowledgeAppliedScope,
  /** Kalan sorgu bütçesi (görev bağlamında); bağlamsız sorguda null. */
  budgetLeft: z.number().int().nonnegative().nullable(),
});
export type KnowledgeRecallResponse = z.infer<typeof KnowledgeRecallResponse>;

/* ---------------------------------------------------------------- reflect */

/**
 * Yetkili yansıtma: Hindsight'ın LLM'i yanıt yazar (abonelik profilinde içerik Claude'a gider).
 * `authorize: true` kullanıcının açık onayıdır; ajanlar yansıtma ÇAĞIRMAZ. `local_only` bankada
 * yalnız profil doğrulanmış yerelken; `full_local` kipinde yalnız doğrulanmış yerel profilde.
 */
export const KnowledgeReflectRequest = z.object({
  query: z.string().trim().min(2).max(1000),
  bank: KnowledgeBankId,
  budget: z.enum(['low', 'mid']).default('low'),
  authorize: z.literal(true),
  privacyMode: KnowledgePrivacyMode.optional(),
  context: KnowledgeQueryContext.default({
    agentId: null,
    conversationId: null,
    agentRunId: null,
    testRunId: null,
    skill: null,
  }),
});
export type KnowledgeReflectRequest = z.input<typeof KnowledgeReflectRequest>;

/**
 * `llm_busy`: Hindsight'ın LLM'i meşgul ya da yavaş (içe alma sürüyor olabilir); `refused`: kip
 * ya da profil izin vermiyor; `abstained`: yeterli bilgi yok. `no_llm` (K-376): bilgi servisi
 * yansıtma isteğini kabul etmedi (bu kurulumda dil modeli yok); arama çalışır.
 */
export const KnowledgeReflectStatus = z.enum([
  'ok',
  'abstained',
  'unavailable',
  'llm_busy',
  'refused',
  'disabled',
  'no_llm',
]);

export const KnowledgeReflectResponse = z.object({
  status: KnowledgeReflectStatus,
  /** Yansıtma metni; her zaman `derived` (kaynakta birebir yok). */
  text: z.string().max(20_000).nullable(),
  verification: z.literal('derived'),
  documents: z.array(KnowledgeCitedDocument),
  profile: KnowledgeLlmProfile,
  code: KnowledgeErrorCode.nullable(),
  durationMs: z.number().int().nonnegative(),
});
export type KnowledgeReflectResponse = z.infer<typeof KnowledgeReflectResponse>;

/* -------------------------------------------------------------- Explorer */

/**
 * Bilgi gezgini (7.4 §4): doğal dil sorusu → recall (olgular + kaynaklar). `synthesize: true`
 * ayrıca bir bankada yetkili yansıtma ister (`reflectBank`, verilmezse en çok olgu dönen banka).
 * Kaynakla desteklenmeyen iddia kesin bilgi gibi sunulmaz: `source` dışındaki olgular ve yansıtma
 * metni arayüzde "doğrulanmamış / türetilmiş" işaretlidir.
 */
export const KnowledgeExploreRequest = z.object({
  question: z.string().trim().min(2).max(1000),
  areas: z.array(KnowledgeLogicalArea).max(7).optional(),
  sourceIds: z.array(Id).max(50).optional(),
  banks: z.array(KnowledgeBankId).max(30).optional(),
  privacyMode: KnowledgePrivacyMode.optional(),
  synthesize: z.boolean().default(false),
  reflectBank: KnowledgeBankId.optional(),
  /** K-241: istemcinin sorgu kimliği (aşama olayları için); `recall.queryId` olarak döner. */
  queryId: KnowledgeClientQueryId.optional(),
});
export type KnowledgeExploreRequest = z.input<typeof KnowledgeExploreRequest>;

export const KnowledgeExploreResponse = z.object({
  recall: KnowledgeRecallResponse,
  synthesis: KnowledgeReflectResponse.nullable(),
});
export type KnowledgeExploreResponse = z.infer<typeof KnowledgeExploreResponse>;

/**
 * K-423: `accept` başlığında bu tür olan `POST /api/knowledge/explore` satır satır yanıtlanır
 * (her satır bir JSON). Soru sorulan her banka yanıtladığında o ana kadarki sonuç `partial`
 * satırıyla gelir (`recall.status` `partial`; `recall.banks` yalnız biten bankalar,
 * `recall.applied.banks` sorulanların tümü; belge etiketleri satırdan satıra değişmez). Son satır
 * `done` (başlıksız isteğin yanıtının aynısı) ya da `error`dur. Araya giren bir vekil satırları
 * biriktirirse hepsi sonda gelir: yalnız ara sonuç görünmez.
 */
export const KNOWLEDGE_EXPLORE_LINES = 'application/x-ndjson';
export const KnowledgeExploreLine = z.discriminatedUnion('type', [
  z.object({ type: z.literal('partial'), recall: KnowledgeRecallResponse }),
  z.object({ type: z.literal('done'), response: KnowledgeExploreResponse }),
  /** `ApiError.error` gibi; yanıt başladıktan sonra çıkan hata HTTP koduyla söylenemez. */
  z.object({
    type: z.literal('error'),
    error: z.object({ code: z.string(), message: z.string(), requestId: z.string() }),
  }),
]);
export type KnowledgeExploreLine = z.infer<typeof KnowledgeExploreLine>;

/* --------------------------------------------------- son aramalar (K-424) */

/**
 * Bir aramanın süresi ve bankaları. Soru metni, bulunan bilgi ve kişi YOKTUR: yalnız banka adı,
 * kod ve sayı. `by`: `person` ekranda bekleyen bir kişi; `agent` bir ajanın geçitten yaptığı
 * arama; `skill` skill kipindeki ajanın kendi yardımcısı (`bin/hindsight-ara`; banka başına bir
 * kayıt).
 */
export const KnowledgeSearchTiming = z.object({
  queryId: Id,
  at: Timestamp,
  by: z.enum(['person', 'agent', 'skill']),
  budget: KnowledgeRecallBudget,
  status: KnowledgeQueryStatus,
  durationMs: z.number().int().nonnegative(),
  /** Sorunun süre sınırı (sırada bekleme dâhil). */
  limitMs: z.number().int().positive(),
  banks: z.array(KnowledgeBankQuery),
});
export type KnowledgeSearchTiming = z.infer<typeof KnowledgeSearchTiming>;

/** `GET /api/knowledge/gateway/searches`: sunucu açıldığından beri son aramalar, yeniden eskiye. */
export const KnowledgeSearchTimings = z.object({
  items: z.array(KnowledgeSearchTiming),
  /** Şu an aranan ve sırada bekleyen banka sayısı; aynı anda en çok kaçı aranır. */
  gate: z.object({
    running: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
    parallel: z.number().int().positive(),
  }),
});
export type KnowledgeSearchTimings = z.infer<typeof KnowledgeSearchTimings>;

/* ------------------------------------------------------- belge getirme */

export const KnowledgeGatewayDocumentQuery = z.object({
  bank: KnowledgeBankId,
  documentId: KnowledgeDocumentId,
});

/** Belgenin bilgisi + bankadaki metni (kullanıcıya, yerelde; en çok 100 000 karakter). */
export const KnowledgeGatewayDocument = z.object({
  document: KnowledgeDocumentInfo,
  text: z.string().max(100_000),
  truncated: z.boolean(),
});
export type KnowledgeGatewayDocument = z.infer<typeof KnowledgeGatewayDocument>;

/* ------------------------------------------------- Skill Mode akış aşamaları */

/**
 * 7.4 §5 ve §7: görev akışının bilgi aşamaları. Olaylar GERÇEK ilerlemeyi yansıtır: bir aşama
 * yalnız gerçekten yapıldığında `started`/`completed` olur; yapılmadıysa `skipped` (nedeniyle).
 *  - `task_understanding`, `domain_identification`, `knowledge_requirement`,
 *    `permission_filtering`: akışın karar adımları;
 *  - `jira_records`: Jira bankaları sorgulanıyor ("İlgili Jira kayıtları araştırılıyor");
 *  - `business_rules`: `business_rules` alanındaki sonuçlar ("Şirket iş kuralları inceleniyor");
 *  - `regression_history`: `historical_defects` alanındaki sonuçlar ("Geçmiş regression kayıtları");
 *  - `technical_docs`: Confluence / KB / kod bankaları ve `architecture` alanı ("Teknik dokümanlar");
 *  - `source_verification`: belgeler Studio'nun durum tablosuyla doğrulanıyor.
 */
export const KnowledgeStage = z.enum([
  'task_understanding',
  'domain_identification',
  'knowledge_requirement',
  'permission_filtering',
  'jira_records',
  'business_rules',
  'regression_history',
  'technical_docs',
  'source_verification',
]);
export type KnowledgeStage = z.infer<typeof KnowledgeStage>;

export const KnowledgeStageStatus = z.enum(['started', 'completed', 'skipped', 'failed']);
export type KnowledgeStageStatus = z.infer<typeof KnowledgeStageStatus>;

/**
 * Aşamanın nedeni / sonucu (yalnız kod): `not_needed` (görev bilgi gerektirmiyor), `disabled`,
 * `privacy_full_local`, `no_banks`, `knowledge_unavailable`, `budget_exhausted`, `cached`,
 * `found`, `none_found`, `partial`, `cancelled` (istemci vazgeçti, K-240); görev türü ya da alan
 * adı da olabilir.
 */
export const KnowledgeStageCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

export const KnowledgeActivity = z.object({
  id: Id,
  /** Konuşma; Bilgi ekranı sorgusunda (K-241) null. */
  conversationId: Id.nullable(),
  /** Ajan çalıştırması; Bilgi ekranı sorgusunda (K-241) null. */
  agentRunId: Id.nullable(),
  agentId: DefinitionName.nullable(),
  /**
   * Aynı görev akışının sorgusu (`KnowledgeRecallResponse.queryId`); karar adımlarında da dolu.
   * Bilgi ekranında istemcinin verdiği `queryId` (K-241).
   */
  queryId: Id.nullable(),
  stage: KnowledgeStage,
  status: KnowledgeStageStatus,
  code: KnowledgeStageCode.nullable(),
  /**
   * Bu çalıştırmada etkin gizlilik kipi (K-222 işareti: `codeDerivedActive`); karar adımından önce
   * bilinmiyorsa null.
   */
  privacy: KnowledgePrivacyState.nullable(),
  /**
   * Sayılar (olgu, belge, süzülen); içerik yok. `terms` (#344): yalnız `domain_identification`
   * aşamasında, görevden çıkarılan anahtar terim sayısı (orada `documents` 0'dır).
   */
  counts: z
    .object({
      facts: z.number().int().nonnegative(),
      documents: z.number().int().nonnegative(),
      filtered: z.number().int().nonnegative(),
      terms: z.number().int().nonnegative().optional(),
      /**
       * K-394 (eklemeli): süren bir banka aşamasında (`started`) kaç bankanın işi bitti
       * (yanıtladı, süresi doldu ya da atlandı) ve aşamada kaç banka var. Ekran "4/10 banka" yazar.
       */
      banksDone: z.number().int().nonnegative().optional(),
      banksTotal: z.number().int().positive().optional(),
    })
    .nullable(),
  at: Timestamp,
});
export type KnowledgeActivity = z.infer<typeof KnowledgeActivity>;

/* ---------------------------------------------------- kullanım ve izlenebilirlik */

/** Bir ajan çalıştırmasının bilgiyi nasıl aldığı: bağlam katkısı ya da araç (`knowledge.*`). */
export const KnowledgeUsageVia = z.enum(['context', 'tool']);

/** Konuşmada (ya da çalıştırmada) kullanılan kaynak (Skill Mode "kullanılan kaynaklar"). */
export const KnowledgeUsedSource = z.object({
  label: KnowledgeRefLabel,
  document: KnowledgeDocumentInfo,
  /** Kaç kez modele verildi. */
  uses: z.number().int().positive(),
  via: z.array(KnowledgeUsageVia),
  agents: z.array(DefinitionName),
  agentRunIds: z.array(Id).max(50),
  firstUsedAt: Timestamp,
  lastUsedAt: Timestamp,
});
export type KnowledgeUsedSource = z.infer<typeof KnowledgeUsedSource>;

export const KnowledgeUsageQuery = z
  .object({ conversationId: Id.optional(), agentRunId: Id.optional() })
  .refine((v) => (v.conversationId === undefined) !== (v.agentRunId === undefined), {
    message: 'conversationId ya da agentRunId (yalnız biri)',
  });

export const KnowledgeUsageResponse = z.object({
  items: z.array(KnowledgeUsedSource),
  /** K-222: bağlama giren `local_only` (kod) belgelerin kimlikleri; yalnız kimlik. */
  localDocumentIds: z.array(KnowledgeDocumentId),
});
export type KnowledgeUsageResponse = z.infer<typeof KnowledgeUsageResponse>;

/** Skill Mode bilgi durumu: geçerli ayar, kullanılan kaynaklar, son akışın aşamaları. */
export const ConversationKnowledge = z.object({
  conversationId: Id,
  settings: KnowledgeSettings,
  /** Konuşmanın kendi ayarı yok; genel varsayılan geçerli. */
  inherited: z.boolean(),
  /**
   * Konuşmanın kendi açık seçimleri (yalnız verilen alanlar); `inherited` iken boş nesne.
   * `privacyMode` burada yoksa kip varsayılandan ya da skill'den gelir.
   */
  overrides: KnowledgeSettings.partial(),
  /** Konuşma düzeyinde etkin kip (skill seçimi çalıştırma başınadır: `activity[].privacy`). */
  privacy: KnowledgePrivacyState,
  /**
   * K-222: bu konuşmada ajan bağlamına GİREN `local_only` (kod) belgelerin kimlikleri; yalnız
   * kimlik, değer yok.
   */
  localDocumentIds: z.array(KnowledgeDocumentId),
  usedSources: z.array(KnowledgeUsedSource),
  /** Son görev akışının aşamaları (zaman sırasıyla). */
  activity: z.array(KnowledgeActivity),
});
export type ConversationKnowledge = z.infer<typeof ConversationKnowledge>;

/** Senaryo ↔ belge bağı (izlenebilirlik). */
export const KnowledgeScenarioLink = z.object({
  conversationId: Id,
  /** Plan taslağı (`WorkspaceDraft.id`) ve sürümü. */
  draftId: Id,
  iteration: z.number().int().positive(),
  scenarioId: z.string().max(40),
  scenarioTitle: z.string().max(300),
  label: KnowledgeRefLabel,
  basis: KnowledgeBasis,
  linkedAt: Timestamp,
});
export type KnowledgeScenarioLink = z.infer<typeof KnowledgeScenarioLink>;

export const KnowledgeDocumentTraceQuery = z.object({
  documentId: KnowledgeDocumentId,
  bank: KnowledgeBankId.optional(),
});

/** "Bu belge hangi testleri etkiliyor": senaryolar, ajan çalıştırmaları, test koşuları. */
export const KnowledgeDocumentTrace = z.object({
  documentId: KnowledgeDocumentId,
  /** Belgenin bilgisi (Studio tablosundan ya da son kullanımından); bilinmiyorsa null. */
  document: KnowledgeDocumentInfo.nullable(),
  /** Her plan taslağının yalnız SON sürümündeki bağlar. */
  scenarios: z.array(KnowledgeScenarioLink),
  agentRuns: z.array(
    z.object({
      agentRunId: Id,
      agentId: DefinitionName,
      conversationId: Id.nullable(),
      via: KnowledgeUsageVia,
      at: Timestamp,
    }),
  ),
  /** Belgeyi kullanan ajan çalıştırmasının zincirinde açılmış test koşuları. */
  testRuns: z.array(z.object({ testRunId: Id, agentRunId: Id, startedAt: Timestamp })),
});
export type KnowledgeDocumentTrace = z.infer<typeof KnowledgeDocumentTrace>;

export const KnowledgeScenarioTraceQuery = z.object({
  draftId: Id,
  scenarioId: z.string().min(1).max(40),
});

/** "Bu senaryo hangi belgelere dayanıyor" (planın son sürümü). */
export const KnowledgeScenarioTrace = z.object({
  draftId: Id,
  iteration: z.number().int().positive(),
  scenarioId: z.string().max(40),
  basis: KnowledgeBasis,
  documents: z.array(KnowledgePlanSource),
});
export type KnowledgeScenarioTrace = z.infer<typeof KnowledgeScenarioTrace>;
