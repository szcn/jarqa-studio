/**
 * FAZ 4: gerçek test koşusu. Koşu (TestRun) → test (TestCase) → adım (RunStep) →
 * doğrulama (Assertion) → kanıt (Evidence). Ayrıntı ve kurallar: `docs/EXECUTION.md`.
 *
 * Değişmez kural: test sonucu yalnız sunucunun deterministik doğrulamalarından türetilir.
 * Model `passed` ya da `failed` yazamaz; yalnız `blocked`, `skipped`, `inconclusive`
 * bildirebilir (gerekçesiyle).
 */
import { z } from 'zod';

import { RunAppBuild } from './app-build.ts';
import { RunSourceNotes, RunSources } from './run-source.ts';
import { GraphTaskId, Id, Json, Timestamp, WorkOwner } from './common.ts';
import { DefinitionName } from './definition.ts';
import { Verdict } from './status.ts';
import { RunKnowledge } from './knowledge-settings.ts';

/** Koşunun yaşam döngüsü. Sonuçtan ayrıdır: `completed` "geçti" demek değildir. */
export const RunState = z.enum([
  'created',
  'planning',
  'preparing',
  'running',
  'waiting_for_input',
  'paused',
  'verifying',
  'completed',
  'cancelled',
  /** Koşu işini bitiremedi (sağlayıcı hatası, tavan aşıldı). */
  'failed',
  /** Altyapı arızası (sunucu yeniden başladı, tarayıcı çöktü). */
  'error',
]);
export type RunState = z.infer<typeof RunState>;

export const RUN_TERMINAL_STATES = [
  'completed',
  'cancelled',
  'failed',
  'error',
] as const satisfies readonly RunState[];
export const isRunTerminal = (state: RunState): boolean =>
  (RUN_TERMINAL_STATES as readonly RunState[]).includes(state);

/** Test sonucu. `cancelled`: koşu durdurulduğunda bitmemiş test. */
export const TestResult = z.enum([...Verdict.options, 'cancelled']);
export type TestResult = z.infer<typeof TestResult>;

/* ------------------------------------------------------------ K-330 skill kipi */

/**
 * K-330: Studio'nun engelleri, denetimleri ve sınırları
 * `STUDIO_GUARDS` ile açılır; varsayılan `off`. `off` ("skill kipi"): yürütücü ajan Claude'da bir
 * skill çalıştırır gibi çalışır (yerleşik araçlar, yerel skill'ler, Playwright MCP, tur/süre/
 * araç bütçesi yok, koşu sonucu ajanın kendi kararı). `on`: FAZ 8 sonundaki davranış (K-265
 * sunucu kararı, bütçeler, izin kapısı). Sırların maskelenmesi ve Jira/Confluence'a yazma yasağı
 * iki kipte de geçerlidir.
 */
export const StudioGuards = z.enum(['off', 'on']);
export type StudioGuards = z.infer<typeof StudioGuards>;

/** K-330: sunucunun uyguladığı yürütme politikası (`GET /api/health`, `GET /api/execution/policy`). */
export const ExecutionPolicy = z.object({
  guards: StudioGuards,
  /** `guards: 'off'` iken yürütücü ajanlar skill kipinde çalışır (yukarıdaki açıklama). */
  skillMode: z.boolean(),
});
export type ExecutionPolicy = z.infer<typeof ExecutionPolicy>;

/**
 * K-330: kararın kaynağı. `agent`: ajanın `run.case` / `run.finish` ile verdiği kendi kararı
 * ("ajan kararı"). `engine`: sunucunun deterministik doğrulamalardan türettiği karar (K-265,
 * "doğrulanmış"). Eski kayıtlarda yok (= `engine`).
 */
export const VerdictSource = z.enum(['agent', 'engine']);
export type VerdictSource = z.infer<typeof VerdictSource>;

/** K-330: ajanın koşu için verdiği karar; `partial`: bir kısmı geçti, bir kısmı kaldı ya da yürütülemedi. */
export const AgentRunVerdictValue = z.enum([
  'passed',
  'failed',
  'partial',
  'inconclusive',
  'blocked',
]);
export type AgentRunVerdictValue = z.infer<typeof AgentRunVerdictValue>;

export const AgentRunVerdict = z.object({
  verdict: AgentRunVerdictValue,
  /** Ajanın notları (maskeli). */
  notes: z.string().max(8000).nullable(),
  /** Ajanın andığı kanıtlar: kanıt kimliği, `out/` dosyası ya da adres (maskeli, kısa). */
  evidenceRefs: z.array(z.string().max(300)).max(50),
});
export type AgentRunVerdict = z.infer<typeof AgentRunVerdict>;

/* ------------------------------------------------------------------ ortam */

/**
 * K-316: ağ vekilinin bulunabileceği adresler. Yalnız bu makine: vekil trafiği başka bir
 * sunucuya yollayamaz.
 */
export const PROXY_LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'] as const;

/**
 * K-316: ortamın ağ vekili (FAZ 8). Koşunun bu ortama giden trafiği (tarayıcı, HTTP motoru,
 * OpenAPI belgesi, erişilebilirlik yoklaması) bu makinedeki SOCKS5 tünelinden geçer; ad çözümü
 * de vekilde yapılır (uzak DNS). Vekil yalnız TAŞIMAYI değiştirir: neye ulaşılabileceğini
 * (`baseUrl` + `extraOrigins`, yazma izni) değiştirmez. Kimlik doğrulamalı vekil yoktur.
 */
export const EnvironmentProxy = z.strictObject({
  kind: z.literal('socks5'),
  host: z.enum(PROXY_LOOPBACK_HOSTS),
  port: z.number().int().min(1).max(65_535),
});
export type EnvironmentProxy = z.infer<typeof EnvironmentProxy>;

/** `socks5://127.0.0.1:1080` biçimi (IPv6 köşeli ayraçla). */
export function proxyUrl(proxy: EnvironmentProxy): string {
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host;
  return `${proxy.kind}://${host}:${proxy.port}`;
}

/** İki vekil aynı mı (ikisi de yoksa da aynı). */
export function sameProxy(
  a: EnvironmentProxy | null | undefined,
  b: EnvironmentProxy | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  return a.kind === b.kind && a.host === b.host && a.port === b.port;
}

/**
 * Test ortamı: koşunun dokunabileceği adresler ve yazma izni. Kullanıcı tanımlar ya da
 * ajan sorduğunda onaylar; ajan kendi başına ortam ekleyemez.
 */
export const Environment = z.object({
  id: Id,
  name: z.string().min(1).max(80),
  /** `http(s)://host[:port]`; yol içermez. */
  baseUrl: z.url().max(300),
  /** `baseUrl` dışında izinli kökenler (ör. ayrı API sunucusu). */
  extraOrigins: z.array(z.url().max(300)).max(10),
  kind: z.enum(['local', 'test', 'staging', 'production']),
  /** Veri değiştiren istek ve form gönderimi. `production` için her zaman false. */
  allowWrites: z.boolean(),
  /**
   * K-316: ağ vekili; null ya da yok: doğrudan bağlantı. FAZ 8 vekil eki öncesi sunucu alanı
   * yazmaz; sonrası her ortamda yazar (vekilsizde null).
   */
  proxy: EnvironmentProxy.nullable().optional(),
  /**
   * K-321 (FAZ 8 S11, eklemeli): kimlik sağlayıcı kökenleri (ör. SSO). Her biri `baseUrl` ya da
   * `extraOrigins` içindedir. Yazma izni kapalıyken de bu kökenlere giriş formu ve belirteç
   * isteği (POST) gidebilir: oturum açmak veri değiştirmek değildir. Eski kayıtlarda yok.
   */
  authOrigins: z.array(z.url().max(300)).max(5).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Environment = z.infer<typeof Environment>;

/**
 * FAZ 8 §4 (K-245): bir işin dokunduğu test verisi. Kilit anahtarı `environmentId` + `account`;
 * aynı anahtarda `write` işler sırayla, `read` işler paralel yürür (paket G kilitler, paket A
 * sıralar). `account` gizli değer DEĞİLDİR: oturumun kimliğini ayırt eden kısa ad (ör. girişte
 * kullanılan sırrın adı `SHOP_USER`, ya da `anonymous`). Bilinmiyorsa null: ortamın tamamı tek
 * hesap sayılır (en tutucu kilit).
 */
export const RunDataScope = z.strictObject({
  environmentId: Id,
  account: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/)
    .nullable(),
  access: z.enum(['read', 'write']),
});
export type RunDataScope = z.infer<typeof RunDataScope>;

/** Kilit anahtarı: aynı anahtarlı iki `write` aynı anda yürümez. */
export function dataScopeKey(scope: RunDataScope): string {
  return `${scope.environmentId}::${scope.account ?? '*'}`;
}

export const Viewport = z.object({
  width: z.number().int().min(240).max(3840),
  height: z.number().int().min(240).max(2160),
});
export type Viewport = z.infer<typeof Viewport>;

export const BrowserConfig = z.object({
  engine: z.enum(['chromium']),
  headless: z.boolean(),
  viewport: Viewport,
  /** Dokunmatik + mobil kullanıcı ajanı. */
  mobile: z.boolean(),
  trace: z.boolean(),
});
export type BrowserConfig = z.infer<typeof BrowserConfig>;

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  engine: 'chromium',
  headless: true,
  viewport: { width: 1280, height: 800 },
  mobile: false,
  trace: true,
};

/* ----------------------------------------------------------- öğe bulucu */

/**
 * Sayfa öğesi bulucu. Öncelik: rol + ad, etiket, test kimliği, metin; `css` son çaredir
 * ve adımda "kırılgan" diye işaretlenir.
 */
export const Locator = z.union([
  z.strictObject({
    role: z.string().max(40),
    name: z.string().max(200).optional(),
    exact: z.boolean().optional(),
  }),
  z.strictObject({ label: z.string().max(200), exact: z.boolean().optional() }),
  z.strictObject({ testId: z.string().max(120) }),
  z.strictObject({ placeholder: z.string().max(200) }),
  z.strictObject({ text: z.string().max(300), exact: z.boolean().optional() }),
  z.strictObject({ css: z.string().max(400) }),
]);
export type Locator = z.infer<typeof Locator>;

/** Birden çok eşleşmede sıra (0 tabanlı) ve kapsayan öğe. */
export const Target = z.strictObject({
  locator: Locator,
  nth: z.number().int().min(0).max(999).optional(),
  within: Locator.optional(),
});
export type Target = z.infer<typeof Target>;

/* ------------------------------------------------------------- eylemler */

/**
 * Deterministik olarak yeniden yürütülebilen eylem. Koşu sırasında ajanın yaptığı her
 * tarayıcı/HTTP işlemi bu biçimde kaydedilir; yeniden koşma bu kayıtları modelsiz yürütür.
 * `{{secret:AD}}` başvurusu değer yerine geçer; gerçek değer hiçbir kayda girmez.
 */
export const BrowserAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('goto'), url: z.string().max(2000) }),
  z.strictObject({ action: z.literal('click'), target: Target }),
  z.strictObject({ action: z.literal('fill'), target: Target, value: z.string().max(10_000) }),
  z.strictObject({ action: z.literal('select'), target: Target, value: z.string().max(500) }),
  z.strictObject({ action: z.literal('check'), target: Target }),
  z.strictObject({ action: z.literal('uncheck'), target: Target }),
  z.strictObject({
    action: z.literal('press'),
    key: z.string().max(40),
    target: Target.optional(),
  }),
  z.strictObject({ action: z.literal('hover'), target: Target }),
  z.strictObject({
    action: z.literal('scroll'),
    target: Target.optional(),
    to: z.enum(['top', 'bottom', 'into_view']),
  }),
  z.strictObject({
    action: z.literal('wait'),
    /** Koşul tabanlı bekleme; sabit uyku yok. */
    until: z.enum(['visible', 'hidden', 'url', 'network_idle', 'load']),
    target: Target.optional(),
    /** `until: 'url'` için beklenen adres parçası. */
    value: z.string().max(2000).optional(),
    timeoutMs: z.number().int().min(100).max(30_000).optional(),
  }),
  z.strictObject({ action: z.literal('reload') }),
  z.strictObject({ action: z.literal('back') }),
  z.strictObject({
    action: z.literal('dialog'),
    /** Sıradaki `alert/confirm/prompt` için karar. */
    accept: z.boolean(),
    promptText: z.string().max(500).optional(),
  }),
  z.strictObject({
    action: z.literal('upload'),
    target: Target,
    /** Koşunun çalışma alanında Studio'nun ürettiği dosya (ad + içerik). */
    fileName: z.string().max(120),
    content: z.string().max(100_000),
  }),
  z.strictObject({ action: z.literal('viewport'), viewport: Viewport }),
  z.strictObject({ action: z.literal('switch_page'), index: z.number().int().min(0).max(9) }),
]);
export type BrowserAction = z.infer<typeof BrowserAction>;

export const HttpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
export type HttpMethod = z.infer<typeof HttpMethod>;

export const HttpRequestSpec = z.strictObject({
  method: HttpMethod,
  /** Mutlak adres ya da ortamın `baseUrl`'ine göre yol. `{{var:ad}}` kullanılabilir. */
  url: z.string().max(2000),
  query: z.record(z.string().max(100), z.string().max(2000)).optional(),
  headers: z.record(z.string().max(100), z.string().max(4000)).optional(),
  /** JSON gövde. `form` ile birlikte verilemez. */
  json: Json.optional(),
  form: z.record(z.string().max(100), z.string().max(10_000)).optional(),
  /**
   * Tarayıcı oturumunun kimliğiyle gönder (UI ile aynı kullanıcı): o kökenin çerezleri ve
   * sayfanın o kökene son gönderdiği `Authorization: Bearer …` başlığı (K-325). Değerler
   * modele, kayda ve olaya girmez; yalnız izinli kökenlere, üretim dışı ortamda.
   */
  useBrowserSession: z.boolean().optional(),
  /** Yanıttan çıkarılıp sonraki isteklerde `{{var:ad}}` olarak kullanılacak alanlar. */
  extract: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
        path: z.string().max(200),
      }),
    )
    .max(10)
    .optional(),
  timeoutMs: z.number().int().min(100).max(60_000).optional(),
});
export type HttpRequestSpec = z.infer<typeof HttpRequestSpec>;

/* ---------------------------------------------------------- doğrulamalar */

export const UiAssertionSpec = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('visible'), target: Target }),
  z.strictObject({ type: z.literal('hidden'), target: Target }),
  z.strictObject({ type: z.literal('enabled'), target: Target }),
  z.strictObject({ type: z.literal('disabled'), target: Target }),
  z.strictObject({
    type: z.literal('text'),
    target: Target,
    expected: z.string().max(2000),
    match: z.enum(['equals', 'contains', 'regex']).optional(),
  }),
  z.strictObject({ type: z.literal('value'), target: Target, expected: z.string().max(2000) }),
  z.strictObject({
    type: z.literal('url'),
    expected: z.string().max(2000),
    match: z.enum(['equals', 'contains', 'regex']).optional(),
  }),
  z.strictObject({ type: z.literal('title'), expected: z.string().max(500) }),
  z.strictObject({
    type: z.literal('count'),
    target: Target,
    expected: z.number().int().min(0),
    compare: z.enum(['eq', 'gte', 'lte']).optional(),
  }),
  /** Öğe durumu: `checked`, `pressed`, `expanded`, `selected` ya da bir öznitelik değeri. */
  z.strictObject({
    type: z.literal('state'),
    target: Target,
    name: z.string().max(60),
    expected: z.string().max(500),
  }),
]);
export type UiAssertionSpec = z.infer<typeof UiAssertionSpec>;

/** Bir HTTP yanıtı üzerinde doğrulama. `path`: `a.b[0].c` biçiminde alan yolu. */
export const ApiAssertionSpec = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status'), expected: z.number().int().min(100).max(599) }),
  z.strictObject({
    type: z.literal('status_in'),
    expected: z.array(z.number().int().min(100).max(599)).min(1).max(10),
  }),
  z.strictObject({ type: z.literal('field_exists'), path: z.string().max(200) }),
  z.strictObject({ type: z.literal('field_absent'), path: z.string().max(200) }),
  z.strictObject({ type: z.literal('field_equals'), path: z.string().max(200), expected: Json }),
  z.strictObject({
    type: z.literal('field_type'),
    path: z.string().max(200),
    expected: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']),
  }),
  z.strictObject({
    type: z.literal('array_length'),
    path: z.string().max(200),
    expected: z.number().int().min(0),
    compare: z.enum(['eq', 'gte', 'lte']).optional(),
  }),
  z.strictObject({
    type: z.literal('header'),
    name: z.string().max(100),
    expected: z.string().max(1000),
    match: z.enum(['equals', 'contains']).optional(),
  }),
  z.strictObject({ type: z.literal('response_time'), maxMs: z.number().int().min(1).max(60_000) }),
  /** Satır içi JSON Schema (2020-12). */
  z.strictObject({ type: z.literal('schema'), schema: z.record(z.string(), Json) }),
  /** Yüklenmiş OpenAPI belgesindeki işlemin yanıt şeması (durum koduna göre). */
  z.strictObject({ type: z.literal('openapi') }),
]);
export type ApiAssertionSpec = z.infer<typeof ApiAssertionSpec>;

export const AssertionStatus = z.enum(['passed', 'failed', 'inconclusive', 'error']);
export type AssertionStatus = z.infer<typeof AssertionStatus>;

export const Assertion = z.object({
  id: Id,
  runId: Id,
  caseId: Id,
  stepId: Id,
  /** `ui.visible`, `api.status`, `compare.equals`, `judgement` … */
  type: z.string().max(60),
  description: z.string().max(500),
  expected: Json,
  actual: Json,
  status: AssertionStatus,
  /**
   * `deterministic`: sunucu ölçtü. `ai_judgement`: modelin değerlendirmesi; test sonucunu
   * `passed` yapmaya tek başına yetmez, ayrı gösterilir.
   */
  source: z.enum(['deterministic', 'ai_judgement']),
  failureReason: z.string().max(1000).nullable(),
  evidenceIds: z.array(Id),
  createdAt: Timestamp,
});
export type Assertion = z.infer<typeof Assertion>;

/* ----------------------------------------------------------------- kanıt */

export const EvidenceType = z.enum([
  'screenshot',
  'page_snapshot',
  'http_exchange',
  'console',
  'network',
  'trace',
  'download',
  'test_definition',
  'log',
  'summary',
]);
export type EvidenceType = z.infer<typeof EvidenceType>;

/** Kanıt dosyası diskte yaşar (`runs/<koşu>/…`); veritabanı yalnız üst veriyi tutar. */
export const Evidence = z.object({
  id: Id,
  runId: Id,
  caseId: Id.nullable(),
  stepId: Id.nullable(),
  agentId: DefinitionName.nullable(),
  type: EvidenceType,
  title: z.string().max(200),
  mediaType: z.string().max(100),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** Veri dizinine göreli yol; mutlak yol, `..` ya da URL değil. */
  relativePath: z
    .string()
    .max(512)
    .regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\-/]+$/),
  /** Dosya saklama sınırı ya da temizlik nedeniyle artık yok. */
  missing: z.boolean(),
  /** Gizlenemeyen hassas içerik barındırabilir (ör. parola alanı doldurulmuş iz kaydı). */
  sensitive: z.boolean(),
  metadata: z.record(z.string(), Json),
  createdAt: Timestamp,
});
export type Evidence = z.infer<typeof Evidence>;

/* ------------------------------------------------------------ adım, test */

export const StepStatus = z.enum(['running', 'succeeded', 'failed', 'cancelled']);
export type StepStatus = z.infer<typeof StepStatus>;

/** Yeniden yürütülebilir kayıt. Sırlar maskeli (`{{secret:AD}}`). */
export const RecordedAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('browser'), spec: BrowserAction }),
  z.object({
    type: z.literal('http'),
    spec: HttpRequestSpec,
    assertions: z.array(ApiAssertionSpec),
  }),
  z.object({ type: z.literal('ui_assert'), spec: UiAssertionSpec, description: z.string() }),
]);
export type RecordedAction = z.infer<typeof RecordedAction>;

/** Koşudaki tek işlem: bir araç çağrısı ya da yeniden yürütülen kayıtlı eylem. */
export const RunStep = z.object({
  id: Id,
  runId: Id,
  caseId: Id.nullable(),
  index: z.number().int().nonnegative(),
  kind: z.enum([
    'browser',
    'http',
    'assertion',
    'observation',
    'evidence',
    'control',
    'verification',
  ]),
  /** Araç kimliği (`browser.act`, `http.request` …). */
  tool: z.string().max(60),
  title: z.string().max(300),
  agentId: DefinitionName.nullable(),
  /** Gözlem ve denetim adımlarında null. */
  action: RecordedAction.nullable(),
  status: StepStatus,
  /** Teknik hata (öğe bulunamadı, zaman aşımı, ağ). Ürün hatası değildir. */
  error: z.string().max(2000).nullable(),
  /** `css` bulucu kullanıldı. */
  brittle: z.boolean(),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  evidenceIds: z.array(Id),
});
export type RunStep = z.infer<typeof RunStep>;

export const Reproducibility = z.enum([
  /** Her yinelemede aynı başarısızlık. */
  'consistent',
  /** Bazı yinelemelerde. */
  'intermittent',
  /** Yinelemelerde görülmedi. */
  'not_reproduced',
  /** Yineleme yapılamadı ya da güvenli değildi. */
  'not_verified',
]);
export type Reproducibility = z.infer<typeof Reproducibility>;

/** Başarısız testin yeniden doğrulaması. Yan etkili adım içeren test izinsiz yinelenmez. */
export const FailureVerification = z.object({
  attempts: z.number().int().min(0),
  failures: z.number().int().min(0),
  reproducibility: Reproducibility,
  /**
   * `product_defect`: yinelemelerde tutarlı, ön koşullar sağlandı. `flaky`: aralıklı.
   * `technical`: araç/ortam arızası. `inconclusive`: karar verilemedi.
   * `test_error`: test tanımı hatalıydı; ajan ya da kullanıcı geri çekti (testin sonucu
   * `inconclusive` olur, başarısız doğrulamalar ve kanıt yerinde kalır).
   */
  classification: z.enum(['product_defect', 'flaky', 'technical', 'inconclusive', 'test_error']),
  note: z.string().max(2000),
  verifiedAt: Timestamp,
});
export type FailureVerification = z.infer<typeof FailureVerification>;

/** Doğrulanmış ürün hatası kaydı. Yalnız `product_defect` sınıfı için oluşur. */
export const DefectReport = z.object({
  title: z.string().max(200),
  description: z.string().max(4000),
  preconditions: z.array(z.string().max(500)).max(20),
  steps: z.array(z.string().max(500)).max(50),
  expected: z.string().max(2000),
  actual: z.string().max(2000),
  environment: z.string().max(500),
  reproducibility: Reproducibility,
  evidenceIds: z.array(Id),
});
export type DefectReport = z.infer<typeof DefectReport>;

/**
 * K-364: bir testin etiketi (ilk kullanım `security`). Küçük harf; sunucu ajanın yazdığını
 * normalleştirir (`normalizeTags`). Tür ve teknikten bağımsızdır: güvenlik testi aynı anda
 * olumsuz ya da sınır değer testi olabilir.
 */
export const TestTag = z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/);
export type TestTag = z.infer<typeof TestTag>;
export const TEST_TAGS_MAX = 5;

/**
 * K-385: testin yürüdüğü yüzey. Studio koşudan kendisi yazar (tarayıcı kipi ve görünüm genişliği,
 * mobil araçta cihazın platformu, yalnız HTTP isteği); ajanın yazdığı değer bununla çelişirse
 * Studio'nunki geçerlidir. Bilinmiyorsa alan yoktur.
 */
export const TestPlatform = z.enum(['web', 'mobile_web', 'ios', 'android', 'api']);
export type TestPlatform = z.infer<typeof TestPlatform>;

/**
 * K-385: testin türü. Bilinenler `KNOWN_TEST_TYPES` (`event`: ölçüm / analitik olayı, `design`:
 * tasarım uygunluğu); liste kapalı değildir, bilinmeyen tür yazıldığı gibi gösterilir. Teknik
 * (`technique`) başka eksendir.
 */
export const TestType = z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/);
export type TestType = z.infer<typeof TestType>;
export const KNOWN_TEST_TYPES = ['functional', 'event', 'design'] as const;

/** K-385: rapor alanlarının sınırları (karakter / öğe). Uzun metin kırpılır, test reddedilmez. */
export const TEST_SUMMARY_MAX = 200;
export const TEST_ACTUAL_MAX = 2000;
export const TEST_STEPS_MAX = 12;
export const TEST_STEP_MAX = 300;
export const TEST_QUESTION_MAX = 500;
export const APP_VERSION_MAX = 60;

/**
 * K-385: denenen uygulamanın sürümü, platform başına bir kayıt. `device`: Studio cihazdan okudu;
 * `agent`: ajan yazdı (cihazdan okunan her zaman öndedir).
 */
export const AppVersion = z.object({
  platform: TestPlatform,
  version: z.string().min(1).max(APP_VERSION_MAX),
  source: z.enum(['device', 'agent']),
});
export type AppVersion = z.infer<typeof AppVersion>;

/** K-390: cihaz kaydının sınırları (karakter / öğe). Uzun ad kırpılır. */
export const RUN_DEVICE_NAME_MAX = 120;
export const RUN_DEVICE_OS_MAX = 40;
export const RUN_DEVICES_MAX = 4;

/**
 * K-390: koşunun sürdüğü cihaz, platform başına bir kayıt (aynı platformun sonraki cihazı öncekinin
 * yerini alır). `osVersion`: işletim sistemi sürümü (`15`, `18.2`); bilinmiyorsa null.
 */
export const RunDevice = z.object({
  platform: z.enum(['android', 'ios']),
  name: z.string().min(1).max(RUN_DEVICE_NAME_MAX),
  osVersion: z.string().min(1).max(RUN_DEVICE_OS_MAX).nullable(),
  kind: z.enum(['phone', 'emulator', 'simulator']),
});
export type RunDevice = z.infer<typeof RunDevice>;

export const TestCase = z.object({
  id: Id,
  runId: Id,
  index: z.number().int().nonnegative(),
  title: z.string().max(300),
  kind: z.enum(['ui', 'api', 'ui_api', 'other']),
  technique: z.enum(['positive', 'negative', 'boundary', 'consistency', 'exploratory', 'other']),
  /** K-364 (eklemeli): etiketler; yoksa alan yoktur. */
  tags: z.array(TestTag).max(TEST_TAGS_MAX).optional(),
  /** K-385 (eklemeli; bu ve aşağıdaki beş alan): bilinmiyorsa ya da ajan vermediyse yoktur. */
  platform: TestPlatform.optional(),
  testType: TestType.optional(),
  /** Tek cümle: ne çıktı. Rapor satırı kapalıyken görünür. */
  summary: z.string().max(TEST_SUMMARY_MAX).optional(),
  /** Gerçekleşen sonuç (ekranda / yanıtta ne görüldü). */
  actual: z.string().max(TEST_ACTUAL_MAX).optional(),
  /** Ne yapıldı: testi yineleyecek kişinin okuyacağı kısa cümleler (araç kaydı değildir). */
  steps: z.array(z.string().max(TEST_STEP_MAX)).max(TEST_STEPS_MAX).optional(),
  /**
   * Beklenti belli değilse ürüne sorulacak soru. `inconclusive` sonuçlu testte doluysa raporda
   * "Ürüne sorulacak" diye görünür (`reportCaseStatus`); boşsa sonucun kendi etiketi kalır.
   */
  productQuestion: z.string().max(TEST_QUESTION_MAX).optional(),
  /** Beklenen sonucun dayanağı (gereksinim, sözleşme, kullanıcı yanıtı). */
  requirement: z.string().max(1000).nullable(),
  /**
   * FAZ 6: koşunun planındaki senaryonun kimliği (`PlanScenario.id`) ve doğrudan karşılanan
   * gereksinim kimlikleri (`TestPlan.requirements[].id`). Plan yoksa ya da ajan vermediyse
   * yoktur. Raporun gereksinim → senaryo → doğrulama → kanıt zinciri buradan kurulur.
   */
  scenarioId: z.string().max(40).nullable().optional(),
  requirementIds: z.array(z.string().max(40)).max(20).optional(),
  expected: z.string().max(2000),
  state: z.enum(['pending', 'running', 'finished']),
  /** Bitmemiş testte null. Türetme kuralı: `docs/EXECUTION.md`. */
  result: TestResult.nullable(),
  /** Sonucun gerekçesi (engel nedeni, eksik doğrulama, teknik hata). */
  resultReason: z.string().max(2000).nullable(),
  agentId: DefinitionName.nullable(),
  /** Veri değiştiren adım içeriyor; izinsiz yinelenmez. */
  hasSideEffects: z.boolean(),
  verification: FailureVerification.nullable(),
  defect: DefectReport.nullable(),
  /** K-330 (eklemeli): sonucun kaynağı; yoksa `engine`. */
  verdictSource: VerdictSource.nullable().optional(),
  counts: z.object({
    steps: z.number().int().nonnegative(),
    assertions: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
});
export type TestCase = z.infer<typeof TestCase>;

/* ------------------------------------------------------------------ koşu */

export const RunCounts = z.object({
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  inconclusive: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  /** Henüz bitmemiş. */
  open: z.number().int().nonnegative(),
});
export type RunCounts = z.infer<typeof RunCounts>;

export const RunLimits = z.object({
  maxDurationMs: z.number().int().positive(),
  maxSteps: z.number().int().positive(),
  maxEvidenceBytes: z.number().int().positive(),
});
export type RunLimits = z.infer<typeof RunLimits>;

export const RunEnvironment = Environment.pick({
  id: true,
  name: true,
  baseUrl: true,
  kind: true,
  allowWrites: true,
  /** K-316: koşu başladığında ortamın vekili (eski koşularda yok). */
  proxy: true,
});
export type RunEnvironment = z.infer<typeof RunEnvironment>;

export const TestRun = z.object({
  id: Id,
  conversationId: Id.nullable(),
  /** Koşuyu başlatan ajan çalıştırması. Modelsiz yeniden koşuda null. */
  agentRunId: Id.nullable(),
  title: z.string().max(200),
  task: z.string().max(20_000),
  /** `agent`: ajan araçlarla yürütür. `replay`: kayıtlı adımlar modelsiz yürütülür. */
  mode: z.enum(['agent', 'replay']),
  /** Yeniden koşuysa kaynağı. */
  rerunOf: Id.nullable(),
  /** FAZ 6: kaynak koşunun adı (liste satırı ek istek yapmadan göstersin); kaynak yoksa null. */
  rerunOfTitle: z.string().max(200).nullable().optional(),
  state: RunState,
  /** Duraklatma istendi, süren adım bitince geçerli olacak. */
  pausePending: z.boolean(),
  /** Son durum değişikliğinin nedeni (hata, iptal, tavan). */
  stateReason: z.string().max(2000).nullable(),
  /** Koşunun genel sonucu; yalnız `completed` koşuda dolu. Türetilir. */
  result: TestResult.nullable(),
  /**
   * K-330 (eklemeli): `result`'ın kaynağı. `agent` iken `result` ajanın kararıdır ("ajan kararı";
   * `partial` → `inconclusive` olarak yazılır, ajanın tam kararı `agentVerdict`'te); `engine` iken
   * sunucunun türettiğidir ("doğrulanmış"). Bitmemiş ve eski koşularda null ya da yok.
   */
  verdictSource: VerdictSource.nullable().optional(),
  /** K-330 (eklemeli): ajanın `run.finish`'te verdiği karar, notlar ve kanıt başvuruları. */
  agentVerdict: AgentRunVerdict.nullable().optional(),
  /**
   * K-390 (madde 12, eklemeli, türetilmiş): koşu "Kısmen geçti" adıyla gösterilir (`isPartialPass`,
   * `report-view.ts`). Yalnız doğruyken yazılır. Sözleşmeyi içe aktaramayan okurlar (MCP) içindir;
   * `result` değişmez.
   */
  partialPass: z.boolean().optional(),
  agents: z.array(
    z.object({ id: DefinitionName, name: z.string(), version: z.string().nullable() }),
  ),
  skills: z.array(
    z.object({
      name: DefinitionName,
      version: z.string().nullable(),
      revision: z.number().int(),
      /**
       * Bu skill'i taşıyan ajan. null: koşuya özel skill (`run.start` aracının `skills` girdisi);
       * kalıcı atama değildir, koşuda iş verilen yürütücü uzmanlara verilir.
       */
      agentId: DefinitionName.nullable().default(null),
    }),
  ),
  environment: RunEnvironment,
  browser: BrowserConfig,
  limits: RunLimits,
  counts: RunCounts,
  /**
   * Şu an araç çağıran ajan (devredilen işte uzman ajan). Skill'ler ajanın istemine koşu
   * başında yerleştirilir; "o an etkin skill" diye ayrı bir durum yoktur: etkin ajanın
   * skill'leri `skills` içindedir (`agentId` ile).
   */
  currentAgentId: DefinitionName.nullable(),
  currentCaseId: Id.nullable(),
  currentStep: z.string().max(300).nullable(),
  /** Ajanın yazdığı kısa sonuç özeti; sayılar ve sonuçlar sunucudan gelir. */
  summary: z.string().max(8000).nullable(),
  /** Gizlenemeyen hassas içerik barındırabilecek kanıt var. */
  hasSensitiveEvidence: z.boolean(),
  /** FAZ 6: bağlı Jira anahtarı. Sütun ayrılmıştır; FAZ 7'ye dek her zaman null. */
  jiraKey: z.string().max(40).nullable().optional(),
  /**
   * FAZ 8 (eklemeli, paket G yazar): koşuyu açan görev grafiği ve görev; koşunun veri kapsamı.
   * Grafik görevi başına ayrı koşu açılır: kanıt ve adımlar koşu kimliğiyle ayrışır (§11).
   * Grafik dışı koşuda ve FAZ 8 öncesi kayıtlarda yok.
   */
  graphId: Id.nullable().optional(),
  graphTaskId: GraphTaskId.nullable().optional(),
  dataScope: RunDataScope.nullable().optional(),
  /**
   * K-359 (eklemeli): koşu başlarken geçerli bilgi ayarı (bankalar, gizlilik kipi …). Şirket
   * bilgisi kapalıysa, konuşmasız koşuda ve eski kayıtlarda yok.
   */
  knowledge: RunKnowledge.nullable().optional(),
  /**
   * Mobil Bitrise (eklemeli): bu koşuda `app.acquire` ile kurulan build'ler. Web koşusunda, aracın
   * çağrılmadığı koşuda ve eski kayıtlarda yok.
   */
  appBuilds: z.array(RunAppBuild).max(20).optional(),
  /**
   * K-441 (eklemeli): koşunun işi için okunan kaynaklar (Jira ekleri, Figma, Zeplin) ve
   * okunamayanlar. Kaynağa bakılmayan koşuda ve eski kayıtlarda yok.
   */
  sources: RunSources.optional(),
  /**
   * K-441 (eklemeli): bir işin kaynakları için iş düzeyindeki not: okuma denendi ve olmadı,
   * eksik kaldı ya da hiç çağrılmadı (`RunSourceNote`). Söylenecek bir şey yoksa ve eski
   * kayıtlarda yok.
   */
  sourceNotes: RunSourceNotes.optional(),
  /** K-385 (eklemeli): denenen uygulamanın sürümleri; bilinmiyorsa alan yoktur. */
  appVersions: z.array(AppVersion).max(TestPlatform.options.length).optional(),
  /** K-390 (eklemeli): koşunun cihazları, platform başına bir; cihaz yoksa alan yoktur. */
  devices: z.array(RunDevice).max(RUN_DEVICES_MAX).optional(),
  createdAt: Timestamp,
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  /** K-374: sahibi; yalnız yöneticiye ve iş başkasınınsa. Eklemeli. */
  owner: WorkOwner.optional(),
});
export type TestRun = z.infer<typeof TestRun>;

/** Canlı tarayıcı karesinin üst verisi; görüntü `GET /api/test-runs/:id/frame` ile okunur. */
export const LiveFrame = z.object({
  runId: Id,
  sequence: z.number().int().nonnegative(),
  capturedAt: Timestamp,
  url: z.string().max(2000),
  title: z.string().max(300),
  viewport: Viewport,
  sensitive: z.boolean().default(false),
  /** Koşunun tarayıcı bağlamı açık mı. `false`: kare kapanmış tarayıcının son karesidir. */
  browserOpen: z.boolean().default(true),
});
export type LiveFrame = z.infer<typeof LiveFrame>;

/** Koşu sürerken kullanıcının verdiği talimat; ajana sıradaki araç sonucuyla iletilir. */
export const RunInstruction = z.object({
  id: Id,
  runId: Id,
  text: z.string().min(1).max(2000),
  status: z.enum(['queued', 'delivered', 'expired']),
  createdAt: Timestamp,
  deliveredAt: Timestamp.nullable(),
});
export type RunInstruction = z.infer<typeof RunInstruction>;

/** OpenAPI belgesinden çıkarılan işlem özeti. */
export const ApiOperation = z.object({
  method: HttpMethod,
  path: z.string().max(500),
  operationId: z.string().max(200).nullable(),
  summary: z.string().max(500).nullable(),
  requiresAuth: z.boolean(),
  responses: z.array(z.string().max(10)),
});
export type ApiOperation = z.infer<typeof ApiOperation>;

/* ------------------------------------------------ kanıt içerik biçimleri */

/**
 * K-325: `useBrowserSession` isteğinin tarayıcı oturumundan ne aldığı. Yalnız olgular; değer
 * hiçbir zaman taşınmaz. `refresh`: `not_needed` (401 alınmadı ya da belirteç gitmedi),
 * `refreshed` (401 sonrası tarayıcıdaki daha yeni belirteçle bir kez yeniden gönderildi),
 * `no_newer` (401 alındı, tarayıcıda daha yeni belirteç yoktu; yeniden gönderilmedi).
 */
export const BrowserSessionUse = z.object({
  /** Son isteğin kökeni (yönlendirme varsa son sıçramanınki). */
  origin: z.string(),
  /** Sayfanın o kökene gönderdiği `Authorization` başlığı bu isteğe eklendi. */
  authorization: z.boolean(),
  /** Tarayıcının o kökene ait çerezleri bu isteğe eklendi. */
  cookies: z.boolean(),
  refresh: z.enum(['not_needed', 'refreshed', 'no_newer']),
});
export type BrowserSessionUse = z.infer<typeof BrowserSessionUse>;

/** `http_exchange` kanıtının JSON içeriği (maskeli). */
export const HttpExchangeContent = z.object({
  request: z.object({
    method: z.string(),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.string().nullable(),
  }),
  response: z
    .object({
      status: z.number().int(),
      statusText: z.string(),
      headers: z.record(z.string(), z.string()),
      /** Metin gövde (en çok 256 kB); ikili içerikte null. */
      body: z.string().nullable(),
      sizeBytes: z.number().int().nonnegative(),
      truncated: z.boolean(),
    })
    .nullable(),
  /** Yanıt gelmediyse neden. */
  failure: z
    .object({ kind: z.enum(['timeout', 'network', 'aborted', 'blocked']), message: z.string() })
    .nullable(),
  durationMs: z.number().nonnegative(),
  startedAt: Timestamp,
  /** K-325: istek `useBrowserSession` ile gönderildiyse oturum kimliğinin kullanımı. */
  browserSession: BrowserSessionUse.optional(),
});
export type HttpExchangeContent = z.infer<typeof HttpExchangeContent>;

/** `console` kanıtının JSON içeriği. */
export const ConsoleContent = z.object({
  entries: z.array(
    z.object({ level: z.enum(['error', 'warning', 'info']), text: z.string(), at: Timestamp }),
  ),
});
export type ConsoleContent = z.infer<typeof ConsoleContent>;

/** `network` kanıtının JSON içeriği. */
export const NetworkContent = z.object({
  entries: z.array(
    z.object({
      method: z.string(),
      url: z.string(),
      status: z.number().int().nullable(),
      outcome: z.enum(['ok', 'http_error', 'failed', 'blocked']),
      resourceType: z.string(),
      durationMs: z.number().nonnegative().nullable(),
      at: Timestamp,
    }),
  ),
});
export type NetworkContent = z.infer<typeof NetworkContent>;

/**
 * Öteki türler: `screenshot` image/png · `page_snapshot` text/plain (ARIA YAML; asla HTML) ·
 * `trace` application/zip · `test_definition` application/json (`{ case, actions: RecordedAction[] }`)
 * · `log`, `summary` text/plain.
 */
