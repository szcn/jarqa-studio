/**
 * K-371: yol öneki (`basePath`). Kümede MCP, Studio ile aynı alan adında bir yolun altında
 * (`/mcp`) sunulabilir: bütün uçlar ve sayfaların kendi içinde kullandığı adresler önekin
 * altındadır, önek dışındaki hiçbir yol yanıt vermez. Önek boşsa her şey eskisi gibidir.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, normalBasePath } from '../src/app.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const PUBLIC = 'https://studio.ornek.invalid/mcp';
const run = {
  id: 'run-1',
  conversationId: 'conv-1',
  jiraKey: null,
  title: 'koşu',
  task: 'görev',
  state: 'running',
  result: null,
  agents: [],
  skills: [],
  environment: { id: 'e1', name: 'deneme', baseUrl: 'https://test.ornek.invalid', kind: 'web' },
  counts: { total: 0, passed: 0, failed: 0, blocked: 0, inconclusive: 0, error: 0 },
  summary: null,
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: null,
  durationMs: null,
};

let studio: Server;
let mcp: Server;
let plain: Server;
let base = '';
let plainBase = '';
let svc: Server;
let svcBase = '';
const SECRET = 'ortak-sir-0123456789abcdef';
const seen: { path: string; service: string | null; secret: string | null }[] = [];

beforeAll(async () => {
  studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    const one = (name: string) => {
      const value = req.headers[name];
      return typeof value === 'string' ? value : null;
    };
    seen.push({
      path: p,
      service: one('x-studio-delegate-service'),
      secret: one('x-studio-delegate-secret'),
    });
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (p === '/api/test-runs/run-1') return json({ run, cases: [] });
    if (/^\/api\/test-runs\/run-1\/(steps|evidence|assertions)$/.test(p))
      return json({ items: [], hasMore: false });
    if (p === '/api/health') return json({ status: 'ok' });
    json({ items: [], hasMore: false });
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  const studioBase = `http://127.0.0.1:${(studio.address() as AddressInfo).port}`;
  const cfg = { studioBase, token: TOKEN, timeoutMs: 5000, linkTtlSec: 3600, mediaTtlSec: 3600 };
  mcp = createServer(createApp({ ...cfg, publicBase: PUBLIC, basePath: '/mcp' }));
  plain = createServer(createApp({ ...cfg, publicBase: 'https://mcp.ornek.invalid' }));
  svc = createServer(
    createApp({
      ...cfg,
      publicBase: 'https://mcp.ornek.invalid',
      identitySecret: SECRET,
      personalKeys: () => [],
    }),
  );
  await new Promise<void>((r) => svc.listen(0, '127.0.0.1', r));
  svcBase = `http://127.0.0.1:${(svc.address() as AddressInfo).port}`;
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
  plainBase = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const server of [mcp, plain, svc, studio]) await new Promise((r) => server.close(r));
});

const call = (url: string, name: string, args: object) =>
  fetch(url, {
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
const result = async (res: Response) => {
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  return JSON.parse(JSON.parse(line ? line[1] : raw).result.content[0].text);
};

describe('K-371: yol öneki', () => {
  it('önek biçimi: boş, tek ya da çok parçalı yol; başka her şey reddedilir', () => {
    expect(normalBasePath(undefined)).toBe('');
    expect(normalBasePath('')).toBe('');
    expect(normalBasePath('/')).toBe('');
    expect(normalBasePath('/mcp/')).toBe('/mcp');
    expect(normalBasePath('mcp')).toBe('/mcp');
    expect(normalBasePath('/araclar/mcp')).toBe('/araclar/mcp');
    for (const bad of ['/a b', '/../x', '/a?b', 'http://x/y', '/a//b', '/api', '/oauth2', '/api/x'])
      expect(() => normalBasePath(bad), bad).toThrow();
  });

  it('MCP ucu ve sayfalar önekin altında; önek dışındaki yollar yok', async () => {
    const res = await call(`${base}/mcp/mcp`, 'get_run_status', { runId: 'run-1' });
    expect(res.status).toBe(200);
    const status = await result(res);
    // Üretilen bağlantılar dış adresi (önekle) taşır.
    expect(status.watchUrl).toMatch(
      /^https:\/\/studio\.ornek\.invalid\/mcp\/w\/run-1\?e=\d+&k=[\w-]+$/,
    );
    expect(status.reportUrl).toContain(`${PUBLIC}/r/run-1?`);
    const local = (url: string) => url.replace('https://studio.ornek.invalid', base);
    const page = await fetch(local(status.watchUrl));
    expect(page.status).toBe(200);
    const html = await page.text();
    // Sayfanın kendi kullandığı adresler (kare, durum, yanıt, rapor) kökten değil önekten başlar.
    const rooted = html.match(/["'](\/(?:mcp\/)?(?:w|f|r|m|c|j)\/[^"']*)["']/g) ?? [];
    expect(rooted.length).toBeGreaterThan(2);
    for (const address of rooted) expect(address.slice(1), address).toMatch(/^\/mcp\//);
    const frame = rooted.map((a) => a.slice(1, -1)).find((a) => a.startsWith('/mcp/f/'))!;
    expect([200, 204, 404, 502]).toContain(
      (await fetch(base + frame.replace(/&amp;/g, '&'))).status,
    );
    expect(
      (await fetch(base + frame.replace(/&amp;/g, '&').replace(/k=[\w-]+/, 'k=' + 'A'.repeat(43))))
        .status,
    ).toBe(401);
    // Önek dışı: MCP'nin hiçbir ucu yanıt vermez (Studio ile aynı alan adında çakışma olmaz).
    for (const path of [
      '/health',
      '/w/run-1',
      '/r/run-1',
      '/kayit',
      '/api/health',
      '/oauth2/start',
      '/',
    ])
      expect((await fetch(base + path)).status, path).toBe(404);
    // Önekin kendisi MCP ucudur: kişinin Claude'a eklediği adres <Studio adresi>/mcp.
    const short = await call(`${base}/mcp`, 'get_run_status', { runId: 'run-1' });
    expect(short.status).toBe(200);
    expect((await result(short)).watchUrl).toContain(`${PUBLIC}/w/run-1?`);
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${base}/mcpx`, { method: 'POST' })).status).toBe(404);
    // Önek altında kimliksiz istek yine reddedilir.
    expect((await fetch(`${base}/mcp/mcp`, { method: 'POST' })).status).toBe(401);
  });

  it('önek yoksa adresler eskisi gibi', async () => {
    const status = await result(
      await call(`${plainBase}/mcp`, 'get_run_status', { runId: 'run-1' }),
    );
    expect(status.watchUrl).toMatch(/^https:\/\/mcp\.ornek\.invalid\/w\/run-1\?/);
    const html = await (
      await fetch(status.watchUrl.replace('https://mcp.ornek.invalid', plainBase))
    ).text();
    const rooted = html.match(/["'](\/(?:mcp\/)?(?:w|f|r|m|c|j)\/[^"']*)["']/g) ?? [];
    expect(rooted.length).toBeGreaterThan(2);
    for (const address of rooted) expect(address.slice(1), address).toMatch(/^\/(w|f|r)\//);
    expect((await fetch(`${plainBase}/mcp/mcp`, { method: 'POST' })).status).not.toBe(200);
  });

  it('kişisiz istek (imzalı sayfa, kare, kanıt) ortak sırla "servis" başlığını taşır; sır yoksa taşımaz', async () => {
    seen.length = 0;
    const status = await result(await call(`${svcBase}/mcp`, 'get_run_status', { runId: 'run-1' }));
    const html = await (
      await fetch(status.watchUrl.replace('https://mcp.ornek.invalid', svcBase))
    ).text();
    const frame = /["'](\/f\/[^"']*)["']/.exec(html)![1].replace(/&amp;/g, '&');
    await fetch(svcBase + frame);
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.some((s) => s.path.endsWith('/frame'))).toBe(true);
    for (const s of seen) expect(s, s.path).toMatchObject({ service: SECRET, secret: null });
    // Ortak sır tanımlı değilse (bugünkü tek anahtarlı kurulum) hiçbir başlık gitmez.
    seen.length = 0;
    await result(await call(`${plainBase}/mcp`, 'get_run_status', { runId: 'run-1' }));
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s, s.path).toMatchObject({ service: null, secret: null });
  });
});
