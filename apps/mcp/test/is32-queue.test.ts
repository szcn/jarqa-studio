/**
 * K-415 (#647): koşu boş yer beklerken `get_run_status` bunu söyler (`queued`, sıradaki yer),
 * `waitSeconds` ile durum değişene kadar bekler; koşu açmadan biten yanıtın metni görünür;
 * yönerge Claude'un testi kendisi yapmasını yasaklar. Sahte Studio.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE_INSTRUCTIONS, createApp, queueSentence, runQueueOf } from '../src/app.js';
import type { Json } from '../src/findings.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';

let studio: Server;
let mcp: Server;
let base = '';
const world = {
  runs: [] as Json[],
  queue: null as Json | null | undefined,
  messages: [] as Json[],
  listCalls: 0,
};

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/test-runs') {
      world.listCalls += 1;
      return json({
        items: world.runs,
        ...(world.queue === undefined ? {} : { queue: world.queue }),
      });
    }
    if (url.pathname === '/api/conversations/conv-1')
      return json({
        conversation: { id: 'conv-1', messageCount: world.messages.length },
        messages: world.messages,
      });
    if (url.pathname === '/api/test-runs/run-1')
      return json({
        run: { id: 'run-1', conversationId: 'conv-1', state: 'running', title: 'T' },
        cases: [],
      });
    if (url.pathname === '/api/test-runs/run-1/summary')
      return json({ final: false, run: { state: 'running' }, cases: [] });
    if (url.pathname === '/api/test-runs/run-1/assertions') return json({ items: [] });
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
      statusWaitStepMs: 20,
    }),
  );
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
});

afterAll(async () => {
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
  const parsed = JSON.parse(line ? line[1]! : raw);
  return parsed.result ?? parsed;
}
const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
const data = (result: Json): Json => JSON.parse(result.content[0].text);
const reset = (): void => {
  world.runs = [];
  world.queue = null;
  world.messages = [];
  world.listCalls = 0;
};

describe('K-415: sıra ve bekleme', () => {
  it('sıradaki yer okunur; biçimi tutmayan değer sıra sayılmaz', () => {
    expect(
      runQueueOf({ ahead: 0, running: 3, limit: 3, since: '2026-12-31T11:19:00.000Z' }),
    ).toEqual({
      ahead: 0,
      running: 3,
      limit: 3,
      since: '2026-12-31T11:19:00.000Z',
      reason: 'slots',
    });
    // K-419: yer var ama bellek yetmiyor.
    expect(
      runQueueOf({ ahead: 1, running: 2, limit: 6, since: 'x', reason: 'memory' }),
    ).toMatchObject({
      reason: 'memory',
    });
    expect(queueSentence({ ahead: 1, running: 2, limit: 6, since: null, reason: 'memory' })).toBe(
      'Test sırada: sunucunun belleği şu an yeni bir koşuya yetmiyor (2 koşu sürüyor). Önünde 1 test var. Süren koşulardan biri bitince kendiliğinden başlar.',
    );
    for (const bad of [
      null,
      undefined,
      'x',
      {},
      { ahead: -1, running: 1, limit: 1 },
      { ahead: 0, running: 1, limit: 0 },
      { ahead: 1.5, running: 1, limit: 2 },
    ])
      expect(runQueueOf(bad)).toBeNull();
    expect(queueSentence({ ahead: 0, running: 3, limit: 3, since: null, reason: 'slots' })).toBe(
      'Test sırada: aynı anda en çok 3 koşu yürür ve hepsi dolu. Sıradaki ilk test bu. Süren koşulardan biri bitince kendiliğinden başlar.',
    );
    expect(
      queueSentence({ ahead: 2, running: 3, limit: 3, since: null, reason: 'slots' }),
    ).toContain('Önünde 2 test var.');
    expect(
      queueSentence({ ahead: 2, running: 3, limit: 3, since: null, reason: 'slots' }),
    ).not.toMatch(/dakika|saniye|yaklaşık/);
  });

  it('koşu sıradayken durum "queued" ve cümle sıradaki yeri söyler', async () => {
    reset();
    world.queue = { ahead: 1, running: 3, limit: 3, since: '2026-12-31T11:19:00.000Z' };
    const d = data(await call('get_run_status', { conversationId: 'conv-1' }));
    expect(d.status).toBe('queued');
    expect(d.runId).toBeNull();
    expect(d.queue).toEqual({
      ahead: 1,
      running: 3,
      limit: 3,
      since: '2026-12-31T11:19:00.000Z',
      reason: 'slots',
    });
    expect(d.note).toContain('Önünde 1 test var.');
    expect(d.note).toContain('yeniden başlatma');
    expect(d.waited).toBeUndefined();
  });

  it('sıra yokken (eski Studio alanı hiç göndermese de) "no_run_yet" ve hazırlık notu', async () => {
    reset();
    for (const queue of [null, undefined]) {
      world.queue = queue;
      const d = data(await call('get_run_status', { conversationId: 'conv-1' }));
      expect(d.status).toBe('no_run_yet');
      expect(d.queue).toBeUndefined();
      expect(d.note).toContain('test hazırlanıyor');
      expect(d.preparation).toBeUndefined();
    }
  });

  it('koşu açmadan biten yanıt: "not_started" ve ajanın sözü; sıradaysa "queued"', async () => {
    reset();
    const text = 'Ortam kayıtlı değil, koşu açamadım.';
    const createdAt = new Date(Date.now() - 70_000).toISOString();
    world.messages = [
      {
        role: 'user',
        status: 'completed',
        createdAt,
        parts: [{ type: 'text', text: 'testi koş' }],
      },
      {
        role: 'assistant',
        status: 'completed',
        createdAt,
        parts: [
          {
            type: 'tool_activity',
            toolUseId: 'x',
            tool: 'knowledge.search',
            summary: 'ara',
            status: 'succeeded',
          },
          { type: 'text', text },
        ],
      },
    ];
    const done = data(await call('get_run_status', { conversationId: 'conv-1' }));
    expect(done.status).toBe('not_started');
    expect(done.preparation).toEqual({
      state: 'ended',
      seconds: null,
      activity: null,
      reply: text,
      error: null,
    });
    expect(done.note).toContain('ajan koşu açmadan yanıtını bitirdi');
    expect(done.note).not.toContain('hazırlanıyor');

    world.queue = { ahead: 0, running: 3, limit: 3, since: 'x' };
    expect(data(await call('get_run_status', { conversationId: 'conv-1' })).status).toBe('queued');
  });

  it('hazırlık sürerken ajanın o anki adımı ve yanıtın ne zamandır sürdüğü görünür', async () => {
    reset();
    const createdAt = new Date(Date.now() - 70_000).toISOString();
    world.messages = [
      {
        role: 'user',
        status: 'completed',
        createdAt,
        parts: [{ type: 'text', text: 'testi koş' }],
      },
    ];
    const early = data(await call('get_run_status', { conversationId: 'conv-1' }));
    expect(early.status).toBe('no_run_yet');
    expect(early.preparation).toMatchObject({ state: 'working', activity: null, reply: null });
    expect(early.note).toContain('ajan işi okuyor');

    world.messages.push({
      role: 'assistant',
      status: 'streaming',
      createdAt,
      parts: [
        {
          type: 'tool_activity',
          toolUseId: 'a',
          tool: 'jira.read',
          summary: 'İşi okudu',
          status: 'succeeded',
        },
        {
          type: 'tool_activity',
          toolUseId: 'b',
          tool: 'knowledge.search',
          summary: 'Bilgi kaynaklarında arıyor: ilan verme',
          status: 'running',
        },
        { type: 'text', text: 'yarım cümle' },
      ],
    });
    const live = data(await call('get_run_status', { conversationId: 'conv-1' }));
    expect(live.status).toBe('no_run_yet');
    expect(live.preparation.activity).toEqual({
      tool: 'knowledge.search',
      summary: 'Bilgi kaynaklarında arıyor: ilan verme',
      running: true,
    });
    expect(live.preparation.seconds).toBeGreaterThanOrEqual(70);
    expect(live.preparation.seconds).toBeLessThan(80);
    expect(live.preparation.reply).toBeNull();
    expect(live.note).toMatch(
      /Test hazırlanıyor \(1 dk 1\d sn\)\. Ajanın şu anki adımı: Bilgi kaynaklarında arıyor: ilan verme/,
    );
    expect(JSON.stringify(live)).not.toContain('yarım cümle');
  });

  it('waitSeconds: sıra ilerleyince ve koşu açılınca çağrı kendiliğinden döner', async () => {
    reset();
    world.queue = { ahead: 1, running: 3, limit: 3, since: 'x' };
    setTimeout(() => {
      world.queue = { ahead: 0, running: 3, limit: 3, since: 'x' };
    }, 120);
    const moved = data(await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 5 }));
    expect(moved.status).toBe('queued');
    expect(moved.queue.ahead).toBe(0);
    expect(moved.waited.changed).toBe(true);
    expect(world.listCalls).toBeGreaterThan(2);

    setTimeout(() => {
      world.queue = null;
      world.runs = [{ id: 'run-1', conversationId: 'conv-1', createdAt: 'x' }];
    }, 120);
    const opened = data(await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 5 }));
    expect(opened.runId).toBe('run-1');
    expect(opened.status).toBe('running');
    expect(opened.waited.changed).toBe(true);
  });

  it('waitSeconds: hiçbir şey değişmezse süre dolunca son durumla döner; 0 ve verilmemiş beklemez', async () => {
    reset();
    world.queue = { ahead: 0, running: 3, limit: 3, since: 'x' };
    const started = Date.now();
    const same = data(await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 1 }));
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    expect(same.status).toBe('queued');
    expect(same.waited).toEqual({ seconds: 1, changed: false });

    world.listCalls = 0;
    await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 0 });
    await call('get_run_status', { conversationId: 'conv-1' });
    expect(world.listCalls).toBe(2);
    const over = await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 121 });
    expect(over.isError).toBe(true);
  });

  it('bekleme sayfası aynı şeyi söyler: sırada, ajanın adımı, koşu açmadan biten yanıt', async () => {
    reset();
    const status = data(await call('get_run_status', { conversationId: 'conv-1' }));
    const link = Object.values(status).find(
      (v): v is string => typeof v === 'string' && v.startsWith('https://rapor.ornek.invalid/c/'),
    )!;
    expect(link).toBeTruthy();
    const page = async (): Promise<string> => {
      const res = await fetch(link.replace('https://rapor.ornek.invalid', base), {
        redirect: 'manual',
      });
      expect(res.status).toBe(200);
      return res.text();
    };

    world.queue = { ahead: 2, running: 3, limit: 3, since: 'x' };
    const queued = await page();
    expect(queued).toContain('data-wait="queued"');
    expect(queued).toContain('Test sırada');
    expect(queued).toContain('Önünde 2 test var.');
    expect(queued).toContain('http-equiv="refresh"');

    world.queue = null;
    const createdAt = new Date(Date.now() - 400_000).toISOString();
    world.messages = [
      {
        role: 'assistant',
        status: 'streaming',
        createdAt,
        parts: [
          {
            type: 'tool_activity',
            toolUseId: 'b',
            tool: 'knowledge.search',
            summary: 'Bilgi kaynaklarında arıyor',
            status: 'running',
          },
        ],
      },
    ];
    const working = await page();
    expect(working).toContain('data-wait="waiting"');
    expect(working).toContain('Test hazırlanıyor');
    expect(working).toContain('Bilgi kaynaklarında arıyor');
    expect(working).toMatch(/6 dk \d+ sn/);
    expect(working).toContain('http-equiv="refresh"');

    world.messages = [
      {
        role: 'assistant',
        status: 'completed',
        createdAt,
        parts: [{ type: 'text', text: 'Ortam kayıtlı değil, <b>koşu</b> açamadım.' }],
      },
    ];
    const ended = await page();
    expect(ended).toContain('data-wait="ended"');
    expect(ended).toContain('Test başlamadı');
    expect(ended).toContain('Ortam kayıtlı değil, &lt;b&gt;koşu&lt;/b&gt; açamadım.');
    expect(ended).not.toContain('<b>koşu</b>');

    // Konuşma okunamazsa sayfa eskisi gibi yalnız bekler.
    world.messages = [];
    const plain = await page();
    expect(plain).toContain('data-wait="waiting"');
    expect(plain).toContain('Test hazırlanıyor');
  });

  it('yönerge: Claude testi kendisi yapmaz, durum aracıyla bekler, sıradaki yeri söyler', () => {
    expect(BASE_INSTRUCTIONS).toContain('kendi tarayıcınızda AÇMAYIN');
    expect(BASE_INSTRUCTIONS).toContain('waitSeconds');
    expect(BASE_INSTRUCTIONS).toContain('queue.ahead');
    expect(BASE_INSTRUCTIONS).toContain('süre tahmini uydurmayın');
  });
});
