/**
 * Rapor sayfaları: koşu raporu (GET /r/:runId) ve birleşik rapor (GET /c/:konuşma, GET /j/:JIRA-ANAHTARI).
 * Görsel ve video sayfaya gömülmez; imzalı medya ucundan (GET /m/:kanıt) gelir. Hassas işaretli
 * kanıt için bağlantı üretilmez. Sayfa başka alan adına başvurmaz (tek istisna: Geist yazı tipi).
 */
import { randomBytes } from 'node:crypto';
import { runDevicesText } from './device-text.js';
import { LOGO_DATA_URI } from './logo.js';
import {
  BACKDROP_CSS,
  BRAND_CSS,
  SHELL_TOKENS_CSS,
  SHORT_CSS,
  brandHeaderHtml,
  type OrgBrand,
} from './shell.js';
import { clip, escapeHtml, makeMasker } from './mask.js';
import type { LinkMaker } from './links.js';
import {
  preparationOf,
  preparationSentence,
  CUT_SAID,
  queueSentence,
  runQueueOf,
  type Preparation,
  type RunQueue,
} from './preparation.js';
import {
  CLASSIFICATION_LABEL,
  SEVERITY_LABEL,
  SEVERITY_RULE,
  deriveFindings,
  isSecurityRun,
  measuredFromAssertions,
  overallVerdict,
  type Finding,
  type Json,
} from './findings.js';

/** Sayfayı açanın yetkisi: ana belirteç ya da tek koşu / konuşma / iş kapsamlı bağlantı. */
export type Access = 'master' | 'j' | 'c' | 'r';

export interface ReportOptions {
  studioBase: string;
  timeoutMs: number;
  /** Çıktıda asla görünmemesi gereken değerler (ör. MCP belirteci). */
  secrets?: string[];
  /** Sayfa içi bağlantılar (göreli adres üretir). */
  links: LinkMaker;
  access: Access;
  /**
   * K-395: Studio'ya giden okuma isteklerine eklenecek başlıklar. Ortak kurulumda Studio
   * kimliksiz isteği kabul etmez; imzalı bağlantının arkasındaki sayfalar kişisiz hizmet
   * başlığıyla okur (K-371). Yerelde boştur.
   */
  headers?: Record<string, string>;
  /** Başlığın sağındaki kurum logosu (Studio'dan; yoksa sağ boş kalır). */
  brand?: OrgBrand | null;
}

export interface ReportResult {
  status: number;
  html: string;
  /** Satır içi betik için CSP nonce'u. */
  nonce: string;
  /** K-395: sayfa yerine gidilecek adres (tek koşusu olan konuşma ya da Jira işi). */
  redirect?: string;
}

const MAX_STEPS_SHOWN = 400;
const MAX_ASSERTIONS_SHOWN = 200;
const MAX_CHAPTERS = 300;
const MAX_COMBINED_RUNS = 20;
const MAX_LIST_PAGES = 5;
export const IMAGE_TYPES = /^image\/(png|jpeg|webp|gif)$/;
export const VIDEO_TYPES = /^video\/(mp4|webm|quicktime|ogg)$/;
export const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
export const JIRA_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

// ---------------------------------------------------------------------------
// Studio erişimi (yalnız GET)
// ---------------------------------------------------------------------------

class StudioHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function getJson(opts: ReportOptions, path: string): Promise<Json> {
  let res: Response;
  try {
    res = await fetch(`${opts.studioBase}${path}`, {
      headers: { accept: 'application/json', ...opts.headers },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    throw new StudioHttpError(
      502,
      e.name === 'TimeoutError'
        ? 'Studio zaman aşımına uğradı'
        : `Studio'ya ulaşılamadı (${e.cause?.code ?? e.name})`,
    );
  }
  const raw = await res.text();
  let data: unknown;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const d = data as Json | undefined;
    const detail = d?.error?.message ?? d?.message ?? '';
    throw new StudioHttpError(
      res.status,
      typeof detail === 'string' && detail ? detail : `Studio ${res.status} döndürdü`,
    );
  }
  if (!data || typeof data !== 'object')
    throw new StudioHttpError(502, 'Studio JSON olmayan yanıt döndürdü');
  return data as Json;
}

// ---------------------------------------------------------------------------
// Biçim yardımcıları
// ---------------------------------------------------------------------------

function fmtDuration(ms: unknown): { n: string; u: string } {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return { n: '—', u: '' };
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0
    ? { n: `${h}:${String(m).padStart(2, '0')}:${s}`, u: 'sa' }
    : { n: `${m}:${s}`, u: 'dk' };
}

function fmtBytes(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** Türkiye saati (UTC+3, yaz saati yok). */
function tsiParts(iso: unknown): { date: string; time: string; sec: string } | null {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const s = new Date(ms + 3 * 3600_000).toISOString();
  return {
    date: `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}`,
    time: s.slice(11, 16),
    sec: s.slice(11, 19),
  };
}

function fmtTsi(iso: unknown): string {
  const p = tsiParts(iso);
  return p ? `${p.date} ${p.time} TSİ` : '';
}
const fmtDate = fmtTsi;

function fmtOffset(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
}

// ---------------------------------------------------------------------------
// Alan eşlemeleri
// ---------------------------------------------------------------------------

type Tone = 'ok' | 'warn' | 'fail' | 'run';

const RESULT_LABEL: Record<string, { label: string; tone: Tone }> = {
  passed: { label: 'GEÇTİ', tone: 'ok' },
  failed: { label: 'BAŞARISIZ', tone: 'fail' },
  error: { label: 'HATA', tone: 'fail' },
  inconclusive: { label: 'SONUÇSUZ', tone: 'warn' },
  blocked: { label: 'ENGELLENDİ', tone: 'warn' },
  skipped: { label: 'ATLANDI', tone: 'warn' },
  cancelled: { label: 'İPTAL', tone: 'warn' },
  partial: { label: 'KOŞULLU', tone: 'warn' },
};

const STATE_LABEL: Record<string, string> = {
  queued: 'SIRADA',
  pending: 'SIRADA',
  running: 'SÜRÜYOR',
  paused: 'DURAKLATILDI',
  waiting: 'BEKLİYOR',
  completed: 'TAMAMLANDI',
  finished: 'TAMAMLANDI',
  failed: 'BAŞARISIZ',
  cancelled: 'İPTAL',
};

const KIND_BADGE: Record<string, { cls: string; label: string }> = {
  ui: { cls: 'ui', label: 'UI' },
  ui_api: { cls: 'ui', label: 'UI + API' },
  e2e: { cls: 'ui', label: 'UI' },
  web: { cls: 'ui', label: 'UI' },
  api: { cls: 'api', label: 'API' },
  security: { cls: 'sec', label: 'Güvenlik' },
  sec: { cls: 'sec', label: 'Güvenlik' },
  mobile: { cls: 'mob', label: 'Mobil' },
};

const SOURCE_LABEL: Record<string, string> = {
  agent: 'ajan beyanı',
  server: 'sunucu (deterministik)',
  deterministic: 'deterministik',
  assertion: 'sayılan doğrulama',
  assertions: 'sayılan doğrulama',
  judge: 'hakem',
  ai: 'yapay zekâ hakemi',
  mixed: 'karışık',
};

/**
 * K-390 (madde 12): Studio'nun "Kısmen geçti" adını verdiği koşu. Kural Studio'dadır
 * (`isPartialPass`, sözleşmeler); koşu kaydı `partialPass: true` ile gelir, burada yeniden kurulmaz.
 */
export const PARTIAL_PASS_LABEL = 'Kısmen geçti';
export const isPartialPassRun = (run: unknown): boolean =>
  typeof run === 'object' && run !== null && (run as Json).partialPass === true;

/** Raporun kararının rengi; burada olmayan karar (engelli, belirsiz, iptal, test yok) uyarıdır. */
const VERDICT_TONE: Record<string, Tone> = {
  passed: 'ok',
  failed: 'fail',
  technical_error: 'fail',
};

/** K-453: raporun kararı (`verdict`); koşu sürüyorsa ya da kayıt onu taşımıyorsa null. */
export const verdictOf = (run: Json): string | null =>
  typeof run.verdict === 'string' && run.verdict !== 'in_progress' ? run.verdict : null;

/** `error`: altyapı arızası (sunucu yeniden başladı, tarayıcı çöktü); o koşu da bitmiştir. */
export const RUN_STATE_FINAL = new Set([
  'completed',
  'cancelled',
  'failed',
  'error',
  'interrupted',
]);
const isOver = (run: Json): boolean => RUN_STATE_FINAL.has(String(run.state ?? ''));

/**
 * Koşunun sonucu, insana yazıldığı adla. Karar raporundur. `run.result` ajanın beyanı olabilir ve
 * burada hiç okunmaz: biten koşunun kararı okunamadıysa o söylenir.
 */
export function runResultInfo(run: Json): { label: string; tone: Tone } {
  const verdict = verdictOf(run);
  if (verdict !== null && typeof run.verdictLabel === 'string')
    return {
      label: run.verdictLabel.toLocaleUpperCase('tr'),
      tone: VERDICT_TONE[verdict] ?? 'warn',
    };
  return isOver(run) ? { label: 'KARAR OKUNAMADI', tone: 'warn' } : resultInfo(null, run.state);
}

export function resultInfo(result: unknown, state: unknown): { label: string; tone: Tone } {
  if (typeof result === 'string' && result)
    return RESULT_LABEL[result] ?? { label: result.toLocaleUpperCase('tr'), tone: 'warn' };
  const st = typeof state === 'string' ? state : '';
  return {
    label: STATE_LABEL[st] ?? (st ? st.toLocaleUpperCase('tr') : 'BİLİNMİYOR'),
    tone: 'run',
  };
}

/** Özet metinlerinden uygulama / cihaz bilgisini çıkarabildiği kadar çıkarır. */
function sniffAppDevice(texts: string[]): { app: string | null; device: string | null } {
  const all = texts.filter(Boolean).join('\n');
  let app: string | null = null;
  const pkg =
    /\b((?:com|org|net|io|app|tr)\.[a-z0-9_]+(?:\.[a-z0-9_]+)+)\b(?:\s*(?:v|sürüm)?\s*(\d+\.\d+(?:\.\d+)*))?/i.exec(
      all,
    );
  const named = /([\p{L}\d]+\s+(?:Android|iOS))\s+v?(\d+\.\d+(?:\.\d+)*)/u.exec(all);
  if (pkg) app = pkg[2] ? `${pkg[1]} ${pkg[2]}` : named ? `${pkg[1]} ${named[2]}` : pkg[1];
  else if (named) app = `${named[1]} ${named[2]}`;

  let device: string | null = null;
  const dev =
    /(?:\b|_)(Pixel[\s_]?\d+[a-z]?(?:\s(?:Pro|XL))?|iPhone\s?\d+\w*(?:\s(?:Pro|Max|Plus|mini))*|Galaxy\s?[A-Z]\w+|SM-[A-Z0-9]+)(?![A-Za-z0-9])/i.exec(
      all,
    ) ?? /\b(emulator-\d+)\b/.exec(all);
  const api = /(?:\b|_)API[\s_]?(\d{2})\b/i.exec(all);
  if (dev) device = dev[1].replace(/^pixel[\s_]?/i, 'Pixel ');
  else if (/em[üu]lat[öo]r/i.test(all)) device = 'emülatör';
  if (device && api) device += ` · API ${api[1]}`;
  return { app, device };
}

// ---------------------------------------------------------------------------
// Koşu verisi
// ---------------------------------------------------------------------------

export interface RunData {
  runId: string;
  detail: Json;
  run: Json;
  summary: Json;
  assertions: Json;
  steps: Json;
  evidence: Json;
  cases: Json[];
  aItems: Json[];
  sItems: Json[];
  eItems: Json[];
  /** Rapora girebilen ekran görüntüleri (kayıp / hassas / desteklenmeyen tür hariç), kayıt sırasıyla. */
  images: Json[];
  videos: Json[];
  hiddenSensitive: number;
  missing: number;
  findings: Finding[];
  final: boolean;
  partial: boolean;
}

const isVideo = (e: Json) => e.type === 'video' || String(e.mediaType ?? '').startsWith('video/');

export async function loadRun(opts: ReportOptions, runId: string): Promise<RunData> {
  const rid = encodeURIComponent(runId);
  // Koşu kaydı zorunlu (yoksa 404); diğer uçlar eksikse rapor yine de üretilir.
  const detail = await getJson(opts, `/api/test-runs/${rid}`);
  const soft = (p: string) => getJson(opts, p).catch((): Json => ({ unavailable: true }));
  const [summary, assertions, steps, evidence] = await Promise.all([
    soft(`/api/test-runs/${rid}/summary`),
    soft(`/api/test-runs/${rid}/assertions`),
    soft(`/api/test-runs/${rid}/steps`),
    soft(`/api/test-runs/${rid}/evidence`),
  ]);
  const run: Json = {
    ...(detail.run ?? summary.run ?? detail),
    // K-453: kararı özet taşır, koşu kaydı değil.
    ...(typeof summary.verdict === 'string'
      ? { verdict: summary.verdict, verdictLabel: summary.verdictLabel }
      : {}),
  };
  const detailCases: Json[] = Array.isArray(detail.cases) ? detail.cases : [];
  const summaryCaseById = new Map<string, Json>(
    (Array.isArray(summary.cases) ? (summary.cases as Json[]) : []).map((c) => [c.id, c]),
  );
  // Ayrıntı kaydı (gereksinim, beklenen, doğrulama) ile özet kaydı (neden, sınıflandırma) birleşir.
  const cases: Json[] = (detailCases.length > 0 ? detailCases : [...summaryCaseById.values()]).map(
    (c) => ({ ...c, ...(summaryCaseById.get(c.id) ?? {}) }),
  );
  const aItems: Json[] = Array.isArray(assertions.items) ? assertions.items : [];
  const sItems: Json[] = (Array.isArray(steps.items) ? (steps.items as Json[]) : [])
    .slice()
    .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
  const eItems: Json[] = Array.isArray(evidence.items) ? evidence.items : [];
  const media = eItems.filter((e) => e.type === 'screenshot' || isVideo(e));
  const usable = media.filter((e) => !e.missing && !e.sensitive && ID_RE.test(String(e.id ?? '')));
  return {
    runId: String(run.id ?? runId),
    detail,
    run,
    summary,
    assertions,
    steps,
    evidence,
    cases,
    aItems,
    sItems,
    eItems,
    images: usable.filter(
      (e) => e.type === 'screenshot' && IMAGE_TYPES.test(String(e.mediaType ?? '')),
    ),
    videos: usable.filter((e) => isVideo(e) && VIDEO_TYPES.test(String(e.mediaType ?? ''))),
    hiddenSensitive: eItems.filter((e) => e.sensitive).length,
    missing: eItems.filter((e) => e.missing).length,
    findings: deriveFindings(String(run.id ?? runId), cases, {
      assertions: aItems,
      securityRun: isSecurityRun(run),
    }),
    final: summary.unavailable === true ? isOver(run) : summary.final === true,
    partial:
      [summary, steps, evidence, assertions].some((x) => x.unavailable) ||
      steps.hasMore === true ||
      evidence.hasMore === true,
  };
}

/** Bir konuşmanın ya da Jira işinin koşuları, eskiden yeniye. `truncated`: liste sınırı aşıldı. */
export async function listRuns(
  opts: ReportOptions,
  kind: 'c' | 'j',
  id: string,
): Promise<{ runs: Json[]; truncated: boolean; queue: RunQueue | null }> {
  const out: Json[] = [];
  let cursor: string | null = null;
  let truncated = false;
  // K-415: konuşmanın koşusu boş yer bekliyorsa Studio aynı yanıtta sıradaki yerini bildirir.
  let queue: RunQueue | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const q = kind === 'c' ? `conversationId=${encodeURIComponent(id)}&limit=200` : `limit=200`;
    const data = await getJson(
      opts,
      `/api/test-runs?${q}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    const items: Json[] = Array.isArray(data.items) ? data.items : [];
    if (page === 0 && kind === 'c') queue = runQueueOf(data.queue);
    for (const r of items) {
      const hit =
        kind === 'c'
          ? r.conversationId === id
          : typeof r.jiraKey === 'string' && r.jiraKey.toUpperCase() === id;
      if (hit) out.push(r);
    }
    cursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
    if (!cursor || data.hasMore !== true) break;
    if (page === MAX_LIST_PAGES - 1) truncated = true;
  }
  out.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  return { runs: out, truncated, queue };
}

/** Bir senaryoya bağlanabilen ekran görüntüleri: doğrudan, doğrulamaları ya da adımları üzerinden. */
function caseImages(d: RunData, caseId: string): Json[] {
  const ids = new Set<string>();
  const stepById = new Map<string, Json>(d.sItems.map((s) => [String(s.id), s]));
  for (const e of d.eItems) if (e.caseId === caseId) ids.add(String(e.id));
  for (const s of d.sItems)
    if (s.caseId === caseId) for (const id of s.evidenceIds ?? []) ids.add(String(id));
  for (const a of d.aItems) {
    if (a.caseId !== caseId) continue;
    for (const id of a.evidenceIds ?? []) ids.add(String(id));
    const st = a.stepId ? stepById.get(String(a.stepId)) : undefined;
    for (const id of st?.evidenceIds ?? []) ids.add(String(id));
  }
  return d.images.filter((e) => ids.has(String(e.id)));
}

/** Videonun başladığı an. Kesin bilgi yoksa koşu başlangıcı alınır ve `approx` işaretlenir. */
export function videoStart(v: Json, run: Json): { ms: number; approx: boolean } | null {
  const meta: Json = v.metadata && typeof v.metadata === 'object' ? v.metadata : {};
  for (const k of ['startedAt', 'recordingStartedAt', 'startTime']) {
    const ms = typeof meta[k] === 'string' ? Date.parse(meta[k]) : NaN;
    if (Number.isFinite(ms)) return { ms, approx: false };
  }
  const durMs =
    typeof meta.durationMs === 'number'
      ? meta.durationMs
      : typeof meta.durationSec === 'number'
        ? meta.durationSec * 1000
        : null;
  const created = typeof v.createdAt === 'string' ? Date.parse(v.createdAt) : NaN;
  if (durMs !== null && Number.isFinite(created)) return { ms: created - durMs, approx: true };
  const started = typeof run.startedAt === 'string' ? Date.parse(run.startedAt) : NaN;
  return Number.isFinite(started) ? { ms: started, approx: true } : null;
}

export interface Chapter {
  sec: number;
  label: string;
  bad: boolean;
}

export function videoChapters(
  v: Json,
  run: Json,
  steps: Json[],
): { items: Chapter[]; approx: boolean } {
  const start = videoStart(v, run);
  if (!start) return { items: [], approx: false };
  const items: Chapter[] = [];
  for (const s of steps) {
    const at = typeof s.startedAt === 'string' ? Date.parse(s.startedAt) : NaN;
    if (!Number.isFinite(at)) continue;
    const sec = (at - start.ms) / 1000;
    if (sec < 0) continue;
    const tool = String(s.tool ?? '');
    const title = String(s.title ?? '') || tool || String(s.kind ?? 'adım');
    items.push({
      sec: Math.round(sec * 10) / 10,
      label: `${Number(s.index ?? 0) + 1}. ${title}`,
      bad: s.status === 'failed' || s.status === 'error',
    });
    if (items.length >= MAX_CHAPTERS) break;
  }
  return { items, approx: start.approx };
}

// ---------------------------------------------------------------------------
// Şablon
// ---------------------------------------------------------------------------

const CSS = `
  :root{
    --sunken:#eef0f3;--canvas:#f7f8fa;--panel:#ffffff;--hover:#f1f2f5;--raised:#f3f4f7;
    --line:#e6e8ec;--line-def:#dcdfe5;--line-strong:#c3c7cf;
    --fg:#14161a;--fg-body:#2c3038;--fg-sec:#4b505a;--fg-muted:#6b717c;
    --brand:#d92a3a;--brand-text:#c4202f;--brand-ink:#ffffff;--brand-soft:#fde8ea;
    --ai:#6d4fd6;--ai-soft:#f0ecfd;--ai-border:#d6ccf7;
    --run:#1f6fb5;--run-soft:#e6f1fb;--ok:#1a7f52;--ok-soft:#e3f5ec;
    --warn:#8f5b00;--warn-soft:#fdf1d8;--fail:#c5283a;--fail-soft:#fde8ea;
    --font:'Geist',ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;
    --mono:'Geist Mono',ui-monospace,'SF Mono',Menlo,monospace;color-scheme:light;
  }
  @media (prefers-color-scheme:dark){:root{
    --sunken:#0c0e12;--canvas:#0f1115;--panel:#15171c;--hover:#1a1d23;--raised:#1c1f25;
    --line:#22252b;--line-def:#2a2d34;--line-strong:#3a3e46;
    --fg:#eceef2;--fg-body:#c3c7cf;--fg-sec:#a3a7b0;--fg-muted:#8b909a;
    --brand:#f2404f;--brand-text:#f5606d;--brand-ink:#14060a;--brand-soft:#2a1519;
    --ai:#a78bfa;--ai-soft:#1d1933;--ai-border:#3a2f5c;
    --run:#6cb4ee;--run-soft:#132536;--ok:#4cc38a;--ok-soft:#12291f;
    --warn:#e8ad55;--warn-soft:#2e2412;--fail:#ff7482;--fail-soft:#33181d;
    color-scheme:dark;
  }}
  *{box-sizing:border-box}
  html{background:var(--canvas)}
  body{margin:0;min-height:100vh;min-height:100dvh;background:
      radial-gradient(1100px 520px at 80% -10%,var(--brand-soft) 0%,transparent 58%),
      radial-gradient(900px 500px at 5% 8%,var(--ai-soft) 0%,transparent 55%),var(--canvas);
    background-repeat:no-repeat;
    color:var(--fg-body);font-family:var(--font);font-size:15px;line-height:1.6;-webkit-font-smoothing:antialiased}
  .wrap{max-width:980px;margin:0 auto;padding-left:max(18px,env(safe-area-inset-left,0px));padding-right:max(18px,env(safe-area-inset-right,0px));padding-block:0 64px}
  .wrap>.marka{margin-bottom:22px}
  header.hero{border:1px solid var(--line-def);background:linear-gradient(180deg,var(--panel),var(--canvas));border-radius:18px;padding:24px 26px 20px}
  .hero h1{margin:0 0 10px;font-size:1.5rem;line-height:1.22;color:var(--fg);font-weight:600;letter-spacing:-.015em;overflow-wrap:anywhere}
  .hero h1 .sub{color:var(--fg-muted);font-weight:400}
  .metaline{display:flex;flex-wrap:wrap;align-items:center;gap:7px 18px;font-size:.82rem;color:var(--fg-muted)}
  .metaline b{color:var(--fg-sec);font-weight:500}.metaline .mono{font-family:var(--mono);font-size:.78rem}
  .tbadge{display:inline-flex;align-items:center;gap:6px;font:600 .68rem/1 var(--mono);letter-spacing:.06em;text-transform:uppercase;border-radius:7px;padding:5px 9px;white-space:nowrap}
  .tbadge .d{width:6px;height:6px;border-radius:50%}
  .tbadge.ui{color:var(--run);background:var(--run-soft)}.tbadge.ui .d{background:var(--run)}
  .tbadge.api{color:var(--ok);background:var(--ok-soft)}.tbadge.api .d{background:var(--ok)}
  .tbadge.sec{color:var(--fail);background:var(--fail-soft)}.tbadge.sec .d{background:var(--fail)}
  .tbadge.mob{color:var(--brand-text);background:var(--brand-soft)}.tbadge.mob .d{background:var(--brand)}
  .tbadge.gen{color:var(--fg-sec);background:var(--raised)}.tbadge.gen .d{background:var(--fg-muted)}
  .tbadge.sm{padding:3px 7px}
  .verdicts{display:flex;flex-wrap:wrap;gap:12px;margin-top:18px}
  .vcard{flex:1 1 220px;border:1px solid var(--line-def);border-radius:14px;padding:15px 18px;background:var(--panel);min-width:0}
  .vcard .lab{font:500 11px/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--fg-muted);margin-bottom:9px}
  .pill{display:inline-flex;align-items:center;gap:8px;font-weight:600;font-size:1.0rem;border-radius:999px;padding:7px 14px}
  .pill .dot{width:9px;height:9px;border-radius:50%}
  .pill.ok{background:var(--ok-soft);color:var(--ok)}.pill.ok .dot{background:var(--ok)}
  .pill.warn{background:var(--warn-soft);color:var(--warn)}.pill.warn .dot{background:var(--warn)}
  .pill.fail{background:var(--fail-soft);color:var(--fail)}.pill.fail .dot{background:var(--fail)}
  .pill.run{background:var(--run-soft);color:var(--run)}.pill.run .dot{background:var(--run)}
  .vcard p{margin:9px 0 0;font-size:.83rem;color:var(--fg-sec);overflow-wrap:anywhere}
  .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:14px 0 0}
  @media(max-width:620px){.stats{grid-template-columns:repeat(2,1fr)}}
  .stat{border:1px solid var(--line);border-radius:13px;padding:15px 16px;background:var(--raised)}
  .stat .n{font-size:1.5rem;font-weight:600;color:var(--fg);font-family:var(--mono);letter-spacing:-.02em}
  .stat .n .u{font-size:.9rem;color:var(--fg-muted);margin-left:3px}.stat .t{font-size:.76rem;color:var(--fg-muted);margin-top:3px}
  .review{margin-top:16px;border:1px solid var(--ai-border);border-radius:16px;background:linear-gradient(180deg,var(--ai-soft),var(--panel));padding:18px 20px}
  .review .head{display:flex;flex-wrap:wrap;align-items:center;gap:9px;margin-bottom:10px}
  .review .badge{display:inline-flex;align-items:center;gap:7px;font:600 .72rem/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--ai)}
  .review .badge .spark{width:14px;height:14px}.review .src{margin-left:auto;font:500 .68rem/1 var(--mono);color:var(--fg-muted)}
  .review p{margin:0 0 8px;color:var(--fg-body);overflow-wrap:anywhere}
  .review .obs{border-left:2px solid var(--warn);padding:2px 0 2px 12px;margin-top:10px;color:var(--fg-sec);font-size:.9rem;overflow-wrap:anywhere}.review .obs b{color:var(--warn)}
  .review .obs.ai{border-left-color:var(--ai)}.review .obs.ai b{color:var(--ai)}
  .m{font-family:var(--mono);font-size:.86em;color:var(--fg)}
  details{border:1px solid var(--line-def);border-radius:14px;background:var(--panel);margin-top:12px;overflow:hidden}
  summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:12px;padding:15px 18px;user-select:none}
  summary::-webkit-details-marker{display:none}
  summary .chev{width:16px;height:16px;color:var(--fg-muted);transition:transform .18s;flex:0 0 auto}
  details[open] summary .chev{transform:rotate(90deg)}
  summary .st{font-weight:600;color:var(--fg);font-size:.95rem}
  summary .ct{margin-left:auto;font:500 .72rem/1 var(--mono);color:var(--fg-muted);background:var(--raised);border:1px solid var(--line);border-radius:7px;padding:5px 9px}
  .body{padding:4px 18px 18px}
  .gal{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px}
  .shot{display:block;border:1px solid var(--line-def);border-radius:12px;overflow:hidden;background:var(--sunken);text-decoration:none;cursor:zoom-in}
  .shot img{width:100%;height:300px;object-fit:cover;object-position:top;display:block}
  .shot .cap{display:block;padding:8px 11px;font-size:.76rem;color:var(--fg-sec);font-family:var(--mono);overflow-wrap:anywhere}
  video{width:100%;max-height:520px;border:1px solid var(--line-def);border-radius:12px;background:#000;display:block}
  .novideo{border:1px dashed var(--line-strong);border-radius:11px;padding:16px;color:var(--fg-muted);font-size:.86rem;text-align:center}
  .case{display:flex;gap:13px;align-items:flex-start;border:1px solid var(--line);border-radius:11px;background:var(--raised);padding:13px 15px;margin-bottom:14px}
  .case>div{min-width:0;overflow-wrap:anywhere}
  .case .ck{flex:0 0 auto;width:25px;height:25px;border-radius:7px;background:var(--ok-soft);color:var(--ok);display:grid;place-items:center;font-weight:700;font-family:var(--mono)}
  .case .ck.warn{background:var(--warn-soft);color:var(--warn)}.case .ck.fail{background:var(--fail-soft);color:var(--fail)}.case .ck.run{background:var(--run-soft);color:var(--run)}
  .case .ct{font-weight:500;color:var(--fg);font-size:.9rem}.case .cs{font-size:.76rem;color:var(--fg-muted);margin-top:3px}
  .case .tp{margin-left:auto}
  .steps{list-style:none;margin:0;padding:0}
  .steps li{display:flex;gap:11px;align-items:center;padding:9px 0;border-bottom:1px solid var(--line);font-size:.84rem;color:var(--fg-sec)}
  .steps li:last-child{border-bottom:0}
  .steps li .num{font-family:var(--mono);font-size:.7rem;color:var(--fg-muted);flex:0 0 26px}
  .steps li .txt{flex:1;min-width:0;overflow-wrap:anywhere}
  .steps li .dur{flex:0 0 auto;font-family:var(--mono);font-size:.7rem;color:var(--fg-muted)}
  .steps li.bad .num,.steps li.bad .txt{color:var(--fail)}
  .steps code{font-family:var(--mono);font-size:.82em;color:var(--run);background:var(--run-soft);border-radius:5px;padding:2px 6px}
  .steps a.th{flex:0 0 auto;display:block;width:56px;height:56px;border:1px solid var(--line-def);border-radius:7px;overflow:hidden;background:var(--sunken);cursor:zoom-in}
  .steps a.th img{width:100%;height:100%;object-fit:cover;object-position:top;display:block;transition:transform .15s}
  .steps a.th:hover img{transform:scale(1.05)}
  .asr{list-style:none;margin:0;padding:0}
  .asr li{display:flex;gap:11px;align-items:flex-start;padding:10px 0;border-bottom:1px solid var(--line);font-size:.84rem;color:var(--fg-sec)}
  .asr li:last-child{border-bottom:0}
  .asr .sd{flex:0 0 auto;width:8px;height:8px;border-radius:50%;margin-top:.55em;background:var(--fg-muted)}
  .asr .sd.ok{background:var(--ok)}.asr .sd.fail{background:var(--fail)}.asr .sd.warn{background:var(--warn)}
  .asr .ad{flex:1;min-width:0;overflow-wrap:anywhere}.asr .ad b{color:var(--fg);font-weight:500}
  .asr .ax{font-family:var(--mono);font-size:.74rem;color:var(--fg-muted);margin-top:3px}
  .asr .ax.fail{color:var(--fail)}
  .emptynote{font-size:.84rem;color:var(--fg-muted)}
  .fine{font-size:.78rem;color:var(--fg-muted);margin:12px 2px 0}
  .chain{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:.84rem;color:var(--fg-sec)}
  .chain .node{border:1px solid var(--line-def);background:var(--raised);border-radius:8px;padding:6px 11px;color:var(--fg-body)}
  .chain .node b{color:var(--fg)}.chain .arr{color:var(--brand-text);font-family:var(--mono)}
  .kv{display:grid;grid-template-columns:auto 1fr;gap:7px 16px;font-size:.84rem}
  .kv dt{color:var(--fg-muted)}.kv dd{margin:0;color:var(--fg-body);font-family:var(--mono);font-size:.78rem;word-break:break-all}
  h2.sec{font-size:.8rem;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--fg-muted);margin:30px 0 10px;display:flex;align-items:center;gap:9px}
  h2.sec::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--brand)}
  .foot{margin-top:38px;padding-top:16px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:6px 16px;font-size:.76rem;color:var(--fg-muted);font-family:var(--mono)}
  .lb{position:fixed;inset:0;z-index:10;background:rgb(8 9 12 /.92);display:none;align-items:center;justify-content:center;padding:20px;cursor:zoom-out}
  .lb.on{display:flex}.lb img{max-width:100%;max-height:88%;border-radius:10px;border:1px solid #3a3e46}
  .errbox{max-width:560px;margin:12vh auto 0;border:1px solid var(--line-def);border-radius:18px;background:linear-gradient(180deg,var(--panel),var(--canvas));padding:30px 30px 26px;text-align:center}
  .errbox .code{font:600 3rem/1 var(--mono);color:var(--brand-text);letter-spacing:-.03em}
  .errbox h1{margin:14px 0 8px;font-size:1.2rem;color:var(--fg);font-weight:600}
  .errbox p{margin:0;color:var(--fg-sec);font-size:.9rem;overflow-wrap:anywhere}
  .runlist{max-width:760px;margin:28px auto 0}
  .runlist h1{margin:0 0 4px;font-size:1.25rem;color:var(--fg);font-weight:600;overflow-wrap:anywhere}
  .runlist .sub{margin:0 0 18px;color:var(--fg-sec);font-size:.9rem}
  .runlist ol{list-style:none;margin:0;padding:0;border:1px solid var(--line-def);border-radius:14px;overflow:hidden;background:var(--panel)}
  .runlist li{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:14px 16px;border-top:1px solid var(--line-def)}
  .runlist li:first-child{border-top:0}
  .runlist .rl-t{flex:1 1 260px;min-width:0;color:var(--fg);font-weight:500;overflow-wrap:anywhere}
  .runlist .rl-t small{display:block;margin-top:2px;color:var(--fg-sec);font-weight:400;font-size:.8rem}
  .runlist .rl-o{flex:0 0 auto;font-weight:600;white-space:nowrap}
  .find{border:1px solid var(--line-def);border-left:4px solid var(--fg-muted);border-radius:12px;background:var(--panel);padding:14px 16px;margin-top:10px}
  .find.crit{border-left-color:var(--fail)}.find.high{border-left-color:var(--brand)}.find.med{border-left-color:var(--warn)}.find.unverified{border-left-color:var(--run)}
  .find .fh{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
  .find h3{margin:9px 0 8px;font-size:.98rem;line-height:1.35;color:var(--fg);font-weight:600;overflow-wrap:anywhere}
  .find .fm{font-size:.76rem;color:var(--fg-muted);margin-top:8px;overflow-wrap:anywhere}
  .find .fm a,.rcard a,table.cov a,.fine a{color:var(--run)}
  .tag{display:inline-flex;align-items:center;font:600 .66rem/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;border-radius:6px;padding:5px 8px;white-space:nowrap}
  .tag.crit{background:var(--fail-soft);color:var(--fail)}.tag.high{background:var(--brand-soft);color:var(--brand-text)}
  .tag.med{background:var(--warn-soft);color:var(--warn)}.tag.unverified{background:var(--run-soft);color:var(--run)}
  .tag.ok{background:var(--ok-soft);color:var(--ok)}.tag.warn{background:var(--warn-soft);color:var(--warn)}
  .tag.fail{background:var(--fail-soft);color:var(--fail)}.tag.run{background:var(--run-soft);color:var(--run)}
  .tag.plain{background:var(--raised);color:var(--fg-sec)}
  .cmp{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  @media(max-width:620px){.cmp{grid-template-columns:1fr}}
  .cmp>div{border:1px solid var(--line);border-radius:9px;background:var(--raised);padding:9px 11px;font-size:.84rem;min-width:0;overflow-wrap:anywhere;color:var(--fg-body)}
  .cmp .k{font:500 .64rem/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--fg-muted);margin-bottom:6px}
  .thumbs{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
  .thumbs a{display:block;width:72px;height:72px;border:1px solid var(--line-def);border-radius:8px;overflow:hidden;background:var(--sunken);cursor:zoom-in}
  .thumbs a img{width:100%;height:100%;object-fit:cover;object-position:top;display:block}
  .tw{overflow-x:auto;border:1px solid var(--line-def);border-radius:12px;background:var(--panel)}
  table.cov{width:100%;border-collapse:collapse;font-size:.84rem;min-width:560px}
  table.cov th{text-align:left;font:500 .66rem/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--fg-muted);padding:11px 12px;border-bottom:1px solid var(--line-def);white-space:nowrap}
  table.cov td{padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top;color:var(--fg-body);overflow-wrap:anywhere}
  table.cov tr:last-child td{border-bottom:0}
  table.cov td.n{font-family:var(--mono);font-size:.74rem;color:var(--fg-muted);white-space:nowrap}
  table.cov td .sub{font-size:.76rem;color:var(--fg-muted);margin-top:3px}
  table.cov tr.grp td{background:var(--raised);font-weight:600;color:var(--fg)}
  .rcards{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px}
  .rcard{border:1px solid var(--line-def);border-radius:13px;background:var(--panel);padding:14px 15px;min-width:0}
  .rcard .rt{font-weight:600;color:var(--fg);font-size:.9rem;margin:9px 0 6px;overflow-wrap:anywhere}
  .rcard .rs{font-size:.78rem;color:var(--fg-muted);overflow-wrap:anywhere}
  .rcard .rn{font:500 .66rem/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--fg-muted)}
  .vid{margin-bottom:18px}
  .chap{list-style:none;margin:10px 0 0;padding:0;max-height:280px;overflow:auto;border:1px solid var(--line);border-radius:10px}
  .chap li{border-bottom:1px solid var(--line)}.chap li:last-child{border-bottom:0}
  .chap button{display:flex;gap:10px;width:100%;text-align:left;background:none;border:0;padding:8px 11px;font:inherit;font-size:.82rem;color:var(--fg-sec);cursor:pointer}
  .chap button:hover,.chap button.on{background:var(--hover);color:var(--fg)}
  .chap button .tm{font-family:var(--mono);font-size:.74rem;color:var(--run);flex:0 0 auto}
  .chap button.bad .tm{color:var(--fail)}
  ul.lim{margin:0;padding-left:18px;font-size:.84rem;color:var(--fg-sec)}ul.lim li{margin:5px 0;overflow-wrap:anywhere}
  .lb .nav{position:absolute;top:50%;transform:translateY(-50%);width:44px;height:44px;border-radius:50%;border:1px solid #3a3e46;background:#15171c;color:#eceef2;font-size:20px;cursor:pointer}
  .lb .nav.p{left:max(12px,env(safe-area-inset-left,0px))}.lb .nav.n{right:max(12px,env(safe-area-inset-right,0px))}
  .lb .lc{position:absolute;left:0;right:0;bottom:max(12px,env(safe-area-inset-bottom,0px));text-align:center;font:500 .76rem/1.4 var(--mono);color:#c3c7cf;padding:0 60px;overflow-wrap:anywhere}
`;

const CHEV =
  '<svg class="chev" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SPARK =
  '<svg class="spark" viewBox="0 0 24 24"><path d="M12 2l1.8 5.6L19.5 9l-5.7 1.4L12 16l-1.8-5.6L4.5 9l5.7-1.4z" fill="#a78bfa"/></svg>';

// Görsele tıklayınca tam boyut katmanı (ok tuşları / düğmelerle gezinme); video bölüm listesi.
const SCRIPT = `(function(){var lb=document.getElementById('lb'),li=lb.querySelector('img'),lc=lb.querySelector('.lc'),cur=-1;
function all(){var s={},o=[];Array.prototype.forEach.call(document.querySelectorAll('a[data-full]'),function(x){var u=x.getAttribute('data-full');if(!s[u]){s[u]=1;o.push(x);}});return o;}
function idx(u){var a=all();for(var i=0;i<a.length;i++)if(a[i].getAttribute('data-full')===u)return i;return 0;}
function show(i){var a=all();if(!a.length)return;cur=(i+a.length)%a.length;li.src=a[cur].getAttribute('data-full');
lc.textContent=(a[cur].getAttribute('data-cap')||'')+'  ·  '+(cur+1)+' / '+a.length;lb.classList.add('on');}
function hide(){lb.classList.remove('on');li.removeAttribute('src');}
document.addEventListener('click',function(e){var x=e.target;if(!x.closest)return;
var nv=x.closest('.lb .nav');if(nv){e.preventDefault();show(cur+(nv.classList.contains('n')?1:-1));return;}
var a=x.closest('a[data-full]');if(a){e.preventDefault();show(idx(a.getAttribute('data-full')));return;}
var b=x.closest('.chap button');if(b){var v=document.getElementById(b.parentNode.parentNode.getAttribute('data-video'));
if(v){v.currentTime=parseFloat(b.getAttribute('data-t'));var p=v.play();if(p&&p.catch)p.catch(function(){});
Array.prototype.forEach.call(b.parentNode.parentNode.querySelectorAll('button'),function(o){o.classList.toggle('on',o===b);});}return;}
if(lb.classList.contains('on'))hide();});
document.addEventListener('keydown',function(e){if(!lb.classList.contains('on'))return;
if(e.key==='Escape')hide();else if(e.key==='ArrowRight')show(cur+1);else if(e.key==='ArrowLeft')show(cur-1);});
Array.prototype.forEach.call(document.querySelectorAll('video[id]'),function(v){v.addEventListener('loadedmetadata',function(){
var l=document.querySelector('.chap[data-video="'+v.id+'"]');if(!l||!isFinite(v.duration))return;
Array.prototype.forEach.call(l.querySelectorAll('button'),function(b){if(parseFloat(b.getAttribute('data-t'))>v.duration)b.parentNode.hidden=true;});});});
})();`;

/** Sayfanın görünümü: `record` eski kayıt sayfasıdır (gövdesi değişmedi), ötekiler yeni düzen. */
interface PageOptions {
  brand?: OrgBrand | null | undefined;
  /** Eski kayıt sayfası: kendi biçemi, tam boyut katmanı ve betiği. */
  record?: boolean;
  /** `<head>` içine eklenecek satır (bekleme sayfasının yenilemesi). */
  head?: string;
}

/**
 * Ortak kabuk: bütün sayfalar aynı ince başlıkla açılır (`shell.ts`). Yeni düzendeki kısa
 * sayfalar dışarıdan hiçbir şey istemez; eski kayıt sayfası kendi yazı tipini istemeyi sürdürür.
 */
function page(title: string, body: string, nonce: string, options: PageOptions = {}): string {
  const record = options.record === true;
  const head = `<!doctype html>
<html lang="tr">
<head>${options.head ?? ''}
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<link rel="icon" href="${LOGO_DATA_URI}">`;
  const header = brandHeaderHtml(options.brand);
  if (!record)
    return `${head}
<style>${SHELL_TOKENS_CSS}${BACKDROP_CSS}${BRAND_CSS}${SHORT_CSS}</style>
</head>
<body>
<main>
${header}
${body}
</main>
</body>
</html>
`;
  return `${head}
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&amp;family=Geist+Mono:wght@400;500&amp;display=swap" rel="stylesheet">
<style>${SHELL_TOKENS_CSS}${CSS}${BRAND_CSS}</style>
</head>
<body>
<div class="wrap">
${header}
${body}
</div>
<div class="lb" id="lb"><button class="nav p" type="button" aria-label="önceki">‹</button><img alt="tam boyut"><button class="nav n" type="button" aria-label="sonraki">›</button><div class="lc"></div></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
}

/** Hata / bilgi sayfası (401, 404, 502 …). `message` düz metindir; burada kaçışlanır. */
export function renderErrorPage(
  status: number,
  heading: string,
  message: string,
  /** Başlığın sağındaki kurum logosu; verilmezse sağ boş kalır. */
  brand: OrgBrand | null = null,
): ReportResult {
  const nonce = randomBytes(16).toString('base64');
  const body = `  <div class="errbox kart" data-page="error">
    <div class="code">${status}</div>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
  <div class="foot orta"><span>JARQA Studio · Otomatik QA</span><span>·</span><span>Test raporu</span></div>`;
  return { status, html: page(`JARQA · ${status}`, body, nonce, { brand }), nonce };
}

/** Yanıt başlıkları: önbellek yok, referrer yok (imza sorgu dizgisinde), sıkı CSP. */
export function reportHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': [
      "default-src 'none'",
      "img-src 'self' data:",
      "media-src 'self'",
      "style-src 'unsafe-inline' https://fonts.googleapis.com",
      'font-src https://fonts.gstatic.com',
      `script-src 'nonce-${nonce}'`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}

// ---------------------------------------------------------------------------
// Ortak parçalar
// ---------------------------------------------------------------------------

interface Ctx {
  /** Düz metin → maskeli + kaçışlı HTML. */
  t: (v: unknown) => string;
  /** Çok satırlı metin: `kod` vurgusu + satır sonları. */
  rich: (v: unknown) => string;
  links: LinkMaker;
}

function makeCtx(opts: ReportOptions): Ctx {
  const mask = makeMasker(opts.secrets ?? []);
  const t = (v: unknown): string =>
    escapeHtml(mask(v === null || v === undefined ? '' : String(v)));
  const rich = (v: unknown): string =>
    t(v)
      .replace(/`([^`\n]+)`/g, '<span class="m">$1</span>')
      .replace(/\n/g, '<br>');
  return { t, rich, links: opts.links };
}

const shotCaption = (e: Json): string =>
  String(e.title ?? 'ekran görüntüsü')
    .replace(/^Ajan ekran görüntüsü:\s*/, '')
    .replace(/^.*\//, '');

function thumbLink(e: Json, ctx: Ctx, cls = ''): string {
  const url = escapeHtml(ctx.links.media(String(e.id)));
  const cap = ctx.t(clip(shotCaption(e), 90));
  return `<a${cls ? ` class="${cls}"` : ''} href="${url}" data-full="${url}" data-cap="${cap}"><img loading="lazy" decoding="async" src="${url}" alt="${cap}"></a>`;
}

function resultTag(result: unknown, state: unknown, ctx: Ctx): string {
  const info = resultInfo(result, state);
  return `<span class="tag ${info.tone}">${ctx.t(info.label)}</span>`;
}

/** Koşunun kendi sonucu (test satırı değil): "Kısmen geçti" adını da bilir. */
function runTag(run: Json, ctx: Ctx): string {
  const info = runResultInfo(run);
  return `<span class="tag ${info.tone}">${ctx.t(info.label)}</span>`;
}

function findingCards(
  findings: Finding[],
  ctx: Ctx,
  extra: (f: Finding) => { ref: string; thumbs: string },
): string {
  const { t, rich } = ctx;
  return findings
    .map((f) => {
      const x = extra(f);
      const metaBits = [
        f.classification
          ? `sınıflandırma: ${t(CLASSIFICATION_LABEL[f.classification] ?? f.classification)}`
          : '',
        f.reproducibility ? `yinelenebilirlik: ${t(f.reproducibility)}` : '',
        f.requirement ? `gereksinim: ${t(clip(f.requirement, 200))}` : '',
        x.ref,
      ].filter(Boolean);
      return `    <article class="find ${f.severity}">
      <div class="fh"><span class="tag ${f.severity}">${SEVERITY_LABEL[f.severity]}</span>${
        f.security ? '<span class="tag plain">Güvenlik</span>' : ''
      }${resultTag(f.result, null, ctx)}</div>
      <h3>${t(clip(f.title, 260))}</h3>
      <div class="cmp">
        <div><div class="k">Beklenen</div>${f.expected ? rich(clip(f.expected, 700)) : '<span class="emptynote">kayıtta yok</span>'}</div>
        <div><div class="k">Ölçülen / neden</div>${f.measured ? rich(clip(f.measured, 900)) : '<span class="emptynote">doğrulanamadı: kayıtta açıklama yok</span>'}</div>
      </div>
      ${x.thumbs ? `<div class="thumbs">${x.thumbs}</div>` : ''}
      ${metaBits.length > 0 ? `<div class="fm">${metaBits.join(' · ')}</div>` : ''}
    </article>`;
    })
    .join('\n');
}

function coverageRows(d: RunData, ctx: Ctx): string {
  const { t } = ctx;
  return d.cases
    .map((c) => {
      const reason =
        c.resultReason ??
        c.reason ??
        (c.result && c.result !== 'passed' ? measuredFromAssertions(String(c.id), d.aItems) : null);
      const n = caseImages(d, String(c.id)).length;
      const kind = String(c.kind ?? '').toLowerCase();
      return `        <tr><td class="n">${Number(c.index ?? 0) + 1}</td><td>${t(clip(String(c.title ?? ''), 220))}${
        c.requirement ? `<div class="sub">${t(clip(String(c.requirement), 220))}</div>` : ''
      }</td><td class="n">${t(KIND_BADGE[kind]?.label ?? kind)}</td><td>${resultTag(c.result, c.state, ctx)}</td><td>${
        reason ? t(clip(String(reason), 420)) : '<span class="emptynote">—</span>'
      }<div class="sub">${[
        typeof c.counts?.assertions === 'number' ? `${c.counts.assertions} doğrulama` : '',
        n > 0 ? `${n} ekran görüntüsü` : '',
      ]
        .filter(Boolean)
        .join(' · ')}</div></td></tr>`;
    })
    .join('\n');
}

const COV_HEAD =
  '<thead><tr><th>#</th><th>Kriter</th><th>Tür</th><th>Durum</th><th>Kanıt / neden</th></tr></thead>';

/** Koşulamayan senaryolar: engellenen, atlanan, iptal edilen ya da sonucu hiç oluşmayanlar. */
function notRunCases(d: RunData): Json[] {
  return d.cases.filter((c) => {
    const r = String(c.result ?? '');
    return r === 'blocked' || r === 'skipped' || r === 'cancelled' || (!r && d.final);
  });
}

function notRunTable(rows: Array<{ c: Json; runLabel: string }>, ctx: Ctx): string {
  const { t } = ctx;
  return `<div class="tw"><table class="cov"><thead><tr><th>Senaryo</th><th>Durum</th><th>Neden koşulamadı</th></tr></thead><tbody>
${rows
  .map(
    ({ c, runLabel }) =>
      `        <tr><td>${t(clip(String(c.title ?? ''), 220))}${runLabel ? `<div class="sub">${runLabel}</div>` : ''}</td><td>${
        c.result ? resultTag(c.result, c.state, ctx) : '<span class="tag plain">KOŞULMADI</span>'
      }</td><td>${
        (c.resultReason ?? c.reason)
          ? t(clip(String(c.resultReason ?? c.reason), 500))
          : '<span class="emptynote">kayıtta neden yok</span>'
      }</td></tr>`,
  )
  .join('\n')}
      </tbody></table></div>`;
}

function limitations(runs: RunData[], extra: string[]): string[] {
  const out: string[] = [];
  const n = runs.length;
  const many = n > 1;
  const agentRuns = runs.filter((d) => d.run.verdictSource === 'agent').length;
  if (agentRuns > 0)
    out.push(
      many
        ? `${agentRuns} / ${n} koşunun hükmü ajan beyanıdır; sunucunun saydığı (deterministik) doğrulamaya dayanmaz.`
        : 'Koşu hükmü ajan beyanıdır; sunucunun saydığı (deterministik) doğrulamaya dayanmaz.',
    );
  const noAsr = runs.filter((d) => d.aItems.length === 0).length;
  if (noAsr > 0)
    out.push(
      many
        ? `${noAsr} / ${n} koşuda sayılan doğrulama (assertion) kaydı yok.`
        : 'Bu koşuda sayılan doğrulama (assertion) kaydı yok.',
    );
  const running = runs.filter((d) => !d.final).length;
  if (running > 0)
    out.push(
      many
        ? `${running} koşu henüz bitmedi; sayılar değişebilir.`
        : 'Koşu henüz bitmedi; sayılar değişebilir.',
    );
  const sens = runs.reduce((a, d) => a + d.hiddenSensitive, 0);
  if (sens > 0) out.push(`${sens} kanıt hassas işaretli olduğu için rapora alınmadı.`);
  const miss = runs.reduce((a, d) => a + d.missing, 0);
  if (miss > 0) out.push(`${miss} kanıt dosyası Studio kaydında kayıp.`);
  if (runs.some((d) => d.partial))
    out.push('Bazı listeler Studio’dan eksik geldi; rapor kısmi olabilir.');
  if (runs.some((d) => d.findings.length > 0)) out.push(SEVERITY_RULE);
  out.push(
    'Parola, belirteç ve çerez değerleri raporda maskelenir; test verisindeki kişi bilgisi maskelenmez.',
  );
  return [...out, ...extra];
}

// ---------------------------------------------------------------------------
// Koşu raporu
// ---------------------------------------------------------------------------

async function guarded(
  id: string,
  brand: OrgBrand | null,
  fn: () => Promise<ReportResult>,
): Promise<ReportResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof StudioHttpError) {
      if (err.status === 404)
        return renderErrorPage(
          404,
          'Koşu bulunamadı',
          `“${id}” kimliğiyle bir koşu kaydı yok. Kimliği denetleyin ya da koşunun oluşmasını bekleyin.`,
          brand,
        );
      return renderErrorPage(502, 'Studio yanıt vermedi', err.message, brand);
    }
    console.error('Rapor üretilemedi:', (err as Error).message);
    return renderErrorPage(500, 'Rapor üretilemedi', 'Beklenmeyen bir hata oluştu.', brand);
  }
}

/**
 * Koşu raporunu üretir. `id` koşu kimliğidir; `byConversation` doğruysa konuşma kimliği
 * sayılır ve o konuşmanın en yeni koşusu raporlanır (eski bağlantılar için).
 */
/**
 * K-359: koşunun başladığı bilgi ayarı, tek satır: seçili bankalar (boş = izinli hepsi), kip ve
 * ayarın konuşmaya mı özgü yoksa genel mi olduğu. Kayıtta yoksa boş.
 */
export function knowledgeLine(
  knowledge: Json | null | undefined,
  t: (v: unknown) => string = (v) => escapeHtml(String(v ?? '')),
): string {
  const s = knowledge?.settings as Json | undefined;
  if (!s) return '';
  const banks: unknown[] = Array.isArray(s.banks) ? s.banks : [];
  const what =
    s.enabled === false
      ? 'kapalı'
      : `${banks.length > 0 ? banks.map(String).join(', ') : 'izinli bütün bankalar'} · ${String(s.privacyMode ?? '')}`;
  return `<span><b>Bilgi:</b> <span class="mono">${t(what)}</span> (${knowledge?.inherited === true ? 'genel ayar' : 'konuşmaya özel'})</span>`;
}

export async function buildReport(
  id: string,
  opts: ReportOptions,
  byConversation = false,
): Promise<ReportResult> {
  const brand = opts.brand ?? null;
  if (!ID_RE.test(id))
    return renderErrorPage(404, 'Koşu bulunamadı', 'Geçersiz koşu kimliği.', brand);
  return guarded(id, brand, async () => {
    let runId = id;
    if (byConversation) {
      const { runs } = await listRuns(opts, 'c', id);
      if (runs.length === 0)
        return renderErrorPage(
          404,
          'Koşu henüz oluşmadı',
          'Bu konuşma için kayıtlı bir koşu yok. Koşu başladıktan sonra sayfayı yenileyin.',
          brand,
        );
      runId = String(runs[runs.length - 1].id);
    }
    return renderRun(await loadRun(opts, runId), opts);
  });
}

function renderRun(d: RunData, opts: ReportOptions): ReportResult {
  const ctx = makeCtx(opts);
  const { t, rich } = ctx;
  const { detail, run, summary, assertions, cases, aItems, sItems, eItems, runId } = d;

  // --- türetilmiş alanlar ------------------------------------------------
  const title = String(run.title ?? run.task ?? 'Koşu');
  const envName = summary.environmentName ?? run.environment?.name ?? null;
  const counts: Json = summary.counts ?? run.counts ?? {};
  const total = Number(counts.total ?? cases.length ?? 0);
  const passed = Number(counts.passed ?? 0);
  const failedCount = Number(counts.failed ?? 0) + Number(counts.error ?? 0);
  const stepsTotal = Number(summary.steps?.total ?? sItems.length);
  const stepsFailed = Number(
    summary.steps?.failed ??
      sItems.filter((s) => s.status === 'failed' || s.status === 'error').length,
  );
  const dur = fmtDuration(summary.durationMs ?? run.durationMs);
  const evidenceTotal = Number(summary.evidence?.total ?? eItems.length);
  const screenshotTotal = Number(
    summary.evidence?.byType?.screenshot ?? eItems.filter((e) => e.type === 'screenshot').length,
  );
  const assertionTotal = Number(summary.assertions?.total ?? aItems.length);
  const agents: Json[] = Array.isArray(summary.agents)
    ? summary.agents
    : Array.isArray(run.agents)
      ? run.agents
      : [];
  const skills: Json[] = Array.isArray(summary.skills)
    ? summary.skills
    : Array.isArray(run.skills)
      ? run.skills
      : [];
  const toolFamilies = [
    ...new Set(
      sItems
        .map((s) => String(s.tool ?? ''))
        .filter((x) => x.includes(':'))
        .map((x) => x.split(':')[0]),
    ),
  ];
  const isFinal = d.final;

  const caseSources = [...new Set(cases.map((c) => c.verdictSource).filter(Boolean))] as string[];
  const verdictSource: string | null =
    run.verdictSource ??
    (caseSources.length === 0 ? null : caseSources.length === 1 ? caseSources[0] : 'mixed');
  const srcLabel = (s: unknown) =>
    typeof s === 'string' && s ? (SOURCE_LABEL[s] ?? s) : 'belirtilmemiş';

  const agentNotes: string =
    typeof run.agentVerdict?.notes === 'string' ? run.agentVerdict.notes : '';
  const { app, device: sniffedDevice } = sniffAppDevice([
    String(run.summary ?? ''),
    agentNotes,
    ...cases.flatMap((c) => [String(c.reason ?? c.resultReason ?? ''), String(c.expected ?? '')]),
    String(run.task ?? ''),
    // Özetlerde yoksa cihaz adı çoğu kez adım başlıklarında (araç argümanı) geçer.
    ...sItems.slice(0, 40).map((s) => String(s.title ?? '')),
  ]);
  // K-433: koşunun kayıtlı cihazı varsa metin oradan (türüyle: simülatör / emülatör); yoksa özetlerden.
  const device = runDevicesText(run.devices) ?? sniffedDevice;

  // --- tip rozetleri -----------------------------------------------------
  const badge = (kind: unknown, extra = ''): string => {
    const k = String(kind ?? '').toLowerCase();
    const b = KIND_BADGE[k] ?? (k ? { cls: 'gen', label: k } : null);
    return b
      ? `<span class="tbadge ${b.cls}${extra}"><span class="d"></span>${t(b.label)}</span>`
      : '';
  };
  const kinds = [...new Set(cases.map((c) => String(c.kind ?? '').toLowerCase()).filter(Boolean))];
  const isMobileRun =
    toolFamilies.some((f) => /^mobile/i.test(f)) ||
    agents.some((a) => /mobile/i.test(String(a.id ?? '')));
  const heroKinds = isMobileRun && !kinds.includes('mobile') ? ['mobile', ...kinds] : kinds;

  // --- hüküm kartları ----------------------------------------------------
  const critTone: Tone =
    total === 0 ? 'run' : failedCount > 0 ? 'fail' : passed === total ? 'ok' : 'warn';
  const critLabel =
    total === 0
      ? 'KRİTER YOK'
      : failedCount > 0
        ? 'BAŞARISIZ'
        : passed === total
          ? 'GEÇTİ'
          : 'KISMİ';
  const other = Math.max(0, total - passed - failedCount);
  let critText: string;
  if (cases.length === 1 && (cases[0].reason || cases[0].resultReason))
    critText = t(clip(String(cases[0].reason ?? cases[0].resultReason), 260));
  else if (total === 0) critText = 'Bu koşuda henüz kriter (senaryo) kaydı yok.';
  else
    critText = `${passed} geçti · ${failedCount} başarısız${other > 0 ? ` · ${other} diğer (sonuçsuz / engellendi / açık)` : ''}.`;

  const partialPass = isPartialPassRun(run);
  const verdict = runResultInfo(run);
  const verdictBits: string[] = [];
  const decided = verdictOf(run);
  if (decided === null)
    verdictBits.push(
      isFinal
        ? 'Koşunun kararı okunamadı; sayfayı biraz sonra yenileyin.'
        : `Koşu hükmü henüz yok (durum: ${t(run.state ?? 'bilinmiyor')}).`,
    );
  if (verdictSource === 'agent') {
    verdictBits.push(
      'Koşu-seviyesi hüküm <b>ajan beyanı</b> (verdictSource=agent) — sunucu-deterministik değil.',
    );
  } else if (verdictSource) {
    verdictBits.push(
      `Hüküm kaynağı: <b>${t(srcLabel(verdictSource))}</b> (verdictSource=${t(verdictSource)}).`,
    );
  }
  if (decided === 'inconclusive' && !partialPass) {
    verdictBits.push(
      assertionTotal === 0
        ? 'Sayılan (deterministik) doğrulama yok; kriter sonucu koşu hükmüne dönüşmedi.'
        : 'Kanıt koşu hükmü için yeterli bulunmadı.',
    );
  }
  if (run.stateReason) verdictBits.push(t(clip(String(run.stateReason), 200)));

  // --- AI değerlendirme kutusu -------------------------------------------
  const reviewParts: string[] = [];
  const summaryText = typeof run.summary === 'string' ? run.summary.trim() : '';
  if (summaryText)
    for (const para of summaryText.split(/\n{2,}/)) reviewParts.push(`<p>${rich(para)}</p>`);
  else reviewParts.push(`<p class="emptynote">Ajan özeti henüz yazılmadı.</p>`);
  if (agentNotes.trim()) {
    const av =
      typeof run.agentVerdict?.verdict === 'string'
        ? ` (${t(partialPass ? PARTIAL_PASS_LABEL.toLocaleUpperCase('tr') : (RESULT_LABEL[run.agentVerdict.verdict]?.label ?? run.agentVerdict.verdict))})`
        : '';
    reviewParts.push(`<div class="obs"><b>Ajan notu${av}:</b> ${rich(agentNotes.trim())}</div>`);
  }
  // Varsa QA incelemesi / hakem değerlendirmesi (alan adı Studio sürümüne göre değişebilir).
  for (const [key, label] of [
    ['qaReview', 'QA incelemesi'],
    ['qa_review', 'QA incelemesi'],
    ['review', 'QA incelemesi'],
    ['judge', 'Hakem'],
    ['judgeVerdict', 'Hakem'],
  ] as const) {
    const v = run[key] ?? summary[key] ?? detail[key];
    if (!v) continue;
    const text =
      typeof v === 'string'
        ? v
        : [v.verdict, v.summary, v.notes, v.reason, v.text]
            .filter((x) => typeof x === 'string' && x)
            .join(' — ');
    if (text) reviewParts.push(`<div class="obs ai"><b>${label}:</b> ${rich(text)}</div>`);
  }
  const aiJudged = aItems.filter(
    (a) => /judge|ai/i.test(String(a.source ?? '')) && (a.failureReason || a.actual),
  );
  for (const a of aiJudged.slice(0, 3)) {
    reviewParts.push(
      `<div class="obs ai"><b>Hakem · ${t(a.status)}:</b> ${t(a.description)}${a.failureReason ? ` — ${t(a.failureReason)}` : ''}</div>`,
    );
  }
  const reviewSrc = [
    agents
      .map((a) => a.id ?? a.name)
      .filter(Boolean)
      .join(', '),
    verdictSource,
  ]
    .filter(Boolean)
    .join(' · ');

  // --- adımlar -----------------------------------------------------------
  const imgById = new Map<string, Json>(d.images.map((e) => [String(e.id), e]));
  const imgByStep = new Map<string, Json>();
  for (const e of d.images)
    if (e.stepId && !imgByStep.has(String(e.stepId))) imgByStep.set(String(e.stepId), e);
  const pad = Math.max(2, String(sItems.length).length);
  const stepHtml = sItems
    .slice(0, MAX_STEPS_SHOWN)
    .map((s) => {
      const tool = String(s.tool ?? '');
      const shortTool = tool.includes(':') ? tool.split(':').slice(1).join(':') : tool;
      const stTitle = String(s.title ?? '');
      const bad = s.status === 'failed' || s.status === 'error';
      const errText =
        bad && s.error
          ? ` — ${t(clip(typeof s.error === 'string' ? s.error : String(s.error.message ?? JSON.stringify(s.error)), 220))}`
          : '';
      // Başlık "araç: argümanlar" biçimindeyse araç adını yineleme.
      const bare = [`${shortTool}: `, `${tool}: `].reduce(
        (acc, p) => (p.length > 2 && acc.startsWith(p) ? acc.slice(p.length) : acc),
        stTitle,
      );
      const label =
        bare && bare !== shortTool && bare !== tool
          ? `${t(clip(bare, 180))}${tool ? ' · ' : ''}`
          : '';
      const code = tool
        ? `<code>${t(shortTool || tool)}</code>`
        : !label
          ? t(s.kind ?? 'adım')
          : '';
      const img =
        (Array.isArray(s.evidenceIds) ? (s.evidenceIds as unknown[]) : [])
          .map((id) => imgById.get(String(id)))
          .find(Boolean) ?? imgByStep.get(String(s.id));
      const at = tsiParts(s.startedAt);
      const durTxt =
        typeof s.durationMs === 'number'
          ? s.durationMs >= 1000
            ? `${(s.durationMs / 1000).toFixed(1)} sn`
            : `${Math.round(s.durationMs)} ms`
          : '';
      const when = [at ? at.sec : '', durTxt].filter(Boolean).join(' · ');
      return `        <li${bad ? ' class="bad"' : ''}><span class="num">${String(Number(s.index ?? 0) + 1).padStart(pad, '0')}</span><span class="txt">${label}${code}${errText}</span>${when ? `<span class="dur">${when}</span>` : ''}${img ? thumbLink(img, ctx, 'th') : ''}</li>`;
    })
    .join('\n');
  const stepTail = `        <li><span class="num">…</span><span class="txt">${stepsTotal} adım toplam · ${stepsFailed} hatalı${
    sItems.length < stepsTotal || sItems.length > MAX_STEPS_SHOWN
      ? ` · ${Math.min(sItems.length, MAX_STEPS_SHOWN)} tanesi listelendi`
      : ''
  } · saatler TSİ</span></li>`;

  // --- ekran görüntüleri -------------------------------------------------
  const galHtml = d.images
    .map((e) => {
      const url = escapeHtml(ctx.links.media(String(e.id)));
      const cap = t(clip(shotCaption(e), 60));
      return `        <a class="shot" href="${url}" data-full="${url}" data-cap="${cap}"><img loading="lazy" decoding="async" src="${url}" alt="${cap}"><span class="cap">${cap}${typeof e.sizeBytes === 'number' ? ` · ${fmtBytes(e.sizeBytes)}` : ''}</span></a>`;
    })
    .join('\n');
  const shotNote =
    screenshotTotal === 0
      ? `<p class="emptynote">Bu koşuda ekran görüntüsü kanıtı yok.</p>`
      : d.images.length === 0
        ? `<p class="emptynote">Koşuda ${screenshotTotal} ekran görüntüsü var ancak hiçbiri gösterilemiyor (kayıp, hassas işaretli ya da desteklenmeyen tür).</p>`
        : `<p class="fine">${d.images.length} ekran görüntüsü${d.images.length < screenshotTotal ? ` (koşuda ${screenshotTotal}; kalanı kayıp, hassas işaretli ya da desteklenmeyen tür)` : ''}. Görsele tıkla → tam boyut; ok tuşlarıyla gez.</p>`;

  // --- video -------------------------------------------------------------
  const allVideos = eItems.filter(isVideo);
  let approxChapters = false;
  const videoBlocks = d.videos.map((v, i) => {
    const ch = videoChapters(v, run, sItems);
    if (ch.items.length > 0 && ch.approx) approxChapters = true;
    const url = escapeHtml(ctx.links.media(String(v.id)));
    const chapters =
      ch.items.length > 0
        ? `<ol class="chap" data-video="v${i + 1}">
${ch.items
  .map(
    (c) =>
      `          <li><button type="button" data-t="${c.sec}"${c.bad ? ' class="bad"' : ''}><span class="tm">${fmtOffset(c.sec)}</span><span>${t(clip(c.label, 140))}</span></button></li>`,
  )
  .join('\n')}
        </ol>`
        : '<p class="fine">Bu video için adım zamanı çıkarılamadı; bölüm listesi yok.</p>';
    return `      <div class="vid">
        <video id="v${i + 1}" controls preload="metadata" playsinline src="${url}"></video>
        <p class="fine">${t(clip(String(v.title ?? 'Koşu videosu'), 160))}${typeof v.sizeBytes === 'number' ? ` · ${fmtBytes(v.sizeBytes)}` : ''}${ch.items.length > 0 ? ` · ${ch.items.length} bölüm: adıma tıkla → videoda o ana git` : ''}</p>
        ${chapters}
      </div>`;
  });
  let videoHtml: string;
  let videoCt: string;
  if (videoBlocks.length > 0) {
    videoCt = `${videoBlocks.length} ekran kaydı`;
    videoHtml = `${videoBlocks.join('\n')}${
      approxChapters
        ? '\n      <p class="fine">Bölüm zamanları yaklaşıktır: videonun başlangıç anı kayıtta yok, koşu zamanlarından hesaplandı.</p>'
        : ''
    }${
      allVideos.length > d.videos.length
        ? `\n      <p class="fine">Koşuda ${allVideos.length} video var; ${allVideos.length - d.videos.length} tanesi gösterilemiyor (kayıp, hassas işaretli ya da desteklenmeyen tür).</p>`
        : ''
    }`;
  } else if (allVideos.length > 0) {
    videoCt = 'gösterilemiyor';
    videoHtml = `<div class="novideo">Koşuda ${allVideos.length} video kanıtı var ancak gösterilemiyor (kayıp, hassas işaretli ya da desteklenmeyen tür).</div>`;
  } else {
    const refs: string[] = Array.isArray(run.agentVerdict?.evidenceRefs)
      ? run.agentVerdict.evidenceRefs.filter(
          (r: unknown) => typeof r === 'string' && /\.(mp4|webm|mov)$/i.test(r),
        )
      : [];
    videoCt = 'video yok';
    videoHtml = `<div class="novideo">Bu koşunun kanıt kaydında video yok.${
      refs.length > 0
        ? `<br>Ajan şu video dosyalarına atıf yaptı ancak bunlar kanıt olarak kaydedilmemiş: <span class="m">${refs.map((r) => t(r)).join(', ')}</span>`
        : ''
    }</div>`;
  }

  // --- doğrulamalar ------------------------------------------------------
  const caseTitle = new Map<string, Json>(cases.map((c) => [c.id, c]));
  const val = (v: unknown) => clip(typeof v === 'string' ? v : JSON.stringify(v), 240);
  const asrHtml = aItems
    .slice(0, MAX_ASSERTIONS_SHOWN)
    .map((a) => {
      const tone =
        a.status === 'passed'
          ? 'ok'
          : a.status === 'failed' || a.status === 'error'
            ? 'fail'
            : 'warn';
      const c = a.caseId ? caseTitle.get(a.caseId) : undefined;
      const meta = [
        a.type ? String(a.type) : '',
        `kaynak: ${srcLabel(a.source)}`,
        String(a.status ?? ''),
      ]
        .filter(Boolean)
        .map((x) => t(x))
        .join(' · ');
      const exp =
        a.expected !== undefined && a.expected !== null
          ? `<div class="ax">beklenen: ${t(val(a.expected))}${a.actual !== undefined && a.actual !== null ? ` · gerçekleşen: ${t(val(a.actual))}` : ''}</div>`
          : '';
      return `        <li><span class="sd ${tone}"></span><div class="ad">${badge(c?.kind, ' sm')} <b>${t(a.description ?? a.type ?? 'doğrulama')}</b><div class="ax">${meta}</div>${exp}${
        a.failureReason ? `<div class="ax fail">${t(clip(String(a.failureReason), 400))}</div>` : ''
      }</div></li>`;
    })
    .join('\n');
  const kindWord = heroKinds.map((k) => KIND_BADGE[k]?.label ?? k).join(' + ') || 'gözlem';
  const asrBody =
    aItems.length > 0
      ? `<ul class="asr">\n${asrHtml}\n      </ul>${aItems.length > MAX_ASSERTIONS_SHOWN || assertions.hasMore ? `<p class="fine">Liste kısmi: ${assertionTotal} doğrulamanın ilk ${Math.min(aItems.length, MAX_ASSERTIONS_SHOWN)} tanesi.</p>` : ''}`
      : `<p class="emptynote">Bu koşu (${t(kindWord)}) sayılan doğrulama (assertion) içermedi${
          assertions.unavailable ? ' ya da doğrulama listesi alınamadı' : ''
        }. Pano; <span class="tbadge api sm"><span class="d"></span>API</span> koşularında HTTP durum/şema, <span class="tbadge sec sm"><span class="d"></span>Güvenlik</span> koşularında yetki/ret kanıtı, <span class="tbadge ui sm"><span class="d"></span>UI</span> koşularında DOM/erişilebilirlik doğrulamalarını kriter başına kaynağıyla listeler.</p>`;
  const asrCt =
    assertionTotal > 0
      ? `${assertionTotal} doğrulama · ${Number(summary.assertions?.failed ?? aItems.filter((a) => a.status === 'failed').length)} başarısız`
      : 'bu koşuda yok';

  // --- künye -------------------------------------------------------------
  const chainNodes = [
    '<b>JARQA Studio</b>',
    ...agents.map((a) => `<b>${t(a.name ?? a.id)}</b>`),
    ...(toolFamilies.length > 0 ? [t(toolFamilies.join(', '))] : []),
    ...(envName ? [t(envName)] : []),
  ];
  const kv: Array<[string, string]> = [['runId', t(run.id ?? runId)]];
  if (run.conversationId) kv.push(['conversationId', t(run.conversationId)]);
  if (run.jiraKey) kv.push(['jira', t(run.jiraKey)]);
  if (agents.length > 0)
    kv.push([
      'ajan',
      agents.map((a) => t(`${a.id ?? a.name}${a.version ? ` v${a.version}` : ''}`)).join(', '),
    ]);
  if (skills.length > 0) kv.push(["skill'ler", skills.map((s) => t(s.name)).join(', ')]);
  if (envName)
    kv.push([
      'ortam',
      t(`${envName}${run.environment?.baseUrl ? ` · ${run.environment.baseUrl}` : ''}`),
    ]);
  kv.push([
    'durum',
    t(
      [run.state, isFinal ? 'final' : 'ara durum', run.mode ? `kip: ${run.mode}` : '']
        .filter(Boolean)
        .join(' · '),
    ),
  ]);
  if (run.startedAt) kv.push(['başlangıç', t(fmtDate(run.startedAt))]);
  if (run.finishedAt) kv.push(['bitiş', t(fmtDate(run.finishedAt))]);
  if (summary.evidence?.totalBytes)
    kv.push(['kanıt', t(`${evidenceTotal} öğe · ${fmtBytes(summary.evidence.totalBytes)}`)]);
  if (run.task) kv.push(['istek', t(clip(String(run.task), 500))]);

  // --- bulgular, kapsam, koşulamayanlar ----------------------------------
  const findingsHtml =
    d.findings.length > 0
      ? findingCards(d.findings, ctx, (f) => ({
          ref: '',
          thumbs: caseImages(d, f.caseId)
            .slice(0, 8)
            .map((e) => thumbLink(e, ctx))
            .join(''),
        }))
      : `    <p class="emptynote">${
          cases.length === 0
            ? 'Henüz senaryo kaydı yok.'
            : d.final
              ? 'Geçmeyen kriter yok.'
              : 'Şu ana kadar geçmeyen kriter yok; koşu sürüyor.'
        }</p>`;
  const notRun = notRunCases(d);
  const lims = limitations([d], []);

  // --- gövde -------------------------------------------------------------
  const meta = [
    heroKinds.map((k) => badge(k)).join('\n      '),
    envName ? `<span><b>Ortam:</b> ${t(envName)}</span>` : '',
    app ? `<span><b>Uygulama:</b> <span class="mono">${t(app)}</span></span>` : '',
    device ? `<span><b>Cihaz:</b> ${t(device)}</span>` : '',
    run.jiraKey ? `<span><b>Jira:</b> <span class="mono">${t(run.jiraKey)}</span></span>` : '',
    run.mode ? `<span><b>Kip:</b> <span class="mono">${t(run.mode)}</span></span>` : '',
    knowledgeLine(run.knowledge, t),
    run.startedAt || run.createdAt
      ? `<span><b>Tarih:</b> ${t(fmtDate(run.startedAt ?? run.createdAt))}</span>`
      : '',
  ]
    .filter(Boolean)
    .join('\n      ');
  const wider =
    opts.access === 'master'
      ? [
          run.conversationId
            ? `<a href="${escapeHtml(ctx.links.conversation(String(run.conversationId)))}">Bu konuşmanın birleşik raporu →</a>`
            : '',
          typeof run.jiraKey === 'string' && JIRA_RE.test(run.jiraKey.toUpperCase())
            ? `<a href="${escapeHtml(ctx.links.jira(run.jiraKey))}">${t(run.jiraKey.toUpperCase())} işinin birleşik raporu →</a>`
            : '',
        ].filter(Boolean)
      : [];

  const body = `  <header class="hero">
    <h1>${t(clip(title, 220))}</h1>
    <div class="metaline">
      ${meta}
    </div>
    <div class="verdicts">
      <div class="vcard"><div class="lab">Kriter sonucu</div><span class="pill ${critTone}"><span class="dot"></span>${critLabel}${total > 0 ? ` · ${passed}/${total}` : ''}</span><p>${critText}</p></div>
      <div class="vcard"><div class="lab">Koşu hükmü</div><span class="pill ${verdict.tone}"><span class="dot"></span>${t(verdict.label)}</span><p>${verdictBits.join(' ') || 'Hüküm kaynağı belirtilmemiş.'}</p></div>
    </div>
    <div class="stats">
      <div class="stat"><div class="n">${passed}<span class="u">/${total}</span></div><div class="t">geçen kriter</div></div>
      <div class="stat"><div class="n">${stepsTotal}</div><div class="t">adım · ${stepsFailed} hatalı</div></div>
      <div class="stat"><div class="n">${dur.n}${dur.u ? `<span class="u">${dur.u}</span>` : ''}</div><div class="t">süre</div></div>
      <div class="stat"><div class="n">${evidenceTotal}</div><div class="t">kanıt öğesi</div></div>
    </div>
    <div class="review">
      <div class="head"><span class="badge">${SPARK}Ajan / QA Değerlendirmesi</span><span class="src">${t(reviewSrc)}</span></div>
      ${reviewParts.join('\n      ')}
    </div>
    ${wider.length > 0 ? `<p class="fine">${wider.join(' &nbsp;·&nbsp; ')}</p>` : ''}
  </header>

  <h2 class="sec">Öne çıkan bulgular</h2>
${findingsHtml}

  <h2 class="sec">Kabul kriterleri kapsamı</h2>
  ${
    cases.length > 0
      ? `<div class="tw"><table class="cov">${COV_HEAD}<tbody>
${coverageRows(d, ctx)}
      </tbody></table></div>`
      : '<p class="emptynote">Henüz senaryo kaydı yok.</p>'
  }
${
  notRun.length > 0
    ? `
  <h2 class="sec">Koşulamayan senaryolar ve nedeni</h2>
  ${notRunTable(
    notRun.map((c) => ({ c, runLabel: '' })),
    ctx,
  )}
`
    : ''
}
  <h2 class="sec">Koşu detayları</h2>

  <details>
    <summary>${CHEV}<span class="st">Adımlar</span><span class="ct">${stepsTotal} adım · ${stepsFailed} hatalı</span></summary>
    <div class="body">
      <ol class="steps">
${stepHtml}
${stepTail}
      </ol>
    </div>
  </details>

  <details${d.images.length > 0 ? ' open' : ''}>
    <summary>${CHEV}<span class="st">Ekran görüntüleri</span><span class="ct">${d.images.length} görsel</span></summary>
    <div class="body">
      ${d.images.length > 0 ? `<div class="gal">\n${galHtml}\n      </div>` : ''}
      ${shotNote}
    </div>
  </details>

  <details${videoBlocks.length > 0 ? ' open' : ''}>
    <summary>${CHEV}<span class="st">Video</span><span class="ct">${t(videoCt)}</span></summary>
    <div class="body">
${videoHtml}
    </div>
  </details>

  <details>
    <summary>${CHEV}<span class="st">API / Güvenlik / UI assertion detayları</span><span class="ct">${t(asrCt)}</span></summary>
    <div class="body">
      ${asrBody}
    </div>
  </details>

  <details>
    <summary>${CHEV}<span class="st">Test verisi, kanıt ve künye</span><span class="ct">zincir + kimlikler</span></summary>
    <div class="body">
      <div class="chain" style="margin-bottom:16px">${chainNodes.map((n) => `<span class="node">${n}</span>`).join('<span class="arr">→</span>')}</div>
      <dl class="kv">
        ${kv.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('\n        ')}
      </dl>
    </div>
  </details>

  <h2 class="sec">Sınırlamalar</h2>
  <ul class="lim">
    ${lims.map((x) => `<li>${t(x)}</li>`).join('\n    ')}
  </ul>

  <div class="foot"><span>JARQA Studio · Otomatik QA</span><span>·</span><span>Kaynak: Studio koşu kaydı</span><span>·</span><span>Hüküm kaynağı: ${t(srcLabel(verdictSource))}</span>${
    isFinal ? '' : '<span>·</span><span>Koşu sürüyor — sayfayı yenileyin</span>'
  }</div>`;

  const nonce = randomBytes(16).toString('base64');
  return {
    status: 200,
    html: page(`${t(clip(title, 80))} · JARQA test raporu`, body, nonce, {
      brand: opts.brand,
      record: true,
    }),
    nonce,
  };
}

// ---------------------------------------------------------------------------
// Birleşik rapor: bir konuşmanın ya da bir Jira işinin bütün koşuları
// ---------------------------------------------------------------------------

const OVERALL: Record<string, { label: string; tone: Tone; text: string }> = {
  failed: { label: 'BAŞARISIZ', tone: 'fail', text: 'En az bir koşu başarısız.' },
  unverified: {
    label: 'DOĞRULANAMADI',
    tone: 'warn',
    text: 'Başarısız koşu yok, ancak en az bir koşu sonuçsuz ya da engelli kaldı.',
  },
  passed: { label: 'GEÇTİ', tone: 'ok', text: 'Bütün koşular geçti.' },
  running: { label: 'SÜRÜYOR', tone: 'run', text: 'En az bir koşu henüz bitmedi.' },
  unread: {
    label: 'KARAR OKUNAMADI',
    tone: 'warn',
    text: 'En az bir koşunun kararı okunamadı; sayfayı biraz sonra yenileyin.',
  },
  empty: { label: 'KOŞU YOK', tone: 'run', text: 'Kayıtlı koşu yok.' },
};

export async function buildCombined(
  kind: 'c' | 'j',
  id: string,
  opts: ReportOptions,
): Promise<ReportResult> {
  const brand = opts.brand ?? null;
  if (kind === 'c' ? !ID_RE.test(id) : !JIRA_RE.test(id))
    return renderErrorPage(404, 'Rapor bulunamadı', 'Geçersiz kimlik.', brand);
  return guarded(id, brand, async () => {
    const { runs, truncated } = await listRuns(opts, kind, id);
    if (runs.length === 0)
      return renderErrorPage(
        404,
        'Koşu bulunamadı',
        kind === 'c'
          ? 'Bu konuşma için kayıtlı bir koşu yok. Koşu başladıktan sonra sayfayı yenileyin.'
          : `${id} işi için kayıtlı bir koşu yok.`,
        brand,
      );
    // En yeni koşular; sayfada eskiden yeniye sıralanır.
    const shown = runs.slice(-MAX_COMBINED_RUNS);
    const data = await Promise.all(shown.map((r) => loadRun(opts, String(r.id))));
    return renderCombined(kind, id, data, runs.length, truncated, opts);
  });
}

/**
 * K-395: bir konuşmanın ya da Jira işinin koşuları, yeni düzende. Kişiye verilen bağlantı artık
 * eski birleşik sayfayı açmaz: tek koşu varsa doğrudan o koşunun raporuna gidilir (`redirect`),
 * birden çoksa kısa bir liste gösterilir (koşunun adı, sonucu, "Raporu aç"). Eski birleşik sayfa
 * yalnız `?gorunum=kayit` ile açılır (`buildCombined`).
 */
export async function buildRunIndex(
  kind: 'c' | 'j',
  id: string,
  opts: ReportOptions,
  /**
   * Bekleme sayfasının ilk açıldığı an (sorgudaki `b`, saniye) ve şimdi (ms). `wait.queue` ve
   * `wait.preparation` isteğe bağlıdır: çağıran, testin sırada beklediğini ya da ajanın ne
   * yaptığını biliyorsa burada verir; ikisi de bekleme sayfasına olduğu gibi geçer.
   */
  wait: WaitInput = { since: null, now: Date.now() },
): Promise<ReportResult> {
  const brand = opts.brand ?? null;
  if (kind === 'c' ? !ID_RE.test(id) : !JIRA_RE.test(id))
    return renderErrorPage(404, 'Rapor bulunamadı', 'Geçersiz kimlik.', brand);
  return guarded(id, brand, async () => {
    const { runs, truncated, queue } = await listRuns(opts, kind, id);
    // İş başlarken verilen bağlantı konuşmanındır; koşu kaydı birkaç saniye sonra oluşur.
    if (runs.length === 0 && kind === 'c') {
      // K-415: sayfa neden beklediğini söyler: sırada mı, ajan ne yapıyor, koşu açmadan mı bitti.
      // Çağıran vermediyse Studio'dan okunur; okunamazsa sayfa eskisi gibi yalnız bekler.
      const preparation =
        wait.preparation !== undefined
          ? wait.preparation
          : await getJson(opts, `/api/conversations/${encodeURIComponent(id)}`)
              .then((conv) => preparationOf(conv.messages, wait.now))
              .catch(() => null);
      return renderWaitingPage(id, opts, {
        ...wait,
        queue: wait.queue !== undefined ? wait.queue : queue,
        preparation,
      });
    }
    if (runs.length === 0)
      return renderErrorPage(404, 'Koşu bulunamadı', `${id} işi için kayıtlı bir koşu yok.`, brand);
    if (runs.length === 1) {
      const only = String(runs[0].id ?? '');
      // K-430: süren koşuda bekleme sayfası söz verdiği yere, canlı ekrana gider; biteninkinde rapora.
      if (ID_RE.test(only))
        return {
          status: 302,
          html: '',
          nonce: '',
          redirect: LIVE_STATES.has(String(runs[0].state))
            ? opts.links.watch(only)
            : opts.links.run(only),
        };
    }
    return renderRunIndex(kind, id, runs, truncated, opts);
  });
}

/** Studio'nun koşu durumlarından bitmemiş olanlar. */
const LIVE_STATES = new Set([
  'created',
  'planning',
  'preparing',
  'running',
  'waiting_for_input',
  'paused',
  'verifying',
]);

/** Bekleme sayfası kendini bu aralıkla yeniler ve en çok bu kadar bekler. */
export const WAIT_REFRESH_SEC = 3;
export const WAIT_LIMIT_SEC = 300;

/** Bekleme sayfasının girdisi: ilk açılış anı (sorgudaki `b`, saniye), şimdi (ms), varsa durum. */
export interface WaitInput {
  since: unknown;
  now: number;
  /** Test sıradaysa (Studio'nun bildirdiği sıra yeri) doldurulur. */
  queue?: RunQueue | null;
  /** Sıra yokken konuşmanın hazırlık durumu: ajan çalışıyor mu, koşu açmadan bitirdi mi. */
  preparation?: Preparation | null;
}

const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
/** Yalnız tutarlı sayılar sıra sayılır; ötekinde sayfa sıra demeden bekler. */
const validQueue = (q: RunQueue | null | undefined): RunQueue | null =>
  q && count(q.ahead) && count(q.running) && count(q.limit) && q.limit >= 1 ? q : null;

/**
 * K-395: koşusu henüz olmayan konuşmanın sayfası. `run_test` bağlantıyı hemen verir, koşu
 * kaydı 10–12 sn sonra oluşur; o arada tıklayan "404" yerine "Test hazırlanıyor" görür. Sayfa
 * betiksizdir: `meta refresh` ile kendini yeniler, koşu oluşunca aynı adres koşunun sayfasına
 * (sürüyorsa canlı izlemeye) yönlenir. İlk açılış anı adreste `b` ile taşınır (imzanın parçası
 * değildir, yalnız beklemeyi sınırlar): `WAIT_LIMIT_SEC` dolunca yenileme durur.
 *
 * K-415: test sıradaysa (`wait.queue`) sayfa "Test sırada" der; ajan hâlâ çalışıyorsa
 * (`wait.preparation`, `working`) o an ne yaptığını söyler. Bu iki durumda süre sınırı işlemez
 * (sıra ya da uzun hazırlık "Test başlamadı"ya dönmez) ve saat her yenilemede şimdiye kurulur.
 * Ajan koşu açmadan yanıtını bitirdiyse (`ended`) yanıtı gösterilir; sayfa yenilemeyi sürdürür
 * (kişi yanıt verir, koşu yine açılabilir), sınır eskisi gibi işler. Cümleler `preparation.ts`
 * içindendir: sayfa ile `get_run_status` aynı şeyi söyler.
 */
export function renderWaitingPage(id: string, opts: ReportOptions, wait: WaitInput): ReportResult {
  const nowSec = Math.floor(wait.now / 1000);
  const given =
    typeof wait.since === 'string' && /^\d{1,12}$/.test(wait.since) ? Number(wait.since) : NaN;
  // Gelecekteki ya da okunmayan değer "şimdi" sayılır: sınır uzatılamaz, kısaltılabilir.
  const since = Number.isFinite(given) && given <= nowSec ? given : nowSec;
  const nonce = randomBytes(16).toString('base64');
  const brand = opts.brand;
  const { t } = makeCtx(opts);
  const refresh = (from: number): string =>
    `<meta http-equiv="refresh" content="${WAIT_REFRESH_SEC};url=${escapeHtml(`${opts.links.conversation(id)}&b=${from}`)}">`;
  const LIVE = 'Koşu başlayınca bu sayfa kendiliğinden canlı izlemeye geçer.';
  const queue = validQueue(wait.queue);
  if (queue !== null) {
    // Başlık "Test sırada" der; cümlenin aynı sözle başlayan başı yinelenmez.
    const said = queueSentence(queue).replace(/^Test sırada:\s*/, '');
    const sentence = said.charAt(0).toLocaleUpperCase('tr') + said.slice(1);
    // K-466: cihaz beklerken sunucunun koşu sayıları bir şey anlatmaz; cümle yeter.
    const numbers =
      queue.reason === 'device'
        ? ''
        : `<dl class="say"><div><dt>Önündeki test</dt><dd>${queue.ahead}</dd></div><div><dt>Süren koşu</dt><dd>${queue.running}</dd></div><div><dt>Aynı anda en çok</dt><dd>${queue.limit}</dd></div></dl>`;
    const body = `  <div class="errbox kart" data-wait="queued" data-ahead="${queue.ahead}" data-running="${queue.running}" data-limit="${queue.limit}"><div class="durum sira"><i></i><span>Sırada bekliyor</span></div><h1>Test sırada</h1><p>${t(sentence)}</p><p>Bu sayfa açık kalabilir; test başlayınca kendiliğinden canlı izlemeye geçer.</p>${numbers}</div>`;
    const html = page('JARQA · Test sırada', body, nonce, { brand, head: refresh(nowSec) });
    return { status: 200, html, nonce };
  }
  const prep = wait.preparation ?? null;
  if (prep?.state === 'working') {
    const activity = prep.activity !== null ? ' data-activity="1"' : '';
    const body = `  <div class="errbox kart" data-wait="waiting"${activity}><div class="durum"><i></i><span>Ajan çalışıyor</span></div><h1>Test hazırlanıyor</h1><p>${t(preparationSentence(prep))}</p><p>${LIVE}</p></div>`;
    const html = page('JARQA · Test hazırlanıyor', body, nonce, { brand, head: refresh(nowSec) });
    return { status: 200, html, nonce };
  }
  if (nowSec - since >= WAIT_LIMIT_SEC) {
    const body = `  <div class="errbox kart" data-wait="stopped"><h1>Test başlamadı</h1><p>Sohbetteki yanıta bak. Test başladıysa bu sayfayı yenileyebilirsin.</p></div>`;
    return { status: 200, html: page('JARQA · Test başlamadı', body, nonce, { brand }), nonce };
  }
  if (prep?.state === 'ended') {
    const FIRST = 'Ajan koşu açmadan yanıtını bitirdi.';
    const said =
      prep.cut !== undefined
        ? `<p>${CUT_SAID[prep.cut]}</p>`
        : prep.reply !== null
          ? `<p>${FIRST} Yanıtı:</p><div class="yanit">${t(prep.reply)}</div>`
          : prep.error !== null
            ? `<p>${FIRST} Yanıtı hata ile bitti:</p><div class="yanit">${t(prep.error)}</div>`
            : `<p>${FIRST} Sohbetteki yanıta bak.</p>`;
    const body = `  <div class="errbox kart" data-wait="ended"><h1>Test başlamadı</h1>${said}</div>`;
    const html = page('JARQA · Test başlamadı', body, nonce, { brand, head: refresh(since) });
    return { status: 200, html, nonce };
  }
  const body = `  <div class="errbox kart" data-wait="waiting"><div class="durum"><i></i><span>Hazırlanıyor</span></div><h1>Test hazırlanıyor</h1><p>${LIVE}</p></div>`;
  const html = page('JARQA · Test hazırlanıyor', body, nonce, { brand, head: refresh(since) });
  return { status: 200, html, nonce };
}

function renderRunIndex(
  kind: 'c' | 'j',
  id: string,
  runs: Json[],
  truncated: boolean,
  opts: ReportOptions,
): ReportResult {
  const ctx = makeCtx(opts);
  const { t } = ctx;
  // En yeni koşu üstte; en çok `MAX_COMBINED_RUNS` satır.
  const shown = runs.slice(-MAX_COMBINED_RUNS).reverse();
  const heading =
    kind === 'j'
      ? `${id} · test raporları`
      : `${String(shown[0]?.title ?? 'Konuşma')} · test raporları`;
  const rows = shown
    .map((run) => {
      const runId = String(run.id ?? '');
      const info = runResultInfo(run);
      const when = fmtTsi(run.startedAt ?? run.createdAt);
      const link = ID_RE.test(runId)
        ? `<a class="rl-o" href="${escapeHtml(ctx.links.run(runId))}">Raporu aç</a>`
        : '';
      return `      <li><span class="rl-t">${t(clip(String(run.title ?? 'Koşu'), 140))}${when ? `<small>${t(when)}</small>` : ''}</span><span class="pill ${info.tone}"><span class="dot"></span>${t(info.label)}</span>${link}</li>`;
    })
    .join('\n');
  const hidden = runs.length - shown.length;
  const note =
    hidden > 0 || truncated
      ? `<p class="sub" style="margin-top:14px">En yeni ${shown.length} koşu gösteriliyor.</p>`
      : '';
  const nonce = randomBytes(16).toString('base64');
  const body = `  <div class="runlist" data-page="runs">
    <h1>${t(clip(heading, 160))}</h1>
    <p class="sub">${runs.length} koşu. Her koşunun kendi raporu vardır.</p>
    <ol class="kart">
${rows}
    </ol>
    ${note}
  </div>
  <div class="foot"><span>JARQA Studio · Otomatik QA</span><span>·</span><span>Test raporları</span></div>`;
  return {
    status: 200,
    html: page(`JARQA · ${escapeHtml(clip(heading, 80))}`, body, nonce, { brand: opts.brand }),
    nonce,
  };
}

function renderCombined(
  kind: 'c' | 'j',
  id: string,
  runs: RunData[],
  totalRuns: number,
  truncated: boolean,
  opts: ReportOptions,
): ReportResult {
  const ctx = makeCtx(opts);
  const { t, rich } = ctx;
  const num = new Map<string, number>(runs.map((d, i) => [d.runId, i + 1]));
  const runCounts = (d: RunData) => {
    const c: Json = d.summary.counts ?? d.run.counts ?? {};
    const total = Number(c.total ?? d.cases.length ?? 0);
    const passed = Number(c.passed ?? 0);
    const failed = Number(c.failed ?? 0) + Number(c.error ?? 0);
    return { total, passed, failed, other: Math.max(0, total - passed - failed) };
  };
  const totals = runs.map(runCounts).reduce(
    (a, c) => ({
      total: a.total + c.total,
      passed: a.passed + c.passed,
      failed: a.failed + c.failed,
      other: a.other + c.other,
    }),
    { total: 0, passed: 0, failed: 0, other: 0 },
  );
  const overall =
    OVERALL[overallVerdict(runs.map((d) => ({ result: verdictOf(d.run), final: d.final })))];
  const findings = runs.flatMap((d) => d.findings);
  const sevOrder: Record<string, number> = { crit: 0, high: 1, med: 2, unverified: 3 };
  findings.sort(
    (a, b) =>
      sevOrder[a.severity] - sevOrder[b.severity] ||
      (num.get(a.runId) ?? 0) - (num.get(b.runId) ?? 0) ||
      a.index - b.index,
  );
  const byRun = new Map<string, RunData>(runs.map((d) => [d.runId, d]));
  const jiraKeys = [...new Set(runs.map((d) => d.run.jiraKey).filter(Boolean))] as string[];
  const envs = [
    ...new Map(
      runs
        .map((d) => d.run.environment as Json | undefined)
        .filter((e): e is Json => !!e && typeof e === 'object')
        .map((e) => [String(e.name), e]),
    ).values(),
  ];
  const first = runs[0];
  const last = runs[runs.length - 1];
  const title =
    kind === 'j'
      ? `${id} · birleşik test raporu`
      : `${String(first.run.title ?? 'Konuşma')} · birleşik test raporu`;
  const evidenceTotal = runs.reduce(
    (a, d) => a + Number(d.summary.evidence?.total ?? d.eItems.length),
    0,
  );
  const imagesTotal = runs.reduce((a, d) => a + d.images.length, 0);
  const videosTotal = runs.reduce((a, d) => a + d.videos.length, 0);
  const bytesTotal = runs.reduce((a, d) => a + Number(d.summary.evidence?.totalBytes ?? 0), 0);

  // --- koşu kartları -----------------------------------------------------
  const cards = runs
    .map((d, i) => {
      const c = runCounts(d);
      const dur = fmtDuration(d.summary.durationMs ?? d.run.durationMs);
      const kinds = [
        ...new Set(d.cases.map((x) => String(x.kind ?? '').toLowerCase()).filter(Boolean)),
      ]
        .map((k) => KIND_BADGE[k]?.label ?? k)
        .join(' + ');
      return `      <div class="rcard"><div class="rn">Koşu ${i + 1}${kinds ? ` · ${t(kinds)}` : ''}</div>
        <div style="margin-top:8px">${runTag(d.run, ctx)}</div>
        <div class="rt">${t(clip(String(d.run.title ?? 'Koşu'), 140))}</div>
        <div class="rs">${c.passed}/${c.total} kriter geçti · ${c.failed} başarısız${c.other > 0 ? ` · ${c.other} diğer` : ''}<br>${t(fmtTsi(d.run.startedAt ?? d.run.createdAt))}${dur.u ? ` · ${dur.n} ${dur.u}` : ''}</div>
        <div class="rs" style="margin-top:8px"><a href="#run-${i + 1}">Özet ↓</a> &nbsp;·&nbsp; <a href="${escapeHtml(ctx.links.run(d.runId))}">Koşu raporu →</a></div>
      </div>`;
    })
    .join('\n');

  // --- bulgular ----------------------------------------------------------
  const findingsHtml =
    findings.length > 0
      ? findingCards(findings, ctx, (f) => {
          const d = byRun.get(f.runId);
          const n = num.get(f.runId) ?? 0;
          return {
            ref: `<a href="#run-${n}">Koşu ${n}</a>`,
            thumbs: d
              ? caseImages(d, f.caseId)
                  .slice(0, 6)
                  .map((e) => thumbLink(e, ctx))
                  .join('')
              : '',
          };
        })
      : `    <p class="emptynote">${runs.every((d) => d.final) ? 'Geçmeyen kriter yok.' : 'Şu ana kadar geçmeyen kriter yok; bitmemiş koşu var.'}</p>`;

  // --- kapsam ------------------------------------------------------------
  const covHtml = runs
    .map((d, i) => {
      const rows = coverageRows(d, ctx);
      return `        <tr class="grp"><td colspan="5">Koşu ${i + 1} · ${t(clip(String(d.run.title ?? ''), 160))}</td></tr>
${rows || '        <tr><td colspan="5"><span class="emptynote">Senaryo kaydı yok.</span></td></tr>'}`;
    })
    .join('\n');
  const notRun = runs.flatMap((d, i) =>
    notRunCases(d).map((c) => ({ c, runLabel: `Koşu ${i + 1}` })),
  );

  // --- koşu detayları ----------------------------------------------------
  const details = runs
    .map((d, i) => {
      const c = runCounts(d);
      const summaryText = typeof d.run.summary === 'string' ? d.run.summary.trim() : '';
      const notes =
        typeof d.run.agentVerdict?.notes === 'string' ? d.run.agentVerdict.notes.trim() : '';
      const strip = d.images.map((e) => thumbLink(e, ctx)).join('');
      return `  <details id="run-${i + 1}"${runs.length <= 3 ? ' open' : ''}>
    <summary>${CHEV}<span class="st">Koşu ${i + 1} · ${t(clip(String(d.run.title ?? 'Koşu'), 110))}</span><span class="ct">${c.passed}/${c.total} · ${t(runResultInfo(d.run).label)}</span></summary>
    <div class="body">
      ${summaryText ? `<p>${rich(clip(summaryText, 1600))}</p>` : '<p class="emptynote">Ajan özeti yazılmamış.</p>'}
      ${notes ? `<p class="fine"><b>Ajan notu:</b> ${rich(clip(notes, 1200))}</p>` : ''}
      ${strip ? `<div class="thumbs">${strip}</div>` : ''}
      <p class="fine">${d.sItems.length} adım · ${d.aItems.length} doğrulama · ${d.images.length} ekran görüntüsü · ${d.videos.length} video${d.videos.length > 0 ? ' (koşu raporunda oynatılır)' : ''} · <a href="${escapeHtml(ctx.links.run(d.runId))}">adımlar, video ve doğrulamalar için koşu raporunu aç →</a></p>
    </div>
  </details>`;
    })
    .join('\n\n');

  // --- test verisi ve kanıt ----------------------------------------------
  const agents = [
    ...new Set(
      runs.flatMap((d) =>
        (Array.isArray(d.run.agents) ? (d.run.agents as Json[]) : []).map((a) =>
          String(a.id ?? a.name ?? ''),
        ),
      ),
    ),
  ].filter(Boolean);
  const kv: Array<[string, string]> = [];
  if (jiraKeys.length > 0) kv.push(['jira', jiraKeys.map((k) => t(k)).join(', ')]);
  kv.push([
    'ortam',
    envs.map((e) => t(`${e.name}${e.baseUrl ? ` · ${e.baseUrl}` : ''}`)).join('<br>') || '—',
  ]);
  if (agents.length > 0) kv.push(['ajanlar', agents.map((a) => t(a)).join(', ')]);
  kv.push([
    'kanıt',
    t(
      `${evidenceTotal} öğe · ${imagesTotal} ekran görüntüsü · ${videosTotal} video${bytesTotal > 0 ? ` · ${fmtBytes(bytesTotal)}` : ''}`,
    ),
  ]);
  kv.push(['koşular', runs.map((d, i) => `${i + 1}: ${t(d.runId)}`).join('<br>')]);
  const convs = [...new Set(runs.map((d) => d.run.conversationId).filter(Boolean))] as string[];
  if (convs.length > 0) kv.push(['konuşmalar', convs.map((c) => t(c)).join('<br>')]);

  const extra: string[] = [];
  if (totalRuns > runs.length)
    extra.push(
      `Kayıtta ${totalRuns} koşu var; bu sayfada en yeni ${runs.length} tanesi gösteriliyor.`,
    );
  if (truncated)
    extra.push('Koşu listesi çok uzun olduğu için eski koşuların bir kısmı taranmadı.');
  if (kind === 'j')
    extra.push(
      'Koşular, Studio kaydındaki Jira anahtarına göre toplanır; anahtarı farklı yazılmış koşular bu sayfaya girmez.',
    );
  extra.push(
    'Aynı kriter birden çok koşuda sınanmış olabilir; koşular arasında kriter eşlemesi yapılmaz, her koşu kendi satırlarıyla gösterilir.',
  );
  const lims = limitations(runs, extra);

  const meta = [
    jiraKeys.length > 0
      ? `<span><b>Jira:</b> <span class="mono">${jiraKeys.map((k) => t(k)).join(', ')}</span></span>`
      : '',
    envs.length > 0 ? `<span><b>Ortam:</b> ${envs.map((e) => t(e.name)).join(', ')}</span>` : '',
    `<span><b>Tarih:</b> ${t(fmtTsi(first.run.startedAt ?? first.run.createdAt))}${
      runs.length > 1
        ? ` → ${t(fmtTsi(last.run.finishedAt ?? last.run.startedAt ?? last.run.createdAt))}`
        : ''
    }</span>`,
  ]
    .filter(Boolean)
    .join('\n      ');

  const body = `  <header class="hero">
    <h1>${t(clip(title, 220))}</h1>
    <div class="metaline">
      ${meta}
    </div>
    <div class="verdicts">
      <div class="vcard"><div class="lab">Genel karar</div><span class="pill ${overall.tone}"><span class="dot"></span>${overall.label}</span><p>${overall.text} Genel karar, koşuların en kötü sonucudur.</p></div>
      <div class="vcard"><div class="lab">Kriterler (bütün koşular)</div><span class="pill ${totals.failed > 0 ? 'fail' : totals.other > 0 ? 'warn' : totals.total > 0 ? 'ok' : 'run'}"><span class="dot"></span>${totals.passed}/${totals.total} geçti</span><p>${totals.failed} başarısız · ${totals.other} sonuçsuz / engelli / açık.</p></div>
    </div>
    <div class="stats">
      <div class="stat"><div class="n">${runs.length}</div><div class="t">koşu</div></div>
      <div class="stat"><div class="n">${totals.passed}<span class="u">/${totals.total}</span></div><div class="t">geçen kriter</div></div>
      <div class="stat"><div class="n">${findings.length}</div><div class="t">bulgu</div></div>
      <div class="stat"><div class="n">${evidenceTotal}</div><div class="t">kanıt öğesi</div></div>
    </div>
  </header>

  <h2 class="sec">Koşular</h2>
  <div class="rcards">
${cards}
  </div>

  <h2 class="sec">Öne çıkan bulgular</h2>
${findingsHtml}

  <h2 class="sec">Kabul kriterleri kapsamı</h2>
  <div class="tw"><table class="cov">${COV_HEAD}<tbody>
${covHtml}
      </tbody></table></div>
${
  notRun.length > 0
    ? `
  <h2 class="sec">Koşulamayan senaryolar ve nedeni</h2>
  ${notRunTable(notRun, ctx)}
`
    : ''
}
  <h2 class="sec">Koşu detayları</h2>

${details}

  <h2 class="sec">Test verisi ve kanıt</h2>
  <dl class="kv">
    ${kv.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('\n    ')}
  </dl>

  <h2 class="sec">Sınırlamalar</h2>
  <ul class="lim">
    ${lims.map((x) => `<li>${t(x)}</li>`).join('\n    ')}
  </ul>

  <div class="foot"><span>JARQA Studio · Otomatik QA</span><span>·</span><span>Kaynak: Studio koşu kayıtları</span><span>·</span><span>${runs.length} koşu</span></div>`;

  const nonce = randomBytes(16).toString('base64');
  return {
    status: 200,
    html: page(`${t(clip(title, 80))} · JARQA`, body, nonce, { brand: opts.brand, record: true }),
    nonce,
  };
}
