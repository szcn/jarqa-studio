/**
 * "Kod gir" yolu: koşu gizli girdi isteyince durum çıktısı tek kullanımlık bağlantı verir; değer
 * o sayfadan doğrudan (sahte) Studio'ya gider ve hiçbir yanıtta geri dönmez.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { CODE_MAX_ATTEMPTS, CodeTickets } from '../src/code-entry.js';
import type { Json } from '../src/findings.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const CODE = '918273';

interface Q {
  id: string;
  status: string;
  waiting?: boolean;
  kind: string;
}
let questions: Q[] = [];
let answerStatus = 200;
const answered: Array<{ id: string; body: Json }> = [];
const view = (q: Q): Json => ({
  id: q.id,
  conversationId: 'conv-1',
  status: q.status,
  createdAt: '2026-12-26T07:00:00.000Z',
  ...(q.waiting ? { waiting: true } : {}),
  questions: [
    {
      id: `${q.id}-i`,
      text: 'SMS ile gelen <b>kodu</b> girin',
      kind: q.kind,
      secretName: 'OTP_KODU',
    },
  ],
});

let studio: Server;
let mcp: Server;
let base = '';

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const p = url.pathname;
    if (p === '/api/conversations/conv-1/workspace')
      return json({ questions: questions.map(view) });
    const one = /^\/api\/questions\/([^/]+)$/.exec(p);
    if (one && req.method === 'GET') {
      const q = questions.find((x) => x.id === one[1]);
      return q ? json(view(q)) : json({ error: { message: 'yok' } }, 404);
    }
    const ans = /^\/api\/questions\/([^/]+)\/answer$/.exec(p);
    if (ans && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        answered.push({ id: ans[1]!, body: JSON.parse(raw) });
        if (answerStatus !== 200) return json({ error: { message: 'olmadı' } }, answerStatus);
        const q = questions.find((x) => x.id === ans[1])!;
        q.status = 'answered';
        json({ question: view(q), userMessageId: null, assistantMessageId: null });
      });
      return;
    }
    if (p === '/api/test-runs')
      return json({ items: [{ id: 'run-1', conversationId: 'conv-1', createdAt: 'x' }] });
    if (p === '/api/test-runs/run-1')
      return json({ run: { id: 'run-1', conversationId: 'conv-1', state: 'running' }, cases: [] });
    if (p === '/api/test-runs/run-1/summary') return json({ final: false, cases: [] });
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

beforeEach(() => {
  answered.length = 0;
  answerStatus = 200;
});

async function call(name: string, args: object): Promise<{ raw: string; result: Json }> {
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
  return { raw, result: JSON.parse(line ? line[1]! : raw).result };
}
const status = async (): Promise<Json> =>
  JSON.parse((await call('get_run_status', { runId: 'run-1' })).result.content[0].text);
const local = (url: string) => url.replace('https://rapor.ornek.invalid', base);
const post = (url: string, kod: string) =>
  fetch(local(url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ kod }),
  });

describe('kod gir bağlantısı', () => {
  it('gizli girdi sorusunda bağlantı döner; aynı soru için bağlantı değişmez; açık soru yoksa alan yok', async () => {
    questions = [];
    expect((await status()).openQuestions).toBeUndefined();
    questions = [{ id: 'q1', status: 'open', waiting: true, kind: 'secret' }];
    const a = await status();
    expect(a.openQuestions).toHaveLength(1);
    expect(a.openQuestions[0]).toMatchObject({
      questionId: 'q1',
      itemId: 'q1-i',
      kind: 'secret',
      waiting: true,
    });
    expect(a.openQuestions[0].codeEntryUrl).toMatch(
      /^https:\/\/rapor\.ornek\.invalid\/kod\/[\w-]{32}$/,
    );
    expect(a.openQuestions[0].codeEntryUrl).not.toContain(TOKEN);
    expect((await status()).openQuestions[0].codeEntryUrl).toBe(a.openQuestions[0].codeEntryUrl);
  });

  it('ortam onayı sorusunda kabul edilen yanıt değerleri döner', async () => {
    questions = [{ id: 'q9', status: 'open', waiting: true, kind: 'environment' }];
    const q = (await status()).openQuestions[0];
    expect(q.answerValues).toEqual(['allow', 'allow_read_only', 'deny']);
    expect(q.codeEntryUrl).toBeUndefined();
  });

  it('düz metin sorusunda bağlantı üretilmez', async () => {
    questions = [{ id: 'q2', status: 'open', waiting: true, kind: 'text' }];
    const q = (await status()).openQuestions[0];
    expect(q.kind).toBe('text');
    expect(q.codeEntryUrl).toBeUndefined();
  });

  it('sayfa belirteçsiz açılır, soru metni kaçışlıdır; kod Studio’ya gider, sayfaya geri yazılmaz, bağlantı bir daha çalışmaz', async () => {
    questions = [{ id: 'q3', status: 'open', waiting: true, kind: 'secret' }];
    const url = (await status()).openQuestions[0].codeEntryUrl as string;
    const form = await fetch(local(url));
    expect(form.status).toBe(200);
    expect(form.headers.get('cache-control')).toBe('no-store');
    expect(form.headers.get('content-security-policy')).toContain("form-action 'self'");
    const html = await form.text();
    expect(html).toContain('&lt;b&gt;kodu&lt;/b&gt;');
    expect(html).not.toContain('<b>kodu');

    const sent = await post(url, `  ${CODE} `);
    expect(sent.status).toBe(200);
    const page = await sent.text();
    expect(page).toContain('Kod iletildi');
    expect(page).not.toContain(CODE);
    expect(answered).toHaveLength(1);
    expect(answered[0]!.id).toBe('q3');
    expect(answered[0]!.body.answers).toEqual([{ id: 'q3-i', value: CODE }]);
    expect(Object.keys(answered[0]!.body).sort()).toEqual(['answers', 'clientRequestId']);

    expect((await fetch(local(url))).status).toBe(410);
    expect((await post(url, CODE)).status).toBe(410);
    expect(answered).toHaveLength(1);
  });

  it('bilinmeyen bağlantı 410; boş kod 400 ve Studio’ya istek gitmez', async () => {
    expect((await fetch(`${base}/kod/${'x'.repeat(32)}`)).status).toBe(410);
    questions = [{ id: 'q4', status: 'open', waiting: true, kind: 'secret' }];
    const url = (await status()).openQuestions[0].codeEntryUrl as string;
    expect((await post(url, '   ')).status).toBe(400);
    expect(answered).toEqual([]);
  });

  it('soran artık beklemiyorsa kod İLETİLMEZ ve bağlantı kapanır', async () => {
    questions = [{ id: 'q5', status: 'open', waiting: true, kind: 'secret' }];
    const url = (await status()).openQuestions[0].codeEntryUrl as string;
    questions[0]!.waiting = false;
    const res = await post(url, CODE);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('Test artık beklemiyor');
    expect(answered).toEqual([]);
    expect((await fetch(local(url))).status).toBe(410);
  });

  it('soru kapanmışsa kod iletilmez', async () => {
    questions = [{ id: 'q6', status: 'open', waiting: true, kind: 'secret' }];
    const url = (await status()).openQuestions[0].codeEntryUrl as string;
    questions[0]!.status = 'dismissed';
    expect((await post(url, CODE)).status).toBe(409);
    expect(answered).toEqual([]);
  });

  it('Studio hata verirse form yeniden gelir; deneme hakkı bitince bağlantı kapanır', async () => {
    questions = [{ id: 'q7', status: 'open', waiting: true, kind: 'secret' }];
    const url = (await status()).openQuestions[0].codeEntryUrl as string;
    answerStatus = 500;
    for (let i = 1; i < CODE_MAX_ATTEMPTS; i++) {
      const res = await post(url, CODE);
      expect(res.status).toBe(502);
      const html = await res.text();
      expect(html).toContain('Kod iletilemedi');
      expect(html).not.toContain(CODE);
    }
    expect((await post(url, CODE)).status).toBe(410);
    expect((await fetch(local(url))).status).toBe(410);
  });

  it('answer_question: yanıt olduğu gibi gider, dönüşte değer yok', async () => {
    questions = [{ id: 'q8', status: 'open', waiting: true, kind: 'secret' }];
    const { raw, result } = await call('answer_question', { questionId: 'q8', answer: CODE });
    expect(raw).not.toContain(CODE);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      questionId: 'q8',
      itemId: 'q8-i',
      answered: true,
      status: 'answered',
      resumedInPlace: true,
    });
    expect(answered[0]!.body.answers).toEqual([{ id: 'q8-i', value: CODE }]);
  });
});

describe('biletler', () => {
  it('süre dolunca geçersiz; kullanılınca geçersiz', () => {
    let now = 1_000;
    const store = new CodeTickets(60_000, () => now);
    const input = { questionId: 'q', itemId: 'i', conversationId: 'c', label: 'x' };
    const first = store.issue(input);
    expect(store.get(first.token)).toBe(first);
    now += 60_001;
    expect(store.get(first.token)).toBeNull();
    const second = store.issue(input);
    expect(second.token).not.toBe(first.token);
    store.consume(second);
    expect(store.get(second.token)).toBeNull();
  });
});
