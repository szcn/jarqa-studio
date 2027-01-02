/**
 * K-415 (#647): koşu boş yer beklerken `get_run_status` bunu söyler (`queued`, sıradaki yer),
 * `waitSeconds` ile durum değişene kadar bekler; koşu açmadan biten yanıtın metni görünür;
 * yönerge Claude'un testi kendisi yapmasını yasaklar. K-466: cihaz bekleyen test de sıradadır;
 * cümlesini Studio yazar. Sahte Studio.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE_INSTRUCTIONS, createApp, queueSentence, runQueueOf } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { outcome } from './outcome.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';

let studio: Server;
let mcp: Server;
let base = '';
const world = {
  runs: [] as Json[],
  queue: null as Json | null | undefined,
  messages: [] as Json[],
  reads: 0,
  /** K-466: köprünün o anki kodu; null: bu kurulumda köprü yok. */
  bridge: null as string | null,
};

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && url.pathname === '/api/conversations')
      return json({ conversation: { id: 'conv-1' } }, 202);
    if (url.pathname === '/api/device-bridge' && world.bridge !== null)
      return json({
        available: true,
        code: world.bridge,
        message: 'köprü: ' + world.bridge,
        computers: [{ id: 'mac-1' }],
      });
    if (url.pathname === '/api/test-runs')
      return json({
        items: world.runs,
        ...(world.queue === undefined ? {} : { queue: world.queue }),
      });
    if (url.pathname === '/api/conversations/conv-1/outcome') {
      world.reads += 1;
      return json(outcome(world.runs, { queue: world.queue ?? null }));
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
  world.reads = 0;
  world.bridge = null;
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
    expect(world.reads).toBeGreaterThan(2);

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

    world.reads = 0;
    await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 0 });
    await call('get_run_status', { conversationId: 'conv-1' });
    expect(world.reads).toBe(2);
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

    // Yanıtı ajan bitirmedi: "koşu açmadan bitirdi" denmez, yarım metin yanıtı sayılmaz.
    for (const [cut, said] of [
      ['interrupted', 'Studio yeniden başladığı için yanıt yarıda kaldı'],
      ['cancelled', 'Yanıt durduruldu.'],
    ] as const) {
      world.messages = [
        { role: 'assistant', status: cut, createdAt, parts: [{ type: 'text', text: 'Ortamı' }] },
      ];
      const broken = await page();
      expect(broken).toContain('data-wait="ended"');
      expect(broken).toContain(said);
      for (const wrong of ['koşu açmadan', 'Ortamı']) expect(broken).not.toContain(wrong);
      const d = data(await call('get_run_status', { conversationId: 'conv-1' }));
      expect(d.status).toBe('not_started');
      expect(d.preparation.cut).toBe(cut);
      expect(d.note).toContain(`Test başlamadı. ${said}`);
      expect(d.note).toContain('kullanıcı isterse testi yeniden iste');
      expect(d.note).not.toContain('send_message');
    }

    // Konuşma okunamazsa sayfa eskisi gibi yalnız bekler.
    world.messages = [];
    const plain = await page();
    expect(plain).toContain('data-wait="waiting"');
    expect(plain).toContain('Test hazırlanıyor');
  });

  const SENTENCE =
    "Test sırada: bilgisayarında Android'de başka bir testin sürüyor. O bitince kendiliğinden başlar.";
  const device = (ahead: number, more: Json = {}): Json => ({
    ahead,
    running: 1,
    limit: 1,
    since: '2027-01-01T05:00:00.000Z',
    reason: 'device',
    device: {
      platform: 'android',
      computer: 'Ayse MacBook',
      holder: { conversationId: 'conv-0', title: 'Sepet' },
    },
    message: SENTENCE,
    ...more,
  });

  it('K-466: cihaz bekleyen testin cümlesini Studio yazar; eski Studio’da burada kurulur', () => {
    expect(runQueueOf(device(0))).toEqual({
      ahead: 0,
      running: 1,
      limit: 1,
      since: '2027-01-01T05:00:00.000Z',
      reason: 'device',
      device: { computer: 'Ayse MacBook', platform: 'android', test: 'Sepet' },
      message: SENTENCE,
    });
    expect(queueSentence(runQueueOf(device(0))!)).toBe(SENTENCE);
    expect(
      runQueueOf(device(0, { device: { computer: 'PC', platform: null }, message: ' ' })),
    ).toEqual({
      ahead: 0,
      running: 1,
      limit: 1,
      since: '2027-01-01T05:00:00.000Z',
      reason: 'device',
      device: { computer: 'PC', platform: null, test: null },
    });
    for (const bad of [null, 'x', { platform: 'ios' }])
      expect(runQueueOf(device(0, { device: bad }))).not.toHaveProperty('device');
    // Studio'nun cümlesi her nedende geçerlidir.
    expect(
      queueSentence({
        ahead: 0,
        running: 3,
        limit: 3,
        since: null,
        reason: 'slots',
        message: 'Studio dedi.',
      }),
    ).toBe('Studio dedi.');
  });

  it('K-466: test hemen sıraya girdiyse başlatan araç da söyler; girmediyse eskisi gibidir', async () => {
    reset();
    world.queue = device(0);
    const began = Date.now();
    const waiting = data(await call('run_test', { criterion: 'Android emülatöründe sepeti dene' }));
    // Sıra belli olunca koşu kaydı beklenmez.
    expect(Date.now() - began).toBeLessThan(1500);
    expect(waiting).toMatchObject({
      conversationId: 'conv-1',
      runId: null,
      status: 'queued',
      queue: { ahead: 0, reason: 'device', message: SENTENCE },
    });
    // Kendi Claude'unda soran kişiye hangi testinin, nerede sürdüğü de söylenir.
    expect(waiting.note).toContain(
      `${SENTENCE} Süren test: "Sepet" (Ayse MacBook). Bunu kullanıcıya söyle.`,
    );
    expect(waiting.note).toContain('Testi yeniden başlatma');
    expect(waiting.reportUrl).toContain('/c/conv-1');

    world.queue = null;
    world.runs = [{ id: 'run-1', conversationId: 'conv-1', createdAt: 'x' }];
    const started = data(await call('run_test', { criterion: 'Sepeti dene' }));
    expect(started.runId).toBe('run-1');
    for (const key of ['status', 'queue', 'note']) expect(started).not.toHaveProperty(key);
  });

  it('K-466: durum aracı ve sayfa aynı cümleyi verir; sayfada sunucunun sayıları yoktur', async () => {
    reset();
    world.queue = device(1, { message: SENTENCE.replace('O bitince', 'Önünde 1 test daha var;') });
    const d = data(await call('get_run_status', { conversationId: 'conv-1' }));
    expect(d.status).toBe('queued');
    expect(d.note).toContain('Önünde 1 test daha var;');
    expect(d.queue.device).toEqual({
      computer: 'Ayse MacBook',
      platform: 'android',
      test: 'Sepet',
    });
    const link = Object.values(d).find(
      (v): v is string => typeof v === 'string' && v.startsWith('https://rapor.ornek.invalid/c/'),
    )!;
    const res = await fetch(link.replace('https://rapor.ornek.invalid', base));
    const page = await res.text();
    expect(page).toContain('data-wait="queued"');
    expect(page).toContain('Bilgisayarında Android&#39;de başka bir testin sürüyor');
    // Bağlantıyı alan herkesin gördüğü sayfada bilgisayarın ve öteki testin adı yoktur.
    for (const name of ['Ayse MacBook', 'Sepet']) expect(page).not.toContain(name);
    expect(page).not.toContain('Süren koşu');
    expect(page).not.toContain('Aynı anda en çok');
  });

  it('K-466: koşu açıkken öteki platform bekleniyorsa o da söylenir; koşunun durumu değişmez', async () => {
    reset();
    world.runs = [{ id: 'run-1', conversationId: 'conv-1', createdAt: 'x', state: 'running' }];
    const message =
      "Testin iPhone bölümü sırada: bilgisayarında iPhone'da başka bir testin sürüyor. O bitince kendiliğinden sürer.";
    world.queue = device(0, { message });
    const d = data(await call('get_run_status', { conversationId: 'conv-1' }));
    expect(d).toMatchObject({ runId: 'run-1', status: 'running', final: false });
    expect(d.queue.message).toBe(message);
    expect(d.note).toContain(message);
    world.queue = null;
    const after = data(await call('get_run_status', { conversationId: 'conv-1' }));
    expect(after).not.toHaveProperty('queue');
  });

  it('K-466: beklenen şey ya da köprünün durumu değişince bekleyen çağrı döner', async () => {
    reset();
    world.queue = device(0);
    setTimeout(() => {
      world.queue = { ahead: 0, running: 3, limit: 3, since: 'x', reason: 'memory' };
    }, 120);
    const moved = data(await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 5 }));
    expect(moved.queue.reason).toBe('memory');
    expect(moved.waited.changed).toBe(true);

    world.queue = device(0);
    world.bridge = 'ready';
    setTimeout(() => {
      world.bridge = 'disconnected';
    }, 120);
    const lost = data(await call('get_run_status', { conversationId: 'conv-1', waitSeconds: 5 }));
    expect(lost.deviceBridge).toMatchObject({
      code: 'disconnected',
      message: 'köprü: disconnected',
    });
    expect(lost.waited.changed).toBe(true);
  });

  it('yönerge: Claude testi kendisi yapmaz, durum aracıyla bekler, sıradaki yeri söyler', () => {
    expect(BASE_INSTRUCTIONS).toContain('kendi tarayıcınızda AÇMAYIN');
    expect(BASE_INSTRUCTIONS).toContain('waitSeconds');
    expect(BASE_INSTRUCTIONS).toContain('queue.ahead');
    expect(BASE_INSTRUCTIONS).toContain('süre tahmini uydurmayın');
    // K-466: iki platform aynı anda: iki test.
    expect(BASE_INSTRUCTIONS).toContain('her platform için ayrı bir test başlatın');
    expect(BASE_INSTRUCTIONS).toContain('reddedilmez, sıraya girer');
  });
});
