/**
 * FAZ 7.3: şirket bilgisinin self-hosted Hindsight'a içe alınması. Kurallar ve gerekçe:
 * `docs/KNOWLEDGE.md`, kararlar K-181 – K-189.
 *
 * Değişmez kurallar:
 *  - Studio bilgi servisine yalnız loopback adresinden (`config.knowledge.url`) gider; API anahtarı
 *    yalnız anahtar zincirindedir, hiçbir yanıtta, olayda ya da logda yer almaz.
 *  - Fiziksel banka ERİŞİM KAPSAMINA göre ayrılır (`KnowledgeAccessScope` + içerik politikası);
 *    mantıksal alan (`KnowledgeLogicalArea`) bankanın İÇİNDE etiket ve metadata'dır, güvenlik
 *    sınırı değildir.
 *  - `local_only` içerik (koddan türetilen her şey dahil) yalnız Hindsight'ın etkin LLM profili
 *    DOĞRULANMIŞ biçimde `local` iken içe alınır; değilse kaynak reddedilir.
 *  - Kaynağa ulaşılamaması ya da sayımın yarım kalması hiçbir zaman "belgeler silindi" sayılmaz.
 *  - İçerik bankaya kaynaktaki gibi gider; sır ve kişisel veri yalnız kaynak ayarı açıksa
 *    maskelenir (K-187, varsayılan kapalı). Algılama ve sayım her zaman; çoğu sır olan belge hiç
 *    gitmez.
 *  - Hata ve geçmiş kayıtları yalnız kod ve kimlik taşır; belge içeriği taşımaz.
 */
import { z } from 'zod';
import { Id, Timestamp } from './common.ts';
import { JiraProjectKey } from './jira.ts';
import { SourceContentPolicy } from './source.ts';
import {
  KnowledgeBankId,
  KnowledgeDocumentId,
  KnowledgeLogicalArea,
  KnowledgeSourceKind,
} from './knowledge-refs.ts';

/* ------------------------------------------------------------------ temel */

/**
 * Erişim kapsamı: aynı kişilerin görebildiği içerik kümesinin kısa adı (ör. `company`,
 * `kb-portal`, `jira-s1a2b3c4-fav`). Fiziksel bankanın adı bundan türer (`knowledgeBankId`).
 * Küçük harf, rakam ve tire; 2–40 karakter. `-local` ile BİTEMEZ (K-210): `x-local` kapsamının
 * bankası (`<önek>-x-local`) `x` kapsamının `local_only` bankasıyla aynı ad olurdu; dış modele
 * izinli içerik yerel bankaya girer ve o bankada gözlem açılırdı (K-182, K-184).
 */
export const KNOWLEDGE_SCOPE_PATTERN = /^(?!.*-local$)[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;
export const KnowledgeAccessScope = z.string().regex(KNOWLEDGE_SCOPE_PATTERN);
export type KnowledgeAccessScope = z.infer<typeof KnowledgeAccessScope>;

/**
 * Belge kimliklerindeki kısa ad (Markdown koleksiyonu, Git deposu): küçük harf, rakam, tire,
 * nokta ve alt çizgi; 1–60 karakter. Kişi ya da makine adı taşımamalı.
 */
export const KnowledgeCollection = z.string().regex(/^[a-z0-9](?:[a-z0-9._-]{0,58}[a-z0-9])?$/);
export type KnowledgeCollection = z.infer<typeof KnowledgeCollection>;

/** Fiziksel banka adı öneki (`STUDIO_KNOWLEDGE_BANK_PREFIX`, varsayılan `jqs`). */
export const KnowledgeBankPrefix = z.string().regex(/^[a-z][a-z0-9]{1,7}(?:-[a-z0-9]{1,24})?$/);

/**
 * K-182. Fiziksel banka: erişim kapsamı + içerik politikası. `local_only` içerik ayrı bir
 * `-local` bankasındadır: abonelik profilinde yapılacak bir reflect/birleştirme onu dışarı
 * taşımasın diye aynı bankaya hiç girmez.
 */
export function knowledgeBankId(
  prefix: string,
  scope: KnowledgeAccessScope,
  policy: SourceContentPolicy,
): KnowledgeBankId {
  return `${prefix}-${scope}${policy === 'local_only' ? '-local' : ''}`;
}

/**
 * Hindsight'ın genel LLM profili (the local Hindsight setup). `unknown`:
 * Studio doğrulayamadı; `local_only` içe alma reddedilir.
 */
export const KnowledgeLlmProfile = z.enum(['local', 'subscription', 'unknown']);
export type KnowledgeLlmProfile = z.infer<typeof KnowledgeLlmProfile>;

/* ------------------------------------------------------------- belge kimliği */

/** sha256, onaltılık. */
export const KnowledgeContentHash = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * 7.3 §7 belge metadata'sı. Hindsight'a giden kopya `snake_case` anahtarlı dizgi eşlemidir
 * (`knowledge/metadata.ts`); `sourceUrl` ORADA YOKTUR (K-127: makine adı modele gidebilecek
 * yere yazılmaz), yalnız Studio'nun durum tablosunda durur.
 */
export const KnowledgeDocumentMeta = z.object({
  documentId: KnowledgeDocumentId,
  sourceId: Id,
  sourceType: KnowledgeSourceKind,
  title: z.string().min(1).max(300),
  /** Kullanıcının açabileceği kaynak bağlantısı (Jira/Confluence); dosya kaynaklarında null. */
  sourceUrl: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .nullable(),
  project: z.string().max(120).nullable(),
  domain: z.string().max(120).nullable(),
  /** Kaynağın sürümü (Confluence sayfa sürümü, ön bilgi `version`). */
  version: z.string().max(80).nullable(),
  /** Git commit'i (koddan türetilen belge, ön bilgi `sources[].commit`). */
  commit: z.string().max(80).nullable(),
  /** Kaynağın kendi güncellenme anı; bilinmiyorsa null. */
  updatedAt: Timestamp.nullable(),
  /** Bankaya giden metnin (kaynak ayarına göre maskeli ya da maskesiz) ve metadata'nın sha256'sı. */
  contentHash: KnowledgeContentHash,
  accessScope: KnowledgeAccessScope,
  contentPolicy: SourceContentPolicy,
  bank: KnowledgeBankId,
  area: KnowledgeLogicalArea,
});
export type KnowledgeDocumentMeta = z.infer<typeof KnowledgeDocumentMeta>;

/**
 * Belgede bulunan olası değer sayıları (K-187). Algılama her zaman çalışır; maskeleme kaynak
 * ayarına bağlıdır (`maskSecrets`, `maskPersonalData`, ikisi de varsayılan kapalı). Değer değil,
 * yalnız sayı.
 */
export const KnowledgeFindings = z.object({
  secrets: z.number().int().nonnegative(),
  personal: z.number().int().nonnegative(),
});
export type KnowledgeFindings = z.infer<typeof KnowledgeFindings>;

/** Bankadaki kopyada neyin maskelendiği. */
export const KnowledgeMaskApplied = z.object({
  secrets: z.boolean(),
  personal: z.boolean(),
});
export type KnowledgeMaskApplied = z.infer<typeof KnowledgeMaskApplied>;

/** Bir belgenin bankaya alınmama nedeni. */
export const KnowledgeSkipReason = z.enum([
  /** Kaynak kısıtlı diyor (güvenlik düzeyi, kısıtlı sayfa, ön bilgi `access: restricted`). */
  'restricted',
  /**
   * İçeriğin çoğu sır (Markdown biçiminde bir kimlik bilgisi deposu): belge hiç gönderilmez;
   * maskeleme ayarından bağımsız (K-187).
   */
  'secret',
  /** Kural gereği dışarıda: `.env`, kimlik bilgisi adı, `.git`, `node_modules`, dışlama deseni. */
  'excluded',
  /** Kullanıcı bu belgeyi bilgiden çıkardı (`POST /api/knowledge/documents/delete`). */
  'user_excluded',
  /** İkili dosya ya da geçersiz UTF-8. */
  'binary',
  /** Boyut sınırını aşıyor. */
  'too_large',
  /** Ön bilgi bozuk ya da gövde boş. */
  'invalid',
  /** Aynı belge kimliği aynı bankada başka bir kaynakta. */
  'duplicate',
]);
export type KnowledgeSkipReason = z.infer<typeof KnowledgeSkipReason>;

export const KnowledgeDocumentStatus = z.enum(['synced', 'failed', 'skipped', 'deleted']);
export type KnowledgeDocumentStatus = z.infer<typeof KnowledgeDocumentStatus>;

/** Studio'nun belge durumu (bir kaynak + belge kimliği). İçerik taşımaz. */
export const KnowledgeDocument = z.object({
  documentId: KnowledgeDocumentId,
  sourceId: Id,
  sourceType: KnowledgeSourceKind,
  status: KnowledgeDocumentStatus,
  title: z.string().max(300).nullable(),
  sourceUrl: z.url().max(2000).nullable(),
  project: z.string().max(120).nullable(),
  domain: z.string().max(120).nullable(),
  version: z.string().max(80).nullable(),
  commit: z.string().max(80).nullable(),
  updatedAt: Timestamp.nullable(),
  /** Bankaya giden son metnin özeti; hiç gönderilmediyse null. */
  contentHash: KnowledgeContentHash.nullable(),
  /** Belgenin şu an durduğu banka; bankada değilse null. */
  bank: KnowledgeBankId.nullable(),
  area: KnowledgeLogicalArea.nullable(),
  accessScope: KnowledgeAccessScope.nullable(),
  skipReason: KnowledgeSkipReason.nullable(),
  /** Son denemenin hata kodu (`KnowledgeErrorCode`); başarıda null. */
  errorCode: z.string().max(60).nullable(),
  /** Son denemede bulunan olası sır / kişisel veri sayıları (K-187). */
  found: KnowledgeFindings,
  /** Bankadaki kopyada maskelenenler (gönderim anındaki kaynak ayarı). */
  maskApplied: KnowledgeMaskApplied,
  lastSyncedAt: Timestamp.nullable(),
});
export type KnowledgeDocument = z.infer<typeof KnowledgeDocument>;

/* ------------------------------------------------------------------ kaynak */

/** Eşitleme koşusunun durumu. */
export const KnowledgeSyncStatus = z.enum([
  'running',
  /** Durdurma istendi; elindeki belge bitince `cancelled` olur. */
  'cancelling',
  'completed',
  /** Kullanıcı durdurdu; kalan belgeler `resume` ile sürer. */
  'cancelled',
  /** Sunucu koşu sırasında durdu; `resume` ile sürer. */
  'interrupted',
  /** Kaynak ya da bilgi servisi hatası, profil reddi; `resume` ile sürer. */
  'failed',
]);
export type KnowledgeSyncStatus = z.infer<typeof KnowledgeSyncStatus>;

/** Mutlak yol (`~` kabul edilmez; sunucu gerçek yolu yetkili köklere karşı denetler). */
const AbsolutePath = z
  .string()
  .min(2)
  .max(1000)
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  .regex(/^\/[^\u0000-\u001f]*$/);

/**
 * Kaynağın nerede olduğu:
 *  - `directory`: yetkili köklerin (`STUDIO_KNOWLEDGE_ROOTS`) altında bir dizin (Markdown, Git).
 *  - `dump`: başka makinede üretilmiş salt okunur JSONL dökümü dizini (`jira.jsonl`,
 *    `confluence.jsonl`, `manifest.json`; Jira ve Confluence).
 *  - `jira_connection`: FAZ 7 Jira bağlantısı üzerinden canlı okuma (yalnız Jira; testlerde sahte Jira).
 */
export const KnowledgeSourceLocation = z.discriminatedUnion('type', [
  z.object({ type: z.literal('directory'), path: AbsolutePath }),
  z.object({ type: z.literal('dump'), path: AbsolutePath }),
  z.object({
    type: z.literal('jira_connection'),
    connectionId: Id,
    projectKeys: z.array(JiraProjectKey).min(1).max(20),
  }),
]);
export type KnowledgeSourceLocation = z.infer<typeof KnowledgeSourceLocation>;

/** Hangi kaynak türü hangi konumla çalışır (sunucu da denetler). */
export const KNOWLEDGE_LOCATIONS: Record<KnowledgeSourceKind, KnowledgeSourceLocation['type'][]> = {
  markdown: ['directory'],
  git: ['directory'],
  jira: ['dump', 'jira_connection'],
  confluence: ['dump'],
};

/** Göreli yol deseni: `*`, `**`, `?`; `/` ayraçlı. */
const GlobPattern = z
  .string()
  .min(1)
  .max(200)
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  .regex(/^[^\u0000-\u001f]+$/);

/**
 * K-205: döküm kaynağının (Jira, Confluence) süzgeç cümleciği. Alan içindeki değerler VEYA,
 * alanlar arası VE ile birleşir; boş cümlecik her kaydı alır.
 *  - `includedBy`: dökümün `included_by` gerekçesi (`N`: kök kayıt kümesi, `T`: metin araması).
 *  - `areas`: Jira kaydının mantıksal alanı (K-197; türü eşlenmeyen kayıtta kaynağın alanı).
 *  - `projects`: Jira proje anahtarı.
 * Confluence kaynağında süzgeç aynı dökümün JIRA kayıtlarına uygulanır; yalnız süzülen
 * kayıtlardan bağlanan sayfalar alınır.
 */
export const KnowledgeDumpFilterClause = z
  .object({
    includedBy: z
      .array(z.enum(['N', 'T']))
      .min(1)
      .max(2)
      .optional(),
    areas: z.array(KnowledgeLogicalArea).min(1).max(7).optional(),
    projects: z.array(JiraProjectKey).min(1).max(50).optional(),
  })
  .strict();
export type KnowledgeDumpFilterClause = z.infer<typeof KnowledgeDumpFilterClause>;

/** Tek cümlecik ya da cümleciklerin birleşimi (VEYA): `[{includedBy:['N']}, {includedBy:['T'], areas:['historical_defects']}]`. */
export const KnowledgeDumpFilter = z.union([
  KnowledgeDumpFilterClause,
  z.array(KnowledgeDumpFilterClause).min(1).max(10),
]);
export type KnowledgeDumpFilter = z.infer<typeof KnowledgeDumpFilter>;

export const KnowledgeSourceOptions = z.object({
  /** Yalnız bunlara uyan göreli yollar (boşsa hepsi). */
  include: z.array(GlobPattern).max(50).default([]),
  /** Bunlara uyanlar dışarıda (yerleşik dışlamalara ek: `.git`, `node_modules`, `.env*` …). */
  exclude: z.array(GlobPattern).max(50).default([]),
  /** Dosya boyutu sınırı (bayt); en çok 96 000 (maskeleyici sınırı). */
  maxFileBytes: z.number().int().min(1024).max(96_000).default(96_000),
  /**
   * K-187 (sahip kararı): şirket belgeleri bankaya olduğu gibi gider. Açılırsa sırlar (parola,
   * belirteç, anahtar, bağlantı dizgesi, Basic/Bearer) maskelenir. Varsayılan kapalı.
   */
  maskSecrets: z.boolean().default(false),
  /** Açılırsa kişisel veri (e-posta, telefon, plaka, TCKN, IBAN, kart) maskelenir. Varsayılan kapalı. */
  maskPersonalData: z.boolean().default(false),
  /**
   * Yalnız `git` (K-202): koddan YEREL modelle teknik belge üretimi
   * (`company-knowledge/services/<servis>/*.md`). `auto`: servisin README dışında belgesi
   * (Markdown, OpenAPI, test tanımı) yoksa; `always`: her serviste; `off`: hiç. Diğer türler
   * yok sayar.
   */
  codeDocs: z.enum(['auto', 'always', 'off']).default('auto'),
  /**
   * Yalnız `git`: koddan belge üretiminde servisin dosyaları bu kalıplara uyanlarla sınırlanır
   * (boşsa hepsi). `exclude` ile birlikte bir alanı dosya adına göre seçmeye yarar
   * (`*Ticket*`: yolunun bir parçası buna uyan her dosya). Doğrudan belgeleri etkilemez.
   */
  codeInclude: z.array(GlobPattern).max(50).default([]),
  /**
   * Yalnız `git`: AYRINTILI kip (`codegen-detail.ts`). Her tür için servisin eşleşen satırlarının
   * TAMAMI sığan parçalara bölünür; her parçaya eksiksiz (kısa değil) bir belge
   * (`<tür>/<NN>.md`), birden çok parça varsa parçalardan üretilen bir özet (`<tür>.md`) yazılır.
   * Hiçbir belge 12 000 karakteri aşmaz: uzun yanıt sayfalara bölünür (`….p2.md`). 96 000 bayttan
   * büyük kod dosyaları da okunur (1 MiB'a kadar). Varsayılan kapalı: kapalıyken üretim, belge
   * kimlikleri ve önbellek anahtarları eskisiyle aynıdır.
   */
  codeDetail: z.boolean().default(false),
  /**
   * K-205, yalnız döküm kaynakları: süzgeç dışındaki kayıtlar sayılmaz (henüz alınmamış sayılır,
   * silinmiş değil). Süzgeç daraltılınca bankada kalan süzgeç dışı belgeler `deleteHeld` olur;
   * yalnız `allowMassDelete` onayıyla silinir. Kısıtlanan kayıt yine her durumda bankadan çıkar.
   */
  filter: KnowledgeDumpFilter.optional(),
  /**
   * Yalnız `git` (K-215): commit mesajlarındaki Jira anahtarlarından değişiklik belgesi
   * (`git/<depo>/changes/<ANAHTAR>.md`; commit, dosya, satır sayısı; kod yok). Verilmezse
   * `[A-Z][A-Z0-9]+-\d+` desenine uyan her anahtar; verilirse yalnız bu proje anahtarları; boş
   * dizi: değişiklik belgesi yok. Diğer türler yok sayar.
   */
  jiraKeys: z.array(JiraProjectKey).max(50).optional(),
  /**
   * Yalnız `markdown` (K-216): çitli ve girintili kod blokları dil ve satır sayısını taşıyan tek
   * satırlık yer tutucuyla değiştirilir (koddan türetilmiş belge kodsuz gider). Varsayılan kapalı.
   */
  stripCodeBlocks: z.boolean().default(false),
  /**
   * Yalnız `markdown` (K-350): dizin bir bilgi kartı deposudur (koddan üretilmiş kartlar; ön madde
   * `id`, `type`, `trust`, `verification`, `sources`). Yalnız kartlar alınır (`id` + `type`
   * taşımayan dosya atlanır); kart kimliği, türü, güveni ve açıkları belge metadata'sına yazılır;
   * `trust: unverified` kart doğrulanmamış bilgi olarak okunur. Bu kaynağın belgeleri kod
   * bilgisinin `kb` kaynağıdır (`STUDIO_KNOWLEDGE_CODE_SOURCE`). Varsayılan kapalı.
   */
  cards: z.boolean().default(false),
});
export type KnowledgeSourceOptions = z.infer<typeof KnowledgeSourceOptions>;

/** `deleting`: kaynak kaldırıldı, belgeleri bankalardan siliniyor (K-186). */
export const KnowledgeSourceState = z.enum(['active', 'deleting']);

/**
 * Arayüzün gösterdiği özet durum (sunucu türetir): `syncing` koşu sürüyor; `error` son koşu
 * `failed`/`interrupted`; `never_synced` hiç tamamlanmış koşu yok; `access_revoked` kaynak
 * kaldırıldı ya da kapatıldı (`deleting` ya da `enabled: false`); yoksa `ready`.
 */
export const KnowledgeSourceStatus = z.enum([
  'ready',
  'syncing',
  'error',
  'never_synced',
  'access_revoked',
]);
export type KnowledgeSourceStatus = z.infer<typeof KnowledgeSourceStatus>;

export const KnowledgeSource = z.object({
  id: Id,
  kind: KnowledgeSourceKind,
  name: z.string().min(1).max(120),
  location: KnowledgeSourceLocation,
  /** Markdown koleksiyonu / Git deposu kısa adı; Jira ve Confluence'ta null (site özetten). */
  collection: KnowledgeCollection.nullable(),
  scope: KnowledgeAccessScope,
  /** Belgenin kendi alanı yoksa kullanılan mantıksal alan. */
  area: KnowledgeLogicalArea,
  /** `git` için her zaman `local_only`. */
  contentPolicy: SourceContentPolicy,
  /** Sunucunun türettiği fiziksel banka (`knowledgeBankId`). */
  bank: KnowledgeBankId,
  enabled: z.boolean(),
  options: KnowledgeSourceOptions,
  state: KnowledgeSourceState,
  status: KnowledgeSourceStatus,
  /** Bankadaki belge sayısı (durum tablosundan). */
  documentCount: z.number().int().nonnegative(),
  /** Son TAMAMLANAN eşitlemenin bitişi; hiç yoksa null. */
  lastSyncAt: Timestamp.nullable(),
  lastRun: z
    .object({ runId: Id, status: KnowledgeSyncStatus, finishedAt: Timestamp.nullable() })
    .nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type KnowledgeSource = z.infer<typeof KnowledgeSource>;

export const CreateKnowledgeSourceRequest = z.object({
  kind: KnowledgeSourceKind,
  name: z.string().trim().min(1).max(120),
  location: KnowledgeSourceLocation,
  collection: KnowledgeCollection.optional(),
  scope: KnowledgeAccessScope,
  area: KnowledgeLogicalArea,
  /** Varsayılan YOK: içerik politikası her kaynakta açıkça seçilir (K-183). */
  contentPolicy: SourceContentPolicy,
  enabled: z.boolean().default(true),
  options: KnowledgeSourceOptions.optional(),
});
export type CreateKnowledgeSourceRequest = z.infer<typeof CreateKnowledgeSourceRequest>;

/**
 * Tür ve koleksiyon değişmez (belge kimlikleri onlardan türer). Kapsam ya da politika değişirse
 * banka değişir: sonraki eşitleme belgeleri eski bankadan siler, yenisine yazar (K-186).
 */
export const UpdateKnowledgeSourceRequest = z
  .object({
    name: z.string().trim().min(1).max(120),
    location: KnowledgeSourceLocation,
    scope: KnowledgeAccessScope,
    area: KnowledgeLogicalArea,
    contentPolicy: SourceContentPolicy,
    enabled: z.boolean(),
    options: KnowledgeSourceOptions,
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: 'en az bir alan' });
export type UpdateKnowledgeSourceRequest = z.infer<typeof UpdateKnowledgeSourceRequest>;

export const KnowledgeAdapterInfo = z.object({
  kind: KnowledgeSourceKind,
  /** Bu sunucuda bu tür için çalışan bir bağdaştırıcı var mı (yoksa "henüz yok"). */
  available: z.boolean(),
  locations: z.array(z.enum(['directory', 'dump', 'jira_connection'])),
});

export const KnowledgeSourceListResponse = z.object({
  items: z.array(KnowledgeSource),
  adapters: z.array(KnowledgeAdapterInfo),
  /** Dizin kaynaklarının izinli kökleri (gerçek yol). */
  roots: z.array(z.string().max(1000)),
  /** Döküm kaynaklarının (Jira, Confluence) izinli kökleri (`STUDIO_KNOWLEDGE_DUMP_ROOTS`, gerçek yol). */
  dumpRoots: z.array(z.string().max(1000)).default([]),
  /** `git` kaynaklarının izinli kökleri (`STUDIO_KNOWLEDGE_GIT_ROOTS`, varsayılan boş; K-200). */
  gitRoots: z.array(z.string().max(1000)).default([]),
  bankPrefix: KnowledgeBankPrefix,
});
export type KnowledgeSourceListResponse = z.infer<typeof KnowledgeSourceListResponse>;

/* ----------------------------------------------------------- plan ve tahmin */

/** Ölçüme dayalı tahmin. Değerler `basis`'te adı geçen ölçümden gelir; uydurma değildir. */
export const KnowledgeCostEstimate = z.object({
  /** Tahminin varsaydığı profil (etkin profil; bilinmiyorsa `unknown` ve iki tahmin de dolu). */
  profile: KnowledgeLlmProfile,
  /** Bankaya gidecek belge (bu koşunun sınırı içinde). */
  documents: z.number().int().nonnegative(),
  /**
   * K-199, K-206: içeriği denetlenen belgelerin Hindsight parça sayısı (`retain_chunk_size`,
   * Studio'da `STUDIO_KNOWLEDGE_CHUNK_CHARS`, varsayılan 12 000 karakter; belge başına en az 1).
   * Çağrı ve süre parça başına ölçeklenir. İçerik denetlenmediyse null (belge başına tahmin).
   */
  chunks: z.number().int().nonnegative().nullable().default(null),
  /** Abonelik köprüsü çağrısı ≈ 1,7 × belge (retain + birleştirme). Yerel profilde null. */
  subscriptionCalls: z.number().int().nonnegative().nullable(),
  /** Köprünün günlük çağrı tavanı (bilgi). */
  subscriptionDailyCap: z.number().int().positive().nullable(),
  /** Yerel profilde süre (dk) ≈ belge × ölçülen sn/belge. Abonelik profilinde null. */
  localMinutes: z.number().nonnegative().nullable(),
  /** Etkin profilde beklenen duvar saati süresi (dk). */
  wallMinutes: z.number().nonnegative(),
  /** Ölçümün kaynağı (belge, tarih, model). */
  basis: z.string().max(300),
});
export type KnowledgeCostEstimate = z.infer<typeof KnowledgeCostEstimate>;

export const KnowledgePlanAction = z.enum(['new', 'changed', 'unchanged', 'delete', 'skip']);
export type KnowledgePlanAction = z.infer<typeof KnowledgePlanAction>;

export const KnowledgePlanItem = z.object({
  documentId: KnowledgeDocumentId,
  title: z.string().max(300).nullable(),
  action: KnowledgePlanAction,
  skipReason: KnowledgeSkipReason.nullable(),
  /** Bu koşunun belge sınırı yüzünden sonraki koşuya kalır. */
  deferred: z.boolean(),
});
export type KnowledgePlanItem = z.infer<typeof KnowledgePlanItem>;

export const KnowledgeSkipCounts = z.object({
  restricted: z.number().int().nonnegative(),
  secret: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  user_excluded: z.number().int().nonnegative(),
  binary: z.number().int().nonnegative(),
  too_large: z.number().int().nonnegative(),
  invalid: z.number().int().nonnegative(),
  duplicate: z.number().int().nonnegative(),
});
export type KnowledgeSkipCounts = z.infer<typeof KnowledgeSkipCounts>;

export const KnowledgePlanCounts = z.object({
  new: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  skipped: KnowledgeSkipCounts,
  /** Belge sınırı yüzünden bu koşuya girmeyen yeni/değişen belge. */
  deferred: z.number().int().nonnegative(),
  /**
   * Toplu silme koruması (K-185): bankadaki belgelerin çoğu kaynakta görünmüyor. Silmeler
   * `allowMassDelete` olmadan yapılmaz, burada sayılır.
   */
  deleteHeld: z.number().int().nonnegative(),
  /**
   * K-205: kaynakta olup kaynağın süzgecinin dışında kalan belge (sayılmaz, silinmez). Bankada
   * olanlar onaysız `deleteHeld`'e de sayılır.
   */
  filteredOut: z.number().int().nonnegative().default(0),
});
export type KnowledgePlanCounts = z.infer<typeof KnowledgePlanCounts>;

/**
 * Arayüzün kısa maliyet gösterimi (`estimate`'in özeti): abonelikte çağrı sayısı, yerelde süre;
 * gidecek belge yoksa ya da profil bilinmiyorsa null.
 */
export const KnowledgeCost = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('subscription'), calls: z.number().int().nonnegative() }),
    z.object({ kind: z.literal('local'), durationMs: z.number().int().nonnegative() }),
  ])
  .nullable();
export type KnowledgeCost = z.infer<typeof KnowledgeCost>;

/** Sunucunun topladığı toplamlar (arayüz toplamaz). */
export const KnowledgePlanTotals = z.object({
  /** Bankada değişecek belge: yeni + değişen + silinen (bu koşuya girenler). */
  changes: z.number().int().nonnegative(),
  /** Kaynakta görülen bütün belgeler (atlananlar dahil). */
  documents: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export type KnowledgePlanTotals = z.infer<typeof KnowledgePlanTotals>;

/** Önizlemede bir dosyanın ön bilgisi (değerler maskeli ve kısaltılmış) ve doğrulama hataları. */
export const KnowledgeFilePreview = z.object({
  /** Kaynak köküne göre göreli yol. */
  path: z.string().max(500),
  frontmatter: z.array(z.object({ key: z.string().max(80), value: z.string().max(200) })).max(40),
  /** Doğrulama kodları: `invalid_frontmatter`, `empty`, `too_large`, `binary`. */
  errors: z.array(z.string().max(60)).max(10),
});
export type KnowledgeFilePreview = z.infer<typeof KnowledgeFilePreview>;

/** Dışarıda bırakılan dosya ve nedeni (arayüz gruplar). */
export const KnowledgeExcludedReason = z.enum(['env', 'git', 'secret', 'outside_allowed', 'other']);
export const KnowledgeExcludedFile = z.object({
  path: z.string().max(500),
  reason: KnowledgeExcludedReason,
});
export type KnowledgeExcludedFile = z.infer<typeof KnowledgeExcludedFile>;

/**
 * Önizlemede içe almanın şu an neden başlatılamayacağı (`KnowledgeSyncPlan.blockedBy`):
 *  - `source_deleting`: kaynak kaldırılıyor (temizleme koşusu, K-186);
 *  - `source_disabled`: kaynak kapalı (`enabled: false`);
 *  - `run_active`: başka bir eşitleme koşusu sürüyor (aynı anda tek koşu, K-188);
 *  - `profile_not_local`: `local_only` kaynak, Hindsight profili doğrulanmış yerel değil (K-183).
 */
export const KnowledgeBlockedReason = z.enum([
  'source_deleting',
  'source_disabled',
  'run_active',
  'profile_not_local',
]);
export type KnowledgeBlockedReason = z.infer<typeof KnowledgeBlockedReason>;

/** Önizleme: kaynak sayıldı, içerik denetlendi (sır / kişisel veri sayıldı), bankaya HİÇBİR ŞEY yazılmadı. */
export const KnowledgeSyncPlan = z.object({
  sourceId: Id,
  kind: KnowledgeSourceKind,
  bank: KnowledgeBankId,
  accessScope: KnowledgeAccessScope,
  contentPolicy: SourceContentPolicy,
  counts: KnowledgePlanCounts,
  totals: KnowledgePlanTotals,
  /** Bu koşuda bankaya gidecek belge sınırı. */
  maxDocs: z.number().int().positive(),
  estimate: KnowledgeCostEstimate,
  cost: KnowledgeCost,
  /** İçe alma şu an yapılabilir mi; değilse neden (`KnowledgeBlockedReason`). */
  blockedBy: KnowledgeBlockedReason.nullable(),
  /** İçerik denetimi yapıldı mı (yerel kaynakta evet; uzak kaynakta yalnız sayım). */
  contentInspected: z.boolean(),
  /** Önizlemede denetlenen belgelerde bulunan olası sır / kişisel veri sayıları. */
  found: KnowledgeFindings,
  /** `stripCodeBlocks` açıkken denetlenen belgelerde çıkarılan kod bloğu sayısı (K-216). */
  codeBlocksStripped: z.number().int().nonnegative().default(0),
  /** Bu kaynakta maskelenecek olanlar (kaynak ayarı). */
  maskApplied: KnowledgeMaskApplied,
  items: z.array(KnowledgePlanItem).max(500),
  itemsTruncated: z.boolean(),
  /** Dosya kaynaklarında (Markdown, Git): denetlenen dosyalar, en çok 500. */
  files: z.array(KnowledgeFilePreview).max(500),
  /** Dosya kaynaklarında: dışarıda bırakılanlar, en çok 500. */
  excluded: z.array(KnowledgeExcludedFile).max(500),
  /** Bu kaynağın türü için izinli kökler (Markdown: `roots`, Git: `gitRoots`). */
  roots: z.array(z.string().max(1000)),
  createdAt: Timestamp,
});
export type KnowledgeSyncPlan = z.infer<typeof KnowledgeSyncPlan>;

export const KnowledgePreviewRequest = z.object({
  maxDocs: z.number().int().min(1).max(1000).optional(),
});
export type KnowledgePreviewRequest = z.infer<typeof KnowledgePreviewRequest>;

/* ------------------------------------------------------------------ koşu */

/** `sync`: kaynak → banka. `purge`: kaynak kaldırıldı, belgeleri siliniyor. */
export const KnowledgeSyncMode = z.enum(['sync', 'purge']);

/**
 * Hata kodları (yalnız kod; ayrıntı ve içerik yok). Kaynak hatası (`source_*`) hiçbir zaman silme
 * sayılmaz.
 */
export const KnowledgeErrorCode = z.enum([
  'source_unreachable',
  'source_forbidden',
  'source_invalid',
  'item_unreadable',
  'knowledge_unavailable',
  'knowledge_auth',
  'knowledge_rate_limited',
  'knowledge_rejected',
  'knowledge_bad_response',
  'profile_not_local',
  'adapter_missing',
  'cancelled',
  'interrupted',
  'internal',
]);
export type KnowledgeErrorCode = z.infer<typeof KnowledgeErrorCode>;

export const KnowledgeRunError = z.object({
  code: KnowledgeErrorCode,
  /** İlgili belge; koşu düzeyindeki hatada null. */
  documentId: KnowledgeDocumentId.nullable(),
  at: Timestamp,
});
export type KnowledgeRunError = z.infer<typeof KnowledgeRunError>;

export const KnowledgeRunProgress = z.object({
  /** İşlenecek iş (yazma + silme) ve biten. */
  total: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  retained: z.number().int().nonnegative(),
  /** İçerik getirildi ama bankadakiyle aynı çıktı: yeniden gönderilmedi. */
  unchangedAfterFetch: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  /** Bu koşuda gönderilen belgelerde bulunan olası sır / kişisel veri sayıları. */
  found: KnowledgeFindings,
});
export type KnowledgeRunProgress = z.infer<typeof KnowledgeRunProgress>;

export const KnowledgeSyncRun = z.object({
  id: Id,
  sourceId: Id,
  mode: KnowledgeSyncMode,
  status: KnowledgeSyncStatus,
  /** Koşu başındaki planın sayıları. */
  counts: KnowledgePlanCounts,
  progress: KnowledgeRunProgress,
  /** Son işlenen belge (denetim noktası; her belgeden sonra yazılır). */
  checkpoint: KnowledgeDocumentId.nullable(),
  /** En çok 50 hata; fazlası `errorsTruncated`. */
  errors: z.array(KnowledgeRunError).max(50),
  errorsTruncated: z.boolean(),
  /** Koşuyu bitiren hata (`failed`), yoksa null. */
  failure: KnowledgeErrorCode.nullable(),
  maxDocs: z.number().int().positive(),
  /** Sürdürülebilir mi (sunucu karar verir: bitmemiş iş var ve kaynağın en yeni koşusu). */
  resumable: z.boolean(),
  /** Kaçıncı başlatma (resume ile artar). */
  attempt: z.number().int().positive(),
  /** Koşu başındaki LLM profili. */
  profile: KnowledgeLlmProfile,
  startedAt: Timestamp,
  updatedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
});
export type KnowledgeSyncRun = z.infer<typeof KnowledgeSyncRun>;

export const StartKnowledgeSyncRequest = z.object({
  maxDocs: z.number().int().min(1).max(1000).optional(),
  /**
   * Toplu silme korumasını bu koşu için kaldırır (K-185). Süzgeç daraltıldığında bankada kalan
   * süzgeç dışı belgelerin silinmesini de onaylar (K-205).
   */
  allowMassDelete: z.boolean().default(false),
});
export type StartKnowledgeSyncRequest = z.infer<typeof StartKnowledgeSyncRequest>;

export const KnowledgeRunListQuery = z.object({
  sourceId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const KnowledgeRunListResponse = z.object({ items: z.array(KnowledgeSyncRun) });
export type KnowledgeRunListResponse = z.infer<typeof KnowledgeRunListResponse>;

/** Kaynak silindi: belgelerini bankalardan silen koşu başladı (202). */
export const KnowledgeSourceDeleteResponse = z.object({ run: KnowledgeSyncRun });
export type KnowledgeSourceDeleteResponse = z.infer<typeof KnowledgeSourceDeleteResponse>;

/* ---------------------------------------------------------------- belgeler */

export const KnowledgeDocumentListQuery = z.object({
  sourceId: Id,
  status: KnowledgeDocumentStatus.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  /** Önceki sayfanın son belge kimliği. */
  after: KnowledgeDocumentId.optional(),
});

export const KnowledgeDocumentListResponse = z.object({
  items: z.array(KnowledgeDocument),
  next: KnowledgeDocumentId.nullable(),
});
export type KnowledgeDocumentListResponse = z.infer<typeof KnowledgeDocumentListResponse>;

/**
 * Belgeyi bankadan siler ve `user_excluded` olarak işaretler: sonraki eşitleme onu yeniden
 * göndermez. `include` bu işareti kaldırır (sonraki eşitlemede yeniden gelir).
 */
export const KnowledgeDocumentRef = z.object({ sourceId: Id, documentId: KnowledgeDocumentId });
export type KnowledgeDocumentRef = z.infer<typeof KnowledgeDocumentRef>;

/**
 * Bankadaki metin, düz metin olarak; en çok 100 000 karakter. Kaynak maskelemiyorsa (K-187,
 * varsayılan) metin MASKESİZDİR: sır ve kişisel veri olduğu gibi döner (#249). Arayüz yalnız açık
 * önizleme için okur, saklamaz.
 */
export const KnowledgeDocumentContent = z.object({
  documentId: KnowledgeDocumentId,
  bank: KnowledgeBankId,
  text: z.string().max(100_000),
  truncated: z.boolean(),
});
export type KnowledgeDocumentContent = z.infer<typeof KnowledgeDocumentContent>;

export const KnowledgeDocumentContentQuery = KnowledgeDocumentRef;

/* ------------------------------------------------------------------ sağlık */

export const KnowledgeProfileStatus = z.object({
  /** Studio'nun kabul ettiği etkin profil. */
  active: KnowledgeLlmProfile,
  /** Sahibin Studio'da beyan ettiği profil (`PUT /api/knowledge/profile`); beyan yoksa null. */
  declared: z.enum(['local', 'subscription']).nullable(),
  /** Çalışan Hindsight konteynerinden okunan (`health.sh`'in "çalışan" satırıyla aynı kaynak). */
  observed: KnowledgeLlmProfile,
  /** Beyan ve gözlem aynı ve bilinir: `local_only` içe alma yalnız bu `true` ve `local` iken. */
  verified: z.boolean(),
  /** Beyan ile gözlem farklı. */
  mismatch: z.boolean(),
  checkedAt: Timestamp,
});
export type KnowledgeProfileStatus = z.infer<typeof KnowledgeProfileStatus>;

export const PutKnowledgeProfileRequest = z.object({
  declared: z.enum(['local', 'subscription']),
});
export type PutKnowledgeProfileRequest = z.infer<typeof PutKnowledgeProfileRequest>;

/**
 * Özet: `ok` ulaşılabilir ve profil doğrulandı; `degraded` ulaşılabilir ama profil bilinmiyor ya
 * da beyanla çelişiyor; `down` ulaşılamıyor; `unknown` bilgi kapalı.
 */
export const KnowledgeHealthStatus = z.enum(['ok', 'degraded', 'down', 'unknown']);
export type KnowledgeHealthStatus = z.infer<typeof KnowledgeHealthStatus>;

/**
 * K-317 (sahibi kararı, 2026-12-21): kod ve kod türevli içerik Claude'a gidebilir mi, kod belgesini
 * kim yazar. `external: true` (`STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow`, varsayılan): `local_only`
 * kaynaklar (Git dahil) abonelik profilinde de aktarılır. `false` (`deny`): K-183 olduğu gibi.
 * `generator`: kod belgelerini yazan (`claude` abonelikli Claude Code, `ollama` yerel model).
 * Sır, iç adres ve kişisel veri maskesi ile K-222 kod bloğu koruması bundan bağımsızdır.
 */
export const KnowledgeCodePolicy = z.object({
  external: z.boolean(),
  generator: z.enum(['claude', 'ollama']),
  /** Kod belgesini yazan model (`sonnet`, `gemma3:12b`). */
  model: z.string().max(80),
});
export type KnowledgeCodePolicy = z.infer<typeof KnowledgeCodePolicy>;

export const KnowledgeHealth = z.object({
  /** `STUDIO_KNOWLEDGE_ENABLED`. Kapalıyken diğer alanlar boştur. */
  enabled: z.boolean(),
  status: KnowledgeHealthStatus,
  reachable: z.boolean(),
  /** Hindsight API sürümü (`/version`). */
  version: z.string().max(40).nullable(),
  profile: KnowledgeProfileStatus.nullable(),
  /**
   * Eklemeli: bu kurulumda dil modeli profili okunabiliyor mu. `false`: ortak kurulum (pod) ya da
   * `STUDIO_KNOWLEDGE_PROFILE_PROBE=off`; `status: 'degraded'` o zaman bir uyarı değildir.
   */
  profileReadable: z.boolean().optional(),
  /** K-317; bilgi kapalıyken null. */
  codePolicy: KnowledgeCodePolicy.nullable().default(null),
  /** Ulaşılamadıysa kod. */
  error: KnowledgeErrorCode.nullable(),
  checkedAt: Timestamp,
});
export type KnowledgeHealth = z.infer<typeof KnowledgeHealth>;
