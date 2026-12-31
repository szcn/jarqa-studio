/**
 * K-391: Studio'ya yüklenmiş test uygulamaları ve mobil testte elle seçim MCP araçlarında.
 * `computer`, `device`, `app` ad ya da kimlikle verilir; MCP bunları Studio'nun beklediği
 * kimliklere çevirir. Tutmayan ya da birden çok şeye uyan ad testi başlatmaz. Sahte Studio.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';

let studio: Server;
let mcp: Server;
let base = '';
const posted: Json[] = [];

const PIXEL = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel 8' };
const IPHONE = { id: 'A1B2-0001', platform: 'ios', kind: 'simulator', name: 'iPhone 17' };
const computer = (computerId: string, name: string, devices: Json[], connected = true): Json => ({
  computerId,
  computer: name,
  os: 'mac',
  connected,
  busy: false,
  android: 'ready',
  ios: 'ready',
  starting: null,
  iphonePlugged: false,
  devices,
  connectedAt: '2026-12-30T10:00:00.000Z',
});
const app = (id: string, platform: string, name: string, pkg: string, version: string): Json => ({
  id,
  platform,
  fileName: name.toLowerCase() + (platform === 'ios' ? '.zip' : '.apk'),
  name,
  package: pkg,
  version,
  build: '7',
  sizeBytes: 1234,
  sha256: 'c'.repeat(64),
  uploadedBy: 'Ayse',
  uploadedAt: '2026-12-30T09:00:00.000Z',
});
const world = {
  bridge: true,
  computers: [] as Json[],
  apps: [] as Json[],
};

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && url.pathname === '/api/conversations') {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')));
      req.on('end', () => {
        posted.push(JSON.parse(raw) as Json);
        json({ conversation: { id: 'conv-9' } }, 202);
      });
      return;
    }
    if (url.pathname === '/api/device-bridge') {
      // As Studio answers: the sentence is about the asked computer, or about all of them.
      const asked = url.searchParams.get('computerId');
      const mine = world.computers.filter((c) => asked === null || c.computerId === asked);
      const up = mine.some((c) => c.connected === true);
      return json({
        available: world.bridge,
        code: up ? 'ready' : mine.length === 0 ? 'not_connected' : 'disconnected',
        message: up
          ? ''
          : mine.length === 0
            ? "Bilgisayarın Studio'ya bağlı değil."
            : String(mine[0]!.computer) + " şu an Studio'ya bağlı değil.",
        computers: world.computers,
        installMac: null,
        installWindows: null,
      });
    }
    if (url.pathname === '/api/test-apps') return json({ items: world.apps });
    if (url.pathname === '/api/agents') return json({ items: [], defaultAgentId: null });
    if (url.pathname === '/api/test-runs')
      return json({ items: [{ id: 'run-9', conversationId: 'conv-9', createdAt: 'x' }] });
    if (url.pathname === '/api/conversations/conv-9')
      return json({ conversation: { id: 'conv-9', messageCount: 1 }, messages: [] });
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
  posted.length = 0;
  world.bridge = true;
  world.computers = [computer('c-1', 'Ayse MacBook', [PIXEL, IPHONE])];
  world.apps = [
    app('app-3', 'android', 'Ornek', 'com.example.app', '4.2.1'),
    app('app-2', 'ios', 'Ornek iOS', 'com.example.ios', '4.2.0'),
    app('app-1', 'android', 'Ornek', 'com.example.app', '4.2.0'),
  ];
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
const run = (extra: object) =>
  call('run_test', {
    criterion: 'Android uygulamasında ilan ara',
    environment: 'deneme',
    ...extra,
  });

describe('K-391: list_test_apps', () => {
  it('yüklü uygulamaları en yenisi başta verir; dosyanın özeti dönmez', async () => {
    const d = data(await call('list_test_apps', {}));
    expect(d.items.map((item: Json) => item.id)).toEqual(['app-3', 'app-2', 'app-1']);
    expect(d.items[0]).toEqual({
      id: 'app-3',
      platform: 'android',
      name: 'Ornek',
      package: 'com.example.app',
      version: '4.2.1',
      build: '7',
      fileName: 'ornek.apk',
      sizeBytes: 1234,
      uploadedBy: 'Ayse',
      uploadedAt: '2026-12-30T09:00:00.000Z',
    });
    expect(JSON.stringify(d)).not.toContain('sha256');
  });

  it('araç listesinde vardır; koşu araçları üç isteğe bağlı alanı taşır', async () => {
    const tools: Json[] = (await rpc('tools/list', {})).tools;
    expect(tools.some((tool) => tool.name === 'list_test_apps')).toBe(true);
    for (const name of ['run_test', 'run_jira_test', 'run_test_template']) {
      const schema = tools.find((tool) => tool.name === name)!.inputSchema;
      expect(Object.keys(schema.properties)).toEqual(
        expect.arrayContaining(['computer', 'device', 'app']),
      );
      expect(schema.required ?? []).not.toEqual(expect.arrayContaining(['computer']));
    }
  });
});

describe('K-391: elle seçim', () => {
  it('hiçbiri verilmezse istek bugünkü gibidir: köprü sorulmaz, device alanı gitmez', async () => {
    world.bridge = false;
    const d = data(await run({}));
    expect(d.conversationId).toBe('conv-9');
    expect(posted).toHaveLength(1);
    expect(posted[0]).not.toHaveProperty('device');
  });

  it('ad ya da kimlik Studio’nun kimliklerine çevrilir', async () => {
    await run({ computer: 'ayse macbook', device: 'iPhone 17', app: 'app-2' });
    expect(posted[0]!.device).toEqual({
      computerId: 'c-1',
      deviceId: 'A1B2-0001',
      appIds: ['app-2'],
    });
    // Düzeltme 8: yalnız ad. Aynı uygulamanın iki platformu ve birkaç sürümü belirsizlik
    // değildir: her platform için en yenisi gider (büyük/küçük ve Türkçe harf farkı yok sayılır).
    world.apps = [
      app('app-3', 'android', 'Ornek', 'com.example.app', '4.2.1'),
      app('app-2', 'ios', 'Ornek', 'com.example.ios', '4.1.9'),
      app('app-1', 'android', 'Ornek', 'com.example.app', '4.2.0'),
    ];
    await run({ app: 'ORNEK' });
    expect(posted[1]!.device).toMatchObject({ computerId: 'c-1' });
    expect([...(posted[1]!.device.appIds as string[])].sort()).toEqual(['app-2', 'app-3']);
    // Paket adıyla da bulunur; cihaz kimlikle.
    await run({ device: 'A1B2-0001', app: 'com.example.ios' });
    expect(posted[2]!.device).toEqual({
      computerId: 'c-1',
      deviceId: 'A1B2-0001',
      appIds: ['app-2'],
    });
    // Cihaz seçiliyse yalnız onun platformunun uygulaması; ad + sürüm o sürümü seçer.
    await run({ device: 'emulator-5554', app: 'Ornek' });
    expect(posted[3]!.device).toEqual({
      computerId: 'c-1',
      deviceId: 'emulator-5554',
      appIds: ['app-3'],
    });
    await run({ app: 'Ornek 4.2.0' });
    expect(posted[4]!.device).toEqual({ computerId: 'c-1', appIds: ['app-1'] });
  });

  it('cihaz hangi bilgisayardaysa o seçilir; iki bilgisayardan bağlı olan', async () => {
    world.computers = [
      computer('c-1', 'Ayse MacBook', [PIXEL]),
      computer('c-2', 'Ayse Mini', [IPHONE]),
    ];
    await run({ device: 'iPhone 17' });
    expect(posted[0]!.device).toEqual({ computerId: 'c-2', deviceId: 'A1B2-0001' });
    world.computers = [
      computer('c-1', 'Ayse MacBook', [PIXEL], false),
      computer('c-2', 'Ayse Mini', [IPHONE]),
    ];
    await run({ app: 'app-1' });
    expect(posted[1]!.device).toEqual({ computerId: 'c-2', appIds: ['app-1'] });
  });

  it('tutmayan ya da belirsiz ad testi başlatmaz; seçenekler döner', async () => {
    const cases: [object, string, string][] = [
      [{ computer: 'Baska' }, 'adında bir bilgisayar', 'computers'],
      [{ device: 'Galaxy' }, 'adında bir cihaz bulunamadı', 'computers'],
      [{ app: 'Yok' }, 'adında yüklü bir test uygulaması yok', 'apps'],
    ];
    for (const [extra, sentence, key] of cases) {
      const d = data(await run(extra));
      expect(d).toMatchObject({
        started: false,
        conversationId: null,
        runId: null,
        reason: 'device_choice',
      });
      expect(d.next).toContain(sentence);
      expect(Array.isArray(d[key])).toBe(true);
    }
    world.computers = [
      computer('c-1', 'Ayse MacBook', [PIXEL]),
      computer('c-2', 'Ayse Mini', [{ ...PIXEL, id: 'emulator-5556' }]),
    ];
    expect(data(await run({ device: 'Pixel 8' })).next).toContain('birden çok cihaza uyuyor');
    expect(data(await run({ app: 'app-1' })).next).toContain('birden çok bilgisayar var');
    // Aynı adı taşıyan iki FARKLI uygulama (aynı platformda iki paket): liste döner.
    world.apps = [
      app('app-3', 'android', 'Ornek', 'com.example.app', '4.2.1'),
      app('app-4', 'android', 'Ornek', 'com.example.baska', '1.0.0'),
    ];
    const doubt = data(await run({ computer: 'c-1', app: 'Ornek' }));
    expect(doubt.next).toContain('birden çok uygulamaya uyuyor');
    expect((doubt.apps as Json[]).map((item) => item.id)).toEqual(['app-3', 'app-4']);
    // Seçilen cihazın platformunda olmayan uygulama.
    world.computers = [computer('c-1', 'Ayse MacBook', [PIXEL, IPHONE])];
    expect(data(await run({ device: 'iPhone 17', app: 'app-3' })).next).toContain(
      'seçilen cihazın platformu (ios) için yüklü değil',
    );
    world.bridge = false;
    expect(data(await run({ app: 'app-3' })).next).toContain('cihaz köprüsü yok');
    expect(posted).toHaveLength(0);
  });

  it('Düzeltme 8: bilgisayar bağlı değilse eksik olan odur; köprünün kendi cümlesi döner', async () => {
    const lost = (d: Json, code: string, sentence: string) => {
      expect(d).toMatchObject({
        started: false,
        conversationId: null,
        runId: null,
        deviceBridge: { code, message: sentence },
      });
      expect(d).not.toHaveProperty('reason');
      expect(d.next).toContain(`Kullanıcıya şu cümleyi AYNEN iletin: "${sentence}"`);
      // K-394: cümledeki bilgisayar kimin, model bilsin.
      expect(d.next).toContain(
        "kişinin kendi bilgisayarıdır; Studio'nun çalıştığı makine değildir.",
      );
    };
    // Kopuk + cihaz adı: "cihaz bulunamadı" değil.
    world.computers = [computer('c-1', 'Ayse MacBook', [], false)];
    lost(
      data(await run({ device: 'Pixel 8' })),
      'disconnected',
      "Ayse MacBook şu an Studio'ya bağlı değil.",
    );
    // Kopuk + yalnız uygulama adı.
    lost(
      data(await run({ app: 'Ornek' })),
      'disconnected',
      "Ayse MacBook şu an Studio'ya bağlı değil.",
    );
    // Hiç bilgisayar yok.
    world.computers = [];
    lost(
      data(await run({ device: 'Pixel 8' })),
      'not_connected',
      "Bilgisayarın Studio'ya bağlı değil.",
    );
    // Seçilen kopuk, başka biri bağlı: seçilenin adıyla cümle + bağlı olanlar.
    world.computers = [
      computer('c-1', 'Ayse MacBook', [], false),
      computer('c-2', 'Ayse Mini', [IPHONE]),
    ];
    const other = data(await run({ computer: 'Ayse MacBook', device: 'Pixel 8' }));
    lost(other, 'disconnected', "Ayse MacBook şu an Studio'ya bağlı değil.");
    expect((other.computers as Json[]).map((c) => c.computerId)).toEqual(['c-2']);
    expect(other.next).toContain('bağlı başka bilgisayarı var');
    expect(posted).toHaveLength(0);
  });

  it('run_jira_test de aynı seçimi taşır', async () => {
    const d = data(
      await call('run_jira_test', { jira_key: 'ABC-12', environment: 'deneme', device: 'Pixel 8' }),
    );
    expect(d.conversationId).toBe('conv-9');
    expect(posted[0]!.device).toEqual({ computerId: 'c-1', deviceId: 'emulator-5554' });
  });
});
