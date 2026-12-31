/**
 * MCP sunucusunun KENDİ ürettiği sayfaların ortak kabuğu: bekleme, koşu listesi, hata, canlı izleme
 * ve eski kayıt sayfası aynı ince başlığı taşır (solda JARQA işareti ve adı, sağda kurumun logosu;
 * logo yoksa sağ boş kalır). Düzen dili Studio'nun yeni raporundandır (kart, köşe, yazı ölçeği,
 * düğme ve hap biçimleri); arka plan MCP sayfalarının kendi geçişli zeminidir.
 *
 * Kurum logosu Studio'dan sorulur (`GET /api/brand`, web arayüzünün okuduğu aynı uç) ve kısa süre
 * bellekte tutulur. Bu dosyada hiçbir kurum adı ya da logosu yazılı değildir.
 */
import { LOGO_DATA_URI } from './logo.js';
import { escapeHtml } from './mask.js';

/** Studio'nun verdiği kurum markası: doğrulanmış `data:` görseli ve (varsa) kurumun adı. */
export interface OrgBrand {
  name: string | null;
  logo: string;
}

/** Studio'nun sözleşmesiyle aynı kural: yalnız PNG ya da SVG, base64 `data:` adresi. */
const LOGO_RE = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/;
/** 256 KB'lık dosyanın base64 karşılığı ve başlığı (sözleşmedeki üst sınır). */
const LOGO_MAX_CHARS = 64 + Math.ceil((256 * 1024) / 3) * 4;
const NAME_MAX = 120;

/** Yanıttan yalnız kurala uyan marka alınır; uymayan her şey "logo yok" sayılır. */
export function parseBrand(body: unknown): OrgBrand | null {
  const org = (body as { organisation?: unknown } | null | undefined)?.organisation;
  if (org === null || typeof org !== 'object') return null;
  const { name, logo } = org as { name?: unknown; logo?: unknown };
  if (typeof logo !== 'string' || logo.length > LOGO_MAX_CHARS || !LOGO_RE.test(logo)) return null;
  return {
    name: typeof name === 'string' && name.length > 0 && name.length <= NAME_MAX ? name : null,
    logo,
  };
}

export interface BrandSource {
  /** Bellekteki değer (yoksa null). Bayatsa arka planda yeniler; hiç beklemez. */
  current(): OrgBrand | null;
  /** Bellekte taze değer yoksa Studio'yu en çok `maxWaitMs` bekler; sonra elde olanı verir. */
  ready(maxWaitMs?: number): Promise<OrgBrand | null>;
}

export interface BrandSourceConfig {
  studioBase: string;
  /** Studio'ya giden başlıklar (ortak kurulumda kişisiz hizmet başlığı). */
  headers?: () => Record<string, string>;
  /** Tek isteğin üst sınırı (ms). */
  timeoutMs?: number;
  /** Yanıt bu kadar süre bellekte kalır (ms). */
  ttlMs?: number;
  /** Studio yanıt vermediyse bu kadar sonra yeniden denenir (ms). */
  retryMs?: number;
  now?: () => number;
}

export const BRAND_TTL_MS = 5 * 60_000;
export const BRAND_RETRY_MS = 30_000;
export const BRAND_TIMEOUT_MS = 2000;
/** Soğuk bellekte sayfanın logoyu beklediği en uzun süre. */
export const BRAND_PAGE_WAIT_MS = 250;

/**
 * Kurum logosunun kaynağı. Studio yanıt vermezse ya da logo yoksa sayfa logosuz çizilir; son
 * bilinen logo, Studio kısa süre susarsa elde kalır. Hiçbir çağrı hata fırlatmaz.
 */
export function createBrandSource(cfg: BrandSourceConfig): BrandSource {
  const now = cfg.now ?? Date.now;
  const ttl = cfg.ttlMs ?? BRAND_TTL_MS;
  const retry = cfg.retryMs ?? BRAND_RETRY_MS;
  const timeout = Math.min(cfg.timeoutMs ?? BRAND_TIMEOUT_MS, BRAND_TIMEOUT_MS);
  let value: OrgBrand | null = null;
  let freshUntil = 0;
  let flight: Promise<void> | null = null;

  const load = async (): Promise<void> => {
    try {
      const res = await fetch(cfg.studioBase.replace(/\/+$/, '') + '/api/brand', {
        headers: { accept: 'application/json', ...(cfg.headers?.() ?? {}) },
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error('brand');
      }
      value = parseBrand(await res.json());
      freshUntil = now() + ttl;
    } catch {
      // Studio susuyor ya da ucu tanımıyor: eldeki değer kalır, biraz sonra yeniden sorulur.
      freshUntil = now() + retry;
    }
  };
  const refresh = (): Promise<void> => {
    flight ??= load().finally(() => {
      flight = null;
    });
    return flight;
  };
  const stale = (): boolean => now() >= freshUntil;

  return {
    current() {
      if (stale()) void refresh();
      return value;
    },
    async ready(maxWaitMs = BRAND_PAGE_WAIT_MS) {
      if (!stale()) return value;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        refresh(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
      clearTimeout(timer);
      return value;
    },
  };
}

/** Yeni raporun yazı ailesi (dışarıdan yazı tipi istenmez). */
const FONT = '-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';

/**
 * Ortak belirteçler (`--y-` önekli; sayfaların kendi belirteçleriyle çakışmaz). Kart, yazı ve
 * durum renkleri yeni rapordan; zemin ve iki ışıma MCP sayfalarının bugünkü arka planından.
 */
export const SHELL_TOKENS_CSS = `
:root{--y-font:${FONT};--y-canvas:#f7f8fa;--y-glow-a:#fde8ea;--y-glow-b:#f0ecfd;--y-card:#fff;--y-ink:#1a1a1a;--y-mut:#696969;--y-line:#e9e7e2;--y-soft:#f3f1ed;--y-sh:0 1px 2px rgba(30,25,15,.04),0 8px 28px rgba(30,25,15,.05);--y-ok:#1f6fb2;--y-okbg:#e8f3fb;--y-red:#b0001f;--y-redbg:#fdecef;--y-amb:#9a4a07;--y-ambbg:#fdf0e1;--y-vio:#5b3fa8;--y-viobg:#efeafb;--y-go:#c4202f;--y-on-go:#fff}
@media (prefers-color-scheme:dark){:root{--y-canvas:#0f1115;--y-glow-a:#2a1519;--y-glow-b:#1d1933;--y-card:#1b1c1f;--y-ink:#f1f1f1;--y-mut:#a8a8a8;--y-line:#2d2e33;--y-soft:#25262a;--y-sh:none;--y-ok:#6db3e8;--y-okbg:#152838;--y-red:#ff7a8c;--y-redbg:#3a1820;--y-amb:#f0a04b;--y-ambbg:#33240f;--y-vio:#b8a4f0;--y-viobg:#261f3b;--y-go:#c4202f;--y-on-go:#fff}}
`;

/**
 * K-415: MCP'nin Studio'dan olduğu gibi geçirdiği raporun zemini. Raporun kendi düzeni ve zemin
 * rengi (`--bg`) kalır; üstüne MCP sayfalarının iki ışıması gelir ki bekleme, canlı izleme ve
 * rapor tek görünümde olsun. Işımalar pencereye bağlıdır (uzun raporda yerleri kaymaz) ve
 * yapışkan şerit (`.ust`) aynı zemini aynı yerde boyar: saydam renk karışımı şeridi zeminde ayrı
 * bir bant olarak gösteriyordu. iOS pencereye bağlı zemini bilmez, orada şerit saydam kalır.
 * Raporun politikası satır içi biçeme izin verir; baskıda zemin yok.
 */
export const READER_BACKDROP_STYLE = `<style>${[
  ':root{--isima-a:#fde8ea;--isima-b:#f0ecfd}',
  '@media(prefers-color-scheme:dark){:root{--isima-a:#2a1519;--isima-b:#1d1933}}',
  'html,.ust{background-color:var(--bg);background-image:radial-gradient(1100px 520px at 80% -10%,var(--isima-a) 0%,transparent 58%),radial-gradient(900px 500px at 5% 8%,var(--isima-b) 0%,transparent 55%);background-repeat:no-repeat;background-attachment:fixed}',
  'body{min-height:100vh;min-height:100dvh;background:none}',
  '.ust{backdrop-filter:none}',
  '@supports(-webkit-touch-callout:none){html{background-attachment:scroll;background-size:100% 100vh}.ust{background:color-mix(in srgb,var(--bg) 55%,transparent);backdrop-filter:blur(14px)}}',
  '@media print{html,body,.ust{background:none}}',
].join('')}</style>`;

/** MCP sayfalarının zemini: pencereyi bir kez dolduran, yinelenmeyen iki ışıma. */
export const BACKDROP_CSS = `
html{background:var(--y-canvas)}
body{margin:0;min-height:100vh;min-height:100dvh;background:
    radial-gradient(1100px 520px at 80% -10%,var(--y-glow-a) 0%,transparent 58%),
    radial-gradient(900px 500px at 5% 8%,var(--y-glow-b) 0%,transparent 55%),var(--y-canvas);
  background-repeat:no-repeat;
  color:var(--y-ink);font:16px/1.6 var(--y-font);-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}
`;

/** İnce başlık: yeni raporun başlığıyla aynı ölçüler. */
export const BRAND_CSS = `
.marka{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:52px;padding:12px 0;border-bottom:1px solid var(--y-line);font:14px/1.6 var(--y-font);letter-spacing:normal;text-transform:none}
.marka .jarqa{display:inline-flex;flex:none;align-items:center;gap:8px;font-size:14px;color:var(--y-mut);white-space:nowrap}
.marka .jarqa strong{color:var(--y-ink);font-weight:600;letter-spacing:.025em}
.marka .jarqa img{flex:none;width:20px;height:20px}
.marka .kurum{flex:0 1 auto;width:auto;height:28px;min-width:0;max-width:50%;border-radius:4px;object-fit:contain;object-position:right center}
`;

/** Kısa sayfalar (bekleme, koşu listesi, hata): yeni raporun kartı, yazı ölçeği, düğmesi, hapı. */
export const SHORT_CSS = `
*{box-sizing:border-box;min-width:0}
main{max-width:1360px;margin:0 auto;padding:0 max(18px,3vw,env(safe-area-inset-right,0px)) 60px max(18px,3vw,env(safe-area-inset-left,0px))}
h1,p,ol,dl,dd{margin:0}
h1{font-size:clamp(26px,3.6vw,34px);line-height:1.2;font-weight:900;letter-spacing:-.02em;text-wrap:balance}
.kart{background:var(--y-card);border:1px solid var(--y-line);border-radius:18px;box-shadow:var(--y-sh)}
.errbox{max-width:640px;margin:clamp(36px,11vh,120px) auto 0;padding:clamp(22px,3.4vw,34px)}
.errbox h1+p{margin-top:8px}
.errbox p{color:var(--y-mut)}
.errbox p+p{margin-top:6px}
.yanit{max-height:min(50vh,420px);overflow:auto;margin-top:12px;padding:14px 18px;border-radius:14px;background:var(--y-soft);color:var(--y-ink);font-size:15px;white-space:pre-wrap}
.errbox .code{display:inline-block;margin-bottom:12px;padding:1px 9px;border:1px solid var(--y-line);border-radius:7px;background:var(--y-card);font-size:13px;font-weight:700;font-variant-numeric:tabular-nums}
.durum{display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;font-weight:700;color:var(--y-mut)}
.durum i{flex:none;width:9px;height:9px;border-radius:50%;background:var(--y-ok);animation:nabiz 1.6s ease-in-out infinite}
.durum.sira i{background:var(--y-amb)}
@keyframes nabiz{50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){.durum i{animation:none}}
.say{display:flex;flex-wrap:wrap;gap:12px 34px;margin-top:16px;padding-top:18px;border-top:1px solid var(--y-line);font-size:15px}
.say dt{color:var(--y-mut);font-size:13px;font-weight:700}
.say dd{font-weight:800;font-variant-numeric:tabular-nums}
.runlist{max-width:920px;margin:26px auto 0}
.runlist .sub{margin-top:6px;color:var(--y-mut)}
.runlist ol{list-style:none;display:grid;grid-template-columns:minmax(0,1fr);gap:1px;margin-top:22px;padding:0;background:var(--y-line);overflow:clip}
.runlist li{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;min-height:62px;padding:10px 22px;background:var(--y-card)}
.runlist .rl-t{flex:1 1 260px;font-size:16px;font-weight:800;line-height:1.35}
.runlist .rl-t small{display:block;margin-top:2px;font-size:13px;font-weight:400;color:var(--y-mut)}
.pill{display:inline-flex;flex:none;align-items:center;gap:7px;padding:3px 12px;border-radius:99px;background:var(--y-soft);color:var(--y-ink);font-size:13px;font-weight:800;white-space:nowrap}
.pill .dot{flex:none;width:8px;height:8px;border-radius:50%;background:currentColor}
.pill.ok{background:var(--y-okbg);color:var(--y-ok)}
.pill.fail{background:var(--y-redbg);color:var(--y-red)}
.pill.warn{background:var(--y-ambbg);color:var(--y-amb)}
.pill.run{background:var(--y-viobg);color:var(--y-vio)}
.rl-o{display:inline-flex;flex:none;align-items:center;min-height:40px;padding:0 16px;border:1px solid var(--y-line);border-radius:12px;background:var(--y-card);color:var(--y-ink);font-size:14px;font-weight:800;white-space:nowrap;text-decoration:none}
.rl-o:hover{background:var(--y-soft)}
.rl-o:focus-visible{outline:3px solid var(--y-ok);outline-offset:2px}
.foot{display:flex;flex-wrap:wrap;gap:2px 10px;max-width:920px;margin:28px auto 0;font-size:14px;color:var(--y-mut)}
.foot.orta{max-width:640px;justify-content:center}
@media (max-width:720px){.runlist li{padding-left:16px;padding-right:16px}}
`;

/**
 * Başlığın kendisi. JARQA işareti süs sayılır (adı yanında yazar); kurum logosunun okunan adı
 * Studio'nun verdiği addır, ad verilmediyse genel bir metin.
 */
export function brandHeaderHtml(brand: OrgBrand | null | undefined): string {
  const organisation =
    brand && LOGO_RE.test(brand.logo)
      ? `<img class="kurum" alt="${escapeHtml(brand.name ?? 'Kurum logosu')}" src="${brand.logo}">`
      : '';
  return `<header class="marka"><span class="jarqa"><img alt="" src="${LOGO_DATA_URI}" width="20" height="20"><span><strong>JARQA</strong> Studio</span></span>${organisation}</header>`;
}
