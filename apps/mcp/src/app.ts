import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  buildCombined,
  buildReport,
  buildRunIndex,
  renderErrorPage,
  reportHeaders,
  verdictOf,
  ID_RE,
  IMAGE_TYPES,
  JIRA_RE,
  RUN_STATE_FINAL,
  VIDEO_TYPES,
  type Access,
  type ReportOptions,
  type ReportResult,
} from './report.js';
import {
  isReadOnlyLink,
  makeLinks,
  makeSigner,
  normJira,
  type LinkMaker,
  type LinkScope,
} from './links.js';
import { SEVERITY_LABEL, deriveFindings, isSecurityRun, type Json } from './findings.js';
import { NEXT_ACTIONS_NOTE, buildNextActions, devAgentView } from './followup.js';
import {
  CODE_MAX_LENGTH,
  CODE_PAGE_HEADERS,
  CodeTickets,
  codeFormPage,
  codeMessagePage,
} from './code-entry.js';
import {
  ACCOUNT_CARD_HTML,
  ACCOUNT_CARD_URI,
  ACCOUNT_TOKEN_MAX,
  AccountTickets,
  REFUSAL_TEXT,
  accountFormPage,
  accountView,
  outsideView,
  type AccountView,
} from './account-card.js';
import {
  PERSON_HEADER,
  externalDoor,
  isExternalKey,
  isRefusal,
  needsPerson,
  type ExternalRefusal,
} from './external.js';
import { makeMasker } from './mask.js';
import { findKey, inviteOk, registerKey, type KeyRole, type PersonalKey } from './personal-keys.js';
import {
  AttemptLimiter,
  normalEmail,
  registrationDonePage,
  registrationFormPage,
} from './registration.js';
import { MCP_APP_MIME, QUESTION_CARD_HTML, QUESTION_CARD_URI } from './question-card.js';
import { describeStep } from './step-text.js';
import { renderLiveReport } from './live-report.js';
import { renderWatchPage, watchHeaders } from './watch.js';
import {
  preparationOf,
  preparationSentence,
  queueSentence,
  runQueueOf,
  type RunQueue,
} from './preparation.js';

export { queueSentence, runQueueOf, type RunQueue } from './preparation.js';
import { createBrandSource, READER_BACKDROP_STYLE } from './shell.js';
import { findTemplate, listTemplates, renderTemplate, TemplateError } from './templates.js';

export interface AppConfig {
  studioBase: string;
  token: string;
  timeoutMs: number;
  /** Rapor bağlantılarının (reportUrl) tabanı; tünel / ters vekil arkasında dış adres verilir. */
  publicBase: string;
  /** Rapor bağlantısının geçerlilik süresi (saniye). */
  linkTtlSec: number;
  /** Rapor sayfasındaki görsel / video adreslerinin geçerlilik süresi (saniye). */
  mediaTtlSec: number;
  /** Kayıtlı test şablonlarının dizini (`<ad>.md`); yoksa şablon araçları boş liste döner. */
  templatesDir?: string | undefined;
  /** "Kod gir" bağlantısının geçerlilik süresi (saniye); verilmezse 15 dakika. */
  codeLinkTtlSec?: number | undefined;
  /** K-430: süren koşunun raporu durumu kaç ms'de bir sorar (varsayılan 3000; testler kısaltır). */
  liveReportPollMs?: number | undefined;
  /** K-415: `get_run_status` beklerken Studio'ya kaç ms'de bir bakar (varsayılan 3000; testler kısaltır). */
  statusWaitStepMs?: number | undefined;
  /**
   * İzleme sayfasından yanıt: `all` (varsayılan) her açık soru; `no-environment` ortam onayı
   * dışındakiler; `off` hiçbiri (soru sayfada görünür, yanıt sohbetten verilir).
   */
  watchAnswers?: 'all' | 'no-environment' | 'off' | undefined;
  /** Kurulumun kendi bağlamı (hangi ortam, kimin yetkisiyle); sunucu açıklamasına eklenir. */
  instructions?: string | undefined;
  /**
   * K-358: kişisel anahtarlar (özetleriyle). Bu anahtarlardan biriyle gelen istek o kişinin
   * adına Studio'ya iletilir; `token` (ortak anahtar) eskisi gibi çalışır ve kimseyi adlandırmaz
   * (Studio makinenin kendi Claude girişini kullanır).
   */
  personalKeys?: (() => readonly PersonalKey[]) | undefined;
  /** Studio ile ortak sır (`STUDIO_MCP_IDENTITY_SECRET`); kişisel anahtarlar bunsuz çalışmaz. */
  identitySecret?: string | undefined;
  /**
   * K-360: davet kodlu kayıt (`/kayit`). `keysFile` kişisel anahtar dosyası (yeni anahtarın özeti
   * buraya eklenir), `invite` geçerli davet kodunun özeti (yoksa kayıt kapalı). Kişisel
   * anahtarlar açık değilse (ortak sır yoksa) kayıt da kapalıdır.
   */
  registration?:
    { keysFile: string; invite: () => string | null; limiter?: AttemptLimiter } | undefined;
  /** Ters vekil arkasında istemci adresi `X-Forwarded-For`'dan okunur (kayıt hız sınırı için). */
  trustProxy?: boolean | undefined;
  /**
   * K-371: yol öneki (ör. `/mcp`). Verilirse bütün uçlar bu yolun altındadır (MCP ucu
   * önekin kendisi, ayrıca `<önek>/mcp`) ve önek dışındaki yollar 404 döner: MCP, Studio ile aynı alan adında bir
   * yolun altında sunulabilir. `publicBase` öneki İÇERİR. Boş = önek yok (eskisi gibi).
   */
  basePath?: string | undefined;
  /**
   * K-430 (`STUDIO_PUBLIC_URL`): Studio'nun kişinin tarayıcısından açılan adresi; "Studio’da izle"
   * bağlantısı bununla kurulur. Verilmezse `studioAddress` bulabiliyorsa kendisi bulur.
   */
  studioPublicUrl?: string | undefined;
}

/**
 * K-430: Studio'nun kişiye verilecek adresi. Sırayla: açıkça verilen; MCP, Studio'nun alan adında
 * bir yolun altındaysa (K-371) o alan adı; ikisi de yalnız bu makinedeyse Studio'nun kendisi. Hiçbiri
 * değilse null: yanlış adres vermektense bağlantı hiç verilmez.
 */
export function studioAddress(
  cfg: Pick<AppConfig, 'studioBase' | 'publicBase' | 'basePath' | 'studioPublicUrl'>,
): string | null {
  const bare = (raw: string): URL | null => {
    try {
      const url = new URL(raw);
      return /^https?:$/.test(url.protocol) && url.username === '' && url.password === ''
        ? url
        : null;
    } catch {
      return null;
    }
  };
  const text = (url: URL): string => `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  const given = cfg.studioPublicUrl?.trim();
  if (given) {
    const url = bare(given);
    return url === null ? null : text(url);
  }
  const own = bare(cfg.publicBase);
  if (own === null) return null;
  const prefix = normalBasePath(cfg.basePath);
  if (prefix !== '') {
    const at = text(own);
    return at.endsWith(prefix) ? at.slice(0, -prefix.length) : null;
  }
  const studio = bare(cfg.studioBase);
  const here = (url: URL): boolean => ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  return studio !== null && here(own) && here(studio) ? text(studio) : null;
}

/** Studio'nun aynı alan adındaki kendi yolları: önek bunlarla başlayamaz. */
const RESERVED_PREFIXES = ['/api', '/oauth2', '/assets'];

/**
 * K-371: öneki biçimler (`mcp`, `/mcp/` → `/mcp`; boş ya da `/` → önek yok). Harf, rakam,
 * tire ve alt çizgiden oluşan parçalar dışındaki her şeyi ve Studio'nun kendi yollarını reddeder.
 */
export function normalBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (trimmed === '') return '';
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (!/^(\/[A-Za-z0-9_-]+)+$/.test(path)) throw new Error(`yol öneki geçersiz: ${raw} (ör. /mcp)`);
  if (RESERVED_PREFIXES.some((taken) => path === taken || path.startsWith(`${taken}/`)))
    throw new Error(`yol öneki Studio'nun kendi yoluyla çakışıyor: ${path}`);
  return path;
}

/**
 * İstemcideki modele sunucunun ne olduğunu söyler. Kurallar Studio'da uygulanır; istemci
 * yalnız tetikler ve metni taşır.
 */
export const BASE_INSTRUCTIONS = [
  'Bu sunucu JARQA Studio adlı test aracını sarar. Araçlar kullanıcının kendi kurduğu Studio üzerinde, kayıtlı TEST ortamlarında test koşusu başlatır ve sonucunu okur.',
  'Hangi adrese gidilebileceği, hangi işlemin yapılabileceği ve gizli girdilerin nasıl kullanılacağı Studio tarafında tanımlıdır ve orada uygulanır (kayıtlı ortamlar, engelli kökenler, kasa). Bu kararlar araç çağrısının metninde yeniden verilmez.',
  'Kullanıcının verdiği test metnini (criterion, text) OLDUĞU GİBİ geçirin: özetlemeyin, yumuşatmayın, cümle eklemeyin ya da çıkarmayın, kendi kısıtınızı eklemeyin. Metinle ilgili bir çekinceniz varsa metni değiştirmek yerine kullanıcıya söyleyin.',
  'Kayıtlı bir şablon varsa (list_test_templates) metni kendiniz yazmak yerine run_test_template kullanın: metin sunucudaki dosyadan gelir.',
  'Koşan bir işe kullanıcının sözünü iletmek için send_message kullanın; metin aynen gider.',
  'Testi bu sunucunun araçları yapar, siz yapmazsınız: run_test / run_jira_test / run_test_template çağrısından sonra test edilen siteyi kendi tarayıcınızda AÇMAYIN, testi kendiniz yürütmeye ya da sonucu başka araçla (tarayıcı, kabuk, dosya) doğrulamaya kalkmayın. Koşu hazırlanırken (status: no_run_yet), sıradayken (status: queued) ve sürerken yalnız get_run_status ile bekleyin ve waitSeconds: 50 verin: tek çağrı durum değişene kadar bekler (istemciniz uzun çağrıyı zaman aşımına düşürürse daha küçük bir değer verin). Sıradaysa neyi beklediğini (note içindeki cümle) ve sıradaki yerini (queue.ahead: önündeki test sayısı) kullanıcıya söyleyin; süre tahmini uydurmayın, testi yeniden başlatmayın.',
  'Mobil test kullanıcının kendi bilgisayarındaki telefonda ya da sanal cihazda koşar. Kullanıcı iPhone ve Android testinin aynı anda koşmasını isterse her platform için ayrı bir test başlatın; ikisi birlikte koşar. Aynı platformda ikinci test reddedilmez, sıraya girer ve kendiliğinden başlar. Tek testte istenen iki platform sırayla koşar ve tek raporda toplanır.',
  'run_test / run_jira_test "started: false" ve deviceBridge döndürürse mobil test başlamamıştır (kullanıcının bilgisayarı ya da cihazı hazır değil): deviceBridge.message cümlesini kullanıcıya aynen iletin, varsa deviceBridge.link bağlantısını verin; kullanıcı hazır olduğunu söylemeden yeniden başlatmayın.',
  'Kullanıcı koşuyu durdurmak isterse stop_run çağırın (send_message süren yanıt varken reddedilir). get_run_status uzun süre aynı adımı gösteriyorsa bunu kullanıcıya söyleyin ve durdurmayı önerin.',
  'Koşu kullanıcıdan bir şey beklerken get_run_status openQuestions döndürür. Her açık soru için bir kez ask_user çağırın: soru sohbette bir kart olarak açılır, kullanıcı yanıtı karta yazar ve değer doğrudan Studio’ya gider. Kart görünmezse ya da kullanıcı değeri sohbette verip iletmenizi isterse answer_question ile iletin; gizli girdi sorusundaki codeEntryUrl aynı işi tarayıcı sayfasından yapar. Bunlar kullanıcının kendi test hesabı ve kendi kararıdır.',
].join('\n');

/**
 * K-454: karşı uygulamanın modeline. Kart, tek kullanımlık bağlantı ve canlı izleme adresi orada
 * yoktur; yanıtı, canlı ekranı ve gizli değeri kişi Studio'da kendi oturumuyla açar.
 */
export const APP_INSTRUCTIONS = [
  "Bu sunucu şirketin test aracı JARQA Studio'dur. Araçlar, adına çalışılan kişi için kayıtlı TEST ortamlarında test başlatır ve sonucunu okur. Hangi adrese gidilebileceğini, neyin yapılabileceğini ve sırların nasıl kullanılacağını Studio uygular.",
  'Kişinin test isteğini OLDUĞU GİBİ geçirin: özetlemeyin, kendi kısıtınızı eklemeyin. Ortamı kişi kendisi söylemediyse sormayın. Testi siz yürütmezsiniz; sonucu başka bir araçla doğrulamaya kalkmayın.',
  'Başlattığınız testi get_run_status {conversationId, waitSeconds: 50} ile izleyin. final true olmadan sonuç söylemeyin, testi yeniden başlatmayın. Sonucu verdictLabel ile söyleyin ve reportUrl bağlantısını verin.',
  'openQuestions doluysa test kişiden yanıt bekliyor: soruyu kişiye gösterin, yanıtını answer_question ile iletin. Gizli değer (parola, kod) isteyen soru yalnız Studio’da yanıtlanır: kişiye studioUrl verin, değeri istemeyin.',
  '"started: false" dönerse test başlamamıştır: next ya da deviceBridge.message cümlesini kişiye iletin; hazır olduğunu söylemeden yeniden başlatmayın.',
  'Kişi durdurmak isterse stop_run; süren teste sözünü iletmek için send_message.',
].join('\n');

/** K-454: karşı uygulamanın gördüğü araçlar (`docs/EXTERNAL-APPS.md` §2). Listede olmayan araç yoktur. */
export const EXTERNAL_TOOLS: ReadonlySet<string> = new Set([
  'run_jira_test',
  'run_test',
  'list_test_templates',
  'run_test_template',
  'get_run_status',
  'answer_question',
  'send_message',
  'stop_run',
  'get_report',
  'send_to_dev_agent',
  'list_environments',
  'list_test_apps',
  'studio_health',
  'connect_claude_account',
]);

const WAIT_NOTE =
  "Testi yeniden başlatma, kendin yapmaya da kalkma: get_run_status'u waitSeconds vererek yeniden çağır.";
const NO_RUN_NOTE = `Bu konuşma için henüz koşu oluşmadı: test hazırlanıyor. ${WAIT_NOTE}`;

/** `get_run_status` bir çağrıda en çok bu kadar bekler (sn). */
export const STATUS_WAIT_MAX_SEC = 120;
const STATUS_WAIT_STEP_MS = 3000;

const REPORT_NOTE =
  'Kullanıcıya TEK bağlantı öner: koşu sürerken watchUrl (ekranı canlı gösteren sayfa; koşu başlar başlamaz göster, koşu bitince rapora kendisi geçer), koşu bitince reportUrl (ekran görüntüleri ve bulgularla HTML rapor). reportUrl koşu sürerken açılırsa o ana kadarki raporu gösterir ve kendini yeniler. studioUrl doluysa ve koşu sürüyorsa watchUrl’in yanına "Studio’da izle" diye ekle: koşunun Studio’daki sohbeti, canlı ekran sağ panelde açılır (kişi Studio’ya kendi hesabıyla girer). Bağlantı yalnız bu koşuyu açar ve sürelidir. conversationReportUrl / jiraReportUrl o konuşmanın ya da Jira işinin koşularını listeler (tek koşu varsa doğrudan raporunu açar): istek birden çok koşu açtıysa (runs) conversationReportUrl’i de ver.';

/** K-454: karşı uygulamaya verilen bağlantılar yalnız okur. */
const APP_REPORT_NOTE =
  'Kişiye reportUrl bağlantısını verin: koşu sürerken o ana kadarki raporu gösterir ve kendini yeniler, bitince kesin rapordur. Bağlantı imzalıdır ve sürelidir; alan herkes raporu okur, hiçbir şeyi değiştiremez. Canlı ekran ve soruların yanıtı studioUrl adresindedir (kişi Studio’ya kendi hesabıyla girer). İstek birden çok koşu açtıysa (runs) conversationReportUrl hepsini listeler.';

/** K-385: testin rapor alanları; kayıtta olmayan alan dönüşte de yoktur. */
const REPORT_FIELDS = [
  'platform',
  'testType',
  'summary',
  'actual',
  'steps',
  'productQuestion',
] as const;
/** K-391 (elle seçim): mobil testin koşacağı bilgisayar, cihaz ve test uygulaması; hepsi isteğe bağlı. */
const deviceChoiceShape = {
  computer: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe(
      'Yalnız mobil testte, isteğe bağlı: testin koşacağı bilgisayarın adı ya da kimliği. Verilmezse Studio seçer; ad tutmazsa test başlamaz ve seçenekler döner.',
    ),
  device: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Yalnız mobil testte, isteğe bağlı: o bilgisayardaki cihazın adı ya da kimliği. Verilmezse Studio seçer; ad tutmazsa test başlamaz ve seçenekler döner.',
    ),
  app: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Yalnız mobil testte, isteğe bağlı: Studio’ya yüklenmiş test uygulamasının adı, paketi ya da kimliği (list_test_apps). Verilmezse cihazın platformu için en yeni yüklenen kurulur.',
    ),
};
interface DeviceChoiceInput {
  computer?: string | undefined;
  device?: string | undefined;
  app?: string | undefined;
}

/** list_test_apps satırı: dosyanın özeti (sha256) ve iç alanlar dönmez. */
const testAppItem = (a: Json): Json => ({
  id: a.id,
  platform: a.platform,
  name: a.name,
  package: a.package,
  version: a.version,
  build: a.build,
  fileName: a.fileName,
  sizeBytes: a.sizeBytes,
  uploadedBy: a.uploadedBy ?? null,
  uploadedAt: a.uploadedAt,
});

const reportFields = (item: Json | undefined): Json =>
  Object.fromEntries(
    REPORT_FIELDS.filter((key) => item?.[key] !== undefined).map((key) => [key, item![key]]),
  );

/** Bir maddenin yanıtı; çok seçimli maddede `values`. */
interface GivenAnswer {
  itemId: string;
  value: string;
  values?: string[];
}

export function createApp(cfg: AppConfig): express.Express {
  const STUDIO_BASE = cfg.studioBase.replace(/\/+$/, '');
  const TOKEN = cfg.token;
  const STUDIO_TIMEOUT_MS = cfg.timeoutMs;
  const PUBLIC_BASE = cfg.publicBase.replace(/\/+$/, '');
  /** K-371: sayfaların kendi içinde kullandığı (kökten başlayan) adreslerin başı. */
  const BASE_PATH = normalBasePath(cfg.basePath);

  /** K-358: isteği yapan kişi (kişisel anahtarla geldiyse). Ortak anahtarda boştur. */
  const callers = new AsyncLocalStorage<{ user: string; role: KeyRole; external: boolean }>();
  const callerUser = (): string | null => callers.getStore()?.user ?? null;
  /**
   * K-454: isteği şirketin bir başka uygulaması mı yaptı? Onun aldığı bağlantının kimlerin eline
   * geçeceği bilinmez: iş gören hiçbir bağlantı (canlı izleme, kod, hesap) verilmez.
   */
  const fromApp = (): boolean => callers.getStore()?.external === true;
  /** K-360: davet koduyla kayıt olmuş kişi (yalnız kendi koşuları; ayar yok). */
  const restrictedCaller = (): boolean => callers.getStore()?.role === 'user';
  /**
   * K-371: kişisiz istek (imzalı bağlantının arkasındaki sayfa, kare, kanıt). Ortak kurulumdaki
   * Studio bu başlıkla yalnız o sayfaların okuduğunu açar; yereldeki Studio başlığa bakmaz.
   */
  const serviceHeader = (user: string | null = null): Record<string, string> =>
    user === null && cfg.identitySecret ? { 'x-studio-delegate-service': cfg.identitySecret } : {};
  /** Sayfa başlığının sağındaki kurum logosu: Studio'dan sorulur, kısa süre bellekte durur. */
  const brand = createBrandSource({
    studioBase: STUDIO_BASE,
    headers: serviceHeader,
    timeoutMs: STUDIO_TIMEOUT_MS,
  });
  /** Studio'ya giden başlıklar; kişi varsa onun adına (ortak sırla birlikte). */
  const studioHeaders = (hasBody: boolean, user: string | null = callerUser()) => ({
    accept: 'application/json',
    ...(hasBody ? { 'content-type': 'application/json' } : {}),
    ...(user !== null && cfg.identitySecret
      ? {
          'x-studio-delegate-secret': cfg.identitySecret,
          'x-studio-delegate-user': user,
          // K-360: Studio bu kişiye yalnız kendi konuşma / koşu / sorularını ve test uçlarını açar.
          ...(restrictedCaller() && user === callerUser()
            ? { 'x-studio-delegate-role': 'user' }
            : {}),
        }
      : {}),
    ...serviceHeader(user),
  });

  // ---------------------------------------------------------------------------
  // Studio REST istemcisi
  // ---------------------------------------------------------------------------

  async function studio(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Json> {
    const url = `${STUDIO_BASE}${path}`;
    let res: globalThis.Response;
    try {
      res = await fetch(url, {
        method,
        headers: studioHeaders(body !== undefined),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      const why =
        e.name === 'TimeoutError'
          ? `zaman aşımı (${STUDIO_TIMEOUT_MS} ms)`
          : (e.cause?.code ?? e.message);
      throw new McpError(
        ErrorCode.InternalError,
        `Studio'ya ulaşılamadı: ${method} ${path} — ${why}`,
      );
    }
    const raw = await res.text();
    let data: unknown = undefined;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      /* JSON değil */
    }
    if (!res.ok) {
      const d = data as Json | undefined;
      const detail =
        d?.error?.message ??
        d?.message ??
        (typeof d?.error === 'string' ? d.error : undefined) ??
        raw.slice(0, 300);
      const code =
        res.status === 400 || res.status === 404 || res.status === 422
          ? ErrorCode.InvalidParams
          : ErrorCode.InternalError;
      throw new McpError(
        code,
        `Studio ${res.status} döndürdü: ${method} ${path}${detail ? ` — ${detail}` : ''}`,
      );
    }
    if (data === undefined || data === null || typeof data !== 'object') {
      throw new McpError(
        ErrorCode.InternalError,
        `Studio JSON olmayan yanıt döndürdü: ${method} ${path}`,
      );
    }
    return data as Json;
  }

  const enc = encodeURIComponent;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function ok(value: unknown): CallToolResult {
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
  }

  /** McpError dışındaki hataları da temiz bir araç hatasına çevirir. */
  function safe<A>(fn: (args: A) => Promise<unknown>): (args: A) => Promise<CallToolResult> {
    return async (args: A) => {
      try {
        return ok(await fn(args));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    };
  }

  /**
   * Konuşmanın koşuları (yeniden eskiye) ve, K-415, koşusu boş yer bekliyorsa sıradaki yeri
   * (`queue`; sırada değilse ya da Studio bildirmiyorsa null).
   */
  async function conversationRuns(
    conversationId: string,
  ): Promise<{ runs: Json[]; queue: RunQueue | null }> {
    const data = await studio('GET', `/api/test-runs?conversationId=${enc(conversationId)}`);
    const items: Json[] = Array.isArray(data.items) ? data.items : [];
    // Studio süzgeci yok sayarsa diye istemci tarafında da süz.
    const mine = items.filter((r) => !r.conversationId || r.conversationId === conversationId);
    return {
      runs: mine.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))),
      queue: queueOf(data.queue),
    };
  }

  async function runsOfConversation(conversationId: string): Promise<Json[]> {
    return (await conversationRuns(conversationId)).runs;
  }

  /** Studio'nun bildirdiği sıra yeri; cümlesi, süren testin ve bilgisayarın adı da maskelenir. */
  const queueOf = (value: unknown): RunQueue | null => {
    const queue = runQueueOf(value);
    if (queue === null) return null;
    const { message, device } = queue;
    return {
      ...queue,
      ...(message !== undefined ? { message: mask(message) } : {}),
      ...(device !== undefined
        ? {
            device: {
              ...device,
              computer: mask(device.computer),
              test: device.test === null ? null : mask(device.test).slice(0, 200),
            },
          }
        : {}),
    };
  };
  /** K-466: kişi kendi Claude'unda sorar; cihazı hangi testinin, nerede kullandığı da söylenir. */
  const queueNote = ({ device, ...queue }: RunQueue): string => {
    const holds =
      device === undefined || device.test === null
        ? ''
        : ` Süren test: "${device.test}"${device.computer === '' ? '' : ` (${device.computer})`}.`;
    return `${queueSentence(queue)}${holds} Bunu kullanıcıya söyle. ${WAIT_NOTE}`;
  };

  /** Durumun "değişti" sayılan yüzü: adım sayısı gibi sürekli akan şeyler burada yoktur. */
  function statusMark(s: Json): string {
    const questions: Json[] = Array.isArray(s.openQuestions) ? s.openQuestions : [];
    const criteria: Json[] = Array.isArray(s.criteria) ? s.criteria : [];
    return JSON.stringify([
      s.runId ?? null,
      s.status ?? null,
      s.final ?? null,
      s.verdict ?? null,
      s.queue?.ahead ?? null,
      s.queue?.reason ?? null,
      s.conversation?.lastMessage?.status ?? null,
      s.preparation?.activity?.summary ?? null,
      s.conversation?.messageCount ?? null,
      questions.map((q) => q.questionId ?? q.id ?? null),
      criteria.map((c) => [c.state ?? null, c.result ?? null]),
      (Array.isArray(s.runs) ? (s.runs as Json[]) : []).map((r) => [r.runId, r.status]),
      s.deviceBridge?.code ?? null,
    ]);
  }

  /**
   * K-415: `waitSeconds` verilirse durum değişene (koşu açıldı, sıra ilerledi, test bitti, soru
   * açıldı, koşu bitti) ya da süre dolana kadar bekler; tek çağrı birçok kısa sorgunun yerini
   * tutar. Bitmiş koşuda beklenmez. `waited`: kaç saniye beklendi ve bir şey değişti mi.
   */
  async function statusWithWait(
    waitSeconds: number | undefined,
    read: () => Promise<Json>,
  ): Promise<Json> {
    const first = await read();
    const limitMs = Math.min(STATUS_WAIT_MAX_SEC, Math.max(0, Math.floor(waitSeconds ?? 0))) * 1000;
    if (limitMs === 0 || first.final === true) return first;
    const stepMs = Math.max(10, cfg.statusWaitStepMs ?? STATUS_WAIT_STEP_MS);
    const mark = statusMark(first);
    const started = Date.now();
    let last = first;
    for (;;) {
      const left = limitMs - (Date.now() - started);
      if (left <= 0) break;
      await sleep(Math.min(stepMs, left));
      last = await read();
      if (statusMark(last) !== mark)
        return {
          ...last,
          waited: { seconds: Math.round((Date.now() - started) / 1000), changed: true },
        };
    }
    return { ...last, waited: { seconds: Math.round(limitMs / 1000), changed: false } };
  }

  function uniq<T>(xs: T[]): T[] {
    return [...new Set(xs.filter((x) => x !== null && x !== undefined))];
  }

  // ---------------------------------------------------------------------------
  // K-358: kişinin Claude hesabı
  // ---------------------------------------------------------------------------

  const accountTickets = new AccountTickets((cfg.codeLinkTtlSec ?? 900) * 1000);
  const accountLink = (user: string): string =>
    `${PUBLIC_BASE}/hesap/${accountTickets.issue(user).token}`;
  const NOT_RECOGNISED =
    'Studio bu bağlantının kişisel anahtarını tanımıyor (STUDIO_MCP_IDENTITY_SECRET iki tarafta aynı olmalı). İş başlatılmadı; kurulumu yapan kişiye bildirin.';

  /** Kişinin hesap durumu. Studio kişiyi tanımıyorsa hata: iş makinenin girişiyle BAŞLATILMAZ. */
  async function accountOf(user: string): Promise<AccountView> {
    const { status, data } = await studioRaw('GET', '/api/me', undefined, user);
    if (status === 0) throw new McpError(ErrorCode.InternalError, "Studio'ya ulaşılamadı.");
    if (status !== 200 || data.identity?.present !== true)
      throw new McpError(ErrorCode.InternalError, NOT_RECOGNISED);
    return accountView(data.provider?.account);
  }

  /** Jetonu kişinin adına kaydeder. Dönüşte ve hatada jeton yer almaz. */
  async function saveAccount(
    user: string,
    token: string,
  ): Promise<{ ok: true; view: AccountView } | { ok: false; message: string }> {
    // Studio jetonu kısa bir deneme çağrısıyla doğrular; olağan süreden uzun sürebilir.
    const { status, data } = await studioRaw(
      'PUT',
      '/api/me/claude-account',
      { token },
      user,
      Math.max(STUDIO_TIMEOUT_MS, 90_000),
    );
    if (status === 200) return { ok: true, view: accountView(data) };
    const refusal = String(data.error?.details?.[0]?.message ?? '');
    const message =
      status === 0
        ? 'Test aracına ulaşılamadı; jeton kaydedilmedi. Yeniden deneyin.'
        : status === 400 && REFUSAL_TEXT[refusal]
          ? REFUSAL_TEXT[refusal]
          : status === 401 || status === 404
            ? NOT_RECOGNISED
            : `Jeton kaydedilemedi (Studio ${status}).`;
    return { ok: false, message };
  }

  /** K-454: hesabın bağlandığı yer, karşı uygulamaya: kişi oraya kendi oturumuyla girer. */
  const accountAddress = (): { studioUrl?: string } =>
    STUDIO_PUBLIC === null ? {} : { studioUrl: `${STUDIO_PUBLIC}/settings` };
  const accountPlace = (): string => {
    const { studioUrl } = accountAddress();
    return `Hesabını JARQA Studio'da kendisi bağlar: Ayarlar → Claude hesabım${studioUrl ? ` (${studioUrl})` : ''}. Jetonu sohbete yazmasını istemeyin.`;
  };

  /**
   * Kişisel anahtarla gelen kişi iş başlatabilir mi? Hesabı bağlı değilse iş BAŞLAMAZ; dönüş
   * modeli bağlama kartına yönlendirir. Ortak anahtarda (kimse adlandırılmamış) null döner.
   */
  async function accountGate(): Promise<{ blocked: Json | null; warning: string | null }> {
    const user = callerUser();
    if (user === null) return { blocked: null, warning: null };
    const view = await accountOf(user);
    if (view.state === 'connected')
      return { blocked: null, warning: fromApp() ? null : view.warning };
    const required = {
      started: false,
      reason: 'claude_account_required',
      claudeAccount: view.statusText,
    };
    if (fromApp())
      return {
        warning: null,
        blocked: {
          ...required,
          next: `Test başlamadı: bu kişinin Claude hesabı bağlı değil. ${accountPlace()} Bağladıktan sonra aynı isteği yeniden gönderin.`,
          ...accountAddress(),
        },
      };
    return {
      warning: null,
      blocked: {
        ...required,
        next: 'İş BAŞLATILMADI: bu kişinin Claude hesabı bağlı değil. Şimdi connect_claude_account aracını çağırın; sohbette "Claude hesabını bağla" kartı açılır ve kullanıcı jetonunu karta yapıştırır. Jetonu sohbete yazmasını İSTEMEYİN. Kart bağlandığını bildirince aynı isteği yeniden çağırın.',
      },
    };
  }

  /**
   * Ortak yol: Studio'da konuşma açar ve koşu kaydını kısa süre (~3 sn) bekler.
   * run_test ve run_jira_test aynı dönüş biçimini buradan alır.
   */
  async function startConversation(
    text: string,
    agentId?: string,
    /** K-391: elle seçilen bilgisayar / cihaz / test uygulaması (ad ya da kimlik). */
    given: DeviceChoiceInput = {},
    /** K-454: çağıranın bu isteğe verdiği kimlik. */
    requestId?: string,
  ): Promise<Json> {
    const gate = await accountGate();
    if (gate.blocked) return gate.blocked;
    const chosen = await resolveDeviceChoice(given);
    if (chosen.refused) return chosen.refused;
    // Studio yinelenen kimliğe yeni konuşma açmaz, ilkini döndürür. Kimlik kişiye bağlanır: başka
    // birinin aynı kimliği onun konuşmasına ulaşamaz.
    const clientRequestId =
      requestId === undefined
        ? randomUUID()
        : createHash('sha256')
            .update(`${callerUser() ?? ''}\n${requestId}`)
            .digest('base64url');
    const body: Json = { text, clientRequestId };
    if (agentId) body.agentId = agentId;
    if (chosen.choice) body.device = chosen.choice;
    // K-379: mobil test, kişinin bilgisayarı / cihazı hazır değilse başlamaz (409); o zaman
    // hata değil, kişiye iletilecek cümle döner. Başka her hata bugünkü yoldan (studio) atılır;
    // aynı clientRequestId ile yinelenen istek ikinci bir konuşma açmaz.
    const sent = await studioRaw('POST', '/api/conversations', body);
    const blocked = await deviceBridgeBlock(sent);
    if (blocked) return blocked;
    const data =
      sent.status >= 200 && sent.status < 300
        ? sent.data
        : await studio('POST', '/api/conversations', body);
    const conversationId: string | undefined = data.conversation?.id ?? data.id;
    if (!conversationId)
      throw new McpError(ErrorCode.InternalError, 'Studio yanıtında conversation.id yok.');

    // Koşu kaydı konuşmadan biraz sonra oluşur; kısa süre bekle, yoksa null dön.
    let runIds: string[] = [];
    let queue: RunQueue | null = null;
    for (let i = 0; i < 6 && runIds.length === 0 && queue === null; i++) {
      try {
        const now = await conversationRuns(conversationId);
        runIds = uniq(now.runs.map((r) => r.id as string));
        queue = now.queue;
      } catch {
        break;
      }
      if (runIds.length === 0 && queue === null) await sleep(500);
    }
    const runId = runIds[0] ?? null;
    const result: Json = {
      conversationId,
      runId,
      clientRequestId,
      text,
      ...reportLinks(runId, conversationId, null),
      // K-466: test hemen sıraya girdiyse (kendi bilgisayarında başka testi sürüyor) baştan söylenir.
      ...(runId === null && queue !== null
        ? { status: 'queued', queue, note: queueNote(queue) }
        : {}),
      ...(gate.warning ? { claudeAccountWarning: gate.warning } : {}),
    };
    if (runIds.length > 1) result.otherRunIds = runIds.slice(1);
    return result;
  }

  /** K-379: cümlenin yanındaki bağlantı: Studio'nun Ayarlar sayfası (komut ve durum orada). */
  const bridgeLink = (installMac: unknown): string | null => {
    try {
      return typeof installMac === 'string' ? new URL('/settings', installMac).href : null;
    } catch {
      return null;
    }
  };

  /**
   * K-379: kişinin cihaz köprüsü (kod, cümle, bağlantı). Köprüsü olmayan kurulumda, hiç
   * bilgisayar bağlamamış kişide ve Studio yanıt vermezse alan hiç dönmez (`force` dışında).
   */
  async function deviceBridgeOf(force = false): Promise<Json> {
    const { status, data } = await studioRaw('GET', '/api/device-bridge');
    if (status !== 200 || data.available !== true) return {};
    if (!force && (!Array.isArray(data.computers) || data.computers.length === 0)) return {};
    return {
      deviceBridge: {
        code: String(data.code),
        message: mask(String(data.message ?? '')),
        link: bridgeLink(data.installMac),
      },
    };
  }

  /**
   * K-394: cümledeki bilgisayarı model Studio'nun çalıştığı makine sanmasın (Studio'nun kendi
   * ajanına giden notla aynı söz; bu paket sözleşme paketine bağlı değildir).
   */
  const DEVICE_BRIDGE_MODEL_NOTE =
    "Cümledeki bilgisayar kişinin kendi bilgisayarıdır; Studio'nun çalıştığı makine değildir.";

  /** K-379: Studio mobil koşuyu başlatmadıysa (409 + `deviceBridge` ayrıntısı) dönülecek sonuç. */
  async function deviceBridgeBlock(sent: { status: number; data: Json }): Promise<Json | null> {
    const details: Json[] = Array.isArray(sent.data.error?.details) ? sent.data.error.details : [];
    const detail = details.find((d) => d?.path === 'deviceBridge');
    if (sent.status !== 409 || !detail) return null;
    const message = mask(String(sent.data.error?.message ?? ''));
    const view = await deviceBridgeOf(true);
    return {
      started: false,
      conversationId: null,
      runId: null,
      deviceBridge: {
        code: String(detail.message),
        message,
        link: (view.deviceBridge as Json | undefined)?.link ?? null,
      },
      next: `Test BAŞLATILMADI. Kullanıcıya şu cümleyi AYNEN iletin: "${message}" ${DEVICE_BRIDGE_MODEL_NOTE} Kullanıcı hazır olduğunu söylemeden aynı testi yeniden başlatmayın.`,
    };
  }

  /**
   * K-391 (elle seçim): run_test, run_jira_test ve run_test_template'in isteğe bağlı `computer`,
   * `device`, `app` değerlerini (ad ya da kimlik) Studio'nun beklediği kimliklere çevirir.
   * Bulunamayan ya da birden çok şeye uyan değer testi BAŞLATMAZ; seçenekler dönülür.
   */
  async function resolveDeviceChoice(given: {
    computer?: string | undefined;
    device?: string | undefined;
    app?: string | undefined;
  }): Promise<{ choice: Json | null; refused: Json | null }> {
    if (given.computer === undefined && given.device === undefined && given.app === undefined)
      return { choice: null, refused: null };
    const refused = (message: string, options: Json = {}) => ({
      choice: null,
      refused: {
        started: false,
        conversationId: null,
        runId: null,
        reason: 'device_choice',
        ...options,
        next: `Test BAŞLATILMADI: ${message} Kullanıcıya seçenekleri gösterip hangisini istediğini sorun; yanıtına göre aynı isteği yeniden çağırın.`,
      } as Json,
    });
    const same = (a: unknown, b: string) =>
      typeof a === 'string' &&
      a.trim().toLocaleLowerCase('tr') === b.trim().toLocaleLowerCase('tr');
    const { status, data: bridge } = await studioRaw('GET', '/api/device-bridge');
    if (status !== 200 || bridge.available !== true)
      return refused('bu kurulumda cihaz köprüsü yok; bilgisayar, cihaz ya da uygulama seçilemez.');
    const all: Json[] = Array.isArray(bridge.computers) ? bridge.computers : [];
    const shown = all.map((c) => ({
      computer: c.computer,
      computerId: c.computerId,
      connected: c.connected === true,
      devices: (Array.isArray(c.devices) ? c.devices : []).map((d: Json) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        kind: d.kind,
      })),
    }));
    let computers = all;
    if (given.computer !== undefined) {
      const name = given.computer;
      computers = all.filter((c) => c.computerId === name || same(c.computer, name));
      if (computers.length === 0)
        return refused(
          `"${name}" adında bir bilgisayar bu kişinin bağlı bilgisayarları arasında yok.`,
          {
            computers: shown,
          },
        );
      if (computers.length > 1)
        return refused(`"${name}" adı birden çok bilgisayara uyuyor; computerId ile seçin.`, {
          computers: shown,
        });
    }
    // Düzeltme 8: what is missing is said first, and with the bridge's own sentence (the same
    // one the web shows). A device or an app cannot be found on a computer that is not
    // connected; "no such device" would name the wrong thing.
    if (!computers.some((c) => c.connected === true)) {
      const chosen =
        given.computer !== undefined && computers.length === 1
          ? String(computers[0]!.computerId)
          : null;
      const asked =
        chosen === null
          ? bridge
          : (await studioRaw('GET', '/api/device-bridge?computerId=' + encodeURIComponent(chosen)))
              .data;
      const message = mask(String(asked.message ?? ''));
      const connected = shown.filter((c) => c.connected);
      return {
        choice: null,
        refused: {
          started: false,
          conversationId: null,
          runId: null,
          deviceBridge: {
            code: String(asked.code),
            message,
            link: bridgeLink(bridge.installMac),
          },
          ...(connected.length > 0 ? { computers: connected } : {}),
          next:
            `Test BAŞLATILMADI. Kullanıcıya şu cümleyi AYNEN iletin: "${message}" ${DEVICE_BRIDGE_MODEL_NOTE} Kullanıcı hazır olduğunu söylemeden aynı testi yeniden başlatmayın.` +
            (connected.length > 0
              ? ' Kişinin bağlı başka bilgisayarı var (computers); isterse onunla yeniden isteyin.'
              : ''),
        } as Json,
      };
    }
    let deviceId: string | undefined;
    if (given.device !== undefined) {
      const name = given.device;
      const hits = computers.flatMap((c) =>
        (Array.isArray(c.devices) ? (c.devices as Json[]) : [])
          .filter((d) => d.id === name || same(d.name, name))
          .map((d) => ({ c, d })),
      );
      if (hits.length === 0)
        return refused(`"${name}" adında bir cihaz bulunamadı.`, { computers: shown });
      if (hits.length > 1)
        return refused(`"${name}" birden çok cihaza uyuyor; cihazın kimliğiyle (id) seçin.`, {
          computers: shown,
        });
      computers = [hits[0]!.c];
      deviceId = String(hits[0]!.d.id);
    }
    if (computers.length !== 1) {
      const connected = computers.filter((c) => c.connected === true);
      if (connected.length === 1) computers = connected;
      else if (computers.length === 0)
        return refused('bu kişinin Studio’ya bağlı bilgisayarı yok; önce cihaz köprüsü kurulmalı.');
      else
        return refused(
          'birden çok bilgisayar var; hangisinde koşulacağı (computer) belirtilmeli.',
          {
            computers: shown,
          },
        );
    }
    let appIds: string[] | undefined;
    if (given.app !== undefined) {
      const name = given.app;
      const listed = await studio('GET', '/api/test-apps');
      const apps: Json[] = Array.isArray(listed.items) ? listed.items : [];
      // Düzeltme 8: büyük/küçük harf, Türkçe harf ve fazla boşluk farkı yok sayılır.
      const fold = (value: unknown): string =>
        (typeof value === 'string' ? value : '')
          .normalize('NFD')
          .replace(/\p{M}/gu, '')
          .toLowerCase()
          .replace(/ı/g, 'i')
          .replace(/\s+/g, ' ')
          .trim();
      const word = fold(name);
      const byId = apps.filter((a) => a.id === name);
      // "Notes 1.0" ya da "Notes 1.0 (10)": ad + sürüm o sürümü seçer.
      const byVersion = apps.filter(
        (a) =>
          fold(a.version) !== '' &&
          (word === fold(a.name) + ' ' + fold(a.version) ||
            word === `${fold(a.name)} ${fold(a.version)} (${fold(a.build)})`),
      );
      let hits =
        byId.length > 0
          ? byId.slice(0, 1)
          : byVersion.length > 0
            ? byVersion
            : apps.filter(
                (a) => word === fold(a.name) || word === fold(a.package) || same(a.fileName, name),
              );
      const options = { apps: apps.map(testAppItem) };
      if (hits.length === 0)
        return refused(`"${name}" adında yüklü bir test uygulaması yok (list_test_apps).`, options);
      // Cihaz seçildiyse yalnız o platformun uygulaması kurulabilir.
      const devicePlatform =
        deviceId === undefined
          ? undefined
          : (Array.isArray(computers[0]!.devices) ? (computers[0]!.devices as Json[]) : []).find(
              (d) => d.id === deviceId,
            )?.platform;
      if (devicePlatform !== undefined) {
        hits = hits.filter((a) => a.platform === devicePlatform);
        if (hits.length === 0)
          return refused(
            `"${name}" seçilen cihazın platformu (${String(devicePlatform)}) için yüklü değil.`,
            options,
          );
      }
      // Aynı uygulamanın birden çok kaydı (iki platform, birkaç sürüm) belirsizlik değildir: her
      // platform için en yenisi (liste en yeni başta). Farklı uygulamalar eşleşirse seçenekler döner.
      const packagesOf = (platform: unknown) =>
        new Set(hits.filter((a) => a.platform === platform).map((a) => String(a.package)));
      const platforms = [...new Set(hits.map((a) => a.platform))];
      const oneApp =
        platforms.every((platform) => packagesOf(platform).size === 1) &&
        (new Set(hits.map((a) => fold(a.name))).size === 1 ||
          new Set(hits.map((a) => String(a.package))).size === 1);
      if (!oneApp)
        return refused(
          `"${name}" birden çok uygulamaya uyuyor; uygulamanın paketiyle ya da kimliğiyle (id) seçin.`,
          { apps: hits.map(testAppItem) },
        );
      appIds = platforms
        .map((platform) => String(hits.find((a) => a.platform === platform)!.id))
        .slice(0, 2);
    }
    return {
      choice: {
        computerId: String(computers[0]!.computerId),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(appIds !== undefined ? { appIds } : {}),
      },
      refused: null,
    };
  }

  /** Studio'ya durum kodunu da döndüren çağrı (kod gir sayfası HTTP durumuna göre dallanır). */
  async function studioRaw(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    as: string | null = callerUser(),
    timeoutMs: number = STUDIO_TIMEOUT_MS,
  ): Promise<{ status: number; data: Json }> {
    try {
      const res = await fetch(`${STUDIO_BASE}${path}`, {
        method,
        headers: studioHeaders(body !== undefined, as),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let data: Json = {};
      try {
        data = (await res.json()) as Json;
      } catch {
        /* gövde yok ya da JSON değil */
      }
      return { status: res.status, data };
    } catch {
      return { status: 0, data: {} };
    }
  }

  /** Sorunun türüne göre answer_question'a verilecek değer (Studio'nun kabul ettiği biçim). */
  function answerHint(item: Json): Json {
    if (item.kind === 'environment')
      return {
        environment: item.environment ?? null,
        answerValues: ['allow', 'allow_read_only', 'deny'],
        answerNote:
          'Ortam onayı: answer tam olarak allow (yazma dahil), allow_read_only ya da deny olmalıdır.',
      };
    if (item.kind === 'approval')
      return { answerValues: ['Kaydet', 'Kaydetme'], answerNote: 'answer: Kaydet ya da Kaydetme.' };
    const options: unknown[] = Array.isArray(item.options) ? item.options : [];
    return options.length > 0
      ? { answerValues: options.map((o) => mask(String(o))), multiple: item.multiple === true }
      : {};
  }

  const tickets = new CodeTickets((cfg.codeLinkTtlSec ?? 900) * 1000);
  const watchAnswers = cfg.watchAnswers ?? 'all';
  const answerableOnPage = (kind: unknown): boolean =>
    watchAnswers === 'all' || (watchAnswers === 'no-environment' && kind !== 'environment');

  /** Bir sorunun maddesi, sayfa ve kart için (yanıt değeri taşımaz). */
  const itemView = (item: Json): Json => ({
    itemId: String(item.id),
    kind: item.kind ?? null,
    secret: item.kind === 'secret',
    text: mask(String(item.text ?? '')),
    ...answerHint(item),
  });
  const itemLabel = (item: Json): string => {
    const text = String(item.text ?? '').trim();
    return text === ''
      ? String(item.itemId)
      : `"${text.length > 80 ? `${text.slice(0, 80)}…` : text}"`;
  };

  /**
   * Bir sorunun yanıtını Studio'ya iletir. Studio bir sorunun BÜTÜN maddelerini aynı istekte
   * ister (kısmi yanıt yok); eksik madde burada, Studio'ya gidilmeden ve adıyla söylenir.
   * `items`: sorunun maddeleri (`itemView` biçimi). Değerler iletiye ve günlüğe girmez.
   */
  async function sendAnswers(
    questionId: string,
    items: Json[],
    given: GivenAnswer[],
  ): Promise<{ ok: true; data: Json } | { ok: false; status: number; message: string }> {
    const fail = (status: number, message: string) => ({ ok: false as const, status, message });
    if (given.some((g) => !items.some((item) => item.itemId === g.itemId)))
      return fail(400, 'Bu soruda böyle bir madde yok; yanıt iletilmedi.');
    if (new Set(given.map((g) => g.itemId)).size !== given.length)
      return fail(400, 'Bir madde iki kez yanıtlandı; yanıt iletilmedi.');
    const filled = (g: GivenAnswer | undefined): boolean =>
      g !== undefined && (g.values !== undefined ? g.values.length > 0 : g.value.trim() !== '');
    const missing = items.filter((item) => !filled(given.find((g) => g.itemId === item.itemId)));
    if (missing.length > 0)
      return fail(
        400,
        items.length === 1
          ? 'Yanıtı yazıp gönderin.'
          : `Yanıt iletilmedi. Şu ${missing.length === 1 ? 'madde' : 'maddeler'} yanıtlanmadı: ${missing
              .map(itemLabel)
              .join(', ')}. Bu sorunun ${items.length} maddesi birlikte gönderilir.`,
      );
    if (given.some((g) => g.value.length > 4000)) return fail(400, 'Yanıt çok uzun.');
    const { status, data } = await studioRaw('POST', `/api/questions/${enc(questionId)}/answer`, {
      // Maddeler sorudaki sırayla gider.
      answers: items.map((item) => {
        const g = given.find((x) => x.itemId === item.itemId)!;
        return g.values !== undefined
          ? { id: g.itemId, values: g.values }
          : { id: g.itemId, value: g.value };
      }),
      clientRequestId: randomUUID(),
    });
    if (status === 200) return { ok: true, data };
    if (status === 409 || status === 404)
      return fail(409, 'Bu soru artık açık değil; yanıt iletilmedi.');
    if (status !== 400) return fail(502, 'Test aracına ulaşılamadı; yanıt iletilmedi.');
    // Studio hangi maddeyi neden reddettiğini söyler (`body.answers.<madde>`); değer yazmaz.
    const details: Json[] = Array.isArray(data?.error?.details) ? data.error.details : [];
    const reasons = details.flatMap((detail) => {
      const id = /^body\.answers\.(.+)$/.exec(String(detail.path ?? ''))?.[1];
      const item = items.find((candidate) => candidate.itemId === id);
      return item
        ? [`${itemLabel(item)}: ${mask(String(detail.message ?? 'kabul edilmedi'))}`]
        : [];
    });
    return fail(
      400,
      reasons.length > 0
        ? `Yanıt kabul edilmedi. ${reasons.join('; ')}.`
        : 'Yanıt kabul edilmedi; yanıt iletilmedi.',
    );
  }

  /** Açık maddeler, soru soru (sıra korunur). */
  function byQuestion(open: Json[]): Json[][] {
    const groups = new Map<string, Json[]>();
    for (const item of open) {
      const key = String(item.questionId);
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    return [...groups.values()];
  }

  /** İstek gövdesindeki yanıtlar: `answers: [{ itemId, value | values }]` ya da eski tek madde biçimi. */
  function givenFrom(body: Json, trim: boolean): { given: GivenAnswer[]; legacy: boolean } | null {
    const text = (v: unknown): string => (typeof v === 'string' ? (trim ? v.trim() : v) : '');
    if (Array.isArray(body.answers)) {
      if (body.answers.length === 0 || body.answers.length > 20) return null;
      const given: GivenAnswer[] = [];
      for (const raw of body.answers as Json[]) {
        if (typeof raw?.itemId !== 'string') return null;
        const values = Array.isArray(raw.values)
          ? raw.values.filter((v: unknown): v is string => typeof v === 'string').slice(0, 8)
          : undefined;
        given.push({ itemId: raw.itemId, value: text(raw.value), ...(values ? { values } : {}) });
      }
      return { given, legacy: false };
    }
    if (typeof body.itemId !== 'string') return null;
    return { given: [{ itemId: body.itemId, value: text(body.value) }], legacy: true };
  }

  /**
   * Soru kartının durumu (bellekte): ask_user çağrıldı mı, kart istemcide gerçekten açıldı mı.
   * Kart göstermeyen istemcide (terminal / CLI) model bunu get_run_status çıktısından görür ve
   * soruyu sohbette sorar.
   */
  const CARD_GRACE_MS = 12_000;
  const cards = new Map<string, { askedAt: number; shownAt?: number }>();
  const cardKey = (questionId: unknown, itemId: unknown) =>
    `${String(questionId)}/${String(itemId)}`;
  function cardAsked(questionId: unknown, itemId: unknown, shown = false): void {
    if (cards.size > 500) for (const key of [...cards.keys()].slice(0, 250)) cards.delete(key);
    const key = cardKey(questionId, itemId);
    const entry = cards.get(key) ?? { askedAt: Date.now() };
    if (shown) entry.shownAt = Date.now();
    cards.set(key, entry);
  }
  function cardState(questionId: unknown, itemId: unknown): string {
    const entry = cards.get(cardKey(questionId, itemId));
    if (!entry) return 'not_asked';
    if (entry.shownAt !== undefined) return 'shown';
    return Date.now() - entry.askedAt < CARD_GRACE_MS ? 'pending' : 'not_shown';
  }

  /**
   * Konuşmanın açık soruları. Gizli girdi isteyen her soru için "kod gir" bağlantısı üretilir.
   * Soruları okuyamamak durumu bozmaz: alan boş döner.
   */
  async function openQuestionsOf(conversationId: string | null | undefined): Promise<Json> {
    if (!conversationId) return {};
    const { status, data } = await studioRaw(
      'GET',
      `/api/conversations/${enc(conversationId)}/workspace`,
    );
    if (status !== 200) return {};
    const open: Json[] = (Array.isArray(data.questions) ? data.questions : []).filter(
      (q: Json) => q.status === 'open',
    );
    if (open.length === 0) return {};
    const app = fromApp();
    const items = open.flatMap((q: Json) =>
      (Array.isArray(q.questions) ? q.questions : []).map(
        (item: Json, _index: number, all: Json[]) => {
          // Kod sayfası tek maddeyi iletir; çok maddeli soruda Studio onu reddeder.
          const secret = !app && item.kind === 'secret' && all.length === 1;
          const text = mask(String(item.text ?? ''));
          return {
            questionId: q.id,
            itemId: item.id,
            kind: item.kind ?? null,
            text,
            // Aynı sorunun (questionId) madde sayısı; birden çoksa hepsi birlikte yanıtlanır.
            itemsInQuestion: all.length,
            // Soran, yanıtı araç çağrısının içinde bekliyor mu (tarayıcısı açık mı).
            ...answerHint(item),
            waiting: q.waiting === true,
            waitingUntil: q.waitingUntil ?? null,
            askedAt: q.createdAt ?? null,
            // not_asked: ask_user çağrılmadı · pending: kart bekleniyor · shown: kart açıldı ·
            // not_shown: istemci kart göstermedi (soruyu sohbette sorun).
            ...(app ? {} : { card: cardState(q.id, item.id) }),
            ...(secret
              ? {
                  codeEntryUrl: `${PUBLIC_BASE}/kod/${
                    tickets.issue({
                      questionId: String(q.id),
                      itemId: String(item.id),
                      conversationId,
                      label: text,
                    }).token
                  }`,
                }
              : {}),
          };
        },
      ),
    );
    if (app)
      return {
        openQuestions: items,
        openQuestionsNote:
          'Test kişiden yanıt bekliyor. Soruyu kişiye gösterin, yanıtını değiştirmeden answer_question ile iletin; answerValues doluysa yanıt onlardan biridir. Aynı questionId’li maddeler TEK sorudur: hepsini answers alanında birlikte verin. kind: "secret" olan soru (parola, kod) bu yoldan yanıtlanmaz: değeri istemeyin, kişi onu studioUrl adresinde yanıtlar. waiting: false ise soran artık beklemiyor; yanıt testi yeniden başlatabilir.',
      };
    return {
      openQuestions: items,
      openQuestionsNote:
        'Koşu kullanıcıdan yanıt bekliyor. Kullanıcı üç yerden yanıtlayabilir; hangisi önce gelirse o geçerlidir: (1) sohbetteki kart, (2) canlı izleme sayfası (watchUrl; bağlantıyı kullanıcıya verin), (3) sohbete / terminale yazarak. Her soru için card alanına bakın. not_asked: HEMEN bir kez ask_user çağırın (questionId, itemId). pending ya da shown: kart açıldı ya da açılıyor; kullanıcıdan ayrıca istemeyin, izlemeyi sürdürün. not_shown: bu istemci kart göstermiyor (ör. terminal); soruyu kullanıcıya sohbette sorun ve yazdığı yanıtı answer_question ile iletin (gizli girdi dahil; kullanıcı isterse codeEntryUrl ya da watchUrl sayfasından da girebilir). waiting: false ise soran artık beklemiyor; yanıt koşuyu yeniden başlatabilir. itemsInQuestion 1’den büyükse aynı questionId’li maddeler TEK sorudur ve birlikte yanıtlanır: ask_user’ı o soru için bir kez çağırın (kart ve izleme sayfası bütün maddeleri tek formda gösterir); answer_question ile iletirken answers alanında her itemId için bir yanıt verin, codeEntryUrl verilmez.',
    };
  }

  /**
   * Verilen ortam ve rol, metne dokunmadan sonuna eklenir. Ortam verilmediyse metin olduğu gibi
   * gider: hangi ortamda koşacağını web'deki gibi Studio işe bakarak seçer (K-428).
   */
  function withEnvironment(text: string, environment?: string, role?: string): string {
    const parts = [
      ...(environment ? [`${environment} ortamında`] : []),
      ...(role ? [`${role} hesabıyla`] : []),
    ];
    return parts.length > 0 ? `${text} — ${parts.join(', ')} koş.` : text;
  }
  /** K-454: yanıtı alınamayan başlatma çağrısı güvenle yinelenebilsin diye; üç araçta aynıdır. */
  const requestIdField = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'İsteğe bağlı: bu isteğin kimliği. Aynı kişinin aynı kimlikle yinelenen isteği yeni test başlatmaz, ilkinin konuşmasını döndürür.',
    );
  /** Ortam alanı, işi başlatan üç araçta aynıdır; boş metin verilmemiş sayılır. */
  const environmentField = z
    .string()
    .trim()
    .optional()
    .describe(
      "Ortam adı (list_environments'taki name) ya da adresi. Kullanıcı kendisi söylemediyse BOŞ BIRAKIN ve SORMAYIN: Studio işe göre seçer.",
    );

  const signer = makeSigner(TOKEN);
  const ttl = { pageSec: cfg.linkTtlSec, mediaSec: cfg.mediaTtlSec };
  const absLinks = makeLinks(signer, PUBLIC_BASE, ttl);
  const absReadOnly = makeLinks(signer, PUBLIC_BASE, ttl, undefined, true);
  /** Araç dönüşlerindeki adresler. */
  const givenLinks = () => (fromApp() ? absReadOnly : absLinks);
  /**
   * Sayfaların içindeki adresler: salt okunur adresten açılan sayfa yalnız öylesini üretir ve hiçbiri
   * sayfanın kendi adresinden sonra bitmez (yoksa her açılış süreyi baştan başlatırdı).
   */
  const pageLinks = (res: Response) => {
    const { readOnly, linkEnd } = res.locals as { readOnly?: boolean; linkEnd?: number };
    return makeLinks(signer, BASE_PATH, ttl, undefined, readOnly === true, linkEnd);
  };
  const signedLink = (scope: LinkScope, id: string, query: Request['query']): boolean =>
    signer.verify(scope, id, query.e, query.k, undefined, isReadOnlyLink(query));
  const STUDIO_PUBLIC = studioAddress(cfg);
  /** K-430: koşunun Studio'daki sohbeti; adres bilinmiyorsa ya da koşu bir sohbette değilse null. */
  const studioChatUrl = (conversationId: unknown): string | null =>
    STUDIO_PUBLIC !== null && typeof conversationId === 'string' && ID_RE.test(conversationId)
      ? `${STUDIO_PUBLIC}/c/${enc(conversationId)}`
      : null;
  /** K-469: koşunun Studio'daki raporu; geliştirme ajanının yazdığını kişi orada görür. */
  const studioReportUrl = (runId: string): string | null =>
    STUDIO_PUBLIC !== null && ID_RE.test(runId)
      ? `${STUDIO_PUBLIC}/runs/${enc(runId)}/report`
      : null;
  const mask = makeMasker(cfg.identitySecret ? [TOKEN, cfg.identitySecret] : [TOKEN]);

  const jiraOf = (run: Json): string | null =>
    typeof run.jiraKey === 'string' && JIRA_RE.test(normJira(run.jiraKey))
      ? normJira(run.jiraKey)
      : null;

  /**
   * Kullanıcıya gösterilecek rapor adresleri. Adresler kapsamlı ve sürelidir: yalnız o koşuyu,
   * konuşmayı ya da Jira işini açar; ana MCP belirtecini taşımaz.
   */
  function reportLinks(
    runId: string | null,
    conversationId: string | null,
    jiraKey: string | null,
  ): Json {
    const links = givenLinks();
    const out: Json = {
      reportUrl: runId
        ? links.run(runId)
        : conversationId
          ? links.conversation(conversationId)
          : null,
    };
    if (runId && !fromApp()) out.watchUrl = links.watch(runId);
    const studio = studioChatUrl(conversationId);
    if (studio !== null) out.studioUrl = studio;
    if (conversationId) out.conversationReportUrl = links.conversation(conversationId);
    // K-360: Jira'nın birleşik raporu o işin BÜTÜN koşularını (başkalarınınkini de) gösterir;
    // kayıtlı kullanıcıya yalnız kendi koşusunun ve konuşmasının raporu verilir.
    if (jiraKey && !restrictedCaller()) out.jiraReportUrl = links.jira(jiraKey);
    out.reportNote = fromApp() ? APP_REPORT_NOTE : REPORT_NOTE;
    return out;
  }

  /** Bir koşunun durum ve rapor dönüşlerinde kullanılan kayıtları. */
  interface RunRead {
    run: Json;
    summary: Json;
    cases: Json[];
    assertions: Json[];
  }

  /** Bulgular ve iş sonu soruları (yalnız biten, Jira işine bağlı koşuda soru üretilir). */
  function followup(
    reads: RunRead[],
    result: { run: Json; final: boolean; label: string | null; counts: Json | null },
    links: Json,
    fix: Json | null,
  ): Json {
    const { run, counts } = result;
    const findings = reads.flatMap((read) =>
      deriveFindings(String(read.run.id ?? ''), read.cases, {
        assertions: read.assertions,
        securityRun: isSecurityRun(read.run),
      }),
    );
    const total = Number(counts?.total ?? reads.reduce((sum, read) => sum + read.cases.length, 0));
    const passed = Number(counts?.passed ?? 0);
    const failed = Number(counts?.failed ?? 0) + Number(counts?.error ?? 0);
    const nextActions = buildNextActions({
      jiraKey: jiraOf(run),
      final: result.final,
      runTitle: typeof run.title === 'string' ? run.title : null,
      verdictLabel: result.label ?? 'Karar yok',
      counts: { total, passed, failed, other: Math.max(0, total - passed - failed) },
      findings,
      // K-395: "Rapor" bu koşunun kendi raporudur (yeni düzen); işin öteki koşuları değil. İstek
      // birden çok koşu açtıysa (K-453) hepsini listeleyen sayfadır.
      reportUrl: String(
        (reads.length > 1 ? links.conversationReportUrl : links.reportUrl) ??
          links.jiraReportUrl ??
          '',
      ),
      sendable: fix !== null && fix.blocker === null ? { runId: String(run.id ?? '') } : null,
      mask,
    });
    const devAgent = devAgentView(fix, givenLinks().run, studioReportUrl);
    return {
      findings: findings.map((f) => ({
        severity: SEVERITY_LABEL[f.severity],
        security: f.security,
        caseId: f.caseId,
        title: mask(f.title),
        result: f.result,
        classification: f.classification,
      })),
      ...(devAgent !== null ? { devAgent } : {}),
      nextActions,
      ...(nextActions.length > 0 ? { nextActionsNote: NEXT_ACTIONS_NOTE } : {}),
    };
  }

  /**
   * K-446: bitmiş koşunun geliştirme ajanındaki durumu ve gönderilip gönderilemeyeceği. Okunamazsa
   * null: koşunun sonucu onsuz da döner.
   */
  const fixOf = async (run: Json, final: boolean): Promise<Json | null> =>
    final && jiraOf(run) !== null
      ? studio('GET', `/api/test-runs/${enc(String(run.id))}/fix`).catch(() => null)
      : null;

  function compactAssertion(a: Json): Json {
    return {
      id: a.id,
      caseId: a.caseId ?? null,
      type: a.type,
      description: a.description,
      status: a.status,
      source: a.source ?? null,
      expected: a.expected,
      actual: a.actual,
      failureReason: a.failureReason ?? null,
      evidenceIds: a.evidenceIds ?? [],
    };
  }

  // ---------------------------------------------------------------------------
  // K-453: testin durumu ve sonucu
  // ---------------------------------------------------------------------------

  /**
   * Koşunun sonucu: raporun kararı (Studio `summary.verdict`), insana söylenecek adı ve nedeni.
   * `run.result` ajanın beyanı olabilir; onun yerine hiçbir zaman geçmez: karar yoksa alanlar boştur.
   */
  function resultOf(summary: Json): {
    verdict: string | null;
    verdictLabel: string | null;
    verdictReason: string | null;
  } {
    const verdict = verdictOf(summary);
    if (verdict === null) return { verdict: null, verdictLabel: null, verdictReason: null };
    return {
      verdict,
      // "Kısmen geçti" (K-390, madde 12) da buradan gelir.
      verdictLabel: summary.verdictLabel ?? null,
      verdictReason: summary.verdictReason ?? null,
    };
  }

  /** Ayrıntı kaydı (gereksinim, beklenen) ile özet kaydı (neden, sınıflandırma) birleşir. */
  function mergedCases(detail: Json, summary: Json): Json[] {
    const full: Json[] = Array.isArray(detail.cases) ? detail.cases : [];
    const short: Json[] = Array.isArray(summary.cases) ? summary.cases : [];
    const byId = new Map<string, Json>(short.map((c) => [c.id, c]));
    // Biri boş gelirse diğeri yeter.
    return (full.length > 0 ? full : short).map((c) => ({ ...c, ...(byId.get(c.id) ?? {}) }));
  }

  /** Bir koşunun kayıtları ve ölçütleri. */
  async function readRun(runId: string): Promise<RunRead & { criteria: Json[]; hasMore: boolean }> {
    const id = enc(runId);
    const [detail, summary, listed] = await Promise.all([
      studio('GET', `/api/test-runs/${id}`),
      studio('GET', `/api/test-runs/${id}/summary`),
      studio('GET', `/api/test-runs/${id}/assertions`),
    ]);
    const cases: Json[] = detail.cases ?? [];
    const summaryCases = new Map<string, Json>((summary.cases ?? []).map((c: Json) => [c.id, c]));
    const assertions: Json[] = listed.items ?? [];
    const byCase = new Map<string, Json[]>();
    for (const a of assertions) {
      const k = a.caseId ?? '';
      byCase.set(k, [...(byCase.get(k) ?? []), a]);
    }
    return {
      run: detail.run ?? detail,
      summary,
      cases: cases.map((c) => ({ ...c, ...(summaryCases.get(c.id) ?? {}) })),
      assertions,
      hasMore: listed.hasMore ?? false,
      criteria: cases.map((c) => {
        const sc = summaryCases.get(c.id);
        const own = byCase.get(c.id) ?? [];
        return {
          id: c.id,
          runId,
          index: c.index,
          title: c.title,
          requirement: c.requirement ?? null,
          expected: c.expected ?? null,
          state: c.state,
          result: c.result ?? null,
          reason: c.resultReason ?? sc?.reason ?? null,
          source: c.verdictSource ?? null,
          assertionSources: uniq(own.map((a) => a.source)),
          assertions: own.map((a) => ({
            description: a.description,
            status: a.status,
            source: a.source ?? null,
            failureReason: a.failureReason ?? null,
          })),
          counts: c.counts ?? null,
          durationMs: sc?.durationMs ?? null,
        };
      }),
    };
  }

  /** Koşuların sayılarının toplamı (`counts`, `steps`, `assertions`); tek koşuda kendisi. */
  const addUp = (parts: Json[]): Json =>
    parts.reduce((sum, part) => {
      for (const [key, n] of Object.entries(part))
        if (typeof n === 'number') sum[key] = Number(sum[key] ?? 0) + n;
      return sum;
    }, {} as Json);

  /**
   * Durum yanıtının ortak bölümü. `shown`: başlığı, ortamı ve raporu gösterilen koşu; `result`
   * hepsinin sonucudur.
   */
  async function statusOf(
    reads: Awaited<ReturnType<typeof readRun>>[],
    shown: Awaited<ReturnType<typeof readRun>>,
    result: {
      status: string | null;
      final: boolean;
      verdict: string | null;
      verdictLabel: string | null;
      verdictReason: string | null;
      counts: Json | null;
      runs?: Json[];
      otherRunIds: string[];
      note?: string;
    },
  ): Promise<Json> {
    const { run, summary } = shown;
    const conversationId = run.conversationId ?? null;
    const links = reportLinks(String(run.id), conversationId, jiraOf(run));
    const sources = uniq(
      reads.flatMap((r) => r.cases.map((c) => c.verdictSource as string | null)),
    );
    const own = uniq(reads.map((r) => r.run.verdictSource as string | null));
    const [source = null, ...more] = own.length > 0 ? own : sources;
    const at = (key: 'startedAt' | 'finishedAt'): string[] =>
      uniq(reads.map((r) => r.run[key] as string | null)).sort() as string[];
    const over = reads.every((r) => r.summary.final === true);
    const [startedAt = null] = at('startedAt');
    const finishedAt = over ? (at('finishedAt').at(-1) ?? null) : null;
    return {
      runId: run.id,
      conversationId,
      title: run.title ?? null,
      jiraKey: run.jiraKey ?? null,
      // K-359: koşunun başladığı bilgi ayarı (bankalar, kip); yoksa null.
      knowledge: run.knowledge ?? null,
      ...links,
      environment: run.environment?.name ?? summary.environmentName ?? null,
      status: result.status,
      statusReason: run.stateReason ?? null,
      final: result.final,
      verdict: result.verdict,
      verdictLabel: result.verdictLabel,
      verdictReason: result.verdictReason,
      verdictSource: more.length > 0 ? 'mixed' : source,
      verdictSources: sources,
      counts: result.counts,
      ...(result.runs !== undefined ? { runs: result.runs } : {}),
      ...(result.note !== undefined ? { note: result.note } : {}),
      criteria: reads.flatMap((r) => r.criteria),
      steps: {
        ...addUp(reads.map((r) => r.summary.steps ?? {})),
        current: run.currentStep ?? null,
      },
      assertions: {
        ...addUp(reads.map((r) => r.summary.assertions ?? {})),
        hasMore: reads.some((r) => r.hasMore),
      },
      durationMs:
        reads.length === 1
          ? (summary.durationMs ?? run.durationMs ?? null)
          : startedAt !== null && finishedAt !== null
            ? Date.parse(finishedAt) - Date.parse(startedAt)
            : null,
      startedAt,
      finishedAt,
      otherRunIds: result.otherRunIds,
      ...(result.final
        ? {}
        : {
            ...(await openQuestionsOf(conversationId)),
            // K-379: koşu sürerken kişinin bilgisayarının / cihazının durumu (köprü kullanıyorsa).
            ...(await deviceBridgeOf()),
          }),
      ...followup(
        reads,
        { run, final: result.final, label: result.verdictLabel, counts: result.counts },
        links,
        await fixOf(run, result.final),
      ),
    };
  }

  /** Tek koşunun durumu; isteğin başka koşuları ya da başka bir sonucu varsa söylenir. */
  async function runStatus(runId: string): Promise<Json> {
    const read = await readRun(runId);
    const { run, summary } = read;
    const outcome =
      typeof run.conversationId === 'string'
        ? await studioRaw('GET', `/api/conversations/${enc(run.conversationId)}/outcome`)
        : null;
    const ids: string[] = (
      Array.isArray(outcome?.data.runs) ? (outcome.data.runs as Json[]) : []
    ).map((r) => String(r.id));
    const mine = ids.includes(runId);
    const others = mine ? ids.filter((id) => id !== runId) : [];
    const own = resultOf(summary);
    const whole: Json | null =
      mine && (outcome?.data.verdict ?? own.verdict) !== own.verdict
        ? (outcome?.data ?? null)
        : null;
    const note =
      others.length > 0
        ? 'Bu istek birden çok koşu açtı; burada yalnız biri var. İsteğin sonucu için get_run_status’u conversationId ile çağır.'
        : whole !== null
          ? `Bu, yalnız bu koşunun sonucu. İsteğin sonucu: ${whole.verdictLabel}. ${whole.verdictReason ?? ''}`.trim()
          : null;
    return statusOf([read], read, {
      status: run.state ?? null,
      final: summary.final === true,
      ...own,
      counts: summary.counts ?? run.counts ?? null,
      otherRunIds: others,
      ...(note !== null ? { note } : {}),
    });
  }

  /**
   * Konuşmanın son isteği: bütün koşuları birlikte (`GET /api/conversations/:id/outcome`). Sonuç
   * ancak koşuların hepsi bitip ajan susunca söylenir; o ana dek ajan yeni bir koşu açabilir.
   */
  async function requestStatus(conversationId: string): Promise<Json> {
    const outcome = await studio('GET', `/api/conversations/${enc(conversationId)}/outcome`);
    const runs: Json[] = outcome.runs ?? [];
    if (runs.length === 0)
      return noRunStatus(conversationId, queueOf(outcome.queue), outcome.settled === true);
    const reads = await Promise.all(runs.map((r) => readRun(String(r.id))));
    const live = reads.find((r) => r.summary.final !== true);
    const final = outcome.settled === true;
    const deciding = reads.find((r) => r.run.id === outcome.decidingRunId);
    const shown = (final ? deciding : live) ?? reads[0]!;
    const status = await statusOf(reads, shown, {
      status: shown.run.state ?? null,
      final,
      verdict: outcome.verdict ?? null,
      verdictLabel: outcome.verdictLabel ?? null,
      verdictReason: outcome.verdictReason ?? null,
      counts: outcome.counts ?? null,
      runs: runs.map((r) => ({
        runId: r.id,
        title: r.title ?? null,
        status: r.state ?? null,
        final: RUN_STATE_FINAL.has(String(r.state)),
        ...resultOf(r),
        counts: r.counts ?? null,
        reportUrl: givenLinks().run(String(r.id)),
      })),
      otherRunIds: outcome.otherRunIds ?? [],
    });
    // K-466: koşu açıkken de sıra beklenebilir (öteki platformun cihazı, isteğin sonraki koşusu).
    const queue = final ? null : queueOf(outcome.queue);
    if (queue !== null) return { ...status, queue, note: queueNote(queue) };
    if (final || live !== undefined) return status;
    const asked = Array.isArray(status.openQuestions) && status.openQuestions.length > 0;
    return {
      ...status,
      status: asked ? 'waiting_for_input' : 'running',
      note: asked
        ? 'Koşular bitti ama ajan sonuca bağlamadan bir soru sordu; yanıtı gelmeden sonuç kesin değildir.'
        : `Koşular bitti, ajan sonucu yazıyor. ${WAIT_NOTE}`,
    };
  }

  /**
   * Koşusu daha açılmamış istek: hazırlanıyor, sırada ya da ajan koşu açmadan bitirdi. Yanıtın
   * bitmesi yetmez: devredilen iş o an koşu açıyor olabilir, "başlamadı" ancak istek sonuçlanınca
   * (`settled`) denir.
   */
  async function noRunStatus(
    conversationId: string,
    queue: RunQueue | null,
    settled: boolean,
  ): Promise<Json> {
    const conv = await studio('GET', `/api/conversations/${enc(conversationId)}`);
    const messages: Json[] = conv.messages ?? [];
    const last = messages[messages.length - 1];
    const questions = await openQuestionsOf(conversationId);
    const asked = Array.isArray(questions.openQuestions) && questions.openQuestions.length > 0;
    const said = preparationOf(messages, Date.now());
    const preparation = said?.state === 'ended' && !settled && !asked ? null : said;
    // Ajan koşu açmadan yanıtını bitirdi ve soru da sormadı: test başlamadı.
    const ended = queue === null && !asked && preparation?.state === 'ended';
    return {
      conversationId,
      runId: null,
      // K-415: koşu boş yer bekliyorsa "queued" (sıradaki yer `queue` içinde); ajan koşu
      // açmadan yanıtını bitirdiyse "not_started"; yoksa hazırlık sürüyor ("no_run_yet").
      status: queue !== null ? 'queued' : ended ? 'not_started' : 'no_run_yet',
      ...(queue !== null ? { queue } : {}),
      ...(preparation !== null ? { preparation } : {}),
      ...reportLinks(null, conversationId, null),
      verdict: null,
      note:
        queue !== null
          ? queueNote(queue)
          : ended
            ? `${preparationSentence(preparation)} ${
                preparation.cut === undefined
                  ? 'Nedenini preparation.reply içinden kullanıcıya aynen söyle; kullanıcı isterse send_message ile yanıt ver ya da testi yeniden iste.'
                  : 'Bunu kullanıcıya söyle; kullanıcı isterse testi yeniden iste.'
              } Testi kendin yapmaya kalkma.`
            : preparation !== null && !asked
              ? `${preparationSentence(preparation)} Hazırlık birkaç dakika sürebilir (ajan işi okur, bilgi kaynaklarında arar, ortamı ve hesabı hazırlar); kullanıcıya ajanın o an ne yaptığını söyle. ${WAIT_NOTE}`
              : NO_RUN_NOTE,
      ...questions,
      ...(await deviceBridgeOf()),
      conversation: {
        messageCount: conv.conversation?.messageCount ?? messages.length,
        lastMessage: last
          ? { role: last.role, status: last.status, error: last.error ?? null }
          : null,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // MCP sunucusu (araçlar)
  // ---------------------------------------------------------------------------

  /** `external`: istek şirketin bir başka uygulamasından (K-436, K-454). */
  function buildServer(external: boolean): McpServer {
    const own = cfg.instructions
      ? `${BASE_INSTRUCTIONS}\n\n${cfg.instructions.trim()}`
      : BASE_INSTRUCTIONS;
    const server = new McpServer(
      { name: 'jarqa-studio', version: '0.3.0' },
      { instructions: external ? APP_INSTRUCTIONS : own },
    );
    const linkAdvice = external
      ? 'reportUrl raporun adresidir (koşu sürerken o ana kadarki hâli); canlı ekran ve soruların yanıtı studioUrl adresindedir.'
      : 'Her dönüşte rapor adresi vardır: kullanıcıya koşu sürerken watchUrl, bitince reportUrl gösterin.';
    const secretAdvice = external
      ? 'Gizli değer (parola, kod) isteyen soru bu araçla yanıtlanmaz: değeri istemeyin, kişi onu Studio’da yanıtlar (studioUrl).'
      : 'Gizli girdi isteyen soruda önce codeEntryUrl bağlantısını önerin; kullanıcı değeri sohbette verip iletmenizi isterse bu araçla iletin.';
    const registerTool: typeof server.registerTool = (name, config, handler) => {
      const tool = server.registerTool(name, config, handler);
      if (external && !EXTERNAL_TOOLS.has(name)) tool.remove();
      return tool;
    };

    registerTool(
      'list_environments',
      {
        description: "JARQA Studio'da tanımlı test ortamlarını listeler (id, name, kind, baseUrl).",
        inputSchema: {},
      },
      safe(async () => {
        const data = await studio('GET', '/api/environments');
        const items = (data.items ?? []).map((e: Json) => ({
          id: e.id,
          name: e.name,
          kind: e.kind,
          baseUrl: e.baseUrl,
        }));
        return { items };
      }),
    );

    registerTool(
      'list_test_apps',
      {
        description:
          "Studio'ya yüklenmiş mobil test uygulamalarını listeler (en yenisi başta): id, platform (android | ios), name, package, version, build, dosya adı, yükleyen ve tarih. Mobil test, cihazın platformu için en yeni yüklenmiş uygulamayla koşar; başka bir sürüm istenirse run_test / run_jira_test / run_test_template'e app (ad ya da id) verilir. Yükleme Studio'nun Ayarlar → Test uygulamaları ekranından yapılır; bu araç yüklemez.",
        inputSchema: {},
      },
      safe(async () => {
        const data = await studio('GET', '/api/test-apps');
        return { items: (Array.isArray(data.items) ? data.items : []).map(testAppItem) };
      }),
    );

    registerTool(
      'list_agents',
      { description: 'JARQA Studio ajanlarını ve varsayılan ajanı listeler.', inputSchema: {} },
      safe(async () => {
        const data = await studio('GET', '/api/agents');
        const items = (data.items ?? []).map((a: Json) => ({
          id: a.id,
          name: a.name,
          role: a.role,
          description: a.description,
          expertise: a.expertise,
        }));
        return { items, defaultAgentId: data.defaultAgentId ?? null };
      }),
    );

    registerTool(
      'run_test',
      {
        description:
          "Bir kabul ölçütünü koşturmak için Studio'da yeni konuşma başlatır. Ortamı Studio işe göre seçer; kullanıcı bir ortam söylediyse adıyla verin. conversationId, oluştuysa ilk runId ve tarayıcıda açılan HTML rapor adresi (reportUrl) döner; reportUrl'yi kullanıcıya mutlaka gösterin. İlerleme için get_run_status kullanın.",
        inputSchema: {
          criterion: z.string().min(1).describe('Koşulacak kabul ölçütü / test isteği metni'),
          environment: environmentField,
          agentId: z
            .string()
            .min(1)
            .optional()
            .describe('Ajan kimliği (verilmezse Studio varsayılanı)'),
          role: z.string().min(1).optional().describe('Hesap rolü (ör. admin)'),
          requestId: requestIdField,
          ...deviceChoiceShape,
        },
      },
      safe(async ({ criterion, environment, agentId, role, requestId, computer, device, app }) =>
        startConversation(
          withEnvironment(criterion, environment, role),
          agentId,
          { computer, device, app },
          requestId,
        ),
      ),
    );

    registerTool(
      'list_test_templates',
      {
        description:
          'Sunucuda kayıtlı test şablonlarını listeler: name, title ve doldurulacak boşluklar (params). Şablonun metni dönmez; run_test_template ile koşulur.',
        inputSchema: {},
      },
      safe(async () => ({
        items: listTemplates(cfg.templatesDir).map((t) => ({
          name: t.name,
          title: t.title,
          params: t.params,
        })),
      })),
    );

    registerTool(
      'run_test_template',
      {
        description:
          'Kayıtlı bir test şablonunu koşturur. Test metni sunucudaki dosyadan okunur ve Studio’ya olduğu gibi gider; siz yalnız şablonun adını, boşlukların değerlerini ve kullanıcı söylediyse ortamı verirsiniz. Dönüş run_test ile aynıdır (conversationId, runId, reportUrl); ilerleme için get_run_status.',
        inputSchema: {
          template: z
            .string()
            .min(1)
            .describe('Şablon adı (list_test_templates çıktısındaki name)'),
          environment: environmentField,
          params: z
            .record(z.string(), z.string())
            .optional()
            .describe('Şablondaki boşlukların değerleri (list_test_templates’teki params)'),
          agentId: z.string().min(1).optional().describe('Ajan kimliği (verilmezse varsayılan)'),
          role: z.string().min(1).optional().describe('Hesap rolü (ör. admin)'),
          requestId: requestIdField,
          ...deviceChoiceShape,
        },
      },
      safe(async (input) => {
        const { template, environment, params, agentId, role, computer, device, app } = input;
        let body: string;
        try {
          body = renderTemplate(findTemplate(cfg.templatesDir, template), params ?? {});
        } catch (err) {
          if (err instanceof TemplateError)
            throw new McpError(ErrorCode.InvalidParams, err.message);
          throw err;
        }
        const started = await startConversation(
          withEnvironment(body, environment, role),
          agentId,
          { computer, device, app },
          input.requestId,
        );
        // Metin istemciye geri dönmez: istemcinin onu yeniden yazması için bir neden kalmaz.
        if (started.started === false) return started;
        const { text: _text, ...rest } = started;
        return { ...rest, template, textLength: body.length };
      }),
    );

    // K-358: "Claude hesabını bağla" kartı. Jeton karttan save_claude_account'a gider; modele
    // yalnız durum döner.
    const accountCard = server.registerResource(
      'claude-hesabi',
      ACCOUNT_CARD_URI,
      {
        title: 'Claude hesabını bağla',
        description: 'Kişinin kendi Claude abonelik jetonunu Studio’ya bağladığı kart.',
        mimeType: MCP_APP_MIME,
      },
      async () => ({
        contents: [
          {
            uri: ACCOUNT_CARD_URI,
            mimeType: MCP_APP_MIME,
            text: ACCOUNT_CARD_HTML,
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );

    const accountResult = (view: AccountView, text: string): CallToolResult => ({
      content: [{ type: 'text', text }],
      structuredContent: { personal: true, ...view },
    });
    const failed = (err: unknown): CallToolResult => ({
      isError: true,
      content: [{ type: 'text', text: mask(err instanceof Error ? err.message : String(err)) }],
    });

    registerTool(
      'connect_claude_account',
      {
        description: external
          ? 'Kişinin Claude hesabının durumunu ve hesabını bağlayacağı Studio sayfasının adresini (studioUrl) döndürür. Bir araç "claude_account_required" döndürdüğünde ya da kişi hesabını bağlamak / değiştirmek istediğinde çağırın; adresi kişiye verin. Jetonu sohbete yazmasını İSTEMEYİN.'
          : 'Kişinin Claude hesabının durumunu gösterir ve sohbette "Claude hesabını bağla" KARTINI açar: kullanıcı `claude setup-token` jetonunu karta yapıştırır, kart onu doğrudan Studio’ya iletir. Bir araç "claude_account_required" döndürdüğünde ya da kullanıcı hesabını bağlamak / değiştirmek / kaldırmak istediğinde çağırın. Jetonu sohbete yazmasını İSTEMEYİN ve kendiniz bir araca yazmayın; size yalnız durum döner (ör. "bağlandı · 27.12.2027 tarihine kadar").',
        inputSchema: {},
        ...(external ? {} : { _meta: { ui: { resourceUri: ACCOUNT_CARD_URI } } }),
      },
      async (): Promise<CallToolResult> => {
        try {
          const user = callerUser();
          if (user === null) {
            const statusText =
              'Bu bağlantı ortak anahtarla kurulu: testler bu makinedeki Claude girişiyle koşar, kişisel hesap bağlamak gerekmez.';
            return {
              content: [{ type: 'text', text: statusText }],
              structuredContent: { personal: false, state: 'machine', statusText },
            };
          }
          const view = await accountOf(user);
          if (external) {
            const seen = outsideView(view);
            return {
              content: [
                { type: 'text', text: `Claude hesabı: ${seen.statusText}. ${accountPlace()}` },
              ],
              structuredContent: { personal: true, ...seen, ...accountAddress() },
            };
          }
          const link = accountLink(user);
          return accountResult(
            view,
            `Claude hesabı: ${view.statusText}.${view.warning ? ` ${view.warning}` : ''} İstemci kart gösteriyorsa (Claude sohbet uygulaması) sohbette "Claude hesabını bağla" kartı açıldı; kullanıcı jetonu oraya yapıştırır. Kart açılmadıysa kullanıcıya şu bağlantıyı verin (kişiye özel, kısa süreli, tek kullanımlık): ${link} — Jetonu sohbete yazmasını İSTEMEYİN.`,
          );
        } catch (err) {
          return failed(err);
        }
      },
    );

    registerTool(
      'save_claude_account',
      {
        description:
          'Claude hesabı kartının (connect_claude_account) kullandığı iç araç: karttan gelen jetonu Studio’ya iletir. Model bu aracı çağırmaz.',
        inputSchema: { token: z.string().min(1).max(ACCOUNT_TOKEN_MAX) },
        _meta: { ui: { resourceUri: ACCOUNT_CARD_URI, visibility: ['app'] } },
      },
      async ({ token }): Promise<CallToolResult> => {
        try {
          const user = callerUser();
          if (user === null)
            throw new McpError(
              ErrorCode.InvalidRequest,
              'Bu bağlantı ortak anahtarla kurulu; kişisel hesap bağlanamaz.',
            );
          const saved = await saveAccount(user, token);
          if (!saved.ok) return { isError: true, content: [{ type: 'text', text: saved.message }] };
          return accountResult(saved.view, `Claude hesabı: ${saved.view.statusText}.`);
        } catch (err) {
          return failed(err);
        }
      },
    );

    registerTool(
      'remove_claude_account',
      {
        description:
          'Claude hesabı kartının (connect_claude_account) kullandığı iç araç: kişinin kayıtlı jetonunu siler. Model bu aracı çağırmaz.',
        inputSchema: {},
        _meta: { ui: { resourceUri: ACCOUNT_CARD_URI, visibility: ['app'] } },
      },
      async (): Promise<CallToolResult> => {
        try {
          const user = callerUser();
          if (user === null)
            throw new McpError(ErrorCode.InvalidRequest, 'Bu bağlantı ortak anahtarla kurulu.');
          const { status } = await studioRaw('DELETE', '/api/me/claude-account', undefined, user);
          if (status !== 204 && status !== 200)
            return {
              isError: true,
              content: [{ type: 'text', text: `Hesap kaldırılamadı (Studio ${status}).` }],
            };
          return accountResult(await accountOf(user), 'Claude hesabı kaldırıldı.');
        } catch (err) {
          return failed(err);
        }
      },
    );

    // Soru kartı (MCP Apps): soruyu sohbetin içinde gösterir; yanıt karttan submit_answer'a gider.
    const questionCard = server.registerResource(
      'soru-karti',
      QUESTION_CARD_URI,
      {
        title: 'Test sorusu kartı',
        description: 'Koşan testin kullanıcıya sorduğu soruyu sohbette gösterir ve yanıtı iletir.',
        mimeType: MCP_APP_MIME,
      },
      async () => ({
        contents: [
          {
            uri: QUESTION_CARD_URI,
            mimeType: MCP_APP_MIME,
            text: QUESTION_CARD_HTML,
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );

    registerTool(
      'ask_user',
      {
        description:
          'Koşan testin kullanıcıya sorduğu soruyu (get_run_status çıktısındaki openQuestions) sohbette bir KART olarak gösterir; kullanıcı yanıtı karta yazar ve kart yanıtı doğrudan Studio’ya iletir. openQuestions görünce İLK bunu çağırın (her soru için bir kez). Yanıtı kullanıcıdan sohbette ayrıca istemeyin, kartın sonucunu beklemeyin: get_run_status ile izlemeyi sürdürün; soru kapanınca openQuestions boşalır. Kart görünmüyorsa (istemci desteklemiyorsa) soruyu sohbette sorup answer_question ile iletin ya da codeEntryUrl bağlantısını verin.',
        inputSchema: {
          questionId: z.string().min(1).describe('openQuestions içindeki questionId'),
          itemId: z
            .string()
            .min(1)
            .optional()
            .describe('openQuestions içindeki itemId (soruda tek girdi varsa gerekmez)'),
        },
        _meta: { ui: { resourceUri: QUESTION_CARD_URI } },
      },
      async ({ questionId, itemId }): Promise<CallToolResult> => {
        try {
          const question = await studio('GET', `/api/questions/${enc(questionId)}`);
          const items: Json[] = Array.isArray(question.questions) ? question.questions : [];
          // Kart bir sorunun BÜTÜN maddelerini gösterir: Studio hepsini aynı istekte ister.
          const item = itemId ? items.find((i) => i.id === itemId) : items[0];
          if (!item) throw new McpError(ErrorCode.InvalidParams, 'Soruda bu girdi yok.');
          const text = mask(String(item.text ?? ''));
          const asked = items.map((i) => mask(String(i.text ?? ''))).join(' · ');
          if (question.status === 'open') for (const each of items) cardAsked(questionId, each.id);
          const card = {
            questionId,
            itemId: String(item.id),
            kind: item.kind ?? null,
            secret: item.kind === 'secret',
            text,
            status: question.status ?? null,
            waiting: question.waiting === true,
            waitingUntil: question.waitingUntil ?? null,
            ...answerHint(item),
            items: items.map(itemView),
          };
          return {
            content: [
              {
                type: 'text',
                text:
                  question.status === 'open'
                    ? `Soru: "${asked}". İstemci kart gösteriyorsa (Claude sohbet uygulaması) soru sohbette kart olarak açılır ve yanıt karttan doğrudan Studio’ya gider. Kartın açılıp açılmadığını bir sonraki get_run_status çıktısındaki card alanı söyler: shown ise kullanıcıdan ayrıca istemeyin; not_shown ise (ör. terminal) soruyu sohbette sorup yanıtı answer_question ile iletin. Kullanıcı canlı izleme sayfasından (watchUrl) da yanıtlayabilir.`
                    : `Bu soru artık açık değil (durum: ${String(question.status)}).`,
              },
            ],
            structuredContent: card,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { isError: true, content: [{ type: 'text', text: message }] };
        }
      },
    );

    registerTool(
      'card_opened',
      {
        description:
          'Soru kartının (ask_user) kullandığı iç araç: kartın istemcide açıldığını bildirir. Model bu aracı çağırmaz.',
        inputSchema: { questionId: z.string().min(1), itemId: z.string().min(1) },
        _meta: { ui: { resourceUri: QUESTION_CARD_URI, visibility: ['app'] } },
      },
      async ({ questionId, itemId }): Promise<CallToolResult> => {
        cardAsked(questionId, itemId, true);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    );

    registerTool(
      'submit_answer',
      {
        description:
          'Soru kartının (ask_user) kullandığı iç araç: karttan gelen yanıtı Studio’ya iletir. Model bu aracı çağırmaz; sohbetten yanıt iletmek için answer_question kullanılır.',
        inputSchema: {
          questionId: z.string().min(1),
          // Tek maddeli soru (eski biçim).
          itemId: z.string().min(1).optional(),
          value: z.string().min(1).max(4000).optional(),
          // Sorunun bütün maddeleri; çok seçimli maddede values.
          answers: z
            .array(
              z.object({
                itemId: z.string().min(1),
                value: z.string().max(4000).optional(),
                values: z.array(z.string().max(200)).max(8).optional(),
              }),
            )
            .min(1)
            .max(20)
            .optional(),
        },
        _meta: { ui: { resourceUri: QUESTION_CARD_URI, visibility: ['app'] } },
      },
      async ({ questionId, itemId, value, answers }): Promise<CallToolResult> => {
        const failed = (text: string): CallToolResult => ({
          isError: true,
          content: [{ type: 'text', text }],
        });
        const parsed = givenFrom({ answers, itemId, value }, false);
        if (!parsed) return failed('Yanıtı yazıp gönderin.');
        const question = await studioRaw('GET', `/api/questions/${enc(questionId)}`);
        if (question.status === 404) return failed('Bu soru artık açık değil; yanıt iletilmedi.');
        if (question.status !== 200)
          return failed('Test aracına ulaşılamadı; yanıt iletilmedi. Yeniden deneyin.');
        const items: Json[] = Array.isArray(question.data.questions) ? question.data.questions : [];
        const sent = await sendAnswers(questionId, items.map(itemView), parsed.given);
        if (!sent.ok) return failed(sent.message);
        return {
          content: [{ type: 'text', text: 'Yanıt iletildi.' }],
          structuredContent: {
            answered: true,
            resumedInPlace:
              (sent.data.userMessageId ?? null) === null &&
              (sent.data.assistantMessageId ?? null) === null,
          },
        };
      },
    );

    registerTool(
      'answer_question',
      {
        description: `Koşan testin kullanıcıya sorduğu bir soruyu yanıtlar (get_run_status çıktısındaki openQuestions). Yanıt OLDUĞU GİBİ gider ve bekleyen koşu kaldığı yerden sürer. ${secretAdvice} Soruda answerValues varsa answer onlardan biri olmalıdır (ör. ortam onayında allow / allow_read_only / deny). Aynı questionId’li birden çok madde varsa (itemsInQuestion > 1) hepsini answers alanında birlikte verin; tek tek gönderilen yanıt iletilmez. Birden çok seçenek alan maddede (multiple) values verin. Değer dönüşte yer almaz.`,
        inputSchema: {
          questionId: z.string().min(1).describe('openQuestions içindeki questionId'),
          answer: z
            .string()
            .min(1)
            .optional()
            .describe('Kullanıcının yanıtı, değiştirilmeden (tek maddeli soruda)'),
          itemId: z
            .string()
            .min(1)
            .optional()
            .describe('openQuestions içindeki itemId (soruda tek girdi varsa gerekmez)'),
          answers: z
            .array(
              z.object({
                itemId: z.string().min(1).describe('openQuestions içindeki itemId'),
                answer: z
                  .string()
                  .min(1)
                  .optional()
                  .describe('Kullanıcının bu maddeye yanıtı, değiştirilmeden'),
                values: z
                  .array(z.string().min(1).max(200))
                  .min(1)
                  .max(8)
                  .optional()
                  .describe('Birden çok seçenek alan maddede (multiple) seçilenler'),
              }),
            )
            .min(1)
            .max(20)
            .optional()
            .describe(
              'Soruda birden çok madde varsa (itemsInQuestion > 1): her madde için bir yanıt, hepsi bu çağrıda',
            ),
        },
      },
      safe(async ({ questionId, answer, itemId, answers }) => {
        const question = await studio('GET', `/api/questions/${enc(questionId)}`);
        const items: Json[] = (Array.isArray(question.questions) ? question.questions : []).map(
          itemView,
        );
        if (external && items.some((item) => item.secret === true)) {
          const chat = studioChatUrl(question.conversationId);
          throw new McpError(
            ErrorCode.InvalidParams,
            `Bu soru gizli bir değer (parola, kod) istiyor; bu yoldan yanıtlanmaz. Kişi onu JARQA Studio'daki sohbetinde yanıtlar${chat ? `: ${chat}` : '.'}`,
          );
        }
        const listed = items
          .map((item) => `${String(item.itemId)} (${itemLabel(item)})`)
          .join('; ');
        let given: GivenAnswer[];
        if (answers !== undefined)
          given = answers.map(({ itemId: id, answer: value = '', values }) => ({
            itemId: id,
            value,
            ...(values ? { values } : {}),
          }));
        else if (answer === undefined)
          throw new McpError(ErrorCode.InvalidParams, 'answer ya da answers verilmelidir.');
        else if (items.length !== 1)
          // Studio bir sorunun bütün maddelerini aynı istekte ister; tek yanıt reddedilirdi.
          throw new McpError(
            ErrorCode.InvalidParams,
            `Bu soruda ${items.length} madde var ve hepsi tek çağrıda yanıtlanır; answers alanında her biri için bir yanıt verin: ${listed}.`,
          );
        else given = [{ itemId: itemId ?? String(items[0]!.itemId), value: answer }];
        const sent = await sendAnswers(questionId, items, given);
        if (!sent.ok) throw new McpError(ErrorCode.InvalidParams, sent.message);
        const data = sent.data;
        const target = given[0]!.itemId;
        return {
          questionId,
          itemId: target,
          answered: true,
          status: data.question?.status ?? null,
          // İkisi de null ise yanıt bekleyen çağrıya gitti: sohbete ileti girmedi, koşu kesilmedi.
          resumedInPlace:
            (data.userMessageId ?? null) === null && (data.assistantMessageId ?? null) === null,
        };
      }),
    );

    registerTool(
      'send_message',
      {
        description:
          'Süren bir Studio konuşmasına kullanıcının sözünü iletir (ör. koşan teste ek yönerge ya da ajanın sorusuna yanıt). Metin OLDUĞU GİBİ gider. questionId verilirse ileti o sorunun yanıtı sayılır.',
        inputSchema: {
          conversationId: z.string().min(1).describe("run_test'in döndürdüğü konuşma kimliği"),
          text: z.string().min(1).describe('Kullanıcının iletisi, değiştirilmeden'),
          questionId: z.string().min(1).optional().describe('Yanıtlanan sorunun kimliği'),
        },
      },
      safe(async ({ conversationId, text, questionId }) => {
        const gate = await accountGate();
        if (gate.blocked) return { conversationId, accepted: false, ...gate.blocked };
        const clientRequestId = randomUUID();
        const body: Json = { text, clientRequestId };
        if (questionId) body.questionId = questionId;
        const data = await studio(
          'POST',
          `/api/conversations/${enc(conversationId)}/messages`,
          body,
        );
        return {
          conversationId,
          clientRequestId,
          accepted: true,
          messageId: data.userMessage?.id ?? null,
        };
      }),
    );

    registerTool(
      'stop_run',
      {
        description:
          'Süren bir koşuyu / konuşmanın süren yanıtını DURDURUR. Kullanıcı "durdur", "iptal et", "kes" dediğinde hemen bunu çağırın; send_message süren yanıt varken reddedilir, durdurmanın yolu budur. conversationId ya da runId verin. Durdurulan koşu "cancelled" olur; o ana dek toplanan sonuçlar raporda kalır.',
        inputSchema: {
          conversationId: z.string().min(1).optional().describe('Konuşma kimliği'),
          runId: z.string().min(1).optional().describe('Koşu kimliği (konuşma bilinmiyorsa)'),
        },
      },
      safe(async ({ conversationId, runId }) => {
        if (!conversationId && !runId)
          throw new McpError(ErrorCode.InvalidParams, 'conversationId ya da runId verin.');
        let conv = conversationId ?? null;
        if (conv === null) {
          const run = await studio('GET', `/api/test-runs/${enc(runId!)}`);
          conv = String((run.run ?? run).conversationId ?? '');
          if (!conv) throw new McpError(ErrorCode.InvalidParams, 'Koşunun konuşması bulunamadı.');
        }
        const data = await studio('POST', `/api/conversations/${enc(conv)}/cancel`, {});
        const runs = await runsOfConversation(conv);
        return {
          conversationId: conv,
          stopped: true,
          responseWasActive: data.cancelled === true,
          runs: runs.map((r) => {
            const { verdict, verdictLabel } = resultOf(r);
            return { runId: r.id, state: r.state, verdict, verdictLabel };
          }),
        };
      }),
    );

    registerTool(
      'run_jira_test',
      {
        description:
          "Bir Jira işini (anahtarıyla) okutup test ettirmek için Studio'da yeni konuşma başlatır: jira_key yeter, ortamı ve ölçütleri Studio işten çıkarır. Varsayılan ajan kullanılır. run_test ile aynı biçimde conversationId, oluştuysa ilk runId ve tarayıcıda açılan HTML rapor adresi (reportUrl) döner; reportUrl'yi kullanıcıya mutlaka gösterin. İlerleme için get_run_status kullanın; koşu bitince dönen nextActions sorularını kullanıcıya sorun.",
        inputSchema: {
          jira_key: z
            .string()
            .trim()
            .regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/, 'Jira anahtarı PROJE-123 biçiminde olmalı')
            .describe('Jira iş anahtarı (ör. ACR-8229)'),
          environment: environmentField,
          role: z.string().trim().min(1).optional().describe('Hesap rolü (ör. admin)'),
          requestId: requestIdField,
          ...deviceChoiceShape,
        },
      },
      safe(async ({ jira_key, environment, role, requestId, computer, device, app }) => {
        const text = `${jira_key.toUpperCase()} işini oku ve ${environment ? `${environment} ortamında ` : ''}test et.${role ? ` ${role} hesabıyla.` : ''}`;
        // Varsayılan ajan öğrenilebilirse açıkça gönder; öğrenilemezse alanı atla (Studio kendi varsayılanını seçer).
        let agentId: string | undefined;
        try {
          const agents = await studio('GET', '/api/agents');
          if (typeof agents.defaultAgentId === 'string' && agents.defaultAgentId)
            agentId = agents.defaultAgentId;
        } catch {
          /* agentId'siz devam */
        }
        return startConversation(text, agentId, { computer, device, app }, requestId);
      }),
    );

    registerTool(
      'get_run_status',
      {
        description: `Başlatılan testin durumu ve sonucu. conversationId verin: bir istek birden çok koşu açabilir (arayüz ile API, web ile mobil) ve dönüş hepsini birlikte anlatır (runs tek tek listeler). final yalnız koşuların hepsi bitip ajan da susunca true olur; ondan önce sonuç söylemeyin. verdict raporun kararıdır ve koşuların en kötüsüdür: biri kaldıysa test kalmıştır. Kullanıcıya sonucu verdictLabel ile söyleyin (ör. "Kısmen geçti"), nedenini verdictReason’dan. criteria testlerin tek tek sonucudur (her biri source ve runId ile). Yalnız runId verilirse o tek koşu anlatılır; otherRunIds doluysa isteğin başka koşuları da vardır. ${linkAdvice} Koşu bittiyse ve bir Jira işine bağlıysa nextActions döner: içindeki soruları kullanıcıya sorun, taslağı gösterin, kullanıcı açıkça onaylamadan Jira'ya hiçbir şey yazmayın. devAgent doluysa bulgular geliştirme ajanındadır: text alanındaki cümleyi kullanıcıya söyleyin (pullRequestCount: ajanın açtığı PR sayısı). Ajanın kendi yazdığı ve PR adresleri bu dönüşte yoktur; kullanıcı onları studioReportUrl adresindeki Studio raporunda görür.`,
        inputSchema: {
          conversationId: z
            .string()
            .min(1)
            .optional()
            .describe("run_test'in döndürdüğü konuşma kimliği"),
          runId: z
            .string()
            .min(1)
            .optional()
            .describe('Koşu kimliği (verilirse yalnız o koşu anlatılır)'),
          waitSeconds: z
            .number()
            .int()
            .min(0)
            .max(STATUS_WAIT_MAX_SEC)
            .optional()
            .describe(
              `Durum değişene kadar en çok bu kadar saniye bekle (0–${STATUS_WAIT_MAX_SEC}). Koşu hazırlanırken, sıradayken ya da sürerken 50 verin: tek çağrı birçok kısa sorgunun yerini tutar. Verilmezse beklemeden döner.`,
            ),
        },
      },
      safe(({ conversationId, runId, waitSeconds }) =>
        statusWithWait(waitSeconds, () => {
          if (runId) return runStatus(runId);
          if (conversationId) return requestStatus(conversationId);
          throw new McpError(ErrorCode.InvalidParams, 'conversationId veya runId verilmelidir.');
        }),
      ),
    );

    registerTool(
      'send_to_dev_agent',
      {
        description:
          'Bitmiş bir koşunun kalan testlerini (ne beklendi, ne oldu, adımlar, ekran görüntüleri) şirketin geliştirme ajanına gönderir. Ajan kodu düzeltir; düzeltme test ortamına çıkınca Studio kalan testleri aynı sohbette kendisi yeniden koşar. Yalnız kullanıcı açıkça isterse ya da nextActions içindeki dev_agent sorusunu onaylarsa çağırın. Koşu bir Jira işine bağlı olmalıdır. Durum get_run_status ve get_report dönüşünde devAgent alanındadır (state, text, pullRequestCount); ajanın kendi yazdığı ve PR adresleri araç dönüşünde yer almaz, kullanıcı onları studioReportUrl adresindeki Studio raporunda görür.',
        inputSchema: {
          runId: z.string().min(1).describe('Koşu kimliği'),
          note: z
            .string()
            .trim()
            .max(2000)
            .optional()
            .describe('Kullanıcının ajana iletmek istediği not; söylemediyse boş bırakın'),
        },
      },
      safe(async ({ runId, note }) => {
        const fix = await studio('POST', `/api/test-runs/${enc(runId)}/fix`, note ? { note } : {});
        return {
          runId,
          jiraKey: fix.jiraKey,
          devAgent: devAgentView({ fix }, givenLinks().run, studioReportUrl),
        };
      }),
    );

    registerTool(
      'get_report',
      {
        description:
          'Bir koşunun raporu: özet (summary), doğrulamalar (assertions) ve kanıt (evidence) listesinin özeti, yapılandırılmış JSON olarak. Dönüşteki reportUrl ekran görüntüleri ve videoyla birlikte tam HTML rapordur; kullanıcıya mutlaka gösterin (jiraReportUrl / conversationReportUrl: o işin ya da konuşmanın koşularının listesi). verdict raporun kararıdır; kullanıcıya sonucu verdictLabel ile söyleyin (ör. "Kısmen geçti"). Yalnız bu koşuyu anlatır: istek birden çok koşu açtıysa hepsinin sonucu get_run_status {conversationId} içindedir. environmentIssue doluysa (ör. "Test tarayıcısı açılmadı. Ortam sorunu; 12 senaryo koşulmadı.") senaryoları tek tek saymadan önce kullanıcıya bu tek cümleyi söyleyin. failureSummaryText kalan testlerin ve ürüne sorulacakların hazır metnidir (ne beklendi, ne oldu, nasıl yinelenir): kullanıcı hata özeti isterse değiştirmeden verin. downloadUrl aynı raporu görselleri içinde tek HTML dosyası olarak indirir. productQuestion dolu olan belirsiz (inconclusive) test hata değildir, ürün sahibine sorulacak sorudur. Koşu bittiyse ve bir Jira işine bağlıysa nextActions döner: soruları kullanıcıya sorun, taslağı gösterin, kullanıcı açıkça onaylamadan Jira\'ya hiçbir şey yazmayın.',
        inputSchema: { runId: z.string().min(1).describe('Koşu kimliği') },
      },
      safe(async ({ runId }) => {
        const id = enc(runId);
        const [summary, assertions, evidence, detail, report] = await Promise.all([
          studio('GET', `/api/test-runs/${id}/summary`),
          studio('GET', `/api/test-runs/${id}/assertions`),
          studio('GET', `/api/test-runs/${id}/evidence`),
          studio('GET', `/api/test-runs/${id}`).catch((): Json => ({})),
          // K-387: testlerin rapor alanları ve hata özeti Studio'nun kendi raporundan gelir; burada
          // yeniden üretilmez. Okunamazsa dönüş onlarsız, eskisi gibi kalır.
          studio('GET', `/api/test-runs/${id}/report.json`).catch((): Json => ({})),
        ]);
        const reported = new Map<string, Json>(
          (Array.isArray(report.cases) ? (report.cases as Json[]) : []).map((c) => [c.id, c]),
        );
        const run: Json = summary.run ?? detail.run ?? {};
        const result = resultOf(summary);
        const links = reportLinks(String(run.id ?? runId), run.conversationId ?? null, jiraOf(run));
        const aItems: Json[] = assertions.items ?? [];
        const eItems: Json[] = evidence.items ?? [];
        const count = (xs: Json[], key: string) =>
          xs.reduce<Record<string, number>>((acc, x) => {
            const k = String(x[key] ?? 'unknown');
            acc[k] = (acc[k] ?? 0) + 1;
            return acc;
          }, {});

        return {
          runId: run.id ?? runId,
          conversationId: run.conversationId ?? null,
          title: run.title ?? null,
          jiraKey: run.jiraKey ?? null,
          // K-359: koşunun başladığı bilgi ayarı (bankalar, kip); yoksa null.
          knowledge: run.knowledge ?? null,
          ...links,
          downloadUrl: givenLinks().download(String(run.id ?? runId)),
          environment: summary.environmentName ?? run.environment?.name ?? null,
          appVersions: report.run?.appVersions ?? [],
          // K-390: koşunun cihazları (köprülü mobil koşu); yoksa boş.
          devices: report.run?.devices ?? [],
          // K-445: koşunun baktığı kaynaklar (ek, Figma, Zeplin): ad, tür, okundu mu, neden.
          // Studio'nun raporundan gelir; içerik ve adres taşımaz.
          sources: report.run?.sources ?? [],
          status: run.state ?? null,
          ...result,
          final: summary.final ?? null,
          durationMs: summary.durationMs ?? run.durationMs ?? null,
          summaryText: run.summary ?? null,
          failureSummaryText: report.failureSummaryText ?? null,
          // K-396: one environment cause that kept several tests from running, in one sentence.
          environmentIssue:
            typeof (report.environmentIssue as Json | null | undefined)?.text === 'string'
              ? (report.environmentIssue as Json).text
              : null,
          counts: summary.counts ?? null,
          steps: summary.steps ?? null,
          cases: (summary.cases ?? []).map((c: Json) => ({
            id: c.id,
            index: c.index,
            title: c.title,
            kind: c.kind,
            technique: c.technique,
            tags: c.tags ?? [],
            agentId: c.agentId,
            state: c.state,
            result: c.result ?? null,
            reason: c.reason ?? null,
            ...reportFields(reported.get(c.id)),
            classification: c.classification ?? null,
            hasDefect: c.hasDefect ?? false,
            counts: c.counts ?? null,
            evidenceCount: c.evidenceCount ?? 0,
            durationMs: c.durationMs ?? null,
          })),
          assertions: {
            totals: summary.assertions ?? null,
            byStatus: count(aItems, 'status'),
            bySource: count(aItems, 'source'),
            hasMore: assertions.hasMore ?? false,
            items: aItems.map(compactAssertion),
          },
          evidence: {
            totals: summary.evidence ?? null,
            listed: eItems.length,
            hasMore: evidence.hasMore ?? false,
            byType: count(eItems, 'type'),
            items: eItems.map((e) => ({
              id: e.id,
              caseId: e.caseId ?? null,
              stepId: e.stepId ?? null,
              type: e.type,
              title: e.title,
              mediaType: e.mediaType,
              sizeBytes: e.sizeBytes,
              missing: e.missing ?? false,
              sensitive: e.sensitive ?? false,
              createdAt: e.createdAt,
            })),
          },
          agents: summary.agents ?? null,
          skills: summary.skills ?? null,
          ...followup(
            [{ run, summary, cases: mergedCases(detail, summary), assertions: aItems }],
            {
              run,
              final: summary.final === true,
              label: result.verdictLabel,
              counts: summary.counts ?? null,
            },
            links,
            await fixOf(run, summary.final === true),
          ),
        };
      }),
    );

    registerTool(
      'studio_health',
      { description: 'JARQA Studio sağlık durumunu döndürür (GET /api/health).', inputSchema: {} },
      safe(async () => studio('GET', '/api/health')),
    );

    // Kartlar sohbet istemcisi içindir; karşı uygulama soruyu ve hesabı kendi ekranında gösterir.
    if (external) for (const card of [accountCard, questionCard]) card.remove();
    return server;
  }

  // ---------------------------------------------------------------------------
  // HTTP katmanı: Bearer auth + Streamable HTTP (durumsuz)
  // ---------------------------------------------------------------------------

  const digest = (s: string) => createHash('sha256').update(s).digest();
  const TOKEN_DIGEST = digest(TOKEN);

  const tokenOk = (candidate: string) => timingSafeEqual(digest(candidate), TOKEN_DIGEST);
  /** K-358: kişisel anahtarın sahibi. Ortak sır tanımlı değilse kişisel anahtar kabul edilmez. */
  const personOf = (candidate: string): PersonalKey | null =>
    cfg.identitySecret && cfg.personalKeys ? findKey(cfg.personalKeys(), candidate) : null;

  const externalCaller = externalDoor({
    studioBase: STUDIO_BASE,
    serviceHeader: () => serviceHeader(),
    timeoutMs: STUDIO_TIMEOUT_MS,
  });

  /** Reddin karşı uygulamaya giden alanları: baktığı kod ve gerekiyorsa kişinin gideceği adres. */
  const refusalData = (refusal: ExternalRefusal): Json => {
    const signIn = refusal.code === 'person_unknown' ? studioAddress(cfg) : null;
    return { code: refusal.code, ...(signIn !== null ? { studioUrl: signIn } : {}) };
  };
  const refuseExternal = (res: Response, refusal: ExternalRefusal, id: unknown = null): void => {
    if (refusal.status === 401)
      res.set('WWW-Authenticate', 'Bearer realm="jarqa-studio-mcp", error="invalid_token"');
    res.status(refusal.status).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: refusal.message, data: refusalData(refusal) },
      id: id ?? null,
    });
  };

  /**
   * K-436: dış uygulamanın isteği. Yalnız MCP ucunda; sonrası o kişinin kendi `user` anahtarıyla
   * gelmiş gibidir (yalnız kendi koşuları, ayar yok). Rapor sayfaları imzalı bağlantıyla açılır.
   */
  async function externalAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1].trim() ?? '';
    if (req.path !== '/mcp' || !isExternalKey(bearer) || tokenOk(bearer)) return next();
    const caller = await externalCaller(bearer, req.headers[PERSON_HEADER]);
    // Geçersiz anahtar HTTP düzeyinde biter.
    if (isRefusal(caller) && caller.status === 401) return refuseExternal(res, caller);
    if (isRefusal(caller)) res.locals.refusal = caller;
    else {
      res.locals.caller = caller.user;
      res.locals.role = 'user';
    }
    res.locals.external = true;
    next();
  }

  /**
   * Kimin adına çalışılacağı belli olmayan istek. Araç çağrısının yanıtı, nedeni söyleyen bir ARAÇ
   * SONUCUDUR: HTTP hatasında istemciler kişiye yalnız durum kodunu gösterir. `true`: yanıtlandı.
   */
  function answerRefused(refusal: ExternalRefusal, body: unknown, res: Response): boolean {
    const message = (body ?? {}) as Json;
    if (message.method === 'tools/call' && message.id !== undefined) {
      const data = refusalData(refusal);
      const address = typeof data.studioUrl === 'string' ? ` ${data.studioUrl}` : '';
      res.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: refusal.message + address }],
          structuredContent: { ...data, message: refusal.message },
        },
      });
      return true;
    }
    if (refusal.status !== 502 && !needsPerson(message.method)) return false;
    refuseExternal(res, refusal, message.id);
    return true;
  }

  type Target = { scope: LinkScope; id: string };

  /** /r/:koşu, /c/:konuşma, /j/:JIRA, /m/:kanıt, /w ve /f/:koşu, /d/:koşu adreslerini tanır. */
  function pageTarget(path: string): Target | null {
    const m = /^\/(r|c|j|m|w|f|d)\/([^/]+)$/.exec(path);
    if (!m) return null;
    let id: string;
    try {
      id = decodeURIComponent(m[2]);
    } catch {
      return null;
    }
    return { scope: m[1] as LinkScope, id: m[1] === 'j' ? normJira(id) : id };
  }

  function bearerAuth(req: Request, res: Response, next: NextFunction): void {
    if (res.locals.external === true) return next();
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const given = match ? match[1].trim() : '';
    const person = match && !tokenOk(given) ? personOf(given) : null;
    if (person !== null) {
      res.locals.caller = person.user;
      res.locals.role = person.role;
    }
    const headerOk = !!match && (person !== null || tokenOk(given));
    const target = req.method === 'GET' || req.method === 'HEAD' ? pageTarget(req.path) : null;
    if (target) {
      // K-454: canlı ekran salt okunur bağlantıyla açılmaz; tek kullanımlık kod ya da test hesabının
      // verisi o an ekranda olabilir ve bağlantı başkasının eline geçebilir.
      const signed =
        signedLink(target.scope, target.id, req.query) &&
        !(target.scope === 'f' && isReadOnlyLink(req.query));
      if (target.scope === 'm' || target.scope === 'f') {
        // Kanıt dosyası yalnız rapor sayfasının ürettiği imzalı adresle açılır; ana belirteç yetmez.
        // Hassas işaretli kanıt için adres üretilmediğinden bu uçtan da çıkamaz.
        if (signed) return next();
        res.status(401).set('Cache-Control', 'no-store').type('text/plain').send('Yetkisiz');
        return;
      }
      // Rapor sayfası: kapsamlı imzalı adres, Bearer başlığı ya da (eski bağlantılar için) ?token=.
      const q = req.query.token;
      // K-360: kayıtlı kullanıcının anahtarı rapor sayfası AÇMAZ (herkesin koşusunu açardı);
      // o, kendi koşusu için araçların verdiği imzalı bağlantıyı kullanır.
      const master =
        (headerOk && person?.role !== 'user') ||
        (typeof q === 'string' && q.length > 0 && tokenOk(q));
      if (master || signed) {
        res.locals.access = master ? 'master' : target.scope;
        res.locals.readOnly = !master && isReadOnlyLink(req.query);
        if (!master) res.locals.linkEnd = Number(req.query.e);
        return next();
      }
      const page = renderErrorPage(
        401,
        'Yetkisiz',
        'Bu raporun bağlantısı geçersiz ya da süresi dolmuş. Güncel bağlantıyı JARQA MCP üzerinden yeniden isteyin.',
        brand.current(),
      );
      res
        .status(401)
        .set(reportHeaders(page.nonce))
        .set('WWW-Authenticate', 'Bearer realm="jarqa-studio-mcp"')
        .send(page.html);
      return;
    }
    if (!headerOk) {
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer realm="jarqa-studio-mcp"')
        .json({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message: 'Unauthorized: geçerli Authorization: Bearer <token> gerekli',
          },
          id: null,
        });
      return;
    }
    next();
  }

  const app = express();
  app.disable('x-powered-by');
  if (cfg.trustProxy) app.set('trust proxy', 1);
  // "Kod gir" sayfası: yetki bağlantının kendisidir (bilet), ana belirteç istenmez. Gövde yalnız
  // burada form olarak ayrıştırılır; değer günlüğe ve yanıta yazılmaz.
  const codePage = (res: Response, status: number, html: string): void => {
    res.status(status).set(CODE_PAGE_HEADERS).send(html);
  };
  const GONE =
    'Bu bağlantı geçersiz, kullanılmış ya da süresi dolmuş. Koşu hâlâ kod bekliyorsa güncel bağlantıyı JARQA MCP üzerinden (koşu durumu) yeniden isteyin.';
  /**
   * İzleme sayfasından yanıt: koşunun imzalı izleme bağlantısı o koşunun açık sorularını
   * yanıtlamaya da yeter: bağlantıyı alan koşuyu izler ve yanıtlar. Soru o koşunun konuşmasına ait ve açık
   * olmalıdır; değer yanıtta ve günlükte yer almaz. Salt okunur bağlantı yalnız izletir (K-454).
   */
  app.post('/w/:runId/answer', express.json({ limit: '16kb' }), async (req, res) => {
    const runId = String(req.params.runId);
    const out = (status: number, message: string) =>
      res
        .status(status)
        .set('Cache-Control', 'no-store')
        .json({ ok: status === 200, message });
    if (!ID_RE.test(runId) || !signer.verify('w', runId, req.query.e, req.query.k))
      return void out(401, 'Bağlantı geçersiz ya da süresi dolmuş.');
    const body = (req.body ?? {}) as Json;
    const { questionId } = body;
    const parsed = givenFrom(body, true);
    if (typeof questionId !== 'string' || parsed === null)
      return void out(400, 'Yanıtı yazıp gönderin.');
    const run = await studioRaw('GET', `/api/test-runs/${enc(runId)}`);
    if (run.status !== 200) return void out(run.status === 404 ? 404 : 502, 'Koşu bulunamadı.');
    const asked = await openQuestionsOf((run.data.run ?? run.data).conversationId);
    // Sorunun bütün maddeleri: Studio hepsini aynı istekte ister.
    const mine = (Array.isArray(asked.openQuestions) ? (asked.openQuestions as Json[]) : []).filter(
      (q) => q.questionId === questionId,
    );
    if (mine.length === 0) return void out(409, 'Bu soru artık açık değil; yanıt iletilmedi.');
    // Sayfadan yanıtlanamayan tek bir madde, soruyu bütünüyle sohbete bırakır (kısmi yanıt yok).
    if (!mine.every((q) => answerableOnPage(q.kind)))
      return void out(
        403,
        'Bu soru bu sayfadan yanıtlanamaz; testi başlattığınız sohbetten yanıtlayın.',
      );
    const sent = await sendAnswers(questionId, mine, parsed.given);
    if (sent.ok) return void out(200, 'Yanıt iletildi.');
    // Eski sekme tek madde gönderir; yeni form için sayfanın yenilenmesi gerekir.
    out(
      sent.status,
      parsed.legacy && mine.length > 1 ? `${sent.message} Sayfayı yenileyin.` : sent.message,
    );
  });

  app.get('/kod/:token', (req, res) => {
    const ticket = tickets.get(String(req.params.token));
    if (!ticket) return codePage(res, 410, codeMessagePage('err', 'Bağlantı geçersiz', GONE));
    codePage(res, 200, codeFormPage(ticket));
  });
  app.post(
    '/kod/:token',
    express.urlencoded({ extended: false, limit: '4kb' }),
    async (req, res) => {
      const ticket = tickets.get(String(req.params.token));
      if (!ticket) return codePage(res, 410, codeMessagePage('err', 'Bağlantı geçersiz', GONE));
      const raw: unknown = (req.body as Json | undefined)?.kod;
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (value.length === 0 || value.length > CODE_MAX_LENGTH)
        return codePage(res, 400, codeFormPage(ticket, 'Kodu yazıp yeniden gönderin.'));
      const id = enc(ticket.questionId);
      const current = await studioRaw('GET', `/api/questions/${id}`);
      if (current.status === 0 || current.status >= 500) {
        tickets.failed(ticket);
        return codePage(
          res,
          502,
          codeFormPage(ticket, 'Test aracına ulaşılamadı; kod iletilmedi. Yeniden deneyin.'),
        );
      }
      if (current.status !== 200 || current.data.status !== 'open') {
        tickets.consume(ticket);
        return codePage(
          res,
          409,
          codeMessagePage(
            'err',
            'Soru artık açık değil',
            'Bu soru yanıtlanmış ya da kapatılmış; kod iletilmedi.',
          ),
        );
      }
      // Soran beklemiyorsa yanıt koşuyu yeniden başlatır ve tarayıcıdaki giriş formu çoktan
      // kapanmıştır: tek kullanımlık kod işe yaramaz, bu yüzden iletilmez.
      if (current.data.waiting !== true) {
        tickets.consume(ticket);
        return codePage(
          res,
          409,
          codeMessagePage(
            'err',
            'Test artık beklemiyor',
            'Bekleme süresi doldu; kod iletilmedi. Testi yeniden başlatın ve yeni bağlantıyı kullanın.',
          ),
        );
      }
      const sent = await studioRaw('POST', `/api/questions/${id}/answer`, {
        answers: [{ id: ticket.itemId, value }],
        clientRequestId: randomUUID(),
      });
      if (sent.status === 200) {
        tickets.consume(ticket);
        return codePage(
          res,
          200,
          codeMessagePage(
            'ok',
            'Kod iletildi',
            'Test kaldığı yerden sürüyor. Bu sayfayı kapatabilirsiniz.',
          ),
        );
      }
      if (sent.status === 409 || sent.status === 404) {
        tickets.consume(ticket);
        return codePage(
          res,
          409,
          codeMessagePage(
            'err',
            'Soru artık açık değil',
            'Bu soru yanıtlanmış ya da kapatılmış; kod iletilmedi.',
          ),
        );
      }
      tickets.failed(ticket);
      const again = tickets.get(ticket.token);
      if (!again) return codePage(res, 410, codeMessagePage('err', 'Bağlantı geçersiz', GONE));
      codePage(res, 502, codeFormPage(again, 'Kod iletilemedi. Yeniden deneyin.'));
    },
  );

  // K-358: "Claude hesabını bağla" sayfası (kart açılmayan istemci için). Yetki bağlantının
  // kendisidir (kişiye bağlı bilet). Jeton günlüğe ve yanıta yazılmaz.
  const ACCOUNT_GONE =
    'Bu bağlantı geçersiz, kullanılmış ya da süresi dolmuş. Güncel bağlantıyı sohbetten (Claude hesabını bağla) yeniden isteyin.';
  app.get('/hesap/:token', (req, res) => {
    if (!accountTickets.get(String(req.params.token)))
      return codePage(res, 410, codeMessagePage('err', 'Bağlantı geçersiz', ACCOUNT_GONE));
    codePage(res, 200, accountFormPage());
  });
  app.post(
    '/hesap/:token',
    express.urlencoded({ extended: false, limit: '8kb' }),
    async (req, res) => {
      const ticket = accountTickets.get(String(req.params.token));
      if (!ticket)
        return codePage(res, 410, codeMessagePage('err', 'Bağlantı geçersiz', ACCOUNT_GONE));
      const raw: unknown = (req.body as Json | undefined)?.jeton;
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (value.length === 0 || value.length > ACCOUNT_TOKEN_MAX)
        return codePage(res, 400, accountFormPage('Jetonu yapıştırıp yeniden gönderin.'));
      const saved = await saveAccount(ticket.user, value);
      if (!saved.ok) {
        accountTickets.failed(ticket);
        return codePage(
          res,
          400,
          accountTickets.get(ticket.token)
            ? accountFormPage(saved.message)
            : codeMessagePage('err', 'Jeton kaydedilmedi', saved.message),
        );
      }
      accountTickets.consume(ticket);
      codePage(
        res,
        200,
        codeMessagePage(
          'ok',
          'Claude hesabı bağlandı',
          `Durum: ${saved.view.statusText}. Bu sayfayı kapatıp sohbete dönebilir, testi yeniden isteyebilirsiniz.`,
        ),
      );
    },
  );

  // K-360: davet kodlu kayıt. Yetki davet kodudur; kod ve anahtar adrese ve günlüğe girmez.
  const registration = cfg.identitySecret && cfg.personalKeys ? cfg.registration : undefined;
  const regLimiter = registration?.limiter ?? new AttemptLimiter();
  const regPage = (res: Response, status: number, html: string, nonce?: string): void => {
    res
      .status(status)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'X-Robots-Tag': 'noindex, nofollow',
        'Content-Security-Policy': [
          "default-src 'none'",
          "style-src 'unsafe-inline'",
          nonce ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
          "base-uri 'none'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ].join('; '),
      })
      .send(html);
  };
  const REG_CLOSED = 'Kayıt şu an kapalı. Kurulum sahibine başvurun.';
  const REG_LIMIT = 'Çok fazla deneme yapıldı. Bir süre sonra yeniden deneyin.';
  const REG_REFUSED = 'E-posta ya da davet kodu geçersiz.';
  const REG_TAKEN =
    'Bu e-posta için zaten bir anahtar var; sayfa ikincisini vermez. Anahtarınızı kaybettiyseniz kurulum sahibinden yenisini isteyin.';
  const regClient = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? 'bilinmiyor';
  app.get('/kayit', (_req, res) => {
    if (!registration || registration.invite() === null)
      return regPage(res, 404, codeMessagePage('err', 'Kayıt kapalı', REG_CLOSED));
    regPage(res, 200, registrationFormPage());
  });
  app.post('/kayit', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const invite = registration?.invite() ?? null;
    if (!registration || invite === null)
      return regPage(res, 404, codeMessagePage('err', 'Kayıt kapalı', REG_CLOSED));
    const client = regClient(req);
    if (regLimiter.blocked(client))
      return regPage(res.set('Retry-After', '900'), 429, registrationFormPage(REG_LIMIT));
    const body = (req.body ?? {}) as Json;
    const email = normalEmail(body.eposta);
    const code = typeof body.kod === 'string' ? body.kod.trim().toUpperCase() : '';
    // Kod önce: kodu bilmeyen, bir e-postanın kayıtlı olup olmadığını öğrenemez.
    if (code.length === 0 || code.length > 200 || !inviteOk(invite, code)) {
      regLimiter.failed(client);
      return regPage(res, 403, registrationFormPage(REG_REFUSED, email ?? ''));
    }
    if (email === null) return regPage(res, 400, registrationFormPage(REG_REFUSED));
    let key: string | null;
    try {
      key = registerKey(registration.keysFile, email);
    } catch (err) {
      console.error('Kayıt: anahtar dosyası yazılamadı:', (err as Error).message);
      return regPage(res, 500, codeMessagePage('err', 'Kayıt yapılamadı', REG_CLOSED));
    }
    if (key === null) return regPage(res, 409, registrationFormPage(REG_TAKEN, email));
    console.error(
      `Kayıt: yeni kullanıcı anahtarı üretildi (${email.replace(/^(.).*(@.*)$/, '$1***$2')})`,
    );
    const nonce = randomUUID().replace(/-/g, '');
    regPage(
      res,
      201,
      registrationDonePage({ email, key, mcpUrl: `${PUBLIC_BASE}/mcp` }, nonce),
      nonce,
    );
  });

  // Sayfaların başlığındaki kurum logosu: bellek soğuksa Studio en çok çeyrek saniye beklenir.
  app.use((req, _res, next) => {
    if (req.method !== 'GET' || !/^\/[rcjw]\//.test(req.path)) return next();
    void brand.ready().then(() => next());
  });
  app.use(externalAuth);
  app.use(bearerAuth); // her istek için; gövde ayrıştırmadan önce
  app.use(express.json({ limit: '1mb' }));

  // MCP sunucusunun kendi sağlık ucu: Studio'nun /api/health yanıtını da geçirir.
  app.get('/health', async (_req, res) => {
    try {
      res.json({
        status: 'ok',
        name: 'jarqa-studio-mcp',
        studioBase: STUDIO_BASE,
        studio: await studio('GET', '/api/health'),
      });
    } catch (err) {
      res.status(502).json({
        status: 'degraded',
        name: 'jarqa-studio-mcp',
        studioBase: STUDIO_BASE,
        error: (err as Error).message,
      });
    }
  });

  const reportOpts = (res: Response): ReportOptions => ({
    studioBase: STUDIO_BASE,
    timeoutMs: STUDIO_TIMEOUT_MS,
    secrets: [TOKEN],
    links: pageLinks(res),
    access: (res.locals.access as Access | undefined) ?? 'r',
    // K-395: ortak kurulumda Studio kimliksiz okumayı reddeder (502 görünürdü); bu sayfalar da
    // izleme, kare ve kanıt gibi kişisiz hizmet başlığıyla okur.
    headers: serviceHeader(),
    brand: brand.current(),
  });
  const sendPage = (res: Response, page: ReportResult) =>
    res.status(page.status).set(reportHeaders(page.nonce)).send(page.html);

  /**
   * K-389: biten koşunun raporu, Studio'nun tek dosyalık raporudur (okur düzeni, K-386); burada
   * indirilmeden, Studio'nun kendi CSP'siyle sayfa olarak gösterilir. Videosu olan koşuda üste
   * tek bağlantı eklenir: eski sayfa (`?gorunum=kayit`), video oynatıcısı orada. `null`: bu
   * sayfa verilemiyor (koşu sürüyor, kayıt yok, Studio raporu üretemedi); eski sayfa gösterilir.
   */
  const readerPage = async (
    runId: string,
    links: LinkMaker,
    readOnly: boolean,
  ): Promise<
    { html: Buffer; csp: string } | { live: string; nonce: string } | 'running' | null
  > => {
    const get = (path: string, ms: number) =>
      fetch(`${STUDIO_BASE}/api/test-runs/${enc(runId)}${path}`, {
        headers: serviceHeader(),
        signal: AbortSignal.timeout(ms),
      });
    const file = () => get('/report.html', Math.max(STUDIO_TIMEOUT_MS, 120_000));
    const isPage = (up: globalThis.Response): boolean =>
      up.ok && /^text\/html\b/i.test(up.headers.get('content-type') ?? '');
    try {
      const summary = await get('/summary', STUDIO_TIMEOUT_MS);
      if (!summary.ok) {
        await summary.body?.cancel();
        return null;
      }
      // K-395: "Sürüyor" demek için canlı sayfanın baktığı şeye (koşunun durumu) bakılır: ikisi
      // ayrı düşerse sayfalar birbirine yollamaz, eski sayfa açılır.
      const s = (await summary.json()) as {
        final?: unknown;
        run?: { state?: unknown; conversationId?: unknown };
      };
      if (s.final !== true) {
        if (typeof s.run?.state !== 'string' || RUN_STATE_FINAL.has(s.run.state)) return null;
        // K-430: süren koşunun raporu o ana kadarki kayıtlardan kurulur ve kendini yeniler.
        const up = await file();
        if (!isPage(up)) {
          await up.body?.cancel();
          return 'running';
        }
        const live = renderLiveReport({
          html: await up.text(),
          reportUrl: links.run(runId),
          statusUrl: `${links.watch(runId)}&s=1`,
          watchUrl: links.watch(runId),
          readOnly,
          studioUrl: studioChatUrl(s.run.conversationId),
          mediaUrl: (id) => links.media(id),
          pollMs: cfg.liveReportPollMs,
        });
        return live === null ? 'running' : { live: live.html, nonce: live.nonce };
      }
      const [up, evidence] = await Promise.all([
        file(),
        get('/evidence', STUDIO_TIMEOUT_MS)
          .then(async (r) => (r.ok ? ((await r.json()) as { items?: unknown }) : {}))
          .catch((): { items?: unknown } => ({})),
      ]);
      if (!isPage(up)) {
        await up.body?.cancel();
        return null;
      }
      const items = Array.isArray(evidence.items)
        ? (evidence.items as Record<string, unknown>[])
        : [];
      const hasVideo = items.some(
        (e) =>
          (e.type === 'video' || String(e.mediaType ?? '').startsWith('video/')) &&
          e.missing !== true &&
          e.sensitive !== true &&
          VIDEO_TYPES.test(String(e.mediaType ?? '')),
      );
      let html = Buffer.from(await up.arrayBuffer());
      // K-415: rapor MCP sayfalarının zeminini alır (düzeni ve renkleri Studio'nunki kalır).
      {
        const text = html.toString('utf8');
        const at = text.indexOf('</head>');
        if (at >= 0)
          html = Buffer.from(
            `${text.slice(0, at)}${READER_BACKDROP_STYLE}${text.slice(at)}`,
            'utf8',
          );
      }
      if (hasVideo) {
        const text = html.toString('utf8');
        const at = text.indexOf('<body>');
        if (at >= 0) {
          const href = `${links.run(runId)}&gorunum=kayit`.replace(/&/g, '&amp;');
          html = Buffer.from(
            `${text.slice(0, at + 6)}\n<p style="margin:12px 16px"><a href="${href}">Video</a></p>${text.slice(at + 6)}`,
            'utf8',
          );
        }
      }
      return {
        html,
        csp: up.headers.get('content-security-policy') ?? "default-src 'none'; sandbox",
      };
    } catch {
      return null;
    }
  };

  // Koşu raporu. `?by=conversation` yalnız eski (ana belirteçli) bağlantılar içindir.
  // `?gorunum=kayit`: eski sayfa (video oynatıcısı, adım adım kayıt).
  app.get('/r/:runId', async (req, res) => {
    const opts = reportOpts(res);
    const legacy = req.query.by === 'conversation' && opts.access === 'master';
    if (!legacy && req.query.gorunum !== 'kayit' && ID_RE.test(String(req.params.runId))) {
      const reader = await readerPage(
        String(req.params.runId),
        pageLinks(res),
        res.locals.readOnly === true,
      );
      // K-430: koşu sürerken ara rapor açılır ve kendini yeniler; koşu bitince aynı adres kesin
      // raporu gösterir. Studio ara raporu veremezse canlı izleme sayfasına yönlenir (K-395).
      if (reader !== null && reader !== 'running' && 'live' in reader)
        return void res.status(200).set(watchHeaders(reader.nonce)).send(reader.live);
      if (reader === 'running')
        return void res
          .status(302)
          .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
          .redirect(pageLinks(res).watch(String(req.params.runId)));
      if (reader !== null)
        return void res
          .status(200)
          .set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': reader.csp,
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            'X-Robots-Tag': 'noindex, nofollow',
          })
          .end(reader.html);
    }
    sendPage(
      res,
      await buildReport(
        String(req.params.runId),
        opts,
        req.query.by === 'conversation' && opts.access === 'master',
      ),
    );
  });

  // Bir konuşmanın ya da bir Jira işinin koşuları. K-395: tek koşu varsa o koşunun yeni raporuna
  // gidilir, birden çoksa kısa bir liste; eski birleşik sayfa yalnız `?gorunum=kayit` ile.
  const runsPage = async (kind: 'c' | 'j', id: string, req: Request, res: Response) => {
    if (req.query.gorunum === 'kayit')
      return void sendPage(res, await buildCombined(kind, id, reportOpts(res)));
    const page = await buildRunIndex(kind, id, reportOpts(res), {
      since: req.query.b,
      now: Date.now(),
    });
    if (page.redirect !== undefined)
      return void res
        .status(302)
        .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
        .redirect(page.redirect);
    sendPage(res, page);
  };
  app.get('/c/:conversationId', (req, res) =>
    runsPage('c', String(req.params.conversationId), req, res),
  );
  app.get('/j/:jiraKey', (req, res) =>
    runsPage('j', normJira(String(req.params.jiraKey)), req, res),
  );

  // K-387: Studio'nun tek dosyalık raporu (görseller içinde, betiksiz) olduğu gibi iner.
  app.get('/d/:runId', async (req, res) => {
    const runId = String(req.params.runId);
    const plain = (status: number, text: string) =>
      res.status(status).set('Cache-Control', 'no-store').type('text/plain').send(text);
    if (!ID_RE.test(runId)) return void plain(404, 'Rapor bulunamadı');
    try {
      const up = await fetch(`${STUDIO_BASE}/api/test-runs/${enc(runId)}/report.html?download=1`, {
        headers: serviceHeader(),
        signal: AbortSignal.timeout(Math.max(STUDIO_TIMEOUT_MS, 120_000)),
      });
      const type = up.headers.get('content-type') ?? '';
      if (!up.ok || !/^text\/html\b/i.test(type)) {
        await up.body?.cancel();
        return void plain(
          up.status === 404 ? 404 : 502,
          up.status === 404 ? 'Rapor bulunamadı' : 'Rapor alınamadı',
        );
      }
      res
        .status(200)
        .set({
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Disposition': `attachment; filename="jarqa-rapor-${runId.slice(0, 36)}.html"`,
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            up.headers.get('content-security-policy') ?? "default-src 'none'; sandbox",
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Robots-Tag': 'noindex, nofollow',
        })
        .end(Buffer.from(await up.arrayBuffer()));
    } catch {
      plain(502, 'Rapor alınamadı');
    }
  });

  // Medya: ekran görüntüsü ve video. Studio bayt aralığı (Range) vermediği için video burada
  // bellekte tutulur ve aralık buradan sunulur (tarayıcıda ileri sarma ve bölüm atlama için gerekir).
  const MAX_MEDIA_BYTES = 512 * 1024 * 1024;
  const MAX_CACHE_BYTES = 256 * 1024 * 1024;
  const videoCache = new Map<string, { buf: Buffer; type: string }>();
  const cacheBytes = () => [...videoCache.values()].reduce((a, v) => a + v.buf.length, 0);

  // Canlı izleme: sayfa (w) ve son kare (f). Kare Studio'dan olduğu gibi geçirilir.
  app.get('/w/:runId', async (req, res) => {
    const runId = String(req.params.runId);
    const readOnly = res.locals.readOnly === true;
    const { status, data } = ID_RE.test(runId)
      ? await studioRaw('GET', `/api/test-runs/${enc(runId)}`)
      : { status: 404, data: {} as Json };
    if (req.query.s === '1') {
      res.set('Cache-Control', 'no-store');
      if (status !== 200) return void res.status(status === 404 ? 404 : 502).json({});
      const run: Json = data.run ?? data;
      const step = run.currentStep;
      const stepText = mask(
        typeof step === 'string'
          ? step
          : String(step?.title ?? step?.description ?? step?.action ?? ''),
      ).slice(0, 300);
      const final = RUN_STATE_FINAL.has(String(run.state));
      // K-466: koşu öteki platformunu bekliyorsa yeni adım gelmez; neyi beklediği söylenir.
      const waits = mask(String(data.queue?.message ?? '')).slice(0, 500);
      const cases: Json[] = Array.isArray(data.cases) ? data.cases : [];
      const tally = (result: string) => cases.filter((c) => c.result === result).length;
      const open = cases.filter((c) => !c.result && c.state !== 'finished');
      const current = cases.find((c) => c.id === run.currentCaseId) ?? open[open.length - 1];
      // Adımlar ve açık sorular okunamazsa sayfa yine çalışır: alanlar boş döner.
      const lastSteps = async (): Promise<Json[]> => {
        // Adımlar eskiden yeniye sayfalanır (`after` = adım sırası); son sayfaya dek yürünür.
        let page: Json[] = [];
        let after = -1;
        let count = 0;
        for (let i = 0; i < 10; i++) {
          const r = await studioRaw(
            'GET',
            `/api/test-runs/${enc(runId)}/steps?limit=500&after=${after}`,
          );
          const items: Json[] = r.status === 200 && Array.isArray(r.data.items) ? r.data.items : [];
          if (items.length === 0) break;
          page = items;
          count += items.length;
          after = Number(items[items.length - 1]!.index ?? after + items.length);
          if (r.data.hasMore !== true) break;
        }
        stepCount = count;
        return page;
      };
      let stepCount = 0;
      const [allSteps, asked, summary] = await Promise.all([
        lastSteps().catch(() => [] as Json[]),
        final ? Promise.resolve({} as Json) : openQuestionsOf(run.conversationId).catch(() => ({})),
        // K-453: biten koşunun sonucu raporun kararıdır; koşu kaydı ajanın beyanını taşır.
        final
          ? studio('GET', `/api/test-runs/${enc(runId)}/summary`).catch((): Json => ({}))
          : Promise.resolve({} as Json),
      ]);
      const { verdict, verdictLabel } = resultOf(summary);
      // Mobil koşuda adres çubuğu yerine cihaz satırı: son adımlarda mobil araç varsa.
      const mobile = allSteps.some((st) => /(^|:)mobile_/.test(String(st.tool ?? st.title ?? '')));
      const mobileApp = mobile
        ? allSteps
            .map((st) => /"packageName":"([\w.-]{1,80})"/.exec(String(st.title ?? ''))?.[1])
            .filter(Boolean)
            .pop()
        : undefined;
      // Adres çubuğu: ajanın gittiği son adres; yoksa ortamın adresi.
      const lastUrl = allSteps
        .map(
          (st) => /^browser_navigate:\s*(https?:\/\/\S{1,300})$/.exec(String(st.title ?? ''))?.[1],
        )
        .filter(Boolean)
        .pop();
      const agents: Json[] = Array.isArray(run.agents) ? run.agents : [];
      const agent = agents.find((a) => a?.id === run.currentAgentId);
      return void res.json({
        state: run.state ?? null,
        verdict,
        verdictLabel,
        final,
        counts: {
          total: cases.length,
          passed: tally('passed'),
          failed: tally('failed') + tally('error'),
          blocked: tally('blocked'),
          open: final ? 0 : open.length,
        },
        step: stepText,
        now: waits || describeStep(stepText),
        environment: mask(String(run.environment?.name ?? '')).slice(0, 80) || null,
        target: mobile
          ? `Mobil cihaz${mobileApp ? ` · ${mobileApp}` : ''}`
          : mask(String(lastUrl ?? run.environment?.baseUrl ?? run.environment?.name ?? '')).slice(
              0,
              200,
            ),
        agent:
          mask(String(agent?.name ?? agent?.title ?? run.currentAgentId ?? '')).slice(0, 80) ||
          null,
        startedAt: run.startedAt ?? run.createdAt ?? null,
        finishedAt: run.finishedAt ?? null,
        caseNow:
          !final && current
            ? {
                index: Number(current.index ?? cases.indexOf(current)) + 1,
                total: cases.length,
                title: mask(String(current.title ?? '')).slice(0, 200),
              }
            : null,
        cases: cases.slice(-40).map((c) => ({
          title: mask(String(c.title ?? '')).slice(0, 160),
          result: c.result ?? null,
        })),
        steps: {
          total: stepCount,
          items: allSteps
            .slice(-20)
            .reverse()
            .map((st) => ({
              at: st.finishedAt ?? st.startedAt ?? null,
              text: describeStep(mask(String(st.title ?? st.action ?? st.tool ?? ''))),
            })),
        },
        // Soru başına bir kayıt. Üst düzey alanlar ilk maddenindir (eski sekmeler bunu okur);
        // `items` sorunun bütün maddeleridir ve sayfa hepsini tek formda gösterir.
        questions: byQuestion(
          Array.isArray((asked as Json).openQuestions)
            ? ((asked as Json).openQuestions as Json[])
            : [],
        ).map((group) => {
          const q = group[0]!;
          return {
            questionId: q.questionId,
            itemId: q.itemId,
            kind: q.kind,
            secret: q.kind === 'secret',
            text: q.text,
            // Bir maddesi sayfadan yanıtlanamayan soru bütünüyle yanıtlanamaz (kısmi yanıt yok).
            answerable: !readOnly && group.every((item) => answerableOnPage(item.kind)),
            answerValues: q.answerValues ?? null,
            waiting: q.waiting,
            waitingUntil: q.waitingUntil,
            items: group.map((item) => ({
              itemId: item.itemId,
              kind: item.kind,
              secret: item.kind === 'secret',
              text: item.text,
              answerValues: item.answerValues ?? null,
              multiple: item.multiple === true,
            })),
          };
        }),
      });
    }
    if (status !== 200) {
      const page = renderErrorPage(
        status === 404 ? 404 : 502,
        status === 404 ? 'Koşu bulunamadı' : 'Studio’ya ulaşılamadı',
        'Canlı izleme açılamadı.',
        brand.current(),
      );
      return void sendPage(res, page);
    }
    const run: Json = data.run ?? data;
    const links = pageLinks(res);
    const { e, k } = req.query;
    const signed = typeof e === 'string' && typeof k === 'string';
    const self = signed
      ? `${BASE_PATH}/w/${enc(runId)}?e=${enc(e)}&k=${enc(k)}${readOnly ? '&o=1' : ''}`
      : links.watch(runId);
    const page = renderWatchPage({
      runId,
      title: mask(String(run.title ?? runId)),
      frameUrl: readOnly ? null : links.frame(runId),
      statusUrl: `${self}&s=1`,
      answerUrl: readOnly ? null : self.replace('?', '/answer?'),
      reportUrl: links.run(runId),
      studioUrl: studioChatUrl(run.conversationId),
      intervalMs: 1000,
      brand: brand.current(),
    });
    res.status(200).set(watchHeaders(page.nonce)).send(page.html);
  });
  app.get('/f/:runId', async (req, res) => {
    const runId = String(req.params.runId);
    const plain = (status: number, text: string) =>
      res.status(status).set('Cache-Control', 'no-store').type('text/plain').send(text);
    if (!ID_RE.test(runId)) return void plain(404, 'Kare yok');
    try {
      // `after`: sayfanın elindeki karenin sırası; aynıysa Studio gövdesiz 304 döner.
      const after = typeof req.query.after === 'string' && /^\d{1,12}$/.test(req.query.after);
      const query = after ? `?after=${String(req.query.after)}` : '';
      const up = await fetch(`${STUDIO_BASE}/api/test-runs/${enc(runId)}/frame${query}`, {
        headers: serviceHeader(),
        signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
      });
      if (up.status === 304) {
        await up.body?.cancel();
        return void res.status(304).set('Cache-Control', 'no-store').end();
      }
      const type = (up.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (!up.ok || !IMAGE_TYPES.test(type)) {
        await up.body?.cancel();
        return void plain(up.status === 404 ? 404 : 502, 'Kare yok');
      }
      const headers: Record<string, string> = {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow',
      };
      for (const name of ['x-frame-sequence', 'x-frame-captured-at']) {
        const value = up.headers.get(name);
        if (value) headers[name] = value;
      }
      res
        .status(200)
        .set(headers)
        .end(Buffer.from(await up.arrayBuffer()));
    } catch {
      plain(502, 'Kare alınamadı');
    }
  });

  app.get('/m/:evidenceId', async (req, res) => {
    const id = String(req.params.evidenceId);
    const plain = (status: number, text: string) =>
      res.status(status).set('Cache-Control', 'no-store').type('text/plain').send(text);
    if (!ID_RE.test(id)) return void plain(404, 'Kanıt bulunamadı');
    try {
      let hit = videoCache.get(id);
      if (!hit) {
        const up = await fetch(`${STUDIO_BASE}/api/evidence/${enc(id)}/content`, {
          headers: serviceHeader(),
          signal: AbortSignal.timeout(Math.max(STUDIO_TIMEOUT_MS, 120_000)),
        });
        const type = (up.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        const allowed = IMAGE_TYPES.test(type) || VIDEO_TYPES.test(type);
        if (!up.ok || !allowed || Number(up.headers.get('content-length') ?? 0) > MAX_MEDIA_BYTES) {
          await up.body?.cancel();
          return void plain(
            !up.ok ? (up.status === 404 ? 404 : 502) : !allowed ? 415 : 413,
            !up.ok ? 'Kanıt alınamadı' : !allowed ? 'Desteklenmeyen tür' : 'Dosya çok büyük',
          );
        }
        hit = { buf: Buffer.from(await up.arrayBuffer()), type };
        if (VIDEO_TYPES.test(type) && hit.buf.length <= MAX_CACHE_BYTES / 2) {
          videoCache.set(id, hit);
          for (const k of videoCache.keys()) {
            if (cacheBytes() <= MAX_CACHE_BYTES || k === id) break;
            videoCache.delete(k);
          }
        }
      }
      const size = hit.buf.length;
      res.set({
        'Content-Type': hit.type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600',
        'Content-Disposition': 'inline',
        'Content-Security-Policy': "default-src 'none'",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow',
      });
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (range && (range[1] || range[2])) {
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start > end || start >= size) {
          res.status(416).set('Content-Range', `bytes */${size}`).end();
          return;
        }
        res
          .status(206)
          .set('Content-Range', `bytes ${start}-${end}/${size}`)
          .end(hit.buf.subarray(start, end + 1));
        return;
      }
      res.status(200).end(hit.buf);
    } catch {
      plain(502, 'Kanıt alınamadı');
    }
  });

  app.post('/mcp', async (req, res) => {
    const refusal = res.locals.refusal as ExternalRefusal | undefined;
    if (refusal !== undefined && answerRefused(refusal, req.body, res)) return;
    const external = res.locals.external === true;
    const server = buildServer(external);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    const caller = typeof res.locals.caller === 'string' ? res.locals.caller : null;
    const handle = async () => {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    };
    try {
      // K-358: kişisel anahtarla gelen isteğin bütün Studio çağrıları o kişinin adına gider.
      if (caller !== null)
        await callers.run(
          { user: caller, role: res.locals.role === 'user' ? 'user' : 'admin', external },
          handle,
        );
      else await handle();
    } catch (err) {
      console.error('MCP isteği işlenemedi:', (err as Error).message);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed (durumsuz sunucu; yalnız POST /mcp)' },
        id: null,
      });
  };
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({
      jsonrpc: '2.0',
      error: {
        code: status === 500 ? -32603 : -32700,
        message: status === 500 ? 'Internal server error' : 'Geçersiz istek gövdesi',
      },
      id: null,
    });
  });

  if (BASE_PATH === '') return app;
  // K-371: her şey önekin altında; önek dışındaki yol hiçbir uca ulaşmaz.
  const outer = express();
  outer.disable('x-powered-by');
  if (cfg.trustProxy) outer.set('trust proxy', 1);
  // Önekin kendisi MCP ucudur (`<adres>/mcp`); `<önek>/mcp` de aynı uca gider.
  outer.use(BASE_PATH, (req, _res, next) => {
    if (req.path === '/') req.url = `/mcp${req.url.slice(req.path.length)}`;
    next();
  });
  outer.use(BASE_PATH, app);
  outer.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  return outer;
}
