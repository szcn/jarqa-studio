/**
 * Soru kartı (MCP Apps): araç ve kaynak bildirimi, ve görünümün gerçek bir tarayıcıda, ana
 * pencereyi taklit eden bir sayfayla uçtan uca konuşması (el sıkışma → soru → yanıt → araç çağrısı).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { MCP_APP_MIME, QUESTION_CARD_HTML, QUESTION_CARD_URI } from '../src/question-card.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const answered: Json[] = [];
let answerStatus = 200;
let kind = 'secret';
let studio: Server;
let mcp: Server;
let base = '';
let browser: Browser | null = null;

beforeAll(async () => {
  studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const question = {
      id: 'q1',
      status: 'open',
      waiting: true,
      waitingUntil: '2026-12-26T10:00:00.000Z',
      questions: [
        {
          id: 'i1',
          kind,
          text: 'SSO doğrulama <kodunu> girin',
          ...(kind === 'environment' ? { environment: { baseUrl: 'https://t.invalid' } } : {}),
        },
      ],
    };
    if (p === '/api/questions/q1' && req.method === 'GET') return json(question);
    // Çok maddeli soru: Studio bütün maddeleri aynı istekte ister.
    const many = {
      id: 'q3',
      status: 'open',
      waiting: true,
      waitingUntil: null,
      questions: [
        { id: 'a', kind: 'text', text: 'Hangi üye türü?', options: ['Bireysel', 'Galeri'] },
        { id: 'b', kind: 'secret', text: 'Test hesabının parolası', secretName: 'HESAP_PAROLA' },
      ],
    };
    if (p === '/api/questions/q3' && req.method === 'GET') return json(many);
    if (p === '/api/questions/q3/answer' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        answered.push(body);
        const details = many.questions
          .filter((item) => !body.answers.some((a: Json) => a.id === item.id))
          .map((item) => ({ path: `body.answers.${item.id}`, message: 'Bu madde yanıtlanmadı' }));
        if (details.length > 0)
          return json({ error: { code: 'validation_failed', message: 'x', details } }, 400);
        json({
          question: { ...many, status: 'answered' },
          userMessageId: null,
          assistantMessageId: null,
        });
      });
      return;
    }
    if (p === '/api/questions/q1/answer' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        answered.push(JSON.parse(raw));
        if (answerStatus !== 200) return json({ error: { message: 'x' } }, answerStatus);
        json({
          question: { ...question, status: 'answered' },
          userMessageId: null,
          assistantMessageId: null,
        });
      });
      return;
    }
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
  try {
    browser = await chromium.launch();
  } catch {
    browser = null; // tarayıcı kurulu değilse görünüm sınaması atlanır
  }
});

afterAll(async () => {
  await browser?.close();
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
});

async function rpc(method: string, params: object): Promise<Json> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  return JSON.parse(line ? line[1]! : raw).result;
}

describe('soru kartı: sunucu', () => {
  it('ask_user kartı bildirir; submit_answer yalnız görünümlere açıktır; kaynak mcp-app HTML’idir', async () => {
    const tools: Json[] = (await rpc('tools/list', {})).tools;
    const ask = tools.find((t) => t.name === 'ask_user')!;
    const submit = tools.find((t) => t.name === 'submit_answer')!;
    expect(ask._meta.ui).toEqual({ resourceUri: QUESTION_CARD_URI });
    expect(submit._meta.ui).toEqual({ resourceUri: QUESTION_CARD_URI, visibility: ['app'] });
    const listed: Json[] = (await rpc('resources/list', {})).resources;
    expect(listed.find((r) => r.uri === QUESTION_CARD_URI)?.mimeType).toBe(MCP_APP_MIME);
    const read = await rpc('resources/read', { uri: QUESTION_CARD_URI });
    expect(read.contents[0]).toMatchObject({ uri: QUESTION_CARD_URI, mimeType: MCP_APP_MIME });
    expect(read.contents[0].text).toBe(QUESTION_CARD_HTML);
    // Tek dosya: dış kaynak ve ağ isteği yok.
    expect(QUESTION_CARD_HTML).not.toMatch(/https?:\/\/|src=|fetch\(|XMLHttpRequest/);
  });

  it('ask_user soruyu yapılandırılmış veriyle döner; submit_answer değeri iletir ve geri yazmaz', async () => {
    kind = 'secret';
    const asked = await rpc('tools/call', { name: 'ask_user', arguments: { questionId: 'q1' } });
    expect(asked.structuredContent).toMatchObject({
      questionId: 'q1',
      itemId: 'i1',
      secret: true,
      status: 'open',
      waiting: true,
    });
    expect(asked.content[0].text).toContain('card alanı');
    answered.length = 0;
    const sent = await rpc('tools/call', {
      name: 'submit_answer',
      arguments: { questionId: 'q1', itemId: 'i1', value: '482913' },
    });
    expect(JSON.stringify(sent)).not.toContain('482913');
    expect(sent.structuredContent).toEqual({ answered: true, resumedInPlace: true });
    expect(answered[0].answers).toEqual([{ id: 'i1', value: '482913' }]);
    answerStatus = 409;
    const late = await rpc('tools/call', {
      name: 'submit_answer',
      arguments: { questionId: 'q1', itemId: 'i1', value: '1' },
    });
    expect(late.isError).toBe(true);
    answerStatus = 200;
  });
});

describe('soru kartı: çok maddeli soru', () => {
  it('ask_user bütün maddeleri döner; submit_answer hepsini tek istekte iletir, eksikte hangisi olduğunu söyler', async () => {
    const asked = await rpc('tools/call', { name: 'ask_user', arguments: { questionId: 'q3' } });
    expect(asked.isError).toBeFalsy();
    expect(asked.structuredContent).toMatchObject({
      questionId: 'q3',
      itemId: 'a',
      status: 'open',
    });
    expect(asked.structuredContent.items).toEqual([
      expect.objectContaining({
        itemId: 'a',
        secret: false,
        text: 'Hangi üye türü?',
        answerValues: ['Bireysel', 'Galeri'],
      }),
      expect.objectContaining({ itemId: 'b', secret: true, text: 'Test hesabının parolası' }),
    ]);
    answered.length = 0;
    const one = await rpc('tools/call', {
      name: 'submit_answer',
      arguments: { questionId: 'q3', itemId: 'a', value: 'Galeri' },
    });
    expect(one.isError).toBe(true);
    expect(one.content[0].text).toContain('Test hesabının parolası');
    expect(one.content[0].text).not.toContain('değeri denetleyip');
    expect(answered).toEqual([]);
    const all = await rpc('tools/call', {
      name: 'submit_answer',
      arguments: {
        questionId: 'q3',
        answers: [
          { itemId: 'a', value: 'Galeri' },
          { itemId: 'b', value: 'gizli-deger-91' },
        ],
      },
    });
    expect(all.isError).toBeFalsy();
    expect(JSON.stringify(all)).not.toContain('gizli-deger-91');
    expect(answered).toHaveLength(1);
    expect(answered[0].answers).toEqual([
      { id: 'a', value: 'Galeri' },
      { id: 'b', value: 'gizli-deger-91' },
    ]);
  });
});

/** Ana pencereyi taklit eden sayfa: görünümü iframe'e koyar, JSON-RPC'yi şartnamedeki sırayla yürütür. */
const HOST = `<!doctype html><meta charset="utf-8"><body><script>
  window.log = []; window.sizes = []; window.calls = [];
  window.cardResult = null; window.callResult = { content: [{type:'text',text:'Yanıt iletildi.'}], structuredContent: {answered:true} };
  window.start = (html) => {
    const f = document.createElement('iframe'); f.id = 'view'; f.setAttribute('sandbox', 'allow-scripts allow-forms');
    f.srcdoc = html; f.style.cssText = 'width:480px;height:300px;border:0'; document.body.appendChild(f);
    window.addEventListener('message', (ev) => {
      if (ev.source !== f.contentWindow) return;
      const m = ev.data; window.log.push(m.method || 'response');
      const reply = (result) => f.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, result }, '*');
      if (m.method === 'ui/initialize') reply({ protocolVersion: m.params.protocolVersion, hostInfo: {name:'sahte',version:'1'}, hostCapabilities: {}, hostContext: { theme: 'dark' } });
      else if (m.method === 'ui/notifications/initialized') f.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: window.cardResult }, '*');
      else if (m.method === 'ui/notifications/size-changed') window.sizes.push(m.params);
      else if (m.method === 'tools/call') { window.calls.push(m.params); reply(window.callResult); }
      else if (m.id !== undefined) reply({});
    });
  };
</script></body>`;

describe('soru kartı: görünüm (gerçek tarayıcı, sahte ana pencere)', () => {
  const open = async (card: Json, callResult?: Json) => {
    const page = await browser!.newPage();
    await page.setContent(HOST);
    await page.evaluate(
      ([c, r, html]) => {
        const w = window as unknown as Json;
        w.cardResult = { content: [], structuredContent: c };
        if (r) w.callResult = r;
        w.start(html);
      },
      [card, callResult ?? null, QUESTION_CARD_HTML] as const,
    );
    return { page, view: page.frameLocator('#view') };
  };

  it('el sıkışır, soruyu gösterir, yazılan kodu submit_answer ile iletir ve kutuyu boşaltır', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, view } = await open({
      questionId: 'q1',
      itemId: 'i1',
      secret: true,
      status: 'open',
      waiting: true,
      text: 'SSO doğrulama <kodunu> girin',
    });
    await expect.poll(() => view.locator('#q').textContent()).toBe('SSO doğrulama <kodunu> girin');
    await view.locator('#value').fill('  482913 ');
    await view.locator('button[type=submit]').click();
    await expect.poll(() => view.locator('#note').textContent()).toContain('Yanıt iletildi');
    const w = await page.evaluate(() => {
      const x = window as unknown as Json;
      return { log: x.log, calls: x.calls, sizes: x.sizes.length };
    });
    expect(w.log.slice(0, 2)).toEqual(['ui/initialize', 'ui/notifications/initialized']);
    // Kart önce açıldığını bildirir, sonra yanıtı iletir.
    expect(w.calls).toEqual([
      { name: 'card_opened', arguments: { questionId: 'q1', itemId: 'i1' } },
      { name: 'submit_answer', arguments: { questionId: 'q1', itemId: 'i1', value: '482913' } },
    ]);
    expect(w.log).toContain('ui/update-model-context');
    expect(w.sizes).toBeGreaterThan(0);
    expect(await view.locator('#value').inputValue()).toBe('');
    expect(await view.locator('#value').isDisabled()).toBe(true);
    expect(await view.locator('html').getAttribute('data-theme')).toBe('dark');
    await page.close();
  });

  it('seçenekli soruda (ortam onayı) düğmeler çıkar; araç hatasında kart yeniden yanıt alır', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, view } = await open(
      {
        questionId: 'q2',
        itemId: 'i1',
        status: 'open',
        waiting: true,
        text: 'Bu adresi onaylıyor musunuz?',
        answerValues: ['allow', 'allow_read_only', 'deny'],
      },
      {
        isError: true,
        content: [{ type: 'text', text: 'Bu soru artık açık değil; yanıt iletilmedi.' }],
      },
    );
    await expect.poll(() => view.locator('#opts button').count()).toBe(3);
    expect(await view.locator('#form').isHidden()).toBe(true);
    await view.locator('#opts button', { hasText: 'İzin ver' }).first().click();
    await expect.poll(() => view.locator('#note').textContent()).toContain('artık açık değil');
    const calls = await page.evaluate(() => (window as unknown as Json).calls);
    expect(calls.map((c: Json) => c.name)).toEqual(['card_opened', 'submit_answer']);
    expect(calls[1].arguments.value).toBe('allow');
    expect(await view.locator('#opts button').first().isDisabled()).toBe(false);
    await page.close();
  });

  it('çok maddeli soruda bütün maddeler görünür; gizli alan parola türündedir ve hepsi tek çağrıyla gider', async (ctx) => {
    if (!browser) return ctx.skip();
    const { page, view } = await open({
      questionId: 'q3',
      itemId: 'a',
      status: 'open',
      waiting: true,
      text: 'Hangi üye türü?',
      answerValues: ['Bireysel', 'Galeri'],
      items: [
        {
          itemId: 'a',
          secret: false,
          text: 'Hangi üye türü?',
          answerValues: ['Bireysel', 'Galeri'],
        },
        { itemId: 'b', secret: true, text: 'Test hesabının parolası' },
      ],
    });
    await expect.poll(() => view.locator('#items .item').count()).toBe(2);
    expect(await view.locator('#items input[type=password]').count()).toBe(1);
    // Eksik maddeyle gönderilmez; eksik olan söylenir.
    await view.locator('#items input[type=password]').fill('gizli-deger-91');
    await view.locator('button[type=submit]').click();
    await expect.poll(() => view.locator('#note').textContent()).toContain('Hangi üye türü?');
    await view.locator('#items button', { hasText: 'Galeri' }).click();
    await view.locator('button[type=submit]').click();
    await expect.poll(() => view.locator('#note').textContent()).toContain('Yanıt iletildi');
    const calls = await page.evaluate(() => (window as unknown as Json).calls);
    expect(calls).toEqual([
      { name: 'card_opened', arguments: { questionId: 'q3', itemId: 'a' } },
      { name: 'card_opened', arguments: { questionId: 'q3', itemId: 'b' } },
      {
        name: 'submit_answer',
        arguments: {
          questionId: 'q3',
          answers: [
            { itemId: 'a', value: 'Galeri' },
            { itemId: 'b', value: 'gizli-deger-91' },
          ],
        },
      },
    ]);
    expect(await view.locator('#items input[type=password]').inputValue()).toBe('');
    await page.close();
  });
});
