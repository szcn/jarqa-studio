/**
 * K-430: süren koşunun raporu ("Raporu aç" koşu sürerken de raporu açar) ve "Studio’da izle".
 * Rapor dosyası burada uydurulmaz: Studio'nun kendi üreticisi (`renderReportHtml`) çağrılır, böylece
 * o düzen değişirse bu sayfa sessizce bozulmaz, test düşer.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync, crc32 } from 'node:zlib';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { renderReportHtml } from '../../server/src/reports/html.ts';
import { reportCase, reportEvidence, runReport } from '../../web/src/test/reports.ts';
import { createApp, studioAddress, type AppConfig } from '../src/app.js';
import { renderLiveReport } from '../src/live-report.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';

/** Tek renkli gerçek PNG (rapor görselin en ve boyunu dosyadan okur). */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height, 0x66);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const SHOT = png(320, 200);

/** Koşunun üç anı: iki test bitti; üçüncüsü de bitti, yenisi açıldı; koşu bitti. */
type Moment = 'first' | 'second' | 'done';
let moment: Moment = 'first';
let steps = 4;
let asking = false;
/** false: Studio bu koşu için rapor sayfası veremiyor. */
let hasFile = true;
let runState: string | null = null;
let reads = { report: 0, media: 0, status: 0 };

const shot = (id: string, caseId: string) =>
  reportEvidence(id, { caseId, title: `Ekran ${id}`, export: 'embedded', stepId: null });
const casesNow = () => {
  const done = (id: string, index: number, title: string) =>
    reportCase(id, { index, title, platform: 'web', evidenceIds: [`ev-${id}`] });
  const open = (id: string, index: number, title: string) =>
    reportCase(id, {
      index,
      title,
      platform: 'web',
      state: 'running',
      result: null,
      category: 'open',
      durationMs: null,
      evidenceIds: [],
    });
  const failed = reportCase('c2', {
    index: 1,
    title: 'S2 Fiyat <süzgeci>',
    platform: 'web',
    result: 'failed',
    category: 'unverified_failure',
    resultReason: 'Liste süzülmedi.',
    evidenceIds: ['ev-c2'],
  });
  const first = [done('c1', 0, 'S1 Sayfa açılır'), failed];
  if (moment === 'first') return [...first, open('c3', 2, 'S3 Favori')];
  const more = Array.from({ length: 12 }, (_, i) => done(`d${i}`, 3 + i, `Ek test ${i + 1}`));
  return [
    ...first,
    done('c3', 2, 'S3 Favori'),
    ...more,
    ...(moment === 'done' ? [] : [open('c4', 15, 'S4 Çıkış')]),
  ];
};
const fileNow = (): string => {
  const cases = casesNow();
  const evidence = cases.flatMap((item) => item.evidenceIds.map((id) => shot(id, item.id)));
  const final = moment === 'done';
  const count = (result: string | null) => cases.filter((item) => item.result === result).length;
  return renderReportHtml(
    runReport('run-1', {
      run: {
        title: 'Araç arama',
        finishedAt: final ? '2026-12-31T10:00:00.000Z' : null,
        durationMs: final ? 59_000 : null,
      },
      technical: final
        ? {}
        : { state: 'running', final: false, endedNormally: false, label: 'Çalışıyor' },
      verdict: final
        ? { overall: 'failed', label: 'Başarısız', result: 'failed' }
        : {
            overall: 'in_progress',
            label: 'Sürüyor',
            result: null,
            reasons: [{ code: 'run_in_progress', message: 'Koşu henüz bitmedi.' }],
          },
      counts: {
        total: cases.length,
        passed: count('passed'),
        failed: count('failed'),
        open: count(null),
      },
      cases,
      evidence,
    }),
    new Map(
      evidence.map((item) => [
        item.id,
        { mediaType: 'image/png' as const, base64: SHOT.toString('base64') },
      ]),
    ),
  );
};

let studio: Server;
let mcp: Server;
let base = '';
let studioBase = '';
let browser: Browser | null = null;

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const config = (over: Partial<AppConfig> = {}): AppConfig => ({
  studioBase,
  token: TOKEN,
  timeoutMs: 5000,
  publicBase: 'https://studio.ornek.invalid/mcp',
  basePath: '/mcp',
  linkTtlSec: 3600,
  mediaTtlSec: 3600,
  liveReportPollMs: 150,
  ...over,
});

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const state = runState ?? (moment === 'done' ? 'completed' : 'running');
    const run = {
      id: 'run-1',
      conversationId: 'conv-1',
      title: 'Araç arama',
      state,
      result: moment === 'done' ? 'failed' : null,
      currentStep: { title: 'browser_navigate: https://magaza.ornek.test/arama' },
      startedAt: '2026-12-31T09:59:00.000Z',
    };
    if (p === '/api/test-runs')
      return json({ items: url.searchParams.get('conversationId') === 'conv-1' ? [run] : [] });
    if (p === '/api/test-runs/run-1') {
      reads.status += 1;
      return json({
        run,
        cases: casesNow().map(({ id, index, title, state: s, result }) => ({
          id,
          index,
          title,
          state: s,
          result,
        })),
      });
    }
    if (p === '/api/test-runs/run-1/summary') return json({ final: moment === 'done', run });
    if (p === '/api/test-runs/run-1/steps')
      return json({
        items: Array.from({ length: steps }, (_, index) => ({
          index,
          title: 'browser_click: Ara',
        })),
      });
    if (p === '/api/test-runs/run-1/evidence' || p === '/api/test-runs/run-1/assertions')
      return json({ items: [] });
    if (p === '/api/test-runs/run-1/report.html' && hasFile) {
      reads.report += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fileNow());
    }
    if (p === '/api/conversations/conv-1/workspace')
      return json({
        questions: asking
          ? [
              {
                id: 'q1',
                status: 'open',
                waiting: true,
                questions: [{ id: 'i1', kind: 'text', text: 'Hangi şehir?' }],
              },
            ]
          : [],
      });
    if (/^\/api\/evidence\/ev-\w+\/content$/.test(p)) {
      reads.media += 1;
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(SHOT);
    }
    json({ error: { message: 'yok' } }, 404);
  });
  studioBase = await listen(studio);
  mcp = createServer(createApp(config()));
  base = await listen(mcp);
  browser = await chromium.launch().catch(() => null);
});
afterAll(async () => {
  await browser?.close();
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
});
beforeEach(() => {
  moment = 'first';
  steps = 4;
  asking = false;
  hasFile = true;
  runState = null;
  reads = { report: 0, media: 0, status: 0 };
});

async function links(at = base, path = '/mcp'): Promise<Record<string, string>> {
  const res = await fetch(`${at}${path}`, {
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
      params: { name: 'get_run_status', arguments: { runId: 'run-1' } },
    }),
  });
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  const result = JSON.parse(line ? line[1]! : raw).result;
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const local = (url: string) => url.replace('https://studio.ornek.invalid', base);
const open = (url: string) => fetch(url, { redirect: 'manual' });

describe('K-430: Studio’nun kişiye verilen adresi', () => {
  const at = (over: Partial<AppConfig>) => studioAddress({ ...config(), ...over });
  it('MCP Studio’nun alan adında bir yolun altındaysa o alan adıdır; açıkça verilen önce gelir', () => {
    expect(at({})).toBe('https://studio.ornek.invalid');
    expect(at({ studioPublicUrl: 'https://baska.ornek.invalid/' })).toBe(
      'https://baska.ornek.invalid',
    );
  });
  it('ikisi de bu makinedeyse Studio’nun kendisi', () => {
    expect(
      at({
        basePath: undefined,
        publicBase: 'http://127.0.0.1:8925',
        studioBase: 'http://127.0.0.1:8921/',
      }),
    ).toBe('http://127.0.0.1:8921');
  });
  it('bilinmiyorsa null: yanlış adres verilmez', () => {
    // Tünel arkasındaki MCP: Studio'nun dış adresi buradan çıkarılamaz.
    expect(at({ basePath: undefined, publicBase: 'https://tunel.ornek.invalid' })).toBeNull();
    expect(at({ publicBase: 'https://studio.ornek.invalid/baska' })).toBeNull();
    expect(at({ studioPublicUrl: 'javascript:alert(1)' })).toBeNull();
    expect(at({ studioPublicUrl: 'https://ad:parola@studio.ornek.invalid' })).toBeNull();
  });
});

describe('K-430: süren koşunun raporu', () => {
  it('araç dönüşü Studio’daki sohbeti de verir; not onu koşu sürerken önerir', async () => {
    const out = await links();
    expect(out.studioUrl).toBe('https://studio.ornek.invalid/c/conv-1');
    expect(out.reportNote).toContain('studioUrl');
    expect(out.reportNote).toContain('kendini yeniler');
  });

  it('rapor adresi yönlendirmez: ara rapor, kendi politikasıyla ve gömülü görselsiz gelir', async () => {
    const out = await links();
    const res = await open(local(out.reportUrl!));
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy')!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.text();
    // Dosyanın kendi politikası betiği engellerdi; yerini yanıtın politikası alır.
    expect(body).not.toContain('http-equiv="Content-Security-Policy"');
    expect(body.match(/<script\b[^>]*>/g)).toEqual([
      '<script type="application/json" id="canli-ayar">',
      `<script nonce="${nonce}">`,
    ]);
    expect(body).not.toContain(SHOT.toString('base64'));
    expect(body.match(/src="\/mcp\/m\/ev-c\d\?e=\d+&amp;k=[\w-]+"/g)).toHaveLength(2);
    expect(body).toContain('id="canli"');
    expect(body).toMatch(/href="\/mcp\/w\/run-1\?e=\d+&amp;k=[\w-]+">Canlı ekranı izle</);
    expect(body).toContain('href="https://studio.ornek.invalid/c/conv-1" target="_blank"');
    // Açık test "kapanmadı" değil: koşu daha bitmedi.
    expect(body).toContain('Henüz bitmedi');
    expect(body).not.toContain('>Kapanmadı<');
    expect(body).not.toContain(TOKEN);
  });

  it('Studio ara raporu veremezse eskisi gibi canlı izleme sayfasına yönlenir', async () => {
    const out = await links();
    hasFile = false;
    const res = await open(local(out.reportUrl!));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(/^\/mcp\/w\/run-1\?e=\d+&k=[\w-]+$/);
    expect(renderLiveReport({ ...input(), html: '<p>eski sürüm</p>' })).toBeNull();
  });

  it('koşu bitince aynı adres kesin raporu, betiksiz politikasıyla verir', async () => {
    const out = await links();
    moment = 'done';
    const res = await open(local(out.reportUrl!));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    const body = await res.text();
    expect(body).not.toContain('<script');
    expect(body).not.toContain('id="canli"');
  });

  it('konuşma bağlantısı süren tek koşuda canlı ekrana, bitende rapora gider', async () => {
    const out = await links();
    const to = async () =>
      (await open(local(out.conversationReportUrl!))).headers.get('location') ?? '';
    expect(await to()).toMatch(/^\/mcp\/w\/run-1\?/);
    moment = 'done';
    expect(await to()).toMatch(/^\/mcp\/r\/run-1\?/);
  });

  it('altyapı nedeniyle kesilen koşu (`error`) canlı sayfada bitmiş sayılır', async () => {
    const out = await links();
    runState = 'error';
    const status = await (await open(`${local(out.watchUrl!)}&s=1`)).json();
    expect(status).toMatchObject({ state: 'error', final: true });
  });

  it('canlı izleme sayfasında iki düğme: Studio’da izle ve Raporu aç; adres bilinmiyorsa yalnız biri', async () => {
    const page = await (await open(local((await links()).watchUrl!))).text();
    expect(page).toContain('href="https://studio.ornek.invalid/c/conv-1"');
    expect(page).toMatch(/href="\/mcp\/r\/run-1\?[^"]+">Raporu aç</);
    const alone = createServer(
      createApp(config({ basePath: undefined, publicBase: 'https://tunel.ornek.invalid' })),
    );
    const at = await listen(alone);
    try {
      const out = await links(at);
      expect(out.studioUrl).toBeUndefined();
      const text = await (
        await open(out.watchUrl!.replace('https://tunel.ornek.invalid', at))
      ).text();
      expect(text).not.toContain('Studio’da izle');
      expect(text).toContain('>Raporu aç<');
    } finally {
      await new Promise((r) => alone.close(r));
    }
  });

  const input = () => ({
    html: fileNow(),
    reportUrl: '/r/run-1?e=1&k=a',
    statusUrl: '/w/run-1?e=1&k=a&s=1',
    watchUrl: '/w/run-1?e=1&k="><script>',
    studioUrl: null,
    mediaUrl: (id: string) => `/m/${id}`,
  });
  it('adresler kaçırılır; Studio adresi yoksa düğmesi çizilmez', () => {
    const { html } = renderLiveReport(input())!;
    expect(html).toContain('k=&quot;&gt;&lt;script&gt;');
    expect(html).not.toContain('Studio’da izle');
  });
});

describe('K-430 (gerçek tarayıcı): rapor izlenirken dolar', () => {
  const page = async () => {
    const tab = await browser!.newPage({ viewport: { width: 1200, height: 700 } });
    const problems: string[] = [];
    tab.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    tab.on('pageerror', (e) => problems.push(String(e)));
    return { tab, problems };
  };

  it('biten test sayfayı yenilemeden görünür; açık satır, süzgeç ve görsel yerinde kalır; koşu bitince durur', async (ctx) => {
    if (browser === null) return ctx.skip();
    const out = await links();
    const { tab, problems } = await page();
    await tab.goto(local(out.watchUrl!));
    // Sahibinin yolu: canlı ekrandaki düğme.
    await tab.getByRole('link', { name: 'Raporu aç' }).click();
    await expect.poll(() => new URL(tab.url()).pathname).toBe('/mcp/r/run-1');
    // Canlı sayfanın sahte Studio'da olmayan karesi (404) bu sayfanın kusuru değil.
    problems.length = 0;
    await expect.poll(() => tab.locator('#canli-adim').textContent()).toContain('ornek.test/arama');
    expect(await tab.locator('#canli-durum').textContent()).toBe('Koşu sürüyor');
    expect(await tab.locator('#canli-sayi').textContent()).toBe('2 / 3 test bitti. ');
    // Kişi bir testi açar, görselini büyütür ve sayfaya işaret bırakılır.
    await tab.locator('.case[data-case="c2"] > summary').click();
    await expect
      .poll(() =>
        tab
          .locator('.case[data-case="c2"] img')
          .evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBe(320);
    await tab.evaluate(() => {
      (window as unknown as { isaret: number }).isaret = 1;
      (document.querySelector('.case[data-case="c2"] img') as HTMLElement).dataset.eski = '1';
    });

    moment = 'second';
    await expect.poll(() => tab.locator('.case').count(), { timeout: 10_000 }).toBe(16);
    expect(await tab.locator('.case[data-case="c3"]').getAttribute('data-status')).toBe('passed');
    expect(
      await tab.locator('.case[data-case="c2"]').evaluate((d) => (d as HTMLDetailsElement).open),
    ).toBe(true);
    // Aynı belge, aynı görsel: sayfa yeniden açılmadı.
    expect(await tab.evaluate(() => (window as unknown as { isaret?: number }).isaret)).toBe(1);
    expect(await tab.locator('img[data-eski="1"]').count()).toBe(1);
    expect(await tab.locator('#canli').count()).toBe(1);
    expect(await tab.locator('#canli-saat').textContent()).toMatch(
      /^Son yenileme \d\d:\d\d:\d\d\.$/,
    );

    // Süzgeç seçiliyken koşu biter: seçim kalır, şerit gider, okuma durur.
    await tab.locator('label.pil[for="s-failed"]').click();
    moment = 'done';
    await expect.poll(() => tab.locator('#canli').count(), { timeout: 10_000 }).toBe(0);
    expect(await tab.locator('#s-failed').isChecked()).toBe(true);
    expect(await tab.locator('#verdict').textContent()).toBe('Başarısız');
    expect(
      await tab.locator('.case[data-case="c2"]').evaluate((d) => (d as HTMLDetailsElement).open),
    ).toBe(true);
    const after = { ...reads };
    await tab.waitForTimeout(700);
    expect(reads).toEqual(after);
    expect(problems).toEqual([]);
    await tab.close();
  });

  it('okunan test pencerede yerinde kalır; değeri kalmayan süzgeç "Tümü"ne döner; değişmeyen rapor yeniden okunmaz', async (ctx) => {
    if (browser === null) return ctx.skip();
    moment = 'second';
    const out = await links();
    const { tab, problems } = await page();
    await tab.goto(local(out.reportUrl!));
    await expect.poll(() => reads.report).toBeGreaterThanOrEqual(2);
    await expect.poll(() => tab.locator('#canli-saat').textContent()).toContain('Son yenileme');
    const calm = reads.report;
    // Yalnız adım ilerliyor: durum sorulur, rapor hemen yeniden okunmaz.
    steps = 9;
    const asked = reads.status;
    await expect.poll(() => reads.status).toBeGreaterThan(asked + 3);
    expect(reads.report).toBe(calm);

    // Yalnız bitmemiş testleri göster; koşu bitince o değer kalmaz.
    await tab.locator('label.pil[for="s-open"]').click();
    expect(await tab.locator('.case:visible').count()).toBe(1);
    await tab.locator('label.pil[for="s-hepsi"]').click();
    const target = tab.locator('.case[data-case="d9"]');
    await target.locator('summary').click();
    await target.evaluate((d) => d.scrollIntoView({ block: 'start' }));
    await tab.evaluate(() => window.scrollBy(0, -120));
    const top = async () => Math.round((await target.boundingBox())!.y);
    const before = await top();
    moment = 'done';
    await expect.poll(() => tab.locator('#canli').count(), { timeout: 10_000 }).toBe(0);
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
    expect(problems).toEqual([]);
    await tab.close();

    moment = 'second';
    const second = await page();
    await second.tab.goto(local(out.reportUrl!));
    await expect
      .poll(() => second.tab.locator('#canli-saat').textContent())
      .toContain('Son yenileme');
    await second.tab.locator('label.pil[for="s-open"]').click();
    moment = 'done';
    await expect.poll(() => second.tab.locator('#canli').count(), { timeout: 10_000 }).toBe(0);
    expect(await second.tab.locator('#s-hepsi').isChecked()).toBe(true);
    expect(await second.tab.locator('.case:visible').count()).toBe(15);
    await second.tab.close();
  });

  it('test yanıt bekliyorsa şerit bunu söyler ve canlı ekrana götürür', async (ctx) => {
    if (browser === null) return ctx.skip();
    asking = true;
    const { tab } = await page();
    await tab.goto(local((await links()).reportUrl!));
    await expect.poll(() => tab.locator('#canli-durum').textContent()).toBe('Test yanıt bekliyor');
    expect(await tab.locator('#canli').getAttribute('data-durum')).toBe('yanit');
    await tab.getByRole('link', { name: 'Canlı ekranı izle' }).click();
    await expect.poll(() => tab.locator('#band').isVisible()).toBe(true);
    await tab.close();
  });
});
