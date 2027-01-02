/**
 * Canlı izleme: imzalı sayfa, durum ve kare vekili. Kare sahte Studio'dan olduğu gibi geçer.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
let hasFrame = true;
let state = 'running';
let asking = false;
/** Açık çok maddeli soru: 'multi' (seçenek + gizli + metin) ya da 'env' (ortam onayı + metin). */
let multi: 'multi' | 'env' | null = null;
const answered: Json[] = [];
const MULTI_ITEMS: Record<'multi' | 'env', Json[]> = {
  multi: [
    { id: 'a', kind: 'text', text: 'Hangi üye türü?', options: ['Bireysel', 'Galeri'] },
    { id: 'b', kind: 'secret', text: 'Test hesabının parolası', secretName: 'HESAP_PAROLA' },
    { id: 'c', kind: 'text', text: 'İlan başlığı' },
  ],
  env: [
    {
      id: 'e',
      kind: 'environment',
      text: 'Bu adres onaylansın mı?',
      environment: { baseUrl: 'https://t.invalid' },
    },
    { id: 'c', kind: 'text', text: 'İlan başlığı' },
  ],
};
/** K-466: koşunun öteki platform için beklediği; Studio'nun cümlesi. */
let waits: string | null = null;
let studio: Server;
let mcp: Server;
let base = '';

beforeAll(async () => {
  studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (p === '/api/test-runs/run-1')
      return json({
        run: {
          id: 'run-1',
          conversationId: 'conv-1',
          title: 'Sepet <testi>',
          state,
          // Ajanın beyanı; sayfa onu değil raporun kararını yazar (K-453).
          result: state === 'completed' ? 'passed' : null,
          counts: { passed: 3, failed: 1 },
          currentStep: { title: `Ödeme adımı Bearer ${TOKEN}` },
          currentCaseId: 'c2',
          currentAgentId: 'ui-test-expert',
          agents: [{ id: 'ui-test-expert', name: 'UI Test Expert' }],
          environment: { name: 'Mağaza test', baseUrl: 'https://magaza.ornek.test' },
          startedAt: '2026-12-26T07:00:00.000Z',
        },
        cases: [
          { id: 'c1', index: 0, title: 'S1 Sepet açılır', state: 'finished', result: 'passed' },
          { id: 'c2', index: 1, title: 'S2 Ödeme <formu>', state: 'running', result: null },
        ],
        queue: waits === null ? null : { ahead: 0, running: 1, limit: 1, message: waits },
      });
    if (p === '/api/test-runs/run-1/summary')
      return json(
        state === 'completed'
          ? { final: true, verdict: 'failed', verdictLabel: 'Başarısız' }
          : { final: false, verdict: 'in_progress', verdictLabel: 'Koşu sürüyor' },
      );
    if (p === '/api/test-runs/run-1/steps')
      return json({
        items: [
          {
            tool: 'playwright:browser_navigate',
            title: 'browser_navigate: https://magaza.ornek.test/sepet',
            action: null,
            finishedAt: '2026-12-26T07:00:05.000Z',
          },
          { title: 'browser_type: Kart sahibi', finishedAt: '2026-12-26T07:00:09.000Z' },
          {
            title: 'browser_evaluate: () => { return document.title; }',
            finishedAt: '2026-12-26T07:00:12.000Z',
          },
        ],
      });
    if (p === '/api/conversations/conv-1/workspace' && multi !== null)
      return json({
        questions: [
          {
            id: 'q2',
            status: 'open',
            waiting: true,
            waitingUntil: null,
            questions: MULTI_ITEMS[multi],
          },
        ],
      });
    if (p === '/api/questions/q2' && req.method === 'GET')
      return json({
        id: 'q2',
        status: 'open',
        waiting: true,
        questions: MULTI_ITEMS[multi ?? 'multi'],
      });
    if (p === '/api/questions/q2/answer' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        answered.push(body);
        // Studio'nun kuralı: bir sorunun bütün maddeleri aynı istekte yanıtlanır.
        const details = MULTI_ITEMS[multi ?? 'multi']
          .filter((item) => !body.answers.some((a: Json) => a.id === item.id))
          .map((item) => ({ path: `body.answers.${item.id}`, message: 'Bu madde yanıtlanmadı' }));
        if (details.length > 0)
          return json(
            { error: { code: 'validation_failed', message: 'Request validation failed', details } },
            400,
          );
        multi = null;
        json({
          question: { id: 'q2', status: 'answered' },
          userMessageId: null,
          assistantMessageId: null,
        });
      });
      return;
    }
    if (p === '/api/conversations/conv-1/workspace')
      return json({
        questions: asking
          ? [
              {
                id: 'q1',
                status: 'open',
                waiting: true,
                waitingUntil: '2026-12-26T07:10:00.000Z',
                questions: [{ id: 'i1', kind: 'secret', text: 'Doğrulama kodunu girin' }],
              },
            ]
          : [],
      });
    if (p === '/api/questions/q1')
      return json({
        id: 'q1',
        status: 'open',
        waiting: true,
        questions: [{ id: 'i1', kind: 'secret', text: 'Doğrulama kodunu girin' }],
      });
    if (p === '/api/questions/q1/answer' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        answered.push(JSON.parse(raw));
        asking = false;
        json({ question: { id: 'q1', status: 'answered' } });
      });
      return;
    }
    if (p === '/api/test-runs/run-1/frame') {
      if (!hasFrame) return json({ error: { message: 'yok' } }, 404);
      if (new URL(req.url ?? '/', 'http://x').searchParams.get('after') === '7') {
        res.writeHead(304, { 'x-frame-sequence': '7' });
        return res.end();
      }
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'x-frame-sequence': '7',
        'x-frame-sensitive': '1',
        'x-frame-captured-at': '2026-12-26T07:00:00.000Z',
      });
      return res.end(JPEG);
    }
    if (p === '/api/test-runs/run-1/summary')
      return json({ run: { id: 'run-1', state }, final: state === 'completed', cases: [] });
    if (p === '/api/test-runs/run-1/assertions') return json({ items: [] });
    json({ error: { message: 'yok' } }, 404);
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  mcp = createServer(
    createApp({
      studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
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

async function tool(name: string, args: Json): Promise<Json> {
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
  const line = /^data: (.*)$/m.exec(raw);
  return JSON.parse(line ? line[1]! : raw).result;
}

async function watchUrl(): Promise<string> {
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
      params: { name: 'get_run_status', arguments: { runId: 'run-1' } },
    }),
  });
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  const d: Json = JSON.parse(JSON.parse(line ? line[1]! : raw).result.content[0].text);
  return d.watchUrl as string;
}
const local = (url: string) => url.replace('https://rapor.ornek.invalid', base);

describe('canlı izleme', () => {
  it('get_run_status imzalı watchUrl döndürür; sayfa belirteçsiz açılır ve yalnız kendi adreslerine bakar', async () => {
    const url = await watchUrl();
    expect(url).toMatch(/^https:\/\/rapor\.ornek\.invalid\/w\/run-1\?e=\d+&k=[\w-]+$/);
    expect(url).not.toContain(TOKEN);
    const res = await fetch(local(url));
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain('Sepet &lt;testi&gt;');
    expect(html).not.toContain(TOKEN);
    // Sonucun adı Studio'dan gelir ("Kısmen geçti" de, K-390): sayfanın kendi sözlüğü yoktur.
    expect(html).toContain('s.final && s.verdictLabel ? s.verdictLabel');
    const cfg = JSON.parse(/id="cfg">(.*?)<\/script>/.exec(html)![1]!);
    expect(cfg.frameUrl).toMatch(/^\/f\/run-1\?e=\d+&k=[\w-]+$/);
    expect(cfg.statusUrl).toMatch(/^\/w\/run-1\?e=\d+&k=[\w-]+&s=1$/);

    const frame = await fetch(`${base}${cfg.frameUrl}&t=1`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get('content-type')).toBe('image/jpeg');
    expect(frame.headers.get('x-frame-sequence')).toBe('7');
    expect(frame.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await frame.arrayBuffer()).equals(JPEG)).toBe(true);
    // Sayfanın elindeki kare aynıysa gövde inmez; geçersiz sıra değeri Studio'ya geçmez.
    expect((await fetch(`${base}${cfg.frameUrl}&after=7`)).status).toBe(304);
    expect((await fetch(`${base}${cfg.frameUrl}&after=6`)).status).toBe(200);
    expect((await fetch(`${base}${cfg.frameUrl}&after=7x`)).status).toBe(200);

    const status = await (await fetch(`${base}${cfg.statusUrl}`)).json();
    expect(status).toMatchObject({
      state: 'running',
      final: false,
      verdict: null,
      verdictLabel: null,
      counts: { total: 2, passed: 1, failed: 0, blocked: 0, open: 1 },
      environment: 'Mağaza test',
      // Adres çubuğu: ajanın gittiği son adres.
      target: 'https://magaza.ornek.test/sepet',
      agent: 'UI Test Expert',
      caseNow: { index: 2, total: 2, title: 'S2 Ödeme <formu>' },
      questions: [],
    });
    expect(status.step).toContain('Ödeme adımı');
    expect(status.step).not.toContain(TOKEN);
    // Ajanın yaptığı: son adım en üstte, okunur metinle; betik gövdesi gösterilmez.
    expect(status.steps.total).toBe(3);
    expect(status.steps.items.map((i: Json) => i.text)).toEqual([
      'Sayfada ölçüm alıyor',
      'Yazıyor: Kart sahibi',
      'Sayfaya gidiyor: https://magaza.ornek.test/sepet',
    ]);
    expect(cfg.answerUrl).toMatch(/^\/w\/run-1\/answer\?e=\d+&k=[\w-]+$/);
    // K-395: the page knows the run's report and goes there by itself when the run it was
    // watching ends; a page opened after the end stays (the "Raporu aç" button is there).
    expect(cfg.reportUrl).toMatch(/^\/r\/run-1\?e=\d+&k=[\w-]+$/);
    expect(cfg.leaveMs).toBeGreaterThan(0);
    expect(html).toContain('if (!s.final) live = true;');
    expect(html).toContain(
      'if (live && cfg.reportUrl) setTimeout(() => { location.replace(cfg.reportUrl); }, cfg.leaveMs);',
    );
  });

  it('K-466: öteki platformunu bekleyen koşuda son adım değil, neyi beklediği yazar', async () => {
    const url = local(await watchUrl());
    const now = async () => (await (await fetch(`${url}&s=1`)).json()).now as string;
    const step = await now();
    waits = "Testin iPhone bölümü sırada: bilgisayarında iPhone'da başka bir testin sürüyor.";
    try {
      expect(await now()).toBe(waits);
    } finally {
      waits = null;
    }
    expect(await now()).toBe(step);
  });

  it('izleme sayfasından yanıt: açık soru durumda görünür, imzalı adresle yanıtlanır, değer geri yazılmaz', async () => {
    const url = local(await watchUrl());
    const answerUrl = url.replace('/w/run-1?', '/w/run-1/answer?');
    const post = (to: string, body: object) =>
      fetch(to, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const good = { questionId: 'q1', itemId: 'i1', value: ' 482913 ' };
    // Soru açık değilken yanıt gitmez.
    expect((await post(answerUrl, good)).status).toBe(409);
    asking = true;
    const status = await (await fetch(`${url}&s=1`)).json();
    expect(status.questions).toEqual([
      expect.objectContaining({
        answerable: true,
        questionId: 'q1',
        itemId: 'i1',
        secret: true,
        waiting: true,
        text: 'Doğrulama kodunu girin',
      }),
    ]);
    expect(JSON.stringify(status)).not.toContain('codeEntryUrl');
    // İmzasız, başka koşunun imzası, başka soru, boş değer.
    expect((await post(`${base}/w/run-1/answer`, good)).status).toBe(401);
    expect((await post(answerUrl.replace('/w/run-1/', '/w/run-2/'), good)).status).toBe(401);
    expect((await post(answerUrl, { ...good, questionId: 'q9' })).status).toBe(409);
    expect((await post(answerUrl, { ...good, value: '  ' })).status).toBe(400);
    expect(answered).toEqual([]);
    const res = await post(answerUrl, good);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('482913');
    expect(answered).toEqual([
      { answers: [{ id: 'i1', value: '482913' }], clientRequestId: expect.any(String) },
    ]);
    // Yanıtlanan soru yeniden yanıtlanamaz.
    expect((await post(answerUrl, good)).status).toBe(409);
  });

  describe('çok maddeli soru (bütün maddeler tek istekte)', () => {
    const post = (to: string, body: object) =>
      fetch(to, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const urls = async () => {
      const url = local(await watchUrl());
      return { url, answerUrl: url.replace('/w/run-1?', '/w/run-1/answer?') };
    };

    it('durum soruyu bütün maddeleriyle verir; eksik maddede Studio’ya gidilmez ve eksik olan söylenir', async () => {
      multi = 'multi';
      answered.length = 0;
      try {
        const { url, answerUrl } = await urls();
        const status = await (await fetch(`${url}&s=1`)).json();
        expect(status.questions).toHaveLength(1);
        expect(status.questions[0]).toMatchObject({
          questionId: 'q2',
          itemId: 'a',
          answerable: true,
        });
        expect(status.questions[0].items).toEqual([
          expect.objectContaining({
            itemId: 'a',
            secret: false,
            text: 'Hangi üye türü?',
            answerValues: ['Bireysel', 'Galeri'],
          }),
          expect.objectContaining({ itemId: 'b', secret: true, text: 'Test hesabının parolası' }),
          expect.objectContaining({ itemId: 'c', secret: false, text: 'İlan başlığı' }),
        ]);
        // Eski sekmenin biçimi (tek madde): reddedilir, hangi maddelerin eksik olduğu yazılır.
        const old = await post(answerUrl, { questionId: 'q2', itemId: 'a', value: 'Galeri' });
        expect(old.status).toBe(400);
        const oldBody = await old.json();
        expect(oldBody.message).toContain('Test hesabının parolası');
        expect(oldBody.message).toContain('İlan başlığı');
        expect(oldBody.message).not.toContain('değeri denetleyip');
        // Boş bırakılan madde.
        const part = await post(answerUrl, {
          questionId: 'q2',
          answers: [
            { itemId: 'a', value: 'Galeri' },
            { itemId: 'b', value: 'gizli-deger-91' },
            { itemId: 'c', value: '  ' },
          ],
        });
        expect(part.status).toBe(400);
        const partText = await part.text();
        expect(partText).toContain('İlan başlığı');
        expect(partText).not.toContain('gizli-deger-91');
        // Soruda olmayan madde.
        expect(
          (await post(answerUrl, { questionId: 'q2', answers: [{ itemId: 'zz', value: 'x' }] }))
            .status,
        ).toBe(400);
        expect(answered).toEqual([]);
      } finally {
        multi = null;
      }
    });

    it('bütün maddeler tek istekte Studio’ya gider; değer yanıtta yer almaz', async () => {
      multi = 'multi';
      answered.length = 0;
      try {
        const { answerUrl } = await urls();
        const res = await post(answerUrl, {
          questionId: 'q2',
          answers: [
            { itemId: 'a', value: 'Galeri' },
            { itemId: 'b', value: ' gizli-deger-91 ' },
            { itemId: 'c', value: 'Temiz araç' },
          ],
        });
        expect(res.status).toBe(200);
        expect(await res.text()).not.toContain('gizli-deger-91');
        expect(answered).toEqual([
          {
            answers: [
              { id: 'a', value: 'Galeri' },
              { id: 'b', value: 'gizli-deger-91' },
              { id: 'c', value: 'Temiz araç' },
            ],
            clientRequestId: expect.any(String),
          },
        ]);
      } finally {
        multi = null;
      }
    });

    it('no-environment: ortam onayı maddesi olan soru bütünüyle sayfadan yanıtlanamaz', async () => {
      const limited = createServer(
        createApp({
          studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
          token: TOKEN,
          timeoutMs: 5000,
          publicBase: 'https://rapor.ornek.invalid',
          linkTtlSec: 3600,
          mediaTtlSec: 3600,
          watchAnswers: 'no-environment',
        }),
      );
      await new Promise<void>((r) => limited.listen(0, '127.0.0.1', r));
      const other = `http://127.0.0.1:${(limited.address() as AddressInfo).port}`;
      multi = 'env';
      answered.length = 0;
      try {
        const url = (await watchUrl()).replace('https://rapor.ornek.invalid', other);
        const status = await (await fetch(`${url}&s=1`)).json();
        expect(status.questions[0]).toMatchObject({ questionId: 'q2', answerable: false });
        expect(status.questions[0].items).toHaveLength(2);
        const res = await post(url.replace('/w/run-1?', '/w/run-1/answer?'), {
          questionId: 'q2',
          answers: [
            { itemId: 'e', value: 'allow' },
            { itemId: 'c', value: 'Temiz araç' },
          ],
        });
        expect(res.status).toBe(403);
        expect(answered).toEqual([]);
      } finally {
        multi = null;
        await new Promise((r) => limited.close(r));
      }
    });

    it('get_run_status: çok maddeli soruda kod sayfası verilmez; answer_question hepsini birlikte iletir', async () => {
      multi = 'multi';
      answered.length = 0;
      try {
        const status = JSON.parse(
          (await tool('get_run_status', { runId: 'run-1' })).content[0].text,
        );
        expect(status.openQuestions.map((q: Json) => q.itemId)).toEqual(['a', 'b', 'c']);
        expect(status.openQuestions.every((q: Json) => q.itemsInQuestion === 3)).toBe(true);
        expect(JSON.stringify(status.openQuestions)).not.toContain('codeEntryUrl');
        expect(status.openQuestionsNote).toContain('answers');
        // Tek yanıt: Studio'ya gidilmez, maddeler adlarıyla söylenir.
        const one = await tool('answer_question', {
          questionId: 'q2',
          itemId: 'a',
          answer: 'Galeri',
        });
        expect(one.isError).toBe(true);
        expect(JSON.stringify(one)).toContain('İlan başlığı');
        expect(answered).toEqual([]);
        const all = await tool('answer_question', {
          questionId: 'q2',
          answers: [
            { itemId: 'a', answer: 'Galeri' },
            { itemId: 'b', answer: 'gizli-deger-91' },
            { itemId: 'c', answer: 'Temiz araç' },
          ],
        });
        expect(all.isError).toBeFalsy();
        expect(JSON.stringify(all)).not.toContain('gizli-deger-91');
        expect(answered).toHaveLength(1);
        expect(answered[0].answers).toEqual([
          { id: 'a', value: 'Galeri' },
          { id: 'b', value: 'gizli-deger-91' },
          { id: 'c', value: 'Temiz araç' },
        ]);
      } finally {
        multi = null;
      }
    });

    it('sayfa (gerçek tarayıcı): bütün maddeler görünür, gizli alan parola türündedir, tek istekle gönderilir', async (ctx) => {
      let browser;
      try {
        browser = await chromium.launch();
      } catch {
        return ctx.skip();
      }
      multi = 'multi';
      answered.length = 0;
      try {
        const { url } = await urls();
        const page = await browser.newPage();
        await page.goto(url);
        await expect.poll(() => page.locator('#qitems .item').count()).toBe(3);
        expect(await page.locator('#qitems input[type=password]').count()).toBe(1);
        expect(await page.locator('#qitems input[type=text]').count()).toBe(1);
        // Eksik maddeyle gönderme: istek gitmez, eksik olan söylenir.
        await page.locator('#qitems input[type=password]').fill('gizli-deger-91');
        await page.locator('#qsend').click();
        await expect.poll(() => page.locator('#qhint').textContent()).toContain('Hangi üye türü?');
        expect(answered).toEqual([]);
        await page.locator('#qitems button', { hasText: 'Galeri' }).click();
        await page.locator('#qitems input[type=text]').fill('Temiz araç');
        await page.locator('#qsend').click();
        await expect.poll(() => page.locator('#qhint').textContent()).toContain('Yanıt iletildi');
        expect(answered).toHaveLength(1);
        expect(answered[0].answers).toEqual([
          { id: 'a', value: 'Galeri' },
          { id: 'b', value: 'gizli-deger-91' },
          { id: 'c', value: 'Temiz araç' },
        ]);
        expect(await page.locator('#qitems input[type=password]').inputValue()).toBe('');
        await page.close();
      } finally {
        multi = null;
        await browser.close();
      }
    });
  });

  it('kartın durumu: sorulmadı → bekleniyor → açıldı; kart göstermeyen istemcide not_shown', async () => {
    asking = true;
    const card = async () =>
      JSON.parse((await tool('get_run_status', { runId: 'run-1' })).content[0].text)
        .openQuestions[0].card;
    try {
      expect(await card()).toBe('not_asked');
      await tool('ask_user', { questionId: 'q1', itemId: 'i1' });
      expect(await card()).toBe('pending');
      // Kart açılmadan süre geçerse (terminal): model soruyu sohbette sorar.
      const real = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real + 13_000);
      expect(await card()).toBe('not_shown');
      clock.mockRestore();
      await tool('card_opened', { questionId: 'q1', itemId: 'i1' });
      expect(await card()).toBe('shown');
      const status = JSON.parse((await tool('get_run_status', { runId: 'run-1' })).content[0].text);
      expect(status.openQuestionsNote).toContain('watchUrl');
      expect(status.openQuestionsNote).toContain('answer_question');
    } finally {
      vi.restoreAllMocks();
      asking = false;
    }
  });

  it('STUDIO_MCP_WATCH_ANSWERS: off iken soru görünür ama sayfadan yanıtlanamaz', async () => {
    const closed = createServer(
      createApp({
        studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
        token: TOKEN,
        timeoutMs: 5000,
        publicBase: 'https://rapor.ornek.invalid',
        linkTtlSec: 3600,
        mediaTtlSec: 3600,
        watchAnswers: 'off',
      }),
    );
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const other = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    asking = true;
    answered.length = 0;
    try {
      // İmza aynı belirteçten türediği için aynı bağlantı bu sunucuda da geçerlidir.
      const url = (await watchUrl()).replace('https://rapor.ornek.invalid', other);
      const status = await (await fetch(`${url}&s=1`)).json();
      expect(status.questions[0]).toMatchObject({ questionId: 'q1', answerable: false });
      const res = await fetch(url.replace('/w/run-1?', '/w/run-1/answer?'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ questionId: 'q1', itemId: 'i1', value: '482913' }),
      });
      expect(res.status).toBe(403);
      expect(answered).toEqual([]);
    } finally {
      asking = false;
      await new Promise((r) => closed.close(r));
    }
  });

  it('imzasız ya da başka koşunun imzasıyla sayfa ve kare açılmaz; kare ana belirteçle de açılmaz', async () => {
    const url = local(await watchUrl());
    expect((await fetch(`${base}/w/run-1`)).status).toBe(401);
    expect((await fetch(url.replace('/w/run-1', '/w/run-2'))).status).toBe(401);
    expect((await fetch(url.replace('/w/run-1', '/f/run-1'))).status).toBe(401);
    expect(
      (await fetch(`${base}/f/run-1`, { headers: { authorization: `Bearer ${TOKEN}` } })).status,
    ).toBe(401);
  });

  it('K-395 (gerçek tarayıcı): izlenen koşu bitince sayfa kendiliğinden rapora geçer; bittikten sonra açılan sayfa yerinde kalır', async (ctx) => {
    let browser;
    try {
      browser = await chromium.launch();
    } catch {
      return ctx.skip();
    }
    const before = state;
    try {
      const url = local(await watchUrl());
      const page = await browser.newPage();
      await page.goto(url);
      await expect.poll(() => page.locator('#state').textContent()).toBe('Canlı');
      state = 'completed';
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe('/r/run-1');
      expect(page.url()).toMatch(/\/r\/run-1\?e=\d+&k=[\w-]+$/);
      // Koşu bitmişken açılan canlı sayfa kimseyi bir yere götürmez: düğmesi oradadır.
      const late = await browser.newPage();
      await late.goto(url);
      await expect.poll(() => late.locator('#state').textContent()).toBe('Başarısız');
      expect(await late.locator('#what').textContent()).toBe('Koşu bitti: başarısız');
      await late.waitForTimeout(3500);
      expect(new URL(late.url()).pathname).toBe('/w/run-1');
      expect(await late.locator('a.btn', { hasText: 'Raporu aç' }).count()).toBe(1);
    } finally {
      state = before;
      await browser.close();
    }
  });

  it('kare yokken 404; koşu bitince durum final ve sonuç döner', async () => {
    const html = await (await fetch(local(await watchUrl()))).text();
    const cfg = JSON.parse(/id="cfg">(.*?)<\/script>/.exec(html)![1]!);
    hasFrame = false;
    expect((await fetch(`${base}${cfg.frameUrl}`)).status).toBe(404);
    state = 'completed';
    expect(await (await fetch(`${base}${cfg.statusUrl}`)).json()).toMatchObject({
      final: true,
      verdict: 'failed',
      verdictLabel: 'Başarısız',
    });
  });
});
