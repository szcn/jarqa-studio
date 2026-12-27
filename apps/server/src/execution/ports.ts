/**
 * FAZ 4 modül sınırları. Tarayıcı ve HTTP motorları bu arayüzleri uygular; yürütme motoru
 * yalnız bunları bilir. Kurallar: `docs/EXECUTION.md`.
 *
 * Ortak ilkeler:
 * - Her çağrı `signal` ile iptal edilebilir; iptalde `AbortError` atılır, kaynak bırakılır.
 * - Motorlar sır bilmez: `{{secret:AD}}` başvuruları çağrıdan önce `resolve` ile çözülür ve
 *   çözülmüş değer hiçbir dönüş değerine, kanıta ya da loga girmez (maskeli hâli girer).
 * - Motorlar veritabanına ve olay yoluna dokunmaz; kanıtı bayt olarak döner, kaydı motor yapar.
 */
import type {
  ApiAssertionSpec,
  ApiOperation,
  AssertionStatus,
  BrowserAction,
  BrowserConfig,
  BrowserSessionUse,
  EnvironmentProxy,
  HttpRequestSpec,
  Json,
  Target,
  UiAssertionSpec,
  Viewport,
} from '@studio/contracts';

/** Ortam politikasının motorlara verilen hâli. */
export interface OriginPolicy {
  /** Köken izinli mi (`http://host:port`). */
  allows(url: string): boolean;
  /**
   * Durağan alt kaynak (görsel, betik, stil, yazı tipi, medya) yüklenebilir mi (G-04): ortamın
   * kökenleri, ayrıca dış kökenler (CDN); ama Studio'nun adresleri, bu makinenin ortam dışı
   * portları, bağlantı-yerel ve bulut üst veri adresleri hiçbir zaman.
   */
  allowsStatic(url: string): boolean;
  /** Veri değiştiren istek (GET/HEAD/OPTIONS dışı) serbest mi. */
  allowWrites: boolean;
  /**
   * K-321: yazma kapalıyken de bu adrese giriş/belirteç isteği (POST) gidebilir mi: ortamın
   * kimlik sağlayıcı kökenlerinden biri ve izinli. Yoksa: hiçbir adres.
   */
  allowsAuthWrite?(url: string): boolean;
  /** Göreli adresleri çözmek için. */
  baseUrl: string;
  /**
   * K-316: ortamın ağ vekili; yok ya da null: doğrudan bağlantı. Yalnız TAŞIMADIR: hangi
   * adrese gidilebileceğini yukarıdaki denetimler belirler, vekil bunu genişletmez. Oturum
   * açılırken okunur; koşu boyunca değişmez (değişirse koşu durdurulur).
   */
  readonly proxy?: EnvironmentProxy | null;
}

/** Motorun ürettiği, henüz kaydedilmemiş kanıt. */
export interface RawEvidence {
  type:
    'screenshot' | 'page_snapshot' | 'http_exchange' | 'console' | 'network' | 'trace' | 'download';
  title: string;
  mediaType: string;
  /** Dosya uzantısı, noktasız (`png`, `json`, `zip`). */
  extension: string;
  data: Buffer;
  sensitive?: boolean;
  metadata?: Record<string, Json>;
}

export interface ConsoleEntry {
  level: 'error' | 'warning' | 'info';
  text: string;
  at: string;
}

export interface NetworkEntry {
  method: string;
  url: string;
  /** Yanıt gelmediyse null. */
  status: number | null;
  /** `failed`: ağ hatası. `blocked`: ortam politikası engelledi. */
  outcome: 'ok' | 'http_error' | 'failed' | 'blocked';
  resourceType: string;
  durationMs: number | null;
  at: string;
}

export interface FormField {
  label: string | null;
  name: string | null;
  type: string;
  required: boolean;
  disabled: boolean;
  /** `maxlength`, `minlength`, `min`, `max`, `pattern`, `step` (var olanlar). */
  constraints: Record<string, string>;
  /** Parola alanında her zaman null. */
  value: string | null;
}

export interface PageObservation {
  url: string;
  title: string;
  /** Playwright ARIA anlık görüntüsü (YAML). En çok `maxChars`; kesildiyse `truncated`. */
  snapshot: string;
  truncated: boolean;
  /** `role=alert`, `aria-live`, `aria-invalid` ile ilişkili görünür iletiler. */
  alerts: string[];
  forms: FormField[];
  /** Son gözlemden bu yana. */
  console: ConsoleEntry[];
  network: NetworkEntry[];
  pageCount: number;
}

export interface ActResult {
  url: string;
  title: string;
  /** Eylemden sonra beliren görünür uyarılar. */
  alerts: string[];
  /** Eylem sırasında sayfanın gönderdiği veri değiştiren istek oldu mu. */
  wroteData: boolean;
  /** Yanıtlanan `alert/confirm/prompt` metni. */
  dialog: string | null;
  /** İndirilen dosya varsa. */
  download: RawEvidence | null;
  /** `css` bulucu kullanıldı. */
  brittle: boolean;
}

/** Öğe bulunamadı / birden çok eşleşti: ajan sayfayı yeniden inceleyebilsin diye adaylarla. */
export interface LocatorProblem {
  kind: 'not_found' | 'ambiguous' | 'not_actionable';
  message: string;
  /** Eşleşme sayısı. */
  matches: number;
  /** Benzer erişilebilir adlar (en çok 8). */
  candidates: string[];
}

export class LocatorError extends Error {
  problem: LocatorProblem;
  constructor(problem: LocatorProblem) {
    super(problem.message);
    this.name = 'LocatorError';
    this.problem = problem;
  }
}

export interface UiAssertionOutcome {
  status: AssertionStatus;
  /** Sayfadan okunan gerçek değer. */
  actual: Json;
  expected: Json;
  /** `failed`/`error` için açıklama. */
  reason: string | null;
  /** Doğrulama anının ekran görüntüsü. */
  screenshot: RawEvidence | null;
}

export interface LiveFrameData {
  sequence: number;
  capturedAt: string;
  url: string;
  title: string;
  viewport: Viewport;
  jpeg: Buffer;
}

export interface CallOptions {
  signal: AbortSignal;
  /** `{{secret:AD}}` çözücü; bilinmeyen ad için hata atar. */
  resolve(text: string): string;
  timeoutMs?: number;
}

/** Bir koşunun yalıtık tarayıcı bağlamı. */
export interface BrowserSession {
  readonly closed: boolean;
  open(url: string, options: CallOptions): Promise<ActResult>;
  observe(options: CallOptions & { scope?: Target; maxChars?: number }): Promise<PageObservation>;
  act(action: BrowserAction, options: CallOptions): Promise<ActResult>;
  assert(spec: UiAssertionSpec, options: CallOptions): Promise<UiAssertionOutcome>;
  /** `test.compare` için: öğeden değer okur. */
  read(
    target: Target,
    what: 'text' | 'value' | 'count' | 'state',
    name: string | undefined,
    options: CallOptions,
  ): Promise<Json>;
  screenshot(title: string, fullPage: boolean, options: CallOptions): Promise<RawEvidence>;
  /** Oturumun çerezleri, `Cookie` başlığı olarak (HTTP aracının `useBrowserSession`'ı için). */
  cookieHeader(url: string): Promise<string | null>;
  /**
   * K-325: sayfanın bu adresin kökenine en son gönderdiği `Authorization: Bearer …` başlığı
   * (bağlamın istek olaylarından; yalnız politikanın izin verdiği kökenler). Yoksa null.
   * Değer yalnız bellekte durur; hiçbir kayda yazılmaz.
   */
  authorizationHeader(url: string): Promise<string | null>;
  /** Son kare; henüz yoksa null. */
  frame(): LiveFrameData | null;
  /** Yeni kare üretildiğinde çağrılır (en çok 2/sn). */
  onFrame(listener: (frame: Omit<LiveFrameData, 'jpeg'>) => void): void;
  /**
   * Oturum durumu (çerezler + localStorage), yeniden doğrulamada yeni bağlamı aynı oturumla
   * başlatmak için. Yalnız bellekte taşınır; diske, kanıta ve kayda yazılmaz.
   */
  storageState(): Promise<unknown>;
  /** Bu oturumda bir sır çözüldü ya da parola alanı dolduruldu: görüntüler hassas olabilir. */
  readonly sensitive: boolean;
  /** Konsol ve ağ kayıtlarının tamamı (kapanışta kanıt olarak saklamak için). */
  logs(): { console: ConsoleEntry[]; network: NetworkEntry[] };
  /** Bağlamı kapatır; iz kaydı açıksa döner. İkinci çağrı zararsızdır. */
  close(): Promise<{ trace: RawEvidence | null }>;
}

export interface BrowserEngine {
  /** Yeni yalıtık bağlam. Tarayıcı süreci gerekirse başlatılır. */
  createSession(input: {
    runId: string;
    config: BrowserConfig;
    policy: OriginPolicy;
    /** İndirme ve yükleme için koşuya özel geçici dizin. */
    workDir: string;
    /** Başka bir oturumun `storageState()` çıktısı; verilirse bağlam bu oturumla açılır. */
    storageState?: unknown;
  }): Promise<BrowserSession>;
  /** Açık bağlam sayısı ve tarayıcı süreç kimliği (kaynak denetimi için). */
  stats(): { sessions: number; browserPid: number | null };
  /** Tüm bağlamları ve tarayıcıyı kapatır. */
  shutdown(): Promise<void>;
}

export interface HttpExchange {
  request: {
    method: string;
    url: string;
    /** Maskeli. */
    headers: Record<string, string>;
    /** Maskeli; yoksa null. */
    body: string | null;
  };
  response: {
    status: number;
    statusText: string;
    /** Maskeli. */
    headers: Record<string, string>;
    /** Metin gövde (maskeli, en çok 256 kB); ikili içerikte null. */
    body: string | null;
    /** JSON ayrıştırılabildiyse (maskesiz; yalnız doğrulama için, kayda girmez). */
    json: Json | undefined;
    sizeBytes: number;
    truncated: boolean;
  } | null;
  /** Yanıt gelmediyse neden (`timeout`, `network`, `aborted`, `blocked`). */
  failure: { kind: 'timeout' | 'network' | 'aborted' | 'blocked'; message: string } | null;
  durationMs: number;
  startedAt: string;
  /** `extract` ile çıkarılan değişkenler. */
  extracted: Record<string, string>;
  /** Veri değiştiren yöntem. */
  wroteData: boolean;
  /** K-325: `useBrowserSession` isteğinde oturum kimliğinin kullanımı (değer yok); yoksa null. */
  browserSession: BrowserSessionUse | null;
}

export interface ApiAssertionOutcome {
  spec: ApiAssertionSpec;
  /** `api.status`, `api.schema` … */
  type: string;
  description: string;
  status: AssertionStatus;
  expected: Json;
  actual: Json;
  reason: string | null;
}

/** Koşu başına HTTP durumu: değişkenler ve yüklenmiş OpenAPI belgesi. */
export interface HttpSession {
  request(
    spec: HttpRequestSpec,
    options: CallOptions & {
      /**
       * `useBrowserSession` için çerez kaynağı. İşlev verilirse şablonlar çözüldükten SONRA,
       * gidilecek son adres için ve her yönlendirme adımında yeniden çağrılır.
       */
      cookieHeader?: string | null | ((url: string) => Promise<string | null>);
      /**
       * K-325: `useBrowserSession` için `Authorization` kaynağı; çerez kaynağı gibi her sıçramada
       * o sıçramanın adresiyle çağrılır. Yanıt 401 ise son adres için BİR KEZ daha çağrılır;
       * dönen değer öncekinden farklıysa istek bir kez yeniden gönderilir. İsteğin kendi
       * `Authorization` başlığı varsa çağrılmaz.
       */
      authorizationHeader?: ((url: string) => Promise<string | null>) | null;
    },
  ): Promise<HttpExchange>;
  /** Yanıt gelmediyse her doğrulama `error` döner (asla `failed` değil). */
  check(exchange: HttpExchange, assertions: readonly ApiAssertionSpec[]): ApiAssertionOutcome[];
  /** Maskeli, okunabilir kanıt (JSON). */
  evidence(exchange: HttpExchange, title: string): RawEvidence;
  loadOpenApi(
    source: { url: string } | { document: string },
    options: CallOptions,
  ): Promise<{ title: string; version: string; operations: ApiOperation[] }>;
  variables(): Record<string, string>;
  /**
   * Değişkenlerin o anki kopyası (hangilerinin hassas olduğuyla birlikte) ve yüklenmiş OpenAPI
   * belgesi; başka bir oturumu aynı durumla başlatmak için (`createSession({ variables })`).
   * Değerler maskesizdir:
   * yalnız bellekte taşınır; diske, kanıta ve kayda yazılmaz.
   */
  snapshot(): unknown;
}

export interface HttpEngine {
  createSession(input: {
    runId: string;
    policy: OriginPolicy;
    /** Başka bir oturumun `snapshot()` çıktısı; verilirse oturum bu değişkenlerle başlar. */
    variables?: unknown;
  }): HttpSession;
}
