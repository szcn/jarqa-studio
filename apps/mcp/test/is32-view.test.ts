/**
 * İş 32: MCP'nin kendi ürettiği sayfalar (bekleme, koşu listesi, hata, canlı izleme) yeni raporla
 * tek görünümde: aynı ince başlık, sağda Studio'dan gelen kurum logosu (yoksa boş). Yapı sahte bir
 * Studio'ya karşı HTTP düzeyinde, görünüm gerçek tarayıcıda (1280 ve 390 px, koyu ve açık tema)
 * denetlenir: yatay kaydırma yok, dokunma hedefleri en az 40 px, metin karşıtlığı WCAG AA.
 * STUDIO_TEST_SHOT_DIR verilirse ekran görüntüleri ve ölçülen karşıtlıklar oraya yazılır.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { LinkMaker } from '../src/links.js';
import { LOGO_DATA_URI } from '../src/logo.js';
import { preparationSentence, queueSentence, type Preparation } from '../src/preparation.js';
import {
  WAIT_LIMIT_SEC,
  renderErrorPage,
  renderWaitingPage,
  reportHeaders,
  type ReportOptions,
} from '../src/report.js';
import {
  READER_BACKDROP_STYLE,
  brandHeaderHtml,
  createBrandSource,
  parseBrand,
  type OrgBrand,
} from '../src/shell.js';
import { renderWatchPage, watchHeaders } from '../src/watch.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
/** Uydurma bir kurum: yalnız bu testte, logonun yerini ve ölçüsünü görmek için. */
const TEST_LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 56"><rect width="220" height="56" rx="10" fill="#2f6f8f"/><text x="110" y="36" text-anchor="middle" font-family="Arial,sans-serif" font-size="22" font-weight="700" fill="#fff">ÖRNEK KURUM</text></svg>';
const TEST_LOGO = 'data:image/svg+xml;base64,' + Buffer.from(TEST_LOGO_SVG).toString('base64');
const ORG: OrgBrand = { name: 'Örnek <Kurum>', logo: TEST_LOGO };
/** Logosuz başlık: JARQA işareti ve adı; başka görsel, başka ad yok. */
const PLAIN_HEADER =
  '<header class="marka"><span class="jarqa"><img alt="" src="' +
  LOGO_DATA_URI +
  '" width="20" height="20"><span><strong>JARQA</strong> Studio</span></span></header>';
const headerOf = (html: string): string[] =>
  html.match(/<header class="marka">.*?<\/header>/gs) ?? [];

const mkRun = (id: string, state: string, result: string | null, title: string) => ({
  id,
  conversationId: 'conv-m',
  jiraKey: 'DEMO-1',
  title,
  state,
  result,
  counts: { total: 2, passed: 1, failed: 1 },
  createdAt: '2026-12-30T10:00:00.000Z',
  startedAt: '2026-12-30T10:00:00.000Z',
});
const RUNS = [
  mkRun('run-1', 'completed', 'passed', 'Üye girişi ve çıkışı'),
  mkRun(
    'run-2',
    'completed',
    'failed',
    'İlan verme akışı: fotoğraf yükleme, fiyat ve konum adımları',
  ),
  mkRun('run-3', 'completed', 'inconclusive', 'Arama sonuçları'),
  mkRun('run-4', 'running', null, 'Favorilere ekleme'),
];

/** Sahte Studio'nun marka ucunun davranışı. */
type BrandMode = 'none' | 'logo' | 'bad' | 'hang' | 'down';
let mode: BrandMode = 'none';
let brandHits = 0;
let studio: Server;

interface Site {
  base: string;
  close(): Promise<void>;
}
/** Her deneme kendi MCP sunucusunu açar: logonun belleği sunucuya özgüdür. */
async function site(): Promise<Site> {
  const studioBase = 'http://127.0.0.1:' + (studio.address() as AddressInfo).port;
  const mcp = createServer(
    createApp({
      studioBase,
      token: TOKEN,
      timeoutMs: 5000,
      publicBase: 'https://rapor.ornek.invalid',
      linkTtlSec: 3600,
      mediaTtlSec: 3600,
    }),
  );
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  return {
    base: 'http://127.0.0.1:' + (mcp.address() as AddressInfo).port,
    close: () => new Promise<void>((r) => mcp.close(() => r())),
  };
}
/** Dört sayfa: bekleme, koşu listesi, hata (imzasız bağlantı), canlı izleme. */
async function fourPages(base: string): Promise<Record<string, Response>> {
  const get = (p: string) => fetch(base + p, { redirect: 'manual' });
  return {
    waiting: await get('/c/conv-w?token=' + TOKEN),
    runs: await get('/j/DEMO-1?token=' + TOKEN),
    error: await get('/r/run-1'),
    watch: await get('/w/run-4?token=' + TOKEN),
  };
}

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (p === '/api/brand') {
      brandHits += 1;
      if (mode === 'hang') return void setTimeout(() => json({ organisation: ORG }), 1500);
      if (mode === 'down') return json({ error: { message: 'yok' } }, 500);
      if (mode === 'bad')
        return json({ organisation: { name: 'Örnek', logo: 'https://ornek.invalid/logo.png' } });
      return json({ organisation: mode === 'logo' ? ORG : null });
    }
    if (p === '/api/test-runs') {
      const conv = url.searchParams.get('conversationId');
      const items = conv === 'conv-w' ? [] : RUNS;
      return json({ items, hasMore: false, nextCursor: null });
    }
    const m = /^\/api\/test-runs\/(run-\d)(\/\w+)?$/.exec(p);
    const run = m ? RUNS.find((r) => r.id === m[1]) : undefined;
    if (m && run) return m[2] ? json({ items: [], hasMore: false }) : json({ run, cases: [] });
    json({ error: { message: 'yok' } }, 404);
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
});

afterAll(async () => {
  studio.closeAllConnections();
  await new Promise((r) => studio.close(r));
});

describe('ortak başlık: dört sayfa aynı ince başlıkla açılır', () => {
  it('kurum logosu yokken: başlık her sayfada aynıdır, sağı boştur; sayfada başka ad ya da görsel yok', async () => {
    mode = 'none';
    const s = await site();
    try {
      const pages = await fourPages(s.base);
      expect(pages.waiting!.status).toBe(200);
      expect(pages.runs!.status).toBe(200);
      expect(pages.error!.status).toBe(401);
      expect(pages.watch!.status).toBe(200);
      for (const [name, res] of Object.entries(pages)) {
        const html = await res.text();
        expect(headerOf(html), name).toEqual([PLAIN_HEADER]);
        expect(html, name).not.toContain('class="kurum"');
        expect(html, name).not.toContain('Kurum logosu');
        // Eski üst çubuk ve dış yazı tipi yok: bu sayfalar dışarıdan hiçbir şey istemez.
        expect(html, name).not.toContain('class="topbar"');
        expect(html, name).not.toContain('fonts.googleapis.com');
        expect(html, name).not.toContain(TOKEN);
      }
    } finally {
      await s.close();
    }
  });

  it('kurum logosu varken: dört sayfada da sağda aynı logo; ad kaçışlanır; CSP yalnız data: görsele izin verir', async () => {
    mode = 'logo';
    const s = await site();
    try {
      const pages = await fourPages(s.base);
      const logo = '<img class="kurum" alt="Örnek &lt;Kurum&gt;" src="' + TEST_LOGO + '">';
      const headers = new Set<string>();
      for (const [name, res] of Object.entries(pages)) {
        const html = await res.text();
        const found = headerOf(html);
        expect(found, name).toHaveLength(1);
        expect(found[0], name).toBe(PLAIN_HEADER.replace('</header>', logo + '</header>'));
        headers.add(found[0]!);
        const csp = res.headers.get('content-security-policy') ?? '';
        expect(csp, name).toContain("default-src 'none'");
        expect(csp, name).toMatch(/img-src 'self'( blob:)? data:(;|$)/);
        expect(csp, name).not.toContain('https://ornek');
      }
      expect(headers.size).toBe(1);
    } finally {
      await s.close();
    }
  });

  it('eski kayıt sayfası (?gorunum=kayit) aynı başlığı taşır; gövdesi eski düzendir', async () => {
    mode = 'logo';
    const s = await site();
    try {
      const html = await (await fetch(s.base + '/j/DEMO-1?gorunum=kayit&token=' + TOKEN)).text();
      expect(headerOf(html)).toHaveLength(1);
      expect(html).toContain('class="kurum"');
      expect(html).toContain('class="rcard"');
      expect(html).not.toContain('class="topbar"');
    } finally {
      await s.close();
    }
  });

  it('CSP gevşemedi: izleme sayfasına yalnız data: görsel eklendi, rapor sayfalarınınki aynı', () => {
    expect(watchHeaders('N')['Content-Security-Policy']).toBe(
      "default-src 'none'; img-src 'self' blob: data:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-N'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(reportHeaders('N')['Content-Security-Policy']).toContain("img-src 'self' data:;");
  });
});

describe('kurum logosu Studio’dan sorulur, kısa süre bellekte durur, sayfayı bekletmez', () => {
  it('kurala uymayan logo (dış adres, başka tür, aşırı büyük) alınmaz; ad yoksa genel metin okunur', () => {
    const org = (logo: string, name: unknown = 'A') => ({ organisation: { name, logo } });
    expect(parseBrand({ organisation: null })).toBeNull();
    expect(parseBrand({})).toBeNull();
    expect(parseBrand('x')).toBeNull();
    expect(parseBrand(org('https://ornek.invalid/a.png'))).toBeNull();
    expect(parseBrand(org('data:image/gif;base64,AAAA'))).toBeNull();
    expect(parseBrand(org('data:image/png;base64,AAAA" onerror="x'))).toBeNull();
    expect(parseBrand(org('data:image/png;base64,' + 'A'.repeat(400_000)))).toBeNull();
    expect(parseBrand(org(TEST_LOGO, 7))).toEqual({ name: null, logo: TEST_LOGO });
    expect(brandHeaderHtml({ name: null, logo: TEST_LOGO })).toContain('alt="Kurum logosu"');
    expect(brandHeaderHtml({ name: 'A', logo: 'javascript:alert(1)' })).toBe(PLAIN_HEADER);
    expect(brandHeaderHtml(null)).toBe(PLAIN_HEADER);
  });

  it('Studio kurala uymayan logo verirse sayfa logosuz çizilir', async () => {
    mode = 'bad';
    const s = await site();
    try {
      const html = await (await fetch(s.base + '/c/conv-w?token=' + TOKEN)).text();
      expect(headerOf(html)).toEqual([PLAIN_HEADER]);
    } finally {
      await s.close();
    }
  });

  it('Studio marka ucunda susarsa sayfa beklemeden logosuz açılır; yanıt gelince sonraki sayfada logo vardır', async () => {
    mode = 'hang';
    const s = await site();
    try {
      const t0 = Date.now();
      const res = await fetch(s.base + '/c/conv-w?token=' + TOKEN);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1200);
      expect(headerOf(html)).toEqual([PLAIN_HEADER]);
      expect(html).toContain('data-wait="waiting"');
      // Bekleme sayfası kendini yeniler: geç gelen logo sonraki açılışta yerindedir.
      const again = async () =>
        (await (await fetch(s.base + '/c/conv-w?token=' + TOKEN)).text()).includes('class="kurum"');
      await expect.poll(again, { timeout: 5000 }).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('yanıt bellekte durur (her sayfada Studio’ya sorulmaz); hata kısa süre sonra yeniden denenir, son logo elde kalır', async () => {
    const studioBase = 'http://127.0.0.1:' + (studio.address() as AddressInfo).port;
    let clock = 1_000_000;
    const source = createBrandSource({
      studioBase,
      now: () => clock,
      ttlMs: 60_000,
      retryMs: 5_000,
    });
    mode = 'logo';
    brandHits = 0;
    expect(await source.ready(2000)).toEqual(ORG);
    expect(source.current()).toEqual(ORG);
    expect(await source.ready()).toEqual(ORG);
    expect(brandHits).toBe(1);
    // Süre dolunca yeniden sorulur; Studio hata verirse eldeki logo kalır.
    clock += 60_001;
    mode = 'down';
    expect(await source.ready(2000)).toEqual(ORG);
    expect(brandHits).toBe(2);
    expect(await source.ready(2000)).toEqual(ORG);
    expect(brandHits).toBe(2);
    clock += 5_001;
    mode = 'none';
    expect(await source.ready(2000)).toBeNull();
    expect(brandHits).toBe(3);
    // Ulaşılamayan Studio: hata fırlatmaz, logo yok.
    const dead = createBrandSource({ studioBase: 'http://127.0.0.1:1', timeoutMs: 300 });
    expect(await dead.ready(1000)).toBeNull();
  });
});

const links = { conversation: (id: string) => '/c/' + id + '?e=1&k=imza' } as unknown as LinkMaker;
const opts = (brand: OrgBrand | null = null): ReportOptions => ({
  studioBase: 'http://127.0.0.1:1',
  timeoutMs: 100,
  links,
  access: 'c',
  brand,
});
const NOW = 1_800_000_000_000;
const NOW_SEC = NOW / 1000;
const refreshOf = (html: string) =>
  /<meta http-equiv="refresh" content="3;url=([^"]+)">/.exec(html)?.[1]?.replace(/&amp;/g, '&');
const queue = (ahead: number, running: number, limit: number) => ({
  ahead,
  running,
  limit,
  since: null,
});

describe('bekleme sayfası: test sıradaysa bunu söyler', () => {
  it('önünde test yokken: "Test sırada", sayılar cümlede ve kutunun niteliklerinde; sayfa kendini yeniler', () => {
    const { html, status } = renderWaitingPage('conv-w', opts(), {
      since: null,
      now: NOW,
      queue: queue(0, 3, 3),
    });
    expect(status).toBe(200);
    expect(html).toContain('<title>JARQA · Test sırada</title>');
    expect(html).toContain('<h1>Test sırada</h1>');
    expect(html).not.toContain('Test hazırlanıyor');
    expect(html).toMatch(/data-wait="queued" data-ahead="0" data-running="3" data-limit="3"/);
    // Sayılar araçla aynı cümleden gelir (preparation.ts); başlığın yinelediği baş atılır.
    const said = queueSentence(queue(0, 3, 3));
    expect(said.startsWith('Test sırada: aynı anda')).toBe(true);
    expect(html).toContain('<p>A' + said.slice('Test sırada: a'.length) + '</p>');
    expect(html).toContain('<p>Aynı anda en çok 3 koşu yürür');
    expect(html).toContain('Sıradaki ilk test bu.');
    expect(refreshOf(html)).toBe('/c/conv-w?e=1&k=imza&b=' + NOW_SEC);
    expect(html).not.toContain('<script');
    // Süre tahmini yok: sayfa yalnız verilen sayıları söyler.
    expect(html).not.toMatch(/dakika|saniye|\bdk\b|\bsn\b|yaklaşık|tahmin/i);
    expect(headerOf(html)).toEqual([PLAIN_HEADER]);
  });

  it('önünde test varken sayı söylenir', () => {
    const { html } = renderWaitingPage('conv-w', opts(), {
      since: null,
      now: NOW,
      queue: queue(2, 3, 3),
    });
    expect(html).toContain('<h1>Test sırada</h1>');
    expect(html).toContain('Önünde 2 test var.');
    expect(html).toContain('en çok 3 koşu yürür');
    expect(html).toMatch(/data-wait="queued" data-ahead="2" data-running="3" data-limit="3"/);
  });

  it('sıradayken süre sınırı işlemez; sıra bitince sınır o andan sayılır', () => {
    const old = String(NOW_SEC - WAIT_LIMIT_SEC - 600);
    const queued = renderWaitingPage('conv-w', opts(), {
      since: old,
      now: NOW,
      queue: queue(1, 2, 2),
    }).html;
    expect(queued).toContain('data-wait="queued"');
    expect(queued).not.toContain('Test başlamadı');
    // Yenileme adresi saati şimdiye kurar: sıradan çıkan test "başlamadı" sayfasına düşmez.
    const next = refreshOf(queued)!;
    expect(next).toBe('/c/conv-w?e=1&k=imza&b=' + NOW_SEC);
    const after = renderWaitingPage('conv-w', opts(), {
      since: new URL(next, 'http://x').searchParams.get('b'),
      now: NOW + 9000,
      queue: null,
    }).html;
    expect(after).toContain('data-wait="waiting"');
    expect(after).toContain('<h1>Test hazırlanıyor</h1>');
  });

  it('sıra verilmezse ya da sayılar tutarsızsa eski davranış: hazırlanıyor, sınır dolunca "Test başlamadı"', () => {
    const waiting = renderWaitingPage('conv-w', opts(), { since: null, now: NOW }).html;
    expect(waiting).toContain('data-wait="waiting"');
    expect(waiting).not.toContain('data-activity');
    expect(waiting).toContain('Koşu başlayınca bu sayfa kendiliğinden canlı izlemeye geçer.');
    expect(refreshOf(waiting)).toBe('/c/conv-w?e=1&k=imza&b=' + NOW_SEC);
    const stopped = renderWaitingPage('conv-w', opts(), {
      since: String(NOW_SEC - WAIT_LIMIT_SEC),
      now: NOW,
    }).html;
    expect(stopped).toContain('data-wait="stopped"');
    expect(stopped).toContain('<h1>Test başlamadı</h1>');
    expect(stopped).toContain(
      'Sohbetteki yanıta bak. Test başladıysa bu sayfayı yenileyebilirsin.',
    );
    expect(refreshOf(stopped)).toBeUndefined();
    for (const bad of [queue(-1, 1, 1), queue(0, 1, 0), queue(1.5, 1, 1), queue(NaN, 1, 1)]) {
      const html = renderWaitingPage('conv-w', opts(), { since: null, now: NOW, queue: bad }).html;
      expect(html).toContain('data-wait="waiting"');
      expect(html).not.toContain('NaN');
    }
  });
});

const WORKING: Preparation = {
  state: 'working',
  seconds: 70,
  activity: { tool: 'jira', summary: 'Jira işi okunuyor: DEMO-1 <b>', running: true },
  reply: null,
  error: null,
};
const ENDED: Preparation = {
  state: 'ended',
  seconds: null,
  activity: null,
  reply: 'Hangi ortamda koşayım?\n1. Test\n2. Ön üretim <script>alert(1)</script>',
  error: null,
};

describe('bekleme sayfası: koşu yokken ajanın ne yaptığını söyler', () => {
  it('ajan çalışıyorsa: "Test hazırlanıyor", aracın cümlesi ve ardından geçiş cümlesi; süre sınırı işlemez', () => {
    const { html } = renderWaitingPage('conv-w', opts(), {
      since: String(NOW_SEC - WAIT_LIMIT_SEC - 900),
      now: NOW,
      preparation: WORKING,
    });
    expect(html).toContain('data-wait="waiting" data-activity="1"');
    expect(html).toContain('<h1>Test hazırlanıyor</h1>');
    expect(preparationSentence(WORKING)).toContain('1 dk 10 sn');
    expect(html).toContain(
      '<p>Test hazırlanıyor (1 dk 10 sn). Ajanın şu anki adımı: Jira işi okunuyor: DEMO-1 &lt;b&gt;</p><p>Koşu başlayınca bu sayfa kendiliğinden canlı izlemeye geçer.</p>',
    );
    expect(html).not.toContain('Test başlamadı');
    // Saat şimdiye kurulur: uzun hazırlık biter bitmez "başlamadı"ya dönmez.
    expect(refreshOf(html)).toBe('/c/conv-w?e=1&k=imza&b=' + NOW_SEC);
    const idle = renderWaitingPage('conv-w', opts(), {
      since: null,
      now: NOW,
      preparation: { ...WORKING, activity: null },
    }).html;
    expect(idle).toContain('data-wait="waiting"');
    expect(idle).not.toContain('data-activity');
    expect(idle).toContain('ajan işi okuyor.');
  });

  it('ajan koşu açmadan bitirdiyse: "Test başlamadı", yanıtı kaçışlı ve satırlarıyla; sayfa yenilemeyi sürdürür', () => {
    const { html } = renderWaitingPage('conv-w', opts(), {
      since: String(NOW_SEC - 30),
      now: NOW,
      preparation: ENDED,
    });
    expect(html).toContain('data-wait="ended"');
    expect(html).toContain('<h1>Test başlamadı</h1>');
    expect(html).toContain(
      '<p>Ajan koşu açmadan yanıtını bitirdi. Yanıtı:</p><div class="yanit">Hangi ortamda koşayım?\n1. Test\n2. Ön üretim &lt;script&gt;alert(1)&lt;/script&gt;</div>',
    );
    expect(html).toMatch(/\.yanit\{[^}]*white-space:pre-wrap/);
    expect(html).not.toContain('<script');
    expect(refreshOf(html)).toBe('/c/conv-w?e=1&k=imza&b=' + (NOW_SEC - 30));
    // Yanıt yoksa hata, o da yoksa sohbete yönlendirme.
    const failed = renderWaitingPage('conv-w', opts(), {
      since: null,
      now: NOW,
      preparation: { ...ENDED, reply: null, error: 'Bağlantı <koptu>' },
    }).html;
    expect(failed).toContain('<div class="yanit">Bağlantı &lt;koptu&gt;</div>');
    const bare = renderWaitingPage('conv-w', opts(), {
      since: null,
      now: NOW,
      preparation: { ...ENDED, reply: null },
    }).html;
    expect(bare).toContain('<p>Ajan koşu açmadan yanıtını bitirdi. Sohbetteki yanıta bak.</p>');
    expect(bare).not.toContain('class="yanit"');
  });

  it('biten yanıtta süre sınırı eskisi gibi işler; sıra varsa sıra söylenir', () => {
    const stopped = renderWaitingPage('conv-w', opts(), {
      since: String(NOW_SEC - WAIT_LIMIT_SEC),
      now: NOW,
      preparation: ENDED,
    }).html;
    expect(stopped).toContain('data-wait="stopped"');
    expect(refreshOf(stopped)).toBeUndefined();
    const queued = renderWaitingPage('conv-w', opts(), {
      since: null,
      now: NOW,
      queue: queue(0, 1, 1),
      preparation: WORKING,
    }).html;
    expect(queued).toContain('data-wait="queued"');
  });

  it('yanıttaki sır sayfaya çıkmaz', () => {
    const secret = 'cok-gizli-deger-123';
    const html = renderWaitingPage(
      'conv-w',
      { ...opts(), secrets: [secret] },
      { since: null, now: NOW, preparation: { ...ENDED, reply: 'Anahtar ' + secret + ' idi.' } },
    ).html;
    expect(html).not.toContain(secret);
  });
});

// ---------------------------------------------------------------------------
// Gerçek tarayıcı: iki genişlik, iki tema
// ---------------------------------------------------------------------------

interface Measured {
  what: string;
  text: string;
  fg: string;
  bg: string;
  ratio: number;
  need: number;
}
interface Seen {
  scrollWidth: number;
  innerWidth: number;
  header: { height: number; oneRow: boolean; logo: number } | null;
  small: string[];
  contrast: Measured[];
}

/** Sayfanın içinde çalışır: taşma, başlık, dokunma hedefleri ve görünen her metnin karşıtlığı. */
function inspect(): Seen {
  type Rgba = [number, number, number, number];
  const parse = (value: string): Rgba => {
    const m = /rgba?\(([^)]+)\)/.exec(value);
    if (!m) return [0, 0, 0, 0];
    const parts = m[1]!
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
  };
  const over = (top: Rgba, under: Rgba): Rgba => {
    const a = top[3];
    const mix = (i: 0 | 1 | 2) => top[i] * a + under[i] * (1 - a);
    return [mix(0), mix(1), mix(2), 1];
  };
  const lum = (c: Rgba): number => {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a: Rgba, b: Rgba): number => {
    const hi = Math.max(lum(a), lum(b));
    const lo = Math.min(lum(a), lum(b));
    return (hi + 0.05) / (lo + 0.05);
  };
  const hex = (c: Rgba): string =>
    '#' + [c[0], c[1], c[2]].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  // Zemin geçişlidir: en kötü durum için düz zemin ve iki ışımanın en yoğun rengi denenir.
  const probe = document.createElement('i');
  document.body.appendChild(probe);
  const backdrops = ['--y-canvas', '--y-glow-a', '--y-glow-b'].map((name) => {
    probe.style.color = 'var(' + name + ')';
    return parse(getComputedStyle(probe).color);
  });
  probe.remove();
  const backgroundsOf = (el: Element): Rgba[] => {
    const layers: Rgba[] = [];
    let opaque: Rgba | null = null;
    for (let node: Element | null = el; node; node = node.parentElement) {
      // Gövdenin düz rengi geçişin altındadır: orada üç zemin de denenir.
      if (node === document.body) break;
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c[3] >= 1) {
        opaque = c;
        break;
      }
      if (c[3] > 0) layers.push(c);
    }
    const bases = opaque ? [opaque] : backdrops;
    return bases.map((base) => layers.reduceRight((under, top) => over(top, under), base));
  };
  const visible = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 1 && box.height > 1 && style.visibility !== 'hidden';
  };
  const contrast: Measured[] = [];
  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    if (!visible(el) || el.closest('[hidden]') || el.closest(':disabled')) continue;
    const text = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent ?? '')
      .join('')
      .trim();
    if (text === '') continue;
    const style = getComputedStyle(el);
    const size = parseFloat(style.fontSize);
    const need = size >= 24 || (Number(style.fontWeight) >= 700 && size >= 18.66) ? 3 : 4.5;
    const cls = typeof el.className === 'string' ? el.className.trim().replace(/\s+/g, '.') : '';
    const parent = el.parentElement;
    const what =
      el.tagName.toLowerCase() +
      (el.id ? '#' + el.id : '') +
      (cls ? '.' + cls : '') +
      ' < ' +
      (parent ? parent.className || parent.tagName.toLowerCase() : '');
    for (const bg of backgroundsOf(el)) {
      const fg = over(parse(style.color), bg);
      contrast.push({
        what,
        text: text.slice(0, 24),
        fg: hex(fg),
        bg: hex(bg),
        ratio: Math.round(ratio(fg, bg) * 100) / 100,
        need,
      });
    }
  }
  const marka = document.querySelector('header.marka');
  const jarqa = marka?.querySelector('.jarqa');
  const kurum = marka?.querySelector('.kurum');
  const mid = (el: Element) => {
    const b = el.getBoundingClientRect();
    return b.top + b.height / 2;
  };
  const small: string[] = [];
  for (const el of Array.from(document.querySelectorAll('a[href],button,input,summary'))) {
    if (!visible(el) || el.closest('[hidden]')) continue;
    const box = el.getBoundingClientRect();
    if (box.height < 40 || box.width < 40)
      small.push(
        el.tagName +
          '.' +
          el.className +
          ' ' +
          Math.round(box.width) +
          'x' +
          Math.round(box.height),
      );
  }
  return {
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    header:
      marka && jarqa
        ? {
            height: marka.getBoundingClientRect().height,
            oneRow:
              jarqa.getBoundingClientRect().height < 30 &&
              (!kurum || Math.abs(mid(jarqa) - mid(kurum)) < 3),
            logo: kurum ? kurum.getBoundingClientRect().width : 0,
          }
        : null,
    small,
    contrast,
  };
}

const WATCH_STATUS = {
  final: false,
  state: 'running',
  result: null,
  environment: 'Deneme ortamı',
  agent: 'UI Test Expert',
  target: 'https://magaza.ornek.test/sepet',
  startedAt: '2026-12-30T10:00:00.000Z',
  now: 'Sepete ürün ekleniyor',
  caseNow: { index: 3, total: 4, title: 'Sepete ekleme' },
  counts: { passed: 1, failed: 1, blocked: 1, open: 1, total: 4 },
  cases: [
    { title: 'Üye girişi', result: 'passed' },
    { title: 'Ödeme formu doğrulamaları ve uzun bir senaryo adı', result: 'failed' },
    { title: 'Kupon', result: 'blocked' },
    { title: 'Sepete ekleme', result: null },
  ],
  steps: {
    total: 3,
    items: [
      { at: '2026-12-30T10:00:12.000Z', text: 'Sepete ekle düğmesine basıldı' },
      { at: '2026-12-30T10:00:09.000Z', text: 'Ürün sayfası açıldı' },
      { at: '2026-12-30T10:00:05.000Z', text: 'Ana sayfa açıldı' },
    ],
  },
};
const WATCH_QUESTION = {
  questionId: 'q1',
  answerable: true,
  waiting: true,
  items: [
    { itemId: 'a', text: 'Hangi üye türü?', answerValues: ['Bireysel', 'Galeri'], multiple: false },
    { itemId: 'b', text: 'İlan başlığı', answerValues: null, multiple: false },
  ],
};
const INSTANT_QUESTION = {
  questionId: 'q2',
  answerable: true,
  waiting: true,
  items: [
    {
      itemId: 'e',
      text: 'Bu adres onaylansın mı?',
      answerValues: ['allow', 'deny'],
      multiple: false,
    },
  ],
};

describe('görünüm (gerçek tarayıcı): 1280 ve 390 px, koyu ve açık tema', () => {
  let browser: Browser | null = null;
  const shotDir = process.env.STUDIO_TEST_SHOT_DIR;
  const report: Record<string, Measured[]> = {};
  const pages: Record<string, string> = {};
  const still = (html: string) => html.replace(/<meta http-equiv="refresh"[^>]*>/i, '');

  beforeAll(async () => {
    try {
      browser = await chromium.launch();
    } catch {
      browser = null;
      return;
    }
    if (shotDir) mkdirSync(shotDir, { recursive: true });
    mode = 'logo';
    const s = await site();
    try {
      pages['bekleme'] = still(await (await fetch(s.base + '/c/conv-w?token=' + TOKEN)).text());
      pages['liste'] = await (await fetch(s.base + '/j/DEMO-1?token=' + TOKEN)).text();
      pages['hata'] = await (await fetch(s.base + '/r/run-1')).text();
    } finally {
      await s.close();
    }
    const wait = (extra: object, brand: OrgBrand | null = ORG) =>
      still(renderWaitingPage('conv-w', opts(brand), { since: null, now: NOW, ...extra }).html);
    pages['bekleme-sirada'] = wait({ queue: queue(2, 3, 3) });
    pages['bekleme-calisiyor'] = wait({ preparation: WORKING });
    pages['bekleme-yanit'] = wait({
      preparation: {
        ...ENDED,
        reply:
          'Koşuyu açmadan önce bir şeyi netleştirmem gerekiyor.\n\nHangi ortamda koşayım?\n1. Test\n2. Ön üretim\n\nYanıtını sohbete yazarsan testi hemen başlatırım.',
      },
    });
    pages['bekleme-baslamadi'] = wait({ since: String(NOW_SEC - WAIT_LIMIT_SEC) });
    pages['bekleme-logosuz'] = wait({}, null);
    pages['hata-404'] = renderErrorPage(
      404,
      'Koşu bulunamadı',
      '“run-x” kimliğiyle bir koşu kaydı yok. Kimliği denetleyin ya da koşunun oluşmasını bekleyin.',
      ORG,
    ).html;
  });
  afterAll(async () => {
    await browser?.close();
    if (shotDir && Object.keys(report).length > 0)
      writeFileSync(shotDir + '/karsitlik.json', JSON.stringify(report, null, 1));
  });

  /** İzleme sayfası: durum ve kare sahte (yalnız bu testte); sayfa ağa çıkmaz. */
  async function openWatch(page: Page, question: object | null): Promise<void> {
    const { html } = renderWatchPage({
      runId: 'run-4',
      title: 'Favorilere ekleme ve sepet akışı',
      frameUrl: '/f/run-4?x=1',
      statusUrl: '/w/run-4?x=1&s=1',
      answerUrl: '/w/run-4/answer?x=1',
      reportUrl: '/r/run-4?x=1',
      intervalMs: 1000,
      brand: ORG,
    });
    const frame = await page.screenshot({ clip: { x: 0, y: 0, width: 320, height: 200 } });
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/w/run-4' && url.searchParams.has('s'))
        return route.fulfill({
          json: { ...WATCH_STATUS, questions: question ? [question] : [] },
        });
      if (url.pathname === '/w/run-4')
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
      if (url.pathname === '/f/run-4')
        return route.fulfill({
          contentType: 'image/png',
          body: frame,
          headers: { 'x-frame-sequence': '1', 'x-frame-captured-at': new Date().toISOString() },
        });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://mcp.test/w/run-4');
    await expect
      .poll(() => page.locator('#statetext').textContent())
      .toBe(question ? 'Yanıt bekliyor' : 'Canlı');
    await expect.poll(() => page.locator('#cases li').count()).toBe(4);
    if (question) await expect.poll(() => page.locator('#qitems .item').count()).toBeGreaterThan(0);
  }

  const WATCH: Record<string, object | null> = {
    izleme: null,
    'izleme-soru': WATCH_QUESTION,
    'izleme-onay': INSTANT_QUESTION,
  };
  const NAMES = [
    'bekleme',
    'bekleme-sirada',
    'bekleme-calisiyor',
    'bekleme-yanit',
    'bekleme-baslamadi',
    'bekleme-logosuz',
    'liste',
    'hata',
    'hata-404',
    ...Object.keys(WATCH),
  ];
  for (const scheme of ['dark', 'light'] as const)
    for (const width of [1280, 390])
      it(
        scheme +
          ' tema, ' +
          width +
          ' px: taşma yok, başlık tek satır, hedefler ≥ 40 px, karşıtlık AA',
        async (ctx) => {
          if (browser === null) return ctx.skip();
          const low: Array<Measured & { page: string }> = [];
          for (const name of NAMES) {
            const page = await browser.newPage({
              viewport: { width, height: width === 390 ? 844 : 800 },
              colorScheme: scheme,
            });
            try {
              if (name in WATCH) await openWatch(page, WATCH[name]!);
              else await page.setContent(pages[name]!);
              const label = name + ' / ' + scheme + ' / ' + width;
              const seen = await page.evaluate(inspect);
              if (shotDir)
                await page.screenshot({
                  path: shotDir + '/' + name + '-' + width + '-' + scheme + '.png',
                  fullPage: true,
                });
              report[label] = seen.contrast;
              expect(seen.scrollWidth, label).toBeLessThanOrEqual(seen.innerWidth);
              expect(seen.header, label).not.toBeNull();
              expect(seen.header!.height, label).toBeLessThanOrEqual(56);
              expect(seen.header!.oneRow, label).toBe(true);
              if (name === 'bekleme-logosuz') expect(seen.header!.logo, label).toBe(0);
              else expect(seen.header!.logo, label).toBeGreaterThan(40);
              expect(seen.small, label).toEqual([]);
              low.push(
                ...seen.contrast.filter((c) => c.ratio < c.need).map((c) => ({ page: name, ...c })),
              );
              expect(seen.contrast.length, label).toBeGreaterThan(3);
            } finally {
              await page.close();
            }
          }
          expect(low).toEqual([]);
        },
        90_000,
      );

  /** Studio'nun rapor dosyasından yalnız zemini etkileyen kurallar (`reports/html-view.ts`). */
  const reportFile = (height: number): string =>
    '<!DOCTYPE html><html lang="tr"><head><style>' +
    ':root{color-scheme:light dark;--bg:#f7f6f3}@media(prefers-color-scheme:dark){:root{--bg:#111214}}' +
    'body{margin:0;background:var(--bg)}.marka{height:52px}p{margin:0}' +
    '.ust{position:sticky;top:0;height:66px;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(14px)}' +
    '</style></head><body><div class="marka"></div><div class="ust"></div><p style="height:' +
    height +
    'px"></p></body></html>';

  it('rapor: yapışkan şerit zeminde ayrı bir bant bırakmaz (en üstte ve kaydırınca); ışıma uzun raporda da görünür', async (ctx) => {
    if (browser === null) return ctx.skip();
    for (const scheme of ['dark', 'light'] as const)
      for (const [height, scroll] of [
        [1400, 0],
        [6000, 0],
        [6000, 2500],
      ] as const) {
        const page = await browser.newPage({
          viewport: { width: 1280, height: 800 },
          colorScheme: scheme,
        });
        try {
          await page.setContent(
            reportFile(height).replace('</head>', () => READER_BACKDROP_STYLE + '</head>'),
          );
          await page.evaluate((y) => scrollTo(0, y), scroll);
          const png = (await page.screenshot()).toString('base64');
          const seen = await page.evaluate(async (data) => {
            const image = new Image();
            image.src = 'data:image/png;base64,' + data;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const pen = canvas.getContext('2d')!;
            pen.drawImage(image, 0, 0);
            const column = (x: number) => pen.getImageData(x, 0, 1, image.height).data;
            // Alt alta iki pikselin en büyük renk farkı: bandın kenarı burada sıçrar.
            let jump = 0;
            for (const x of [6, 60, 640, 1024, 1270]) {
              const c = column(x);
              for (let i = 4; i < c.length; i++)
                if (i % 4 !== 3) jump = Math.max(jump, Math.abs(c[i]! - c[i - 4]!));
            }
            const at = (x: number, y: number) => Array.from(column(x).slice(y * 4, y * 4 + 3));
            return { jump, glow: at(6, 60), plain: at(640, 790) };
          }, png);
          const label = scheme + ' / ' + height + ' / ' + scroll;
          expect(seen.jump, label).toBeLessThanOrEqual(1);
          expect(seen.glow, label).not.toEqual(seen.plain);
        } finally {
          await page.close();
        }
      }
  }, 60_000);
});
