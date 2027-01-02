/**
 * HTTP düzeyi: sahte bir Studio'ya karşı rapor sayfaları, imzalı bağlantılar, medya ucu ve
 * araç dönüşleri. Sahte Studio gerçek Studio gibi bayt aralığı (Range) desteklemez.
 */
import { chromium } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { READER_BACKDROP_STYLE } from '../src/shell.js';
import type { Json } from '../src/findings.js';
import { outcome } from './outcome.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

const env = { id: 'e1', name: 'deneme ortamı', baseUrl: 'https://test.ornek.invalid', kind: 'web' };
const VERDICT_LABEL: Json = { passed: 'Geçti', failed: 'Başarısız', inconclusive: 'Belirsiz' };
/**
 * `verdict` raporun kararıdır (K-453). Ajan her koşuda "geçti" demiş olsun: hiçbir yüz onun
 * beyanını (`result`) göstermez.
 */
const mkRun = (id: string, conv: string, jiraKey: string | null, verdict: string, at: string) => ({
  id,
  conversationId: conv,
  jiraKey,
  title: `${id} başlığı`,
  task: 'görev',
  state: 'completed',
  result: 'passed',
  verdict,
  verdictLabel: VERDICT_LABEL[verdict] as string,
  verdictSource: 'agent',
  agentVerdict: { verdict: 'passed', notes: 'not', evidenceRefs: [] },
  agents: [{ id: 'ui-test-expert', name: 'UI', version: '1' }],
  skills: [],
  environment: env,
  counts: { total: 5, passed: 1, failed: 2, blocked: 1, inconclusive: 1, error: 0 },
  summary: 'Özet. Authorization: Bearer sizdirilmamasigerekendeger1 kullanıldı.',
  createdAt: at,
  startedAt: at,
  finishedAt: at,
  durationMs: 61_000,
});
const RUNS = [
  mkRun('run-a', 'conv-1', 'xyz-12', 'failed', '2026-12-24T10:00:00.000Z'),
  mkRun('run-b', 'conv-2', 'XYZ-12', 'passed', '2026-12-24T11:00:00.000Z'),
  mkRun('run-c', 'conv-3', 'ACR-7', 'passed', '2026-12-24T12:00:00.000Z'),
];
/** K-390 (madde 12): Studio'nun "Kısmen geçti" dediği koşu (kayıtta `partialPass`); listelerde yok. */
const PARTIAL = {
  ...mkRun('run-p', 'conv-p', null, 'inconclusive', '2026-12-24T13:00:00.000Z'),
  agentVerdict: { verdict: 'partial', notes: 'iPhone yoktu', evidenceRefs: [] },
  counts: { total: 2, passed: 1, failed: 0, blocked: 1, inconclusive: 0, error: 0 },
  verdictLabel: 'Kısmen geçti',
  partialPass: true,
};
/** Aynı koşu, Studio adı vermeden (başarısız testi olan kısmi koşu böyle gelir). */
const PLAIN = {
  ...PARTIAL,
  id: 'run-q',
  conversationId: 'conv-q',
  verdictLabel: 'Belirsiz',
  partialPass: undefined,
};
const CASES = [
  { id: 'c1', index: 0, title: 'geçen kriter', kind: 'ui', result: 'passed', state: 'completed' },
  {
    id: 'c2',
    index: 1,
    title: 'yetkisiz kullanıcı kaydı görebiliyor',
    kind: 'security',
    result: 'failed',
    expected: '403 beklenir',
    resultReason: '200 döndü <script>alert(1)</script>',
    verification: { classification: 'product_defect', reproducibility: '3/3' },
  },
  {
    id: 'c3',
    index: 2,
    title: 'negatif sıra kabul ediliyor',
    kind: 'api',
    result: 'failed',
    hasDefect: true,
  },
  {
    id: 'c4',
    index: 3,
    title: 'veri yok',
    kind: 'ui',
    result: 'inconclusive',
    resultReason: 'veri bulunamadı',
  },
  {
    id: 'c5',
    index: 4,
    title: 'panel girişi',
    kind: 'ui',
    result: 'blocked',
    resultReason: 'giriş /hata sayfasına düştü',
  },
];
const shot = (n: number, extra: object = {}) => ({
  id: `shot-${n}`,
  type: 'screenshot',
  title: `ekran ${n}`,
  mediaType: 'image/png',
  sizeBytes: PNG.length,
  stepId: n <= 2 ? `s${n}` : null,
  caseId: null,
  missing: false,
  sensitive: false,
  createdAt: '2026-12-24T10:00:10.000Z',
  ...extra,
});
const EVIDENCE = [
  ...Array.from({ length: 8 }, (_, i) => shot(i + 1)),
  shot(9, { sensitive: true }),
  shot(10, { missing: true }),
  {
    id: 'vid-1',
    type: 'video',
    title: 'koşu videosu',
    mediaType: 'video/mp4',
    sizeBytes: VIDEO.length,
    missing: false,
    sensitive: false,
    metadata: { startedAt: '2026-12-24T10:00:00.000Z' },
    createdAt: '2026-12-24T10:01:00.000Z',
  },
  {
    id: 'log-1',
    type: 'log',
    title: 'günlük',
    mediaType: 'text/plain',
    sizeBytes: 10,
    missing: false,
    sensitive: false,
  },
];
const STEPS = [
  {
    id: 's1',
    index: 0,
    tool: 'browser:navigate',
    title: 'navigate: /giris',
    status: 'succeeded',
    startedAt: '2026-12-24T10:00:05.000Z',
    durationMs: 900,
    evidenceIds: ['shot-1'],
  },
  {
    id: 's2',
    index: 1,
    tool: 'browser:click',
    title: 'click: Kaydet',
    status: 'failed',
    error: 'zaman aşımı',
    startedAt: '2026-12-24T10:00:21.000Z',
    durationMs: 2100,
    evidenceIds: ['shot-2'],
  },
  {
    id: 's3',
    index: 2,
    tool: 'http:get',
    title: 'get: /api/x token=cokgizlideger',
    status: 'succeeded',
    startedAt: '2026-12-24T10:00:40.000Z',
    durationMs: 120,
    evidenceIds: [],
  },
];
const ASSERTIONS = [
  {
    id: 'a1',
    caseId: 'c2',
    stepId: 's2',
    type: 'http_status',
    description: 'durum 403',
    expected: 403,
    actual: 200,
    status: 'failed',
    source: 'server',
    evidenceIds: ['shot-3'],
  },
];

/** K-387: Studio'nun kendi raporundan `get_report`'a geçenler (yalnız run-a; ötekinde uç yok). */
const SUMMARY_TEXT =
  'run-a başlığı\nOrtam: deneme ortamı\n\nBAŞARISIZ TESTLER (1)\n\n1. [Web] yetkisiz kullanıcı kaydı görebiliyor';
/** K-445: koşunun baktığı kaynaklar, Studio'nun raporundaki haliyle. */
const REPORT_SOURCES = [
  {
    id: 'a-31001',
    issueKey: 'SRC-1',
    kind: 'sheet',
    origin: 'attachment',
    name: 'fiyat-tablosu.xlsx',
    state: 'read',
    reason: null,
    format: 'xlsx',
    sizeBytes: 5120,
  },
  {
    id: 'f-1',
    issueKey: 'SRC-1',
    kind: 'figma',
    origin: 'description',
    name: 'Odeme Akisi',
    state: 'unreadable',
    reason: 'not_connected',
    sizeBytes: null,
  },
];
const REPORT = {
  run: {
    appVersions: [{ platform: 'ios', version: '4.2.0 (318)', source: 'device' }],
    devices: [{ platform: 'ios', name: 'iPhone 17', osVersion: '26.1', kind: 'simulator' }],
    sources: REPORT_SOURCES,
  },
  failureSummaryText: SUMMARY_TEXT,
  // K-396: said once by Studio; the server hands the sentence on.
  environmentIssue: {
    code: 'browser_unavailable',
    caseIds: ['c1', 'c2'],
    text: 'Test tarayıcısı açılmadı. Ortam sorunu; 2 senaryo koşulmadı.',
  },
  cases: [
    { id: 'c1', result: 'passed' },
    {
      id: 'c2',
      platform: 'web',
      testType: 'functional',
      summary: 'Kayıt yetkisiz kullanıcıya açılıyor.',
      actual: 'Kayıt sayfası açıldı.',
      steps: ['Yetkisiz hesapla gir.', 'Kaydın adresini aç.'],
      // Rapora ait, bu araçta zaten başka adla dönen alanlar karışmaz.
      resultReason: 'raporun gerekçesi',
      category: 'product_defect',
    },
    { id: 'c4', platform: 'ios', productQuestion: 'Boş liste ne göstermeli?' },
  ],
};
const REPORT_FILE = '<!doctype html><title>run-a</title><p>tek dosya</p>';

/** K-389: Studio'nun tek dosyalık raporu, sayfa olarak (indirme sorgusu olmadan) istenince. */
const READER_FILE =
  '<!doctype html><html><head><title>run-a</title></head>\n<body>\n<main>okur düzeni</main></body></html>';
const READER_SERVED = READER_FILE.replace('</head>', () => `${READER_BACKDROP_STYLE}</head>`);
/** null: Studio bu raporu sayfa olarak vermiyor (eski sahte davranış). */
let reader: { final: boolean; video: boolean } | null = null;
/** Özet (kararı o taşır) o an okunamıyor. */
let summaryDown = false;

/**
 * K-395: doluysa sahte Studio ortak kurulumdaki gibi davranır: kişisiz hizmet başlığı (ya da
 * kişi adına ortak sır) taşımayan her okumayı reddeder.
 */
let demand: string | null = null;
const SHARED_SECRET = 'ortak-kurulum-sirri-0123456789abcdef';
let studioUrl = '';

let studio: Server;
let mcp: Server;
let base = '';
const seen: string[] = [];

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(`${req.method} ${url.pathname}`);
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const p = url.pathname;
    if (
      demand !== null &&
      req.headers['x-studio-delegate-service'] !== demand &&
      req.headers['x-studio-delegate-secret'] !== demand
    )
      return json(
        { error: { message: 'Şirket girişinden geçmeden gelen istek kabul edilmez' } },
        401,
      );
    if (p === '/api/test-runs') {
      const conv = url.searchParams.get('conversationId');
      return json({
        items: RUNS.filter((r) => !conv || r.conversationId === conv),
        hasMore: false,
        nextCursor: null,
      });
    }
    const asked = /^\/api\/conversations\/([^/]+)\/outcome$/.exec(p);
    if (asked) return json(outcome(RUNS.filter((r) => r.conversationId === asked[1])));
    if (p === '/api/test-runs/run-a/report.json') return json(REPORT);
    if (p === '/api/test-runs/run-p/report.json')
      return json({ verdict: { overall: 'inconclusive', label: 'Kısmen geçti' }, cases: [] });
    if (p === '/api/test-runs/run-a/report.html' && url.search === '?download=1') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; img-src data:; sandbox",
      });
      return res.end(REPORT_FILE);
    }
    if (p === '/api/test-runs/run-a/report.html' && url.search === '' && reader !== null) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy':
          "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
      });
      return res.end(READER_FILE);
    }
    const m = /^\/api\/test-runs\/([^/]+)(\/\w+)?$/.exec(p);
    if (m) {
      const run = [...RUNS, PARTIAL, PLAIN].find((r) => r.id === m[1]);
      if (!run) return json({ error: { message: 'yok' } }, 404);
      const mine = run.id === 'run-a';
      // Kararı koşu kaydı değil, liste ve özet taşır.
      const { verdict, verdictLabel, ...record } = run;
      if (m[2] === '/summary' && summaryDown) return json({ error: { message: 'kapalı' } }, 503);
      if (!m[2]) return json({ run: record, cases: mine ? CASES : [CASES[0]] });
      if (m[2] === '/summary')
        return json({
          verdict: reader?.final === false ? 'in_progress' : verdict,
          verdictLabel: reader?.final === false ? 'Koşu sürüyor' : verdictLabel,
          verdictReason: null,
          // K-395: a run on its way says so in its state too (what the live page looks at).
          run: reader?.final === false ? { ...record, state: 'running' } : record,
          final: reader?.final ?? true,
          counts: run.counts,
          durationMs: run.durationMs,
          environmentName: env.name,
          cases: mine
            ? CASES.map((c) => ({ ...c, reason: (c as Json).resultReason ?? null }))
            : [CASES[0]],
          steps: { total: 3, failed: 1 },
          evidence: { total: 12, totalBytes: 2048, byType: { screenshot: 10, video: 1, log: 1 } },
          assertions: { total: 1, failed: 1 },
        });
      if (m[2] === '/steps') return json({ items: mine ? STEPS : [], hasMore: false });
      if (m[2] === '/evidence')
        return json({
          items: !mine
            ? []
            : reader !== null && !reader.video
              ? EVIDENCE.filter((item) => (item as Json).type !== 'video')
              : EVIDENCE,
          hasMore: false,
        });
      if (m[2] === '/assertions') return json({ items: mine ? ASSERTIONS : [], hasMore: false });
    }
    const e = /^\/api\/evidence\/([^/]+)\/content$/.exec(p);
    if (e) {
      const ev = EVIDENCE.find((x) => x.id === e[1]);
      if (!ev) return json({ error: { message: 'yok' } }, 404);
      const buf = ev.type === 'video' ? VIDEO : ev.type === 'log' ? Buffer.from('günlük') : PNG;
      res.writeHead(200, { 'content-type': ev.mediaType, 'content-length': String(buf.length) });
      return res.end(buf);
    }
    json({ error: { message: 'yok' } }, 404);
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  const studioBase = `http://127.0.0.1:${(studio.address() as AddressInfo).port}`;
  studioUrl = studioBase;
  mcp = createServer(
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
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
});

async function tool(name: string, args: object): Promise<Json> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const raw = await res.text();
  expect(raw).not.toContain(TOKEN);
  const line = /^data: (.*)$/m.exec(raw);
  const envelope = JSON.parse(line ? line[1] : raw);
  return JSON.parse(envelope.result.content[0].text);
}
/** Dış taban adresli bağlantıyı sınanan sunucuya çevirir. */
const local = (url: string) => url.replace('https://rapor.ornek.invalid', base);
const mediaUrls = (html: string) =>
  [...new Set(html.match(/\/m\/[\w-]+\?e=\d+&amp;k=[\w-]+/g) ?? [])].map((u) =>
    u.replace(/&amp;/g, '&'),
  );

describe('araç dönüşleri', () => {
  it('get_report: rapor adresleri, bulgular ve iş sonu soruları döner; adresler ana belirteci taşımaz', async () => {
    const d = await tool('get_report', { runId: 'run-a' });
    expect(d.reportUrl).toMatch(/^https:\/\/rapor\.ornek\.invalid\/r\/run-a\?e=\d+&k=[\w-]+$/);
    expect(d.conversationReportUrl).toContain('/c/conv-1?');
    expect(d.jiraReportUrl).toContain('/j/XYZ-12?');
    // K-395: tek bağlantı önerilir (sürerken watchUrl, bitince reportUrl).
    expect(d.reportNote).toContain('Kullanıcıya TEK bağlantı öner');
    expect(d.reportNote).toContain('koşu sürerken watchUrl');
    expect(d.reportNote).not.toContain('birleşik');
    expect(d.findings.map((f: Json) => f.severity)).toEqual([
      'KRİTİK',
      'YÜKSEK',
      'DOĞRULANAMADI',
      'DOĞRULANAMADI',
    ]);
    expect(d.nextActions.map((a: Json) => a.id)).toEqual([
      'jira_comment',
      'jira_bugs',
      'security_handoff',
    ]);
    expect(d.nextActions.every((a: Json) => a.requiresExplicitApproval === true)).toBe(true);
    expect(d.nextActionsNote).toContain('Jira’ya yazmaz');
    const bugs = d.nextActions[1].draft.issues;
    expect(bugs).toHaveLength(1);
    // K-395: iş sonu metinlerindeki "Rapor" bu koşunun kendi raporudur (yeni düzen).
    expect(bugs[0].description).toContain('/r/run-a?');
    expect(bugs[0].description).not.toContain('/j/XYZ-12?');
    expect(d.nextActions[0].draft.body).toContain('/r/run-a?');
    expect(d.nextActions[0].draft.body).not.toContain('/j/XYZ-12?');
  });

  it('K-387 get_report: hata özeti Studio’nun metnidir; testler rapor alanlarını taşır', async () => {
    const d = await tool('get_report', { runId: 'run-a' });
    expect(d.failureSummaryText).toBe(SUMMARY_TEXT);
    expect(d.environmentIssue).toBe('Test tarayıcısı açılmadı. Ortam sorunu; 2 senaryo koşulmadı.');
    // K-399: the sentence is Studio's whatever the cause; the server hands it on as it is.
    const saved = REPORT.environmentIssue;
    const unreachable =
      'Studio sunucusu test sitesine ulaşamadı: https://test.example.test, bağlantı reddedildi. Ortam sorunu (ağ izni, VPN ya da adres); hiçbir senaryo koşulmadı.';
    REPORT.environmentIssue = { code: 'environment_unreachable', caseIds: [], text: unreachable };
    try {
      expect((await tool('get_report', { runId: 'run-a' })).environmentIssue).toBe(unreachable);
    } finally {
      REPORT.environmentIssue = saved;
    }
    expect(d.appVersions).toEqual(REPORT.run.appVersions);
    expect(d.devices).toEqual(REPORT.run.devices);
    const byId = Object.fromEntries(d.cases.map((c: Json) => [c.id, c]));
    expect(byId.c2).toMatchObject({
      result: 'failed',
      reason: '200 döndü <script>alert(1)</script>',
      platform: 'web',
      testType: 'functional',
      summary: 'Kayıt yetkisiz kullanıcıya açılıyor.',
      actual: 'Kayıt sayfası açıldı.',
      steps: ['Yetkisiz hesapla gir.', 'Kaydın adresini aç.'],
    });
    expect(byId.c2).not.toHaveProperty('category');
    expect(byId.c4.productQuestion).toBe('Boş liste ne göstermeli?');
    // Kayıtta olmayan alan boş değerle de dönmez.
    for (const key of ['platform', 'testType', 'summary', 'actual', 'steps', 'productQuestion'])
      expect(byId.c1).not.toHaveProperty(key);
  });

  it('K-445 get_report: koşunun baktığı kaynaklar Studio raporundan aynen gelir', async () => {
    const d = await tool('get_report', { runId: 'run-a' });
    expect(d.sources).toEqual(REPORT_SOURCES);
  });

  it('K-387 get_report: Studio raporu veremezse dönüş onsuz, eskisi gibi kalır', async () => {
    const d = await tool('get_report', { runId: 'run-b' });
    expect(d).toMatchObject({
      verdict: 'passed',
      failureSummaryText: null,
      appVersions: [],
      devices: [],
      sources: [],
    });
    expect(d.cases).toHaveLength(1);
    expect(d.reportUrl).toContain('/r/run-b?');
  });

  it('K-390 get_report / get_run_status: Studio "Kısmen geçti" diyorsa sonucun adı odur; rapor sayfası da öyle yazar', async () => {
    const d = await tool('get_report', { runId: 'run-p' });
    // Kayıt değişmez; yalnız insana söylenecek ad gelir.
    expect(d).toMatchObject({ verdict: 'inconclusive', verdictLabel: 'Kısmen geçti' });
    expect(JSON.stringify(d)).not.toMatch(/sonuçsuz|belirsiz/i);
    const status = await tool('get_run_status', { runId: 'run-p' });
    expect(status).toMatchObject({ verdict: 'inconclusive', verdictLabel: 'Kısmen geçti' });
    const html = await (await fetch(local(d.reportUrl))).text();
    expect(html).toContain('KISMEN GEÇTİ');
    expect(html).not.toContain('SONUÇSUZ');
    expect(html).not.toContain('KOŞULLU');
    expect(html).not.toContain('Kanıt koşu hükmü için yeterli bulunmadı');

    // Studio o adı vermediyse (ör. başarısız testi olan kısmi koşu) kararın kendi adı.
    const plain = await tool('get_report', { runId: 'run-q' });
    expect(plain).toMatchObject({ verdict: 'inconclusive', verdictLabel: 'Belirsiz' });
    expect((await tool('get_run_status', { runId: 'run-q' })).verdictLabel).toBe('Belirsiz');
    const plainHtml = await (await fetch(local(plain.reportUrl))).text();
    expect(plainHtml).toContain('BELİRSİZ');
    expect(plainHtml).not.toContain('KISMEN GEÇTİ');
  });

  it('K-453: ajanın "geçti" beyanı hiçbir yüzde sonuç olmaz; karar raporundur', async () => {
    const d = await tool('get_report', { runId: 'run-a' });
    expect(d).toMatchObject({ verdict: 'failed', verdictLabel: 'Başarısız' });
    const html = await (await fetch(local(d.reportUrl))).text();
    expect(html).toContain(
      'Koşu hükmü</div><span class="pill fail"><span class="dot"></span>BAŞARISIZ</span>',
    );
  });

  it('K-453: karar okunamadığında rapor sayfası bunu söyler, ajanın beyanını göstermez', async () => {
    const { reportUrl } = await tool('get_report', { runId: 'run-a' });
    const { conversationReportUrl } = await tool('get_run_status', { runId: 'run-a' });
    summaryDown = true;
    try {
      const html = await (await fetch(local(reportUrl))).text();
      expect(html).toContain(
        'Koşu hükmü</div><span class="pill warn"><span class="dot"></span>KARAR OKUNAMADI</span>',
      );
      expect(html).toContain('kararı okunamadı');
      expect(html).not.toContain('Koşu sürüyor');
      const all = await (await fetch(local(conversationReportUrl) + '&gorunum=kayit')).text();
      expect(all).toContain('En az bir koşunun kararı okunamadı');
      expect(all).not.toContain('Bütün koşular geçti');
      expect(all).not.toContain('SÜRÜYOR');
    } finally {
      summaryDown = false;
    }
  });

  it('get_run_status: aynı adresler ve sorular; Jira işine bağlı olmayan koşuda soru yok', async () => {
    const a = await tool('get_run_status', { runId: 'run-a' });
    expect(a.reportUrl).toContain('/r/run-a?');
    expect(a.jiraKey).toBe('xyz-12');
    expect(a.nextActions).toHaveLength(3);
    const byConv = await tool('get_run_status', { conversationId: 'conv-2' });
    expect(byConv.runId).toBe('run-b');
    expect(byConv.findings).toEqual([]);
    expect(byConv.nextActions.map((x: Json) => x.id)).toEqual(['jira_comment']);
  });

  it('sunucu Studio’ya yalnız okur: araçlar ve raporlar hiçbir yazma isteği göndermez', () => {
    expect(seen.filter((s) => !s.startsWith('GET '))).toEqual([]);
  });
});

describe('rapor sayfaları ve bağlantı kapsamı', () => {
  let links: Record<string, string>;
  let html = '';

  beforeAll(async () => {
    links = await tool('get_report', { runId: 'run-a' });
    html = await (await fetch(local(links.reportUrl))).text();
  });

  it('koşu raporu: bütün ekran görüntüleri medya ucundan; hassas ve kayıp kanıt bağlanmaz; görsel gömülmez', () => {
    const ids = mediaUrls(html)
      .map((u) => /\/m\/([\w-]+)/.exec(u)![1])
      .sort();
    expect(ids).toEqual([
      'shot-1',
      'shot-2',
      'shot-3',
      'shot-4',
      'shot-5',
      'shot-6',
      'shot-7',
      'shot-8',
      'vid-1',
    ]);
    expect(html).not.toContain('shot-9');
    expect(html).not.toContain('shot-10');
    expect(html).not.toMatch(/data:image\/png;base64,[A-Za-z0-9+/]{200,}"\s+alt="ekran/);
    expect(html).toContain('1 kanıt hassas işaretli olduğu için rapora alınmadı.');
    expect(html).toContain('1 kanıt dosyası Studio kaydında kayıp.');
  });

  it('koşu raporu: bulgular, kapsam tablosu, koşulamayanlar, video bölümleri, TSİ saat', () => {
    expect(html).toContain('<span class="tag crit">KRİTİK</span>');
    expect(html).toContain('403 beklenir');
    expect(html).toContain('Kabul kriterleri kapsamı');
    expect(html).toContain('Koşulamayan senaryolar ve nedeni');
    expect(html).toContain('giriş /hata sayfasına düştü');
    expect(html).toContain('data-t="5"');
    expect(html).toContain('data-t="21"');
    expect(html).not.toContain('Bölüm zamanları yaklaşıktır');
    expect(html).toContain('24.12.2026 13:00 TSİ');
    expect(html).toContain('prefers-color-scheme:dark');
  });

  it('koşu raporu: sır maskelenir, HTML kaçışlanır, ana belirteç sayfada yoktur', () => {
    expect(html).not.toContain(TOKEN);
    expect(html).not.toContain('sizdirilmamasigerekendeger1');
    expect(html).not.toContain('cokgizlideger');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('yanıt başlıkları: önbellek yok, sıkı içerik güvenliği, gömülemez', async () => {
    const res = await fetch(local(links.reportUrl));
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).toContain("media-src 'self'");
    expect(csp).toMatch(/script-src 'nonce-[^']+'/);
  });

  it('kapsamlı bağlantı yalnız kendi hedefini açar', async () => {
    const status = async (u: string, headers: Record<string, string> = {}) =>
      (await fetch(u, { headers })).status;
    expect(await status(local(links.reportUrl))).toBe(200);
    expect(await status(local(links.reportUrl).replace('/r/run-a', '/r/run-b'))).toBe(401);
    expect(await status(local(links.reportUrl).replace('/r/run-a', '/c/conv-1'))).toBe(401);
    expect(await status(local(links.reportUrl).replace(/e=\d+/, 'e=1000000000'))).toBe(401);
    expect(await status(`${base}/r/run-a`)).toBe(401);
    expect(await status(`${base}/mcp`, { authorization: 'Bearer yanlis' })).toBe(401);
    // Kapsamlı bağlantı MCP'yi kullandırmaz.
    const k = /k=([\w-]+)/.exec(links.reportUrl)![1];
    expect(
      (
        await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(401);
    // Eski bağlantılar ve başlık hâlâ çalışır.
    expect(await status(`${base}/r/run-a?token=${TOKEN}`)).toBe(200);
    expect(await status(`${base}/r/run-a`, { authorization: `Bearer ${TOKEN}` })).toBe(200);
    expect(await status(`${base}/r/conv-1?by=conversation&token=${TOKEN}`)).toBe(200);
  });

  it('K-387 downloadUrl: Studio’nun tek dosyası olduğu gibi iner; bağlantı yalnız onu açar', async () => {
    expect(links.downloadUrl).toMatch(
      /^https:\/\/rapor\.ornek\.invalid\/d\/run-a\?e=\d+&k=[\w-]+$/,
    );
    const res = await fetch(local(links.downloadUrl));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(REPORT_FILE);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="jarqa-rapor-run-a.html"',
    );
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const status = async (u: string) => (await fetch(u)).status;
    // İmza hedefe ve kapsama bağlı: başka koşunun dosyası, rapor sayfası, imzasız adres açılmaz.
    expect(await status(local(links.downloadUrl).replace('/d/run-a', '/d/run-b'))).toBe(401);
    expect(await status(local(links.downloadUrl).replace('/d/run-a', '/r/run-a'))).toBe(401);
    expect(await status(local(links.reportUrl).replace('/r/run-a', '/d/run-a'))).toBe(401);
    expect(await status(`${base}/d/run-a`)).toBe(401);
    // Studio'nun vermediği dosya boş ya da yarım inmez.
    const gone = await tool('get_report', { runId: 'run-b' });
    expect(await status(local(gone.downloadUrl))).toBe(404);
  });

  it('daha geniş rapora bağlantı yalnız ana belirteçle açılan sayfada görünür', async () => {
    expect(html).not.toContain('birleşik raporu →');
    const master = await (await fetch(`${base}/r/run-a?token=${TOKEN}`)).text();
    expect(master).toContain('XYZ-12 işinin birleşik raporu →');
    expect(master).not.toContain(TOKEN);
  });

  it('medya: imzalı adresle açılır, bayt aralığı verir; ana belirteç ya da bozuk imza yetmez; görsel / video dışı tür çıkmaz', async () => {
    const urls = mediaUrls(html);
    const img = `${base}${urls.find((u) => u.includes('/m/shot-1'))}`;
    const res = await fetch(img);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);

    const vid = `${base}${urls.find((u) => u.includes('/m/vid-1'))}`;
    const part = await fetch(vid, { headers: { range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(Buffer.from(await part.arrayBuffer()).equals(VIDEO.subarray(100, 200))).toBe(true);
    const suffix = await fetch(vid, { headers: { range: 'bytes=-10' } });
    expect(suffix.headers.get('content-range')).toBe('bytes 990-999/1000');
    expect((await fetch(vid, { headers: { range: 'bytes=5000-' } })).status).toBe(416);

    expect((await fetch(`${base}/m/shot-1?token=${TOKEN}`)).status).toBe(401);
    expect(
      (await fetch(`${base}/m/shot-1`, { headers: { authorization: `Bearer ${TOKEN}` } })).status,
    ).toBe(401);
    expect((await fetch(img.replace('/m/shot-1', '/m/shot-9'))).status).toBe(401);
    expect((await fetch(img.replace('/m/shot-1', '/m/log-1'))).status).toBe(401);
  });

  it('K-395: Jira işinin bağlantısı koşuların kısa listesini açar (ad, sonuç, "Raporu aç"); eski birleşik sayfa değil', async () => {
    const res = await fetch(local(links.jiraReportUrl), { redirect: 'manual' });
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('XYZ-12 · test raporları');
    expect(page).not.toContain('birleşik test raporu');
    expect(page).not.toContain('class="rcard"');
    expect(page).toContain('run-a başlığı');
    expect(page).toContain('run-b başlığı');
    expect(page).not.toContain('run-c başlığı');
    expect(page).toContain('<span class="pill fail"><span class="dot"></span>BAŞARISIZ</span>');
    const opens = [...page.matchAll(/<a class="rl-o" href="([^"]+)">Raporu aç<\/a>/g)].map((m) =>
      m[1]!.replace(/&amp;/g, '&'),
    );
    expect(opens).toHaveLength(2);
    expect(opens.every((href) => /^\/r\/run-[ab]\?e=\d+&k=[\w-]+$/.test(href))).toBe(true);
    // En yeni koşu üstte.
    expect(page.indexOf('run-b başlığı')).toBeLessThan(page.indexOf('run-a başlığı'));
    expect(page).not.toContain(TOKEN);
    expect(page).not.toContain('sizdirilmamasigerekendeger1');
    expect(page).not.toContain('gorunum=kayit');
    // Listedeki bağlantı gerçekten o koşuyu açar.
    expect((await fetch(`${base}${opens[0]}`)).status).toBe(200);
    // İmza kuralı aynı: imzasız ya da başka işin imzasıyla açılmaz.
    const code = async (u: string) => (await fetch(u, { redirect: 'manual' })).status;
    expect(await code(local(links.jiraReportUrl).replace(/\?.*$/, ''))).toBe(401);
    expect(await code(local(links.jiraReportUrl).replace('/j/XYZ-12', '/j/XYZ-13'))).toBe(401);
  });

  it('birleşik rapor (Jira işi) yalnız ?gorunum=kayit ile: anahtarın bütün koşuları, harf büyüklüğünden bağımsız; başka işin koşusu girmez', async () => {
    const page = await (await fetch(local(links.jiraReportUrl) + '&gorunum=kayit')).text();
    expect(page).toContain('XYZ-12 · birleşik test raporu');
    expect(page.match(/class="rcard"/g)).toHaveLength(2);
    expect(page).toContain('run-a başlığı');
    expect(page).toContain('run-b başlığı');
    expect(page).not.toContain('run-c başlığı');
    expect(page).toContain('<span class="pill fail"><span class="dot"></span>BAŞARISIZ</span>');
    expect(page).toContain('<a href="#run-1">Koşu 1</a>');
    expect(page).toMatch(/href="\/r\/run-b\?e=\d+&amp;k=[\w-]+"/);
    expect(page).not.toContain(TOKEN);
    expect(page).not.toContain('sizdirilmamasigerekendeger1');
    // Sayfadaki koşu bağlantısı gerçekten o koşuyu açar.
    const runB = /href="(\/r\/run-b\?e=\d+&amp;k=[\w-]+)"/.exec(page)![1].replace(/&amp;/g, '&');
    expect((await fetch(`${base}${runB}`)).status).toBe(200);
  });

  it('K-395: tek koşulu konuşmanın bağlantısı doğrudan o koşunun raporuna gider; olmayan hedefler', async () => {
    const hop = await fetch(local(links.conversationReportUrl), { redirect: 'manual' });
    expect(hop.status).toBe(302);
    const to = hop.headers.get('location')!;
    expect(to).toMatch(/^\/r\/run-a\?e=\d+&k=[\w-]+$/);
    expect(to).not.toContain(TOKEN);
    expect(hop.headers.get('cache-control')).toBe('no-store');
    expect((await fetch(`${base}${to}`)).status).toBe(200);
    // Eski birleşik sayfa yalnız açıkça istenince.
    const conv = await fetch(local(links.conversationReportUrl) + '&gorunum=kayit');
    expect(conv.status).toBe(200);
    expect((await conv.text()).match(/class="rcard"/g)).toHaveLength(1);
    expect((await fetch(`${base}/j/YOK-1?token=${TOKEN}`)).status).toBe(404);
    expect((await fetch(`${base}/r/olmayan?token=${TOKEN}`)).status).toBe(404);
    expect((await fetch(`${base}/j/gecersiz anahtar?token=${TOKEN}`)).status).toBe(404);
  });
});

describe('K-395: koşusu henüz olmayan konuşmanın bağlantısı bekleme sayfasını açar', () => {
  const refreshOf = (html: string) =>
    /<meta http-equiv="refresh" content="3;url=([^"]+)">/.exec(html)?.[1]?.replace(/&amp;/g, '&');
  const get = (pathAndQuery: string) => fetch(`${base}${pathAndQuery}`, { redirect: 'manual' });

  it('kısa sayfada arka plan pencereyi bir kez doldurur, yinelenmez (gerçek tarayıcı)', async () => {
    const html = await (await get(`/c/conv-w?token=${TOKEN}`)).text();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      // The page refreshes itself; the picture is taken from the text as it was served.
      await page.setContent(html.replace(/<meta http-equiv="refresh"[^>]*>/i, ''));
      const seen = await page.evaluate(() => ({
        body: document.body.getBoundingClientRect().height,
        window: window.innerHeight,
        repeat: getComputedStyle(document.body).backgroundRepeat,
      }));
      expect(seen.body).toBeGreaterThanOrEqual(seen.window);
      expect(seen.repeat).toMatch(/^no-repeat(, no-repeat)*$/);
      if (process.env.STUDIO_TEST_SHOT_DIR)
        await page.screenshot({
          path: `${process.env.STUDIO_TEST_SHOT_DIR}/mcp-kisa-sayfa.png`,
        });
    } finally {
      await browser.close();
    }
  });

  it('koşu yokken "Test hazırlanıyor" (200), kendini 3 sn\'de bir yeniler; ilk açılış anı adreste taşınır', async () => {
    const before = Math.floor(Date.now() / 1000);
    const first = await get(`/c/conv-w?token=${TOKEN}`);
    expect(first.status).toBe(200);
    const page = await first.text();
    expect(page).toContain('Test hazırlanıyor');
    // A short page: the background fills the window once instead of repeating under the box.
    expect(page).toMatch(/body\{margin:0;min-height:100vh;min-height:100dvh;background:/);
    expect(page).toContain('background-repeat:no-repeat;');
    expect(page).not.toContain('Koşu bulunamadı');
    expect(page).not.toContain(TOKEN);
    expect(page).not.toContain('<script');
    const next = refreshOf(page)!;
    expect(next).toMatch(/^\/c\/conv-w\?e=\d+&k=[\w-]+&b=\d+$/);
    const since = Number(/&b=(\d+)$/.exec(next)![1]);
    expect(since).toBeGreaterThanOrEqual(before);
    // Yenilenen sayfa aynı başlangıcı taşır: süre baştan başlamaz.
    const again = await get(next);
    expect(again.status).toBe(200);
    expect(refreshOf(await again.text())).toMatch(new RegExp(`&b=${since}$`));
  });

  it('5 dakikada koşu oluşmazsa durur: "Test başlamadı", yenileme yok; sınır adresle uzatılamaz', async () => {
    const link = refreshOf(await (await get(`/c/conv-w?token=${TOKEN}`)).text())!;
    const at = (sec: number) => link.replace(/&b=\d+$/, `&b=${sec}`);
    const now = Math.floor(Date.now() / 1000);
    const late = await get(at(now - 300));
    expect(late.status).toBe(200);
    const stopped = await late.text();
    expect(stopped).toContain('Test başlamadı');
    expect(stopped).toContain('Sohbetteki yanıta bak');
    expect(refreshOf(stopped)).toBeUndefined();
    // Sınırın hemen öncesi hâlâ bekler.
    expect(refreshOf(await (await get(at(now - 290))).text())).toBeDefined();
    // Gelecekteki ya da okunmayan değer "şimdi" sayılır.
    for (const odd of [String(now + 9999), 'abc', '-5']) {
      const res = await get(link.replace(/&b=\d+$/, `&b=${odd}`));
      const b = Number(/&b=(\d+)$/.exec(refreshOf(await res.text())!)![1]);
      expect(b).toBeGreaterThanOrEqual(now);
      expect(b).toBeLessThanOrEqual(now + 5);
    }
  });

  it('koşu oluşunca aynı adres koşuya, koşu sürüyorsa canlı sayfaya götürür; imza kuralı aynı', async () => {
    const link = refreshOf(await (await get(`/c/conv-w?token=${TOKEN}`)).text())!;
    expect((await get(link.replace(/k=[\w-]+/, 'k=bozuk'))).status).toBe(401);
    expect((await get(link.replace('/c/conv-w', '/c/conv-1'))).status).toBe(401);
    // Jira işinde bekleme yok: koşusu olmayan iş bugünkü gibi 404.
    expect((await get(`/j/YOK-1?token=${TOKEN}`)).status).toBe(404);
    const waiting = { ...RUNS[0], id: 'run-w', conversationId: 'conv-w', jiraKey: null };
    (RUNS as Json[]).push(waiting);
    reader = { final: false, video: false };
    try {
      const hop = await get(link);
      expect(hop.status).toBe(302);
      const toRun = hop.headers.get('location')!;
      expect(toRun).toMatch(/^\/r\/run-w\?e=\d+&k=[\w-]+$/);
      const live = await get(toRun);
      expect(live.status).toBe(302);
      expect(live.headers.get('location')).toMatch(/^\/w\/run-w\?e=\d+&k=[\w-]+$/);
    } finally {
      reader = null;
      (RUNS as Json[]).splice((RUNS as Json[]).indexOf(waiting), 1);
    }
  });
});

describe('K-395: ortak kurulumda (Studio kimlik ister) kişiye verilen bağlantılar', () => {
  let shared: Server;
  let sharedBase = '';
  let links: Json = {};
  const at = (url: string) => url.replace('https://rapor.ornek.invalid', sharedBase);
  const open = (url: string) => fetch(at(url), { redirect: 'manual' });

  beforeAll(async () => {
    shared = createServer(
      createApp({
        studioBase: studioUrl,
        token: TOKEN,
        timeoutMs: 5000,
        publicBase: 'https://rapor.ornek.invalid',
        linkTtlSec: 3600,
        mediaTtlSec: 3600,
        identitySecret: SHARED_SECRET,
      }),
    );
    await new Promise<void>((r) => shared.listen(0, '127.0.0.1', r));
    sharedBase = `http://127.0.0.1:${(shared.address() as AddressInfo).port}`;
    // Bağlantılar araç dönüşünden alınır; sayfalar ondan sonra, Studio kimlik isterken açılır.
    const res = await fetch(`${sharedBase}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_report', arguments: { runId: 'run-a' } },
      }),
    });
    const raw = await res.text();
    const line = /^data: (.*)$/m.exec(raw);
    links = JSON.parse(JSON.parse(line ? line[1]! : raw).result.content[0].text);
  });
  afterAll(async () => {
    demand = null;
    await new Promise((r) => shared.close(r));
  });

  it('başlıksız okuma reddedilir (sahte Studio gerçekten kimlik istiyor)', async () => {
    // Sırrı bilmeyen kurulumun bağlantısı: sayfa Studio'dan okuyamaz, 502 (eski davranış buydu).
    const plain = await tool('get_report', { runId: 'run-a' });
    demand = SHARED_SECRET;
    try {
      expect((await fetch(`${studioUrl}/api/test-runs`)).status).toBe(401);
      const refused = await fetch(local(plain.jiraReportUrl), { redirect: 'manual' });
      expect(refused.status).toBe(502);
    } finally {
      demand = null;
    }
  });

  it('konuşma (tek koşu) rapora yönlenir; Jira işi (iki koşu) listeyi açar; ikisi de 502 vermez', async () => {
    demand = SHARED_SECRET;
    try {
      const conv = await open(links.conversationReportUrl);
      expect(conv.status).toBe(302);
      expect(conv.headers.get('location')).toMatch(/^\/r\/run-a\?e=\d+&k=[\w-]+$/);
      const jira = await open(links.jiraReportUrl);
      expect(jira.status).toBe(200);
      const page = await jira.text();
      expect(page).toContain('XYZ-12 · test raporları');
      expect(page.match(/Raporu aç/g)).toHaveLength(2);
      expect(page).not.toContain(SHARED_SECRET);
      expect(page).not.toContain('Şirket girişinden');
    } finally {
      demand = null;
    }
  });

  it('eski sayfalar (?gorunum=kayit) da okur: birleşik sayfa ve koşu sayfası', async () => {
    demand = SHARED_SECRET;
    try {
      const combined = await open(links.jiraReportUrl + '&gorunum=kayit');
      expect(combined.status).toBe(200);
      const page = await combined.text();
      expect(page).toContain('XYZ-12 · birleşik test raporu');
      expect(page).not.toContain(SHARED_SECRET);
      const old = await open(links.reportUrl + '&gorunum=kayit');
      expect(old.status).toBe(200);
      expect(await old.text()).not.toContain(SHARED_SECRET);
    } finally {
      demand = null;
    }
  });

  it('K-430: süren koşunun rapor adresi ara raporu gösterir, oradan canlı sayfa açılır; biten koşununki kesin raporu', async () => {
    demand = SHARED_SECRET;
    reader = { final: false, video: false };
    try {
      const running = await open(links.reportUrl);
      expect(running.status).toBe(200);
      const page = await running.text();
      expect(page).toContain('okur düzeni');
      expect(page).toContain('id="canli"');
      expect(page).not.toContain(SHARED_SECRET);
      const to = /href="(\/w\/run-a\?[^"]+)"/.exec(page)![1]!.replace(/&amp;/g, '&');
      const live = await fetch(`${sharedBase}${to}`);
      expect(live.status).toBe(200);
      reader = { final: true, video: false };
      const done = await open(links.reportUrl);
      expect(done.status).toBe(200);
      expect(await done.text()).toBe(READER_SERVED);
    } finally {
      reader = null;
      demand = null;
    }
  });
});

describe("K-389: Claude'dan açılan rapor Studio'nun okur düzeninde", () => {
  const open = async (state: { final: boolean; video: boolean } | null, query = '') => {
    const links = await tool('get_report', { runId: 'run-a' });
    reader = state;
    try {
      const res = await fetch(local(links.reportUrl) + query);
      return { res, body: await res.text(), links };
    } finally {
      reader = null;
    }
  };

  it('videosuz koşu: tek dosyalık rapor sayfa olarak, indirilmeden, Studio CSP ile', async () => {
    const { res, body } = await open({ final: true, video: false });
    expect(res.status).toBe(200);
    // K-415: Studio'nun dosyası olduğu gibi gelir; tek ek, MCP sayfalarının zemin biçemidir.
    expect(body).toBe(READER_SERVED);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBeNull();
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('videolu koşu: üstte "Video" bağlantısı eski sayfayı açar; o sayfa ve imzası değişmedi', async () => {
    const { res, body } = await open({ final: true, video: true });
    expect(res.status).toBe(200);
    const link = /<body>\n<p[^>]*><a href="([^"]+)">Video<\/a><\/p>/.exec(body);
    expect(link).not.toBeNull();
    expect(body).toContain('<main>okur düzeni</main>');
    const href = link![1]!.replace(/&amp;/g, '&');
    expect(href).toMatch(/\/r\/run-a\?e=\d+&k=[\w-]+&gorunum=kayit$/);
    expect(href).not.toContain(TOKEN);
    // The old page behind it: the video player and the media links, as before.
    reader = { final: true, video: true };
    try {
      const old = await fetch(
        local('https://rapor.ornek.invalid' + href.replace(/^.*(\/r\/)/, '$1')),
      );
      expect(old.status).toBe(200);
      const page = await old.text();
      expect(page).not.toBe(READER_FILE);
      expect(mediaUrls(page).some((u) => u.includes('/m/vid-1'))).toBe(true);
      expect(old.headers.get('content-security-policy')).toContain('nonce-');
    } finally {
      reader = null;
    }
  });

  // K-430 changed what K-395 did here (a redirect to the live page): the button "Raporu aç" on the
  // live page led back to the live page. `live-report.test.ts` has the page itself.
  it('K-430: süren koşuda rapor bağlantısı ara raporu açar; Studio raporu veremezse eski sayfa', async () => {
    const report = (await tool('get_report', { runId: 'run-a' })).reportUrl as string;
    reader = { final: false, video: true };
    try {
      const page = await fetch(local(report), { redirect: 'manual' });
      expect(page.status).toBe(200);
      expect(page.headers.get('cache-control')).toBe('no-store');
      const body = await page.text();
      expect(body).toContain('okur düzeni');
      expect(body).not.toContain(TOKEN);
      // The live page is one link away, with the signature it was given.
      const to = /href="(\/w\/run-a\?[^"]+)"/.exec(body)![1]!.replace(/&amp;/g, '&');
      const live = await fetch(`${base}${to}`);
      expect(live.status).toBe(200);
      expect(await live.text()).toContain('Canlı izleme');
      // The old page stays reachable on purpose, also while the run is on its way.
      const old = await fetch(local(report) + '&gorunum=kayit', { redirect: 'manual' });
      expect(old.status).toBe(200);
    } finally {
      reader = null;
    }
    const running = await open({ final: false, video: true }, '&gorunum=kayit');
    expect(running.res.status).toBe(200);
    expect(running.body).not.toContain('okur düzeni');
    // Studio gives no page (the fake's default): the old page, never an empty one.
    const none = await open(null);
    expect(none.res.status).toBe(200);
    expect(none.body).not.toContain('okur düzeni');
    expect(none.body.length).toBeGreaterThan(1000);
  });

  it('erişim kuralı aynı: imzasız, bozuk ya da süresi geçmiş bağlantı iki görünümde de açılmaz', async () => {
    const links = await tool('get_report', { runId: 'run-a' });
    const url = local(links.reportUrl);
    reader = { final: true, video: true };
    try {
      const status = async (u: string) => (await fetch(u)).status;
      expect(await status(url.replace(/\?.*$/, ''))).toBe(401);
      expect(await status(url.replace(/\?.*$/, '?gorunum=kayit'))).toBe(401);
      expect(await status(url.replace('/r/run-a', '/r/run-b'))).toBe(401);
      // A link whose time is over: the same signature with a past time is refused.
      const past = url.replace(/e=\d+/, 'e=1700000000');
      expect(await status(past)).toBe(401);
      expect(await status(past + '&gorunum=kayit')).toBe(401);
      expect(await status(url + '&gorunum=kayit')).toBe(200);
      // An id that is no run: the old page's own 404.
      expect((await fetch(`${base}/r/olmayan?token=${TOKEN}`)).status).toBe(404);
    } finally {
      reader = null;
    }
  });
});
