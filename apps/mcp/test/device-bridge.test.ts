/**
 * K-379: cihaz köprüsü MCP araçlarında. Mobil test, kişinin bilgisayarı hazır değilken
 * başlamaz; araç hata vermez, Studio'nun cümlesini (kod, cümle, bağlantı) döndürür. Sahte Studio.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { outcome } from './outcome.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const SENTENCE =
  'Bilgisayarın Studio\'ya bağlı değil. "MCP anahtarım" ekranındaki komutu Terminal\'e yapıştır, sonra testi yeniden iste.';
const INSTALL = 'https://studio.ornek.invalid/api/device-bridge/install/mac';

let studio: Server;
let mcp: Server;
let base = '';
const posted: string[] = [];
const world = {
  /** Studio'nun konuşma açma yanıtı. */
  create: 'blocked' as 'blocked' | 'ok' | 'other-conflict' | 'broken',
  view: null as Json | null,
};

beforeAll(async () => {
  studio = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && url.pathname === '/api/conversations') {
      req.resume();
      req.on('end', () => {
        posted.push(url.pathname);
        if (world.create === 'ok') return json({ conversation: { id: 'conv-9' } }, 202);
        if (world.create === 'broken') return json({ error: { message: 'içeride hata' } }, 500);
        if (world.create === 'other-conflict')
          return json(
            {
              error: {
                code: 'conflict',
                message: 'Koşu sınırı dolu',
                details: [{ path: 'kind', message: 'run_limit' }],
              },
            },
            409,
          );
        return json(
          {
            error: {
              code: 'conflict',
              message: SENTENCE,
              details: [{ path: 'deviceBridge', message: 'not_connected' }],
            },
          },
          409,
        );
      });
      return;
    }
    if (url.pathname === '/api/device-bridge')
      return world.view === null ? json({ error: { message: 'yok' } }, 404) : json(world.view);
    if (url.pathname === '/api/test-runs')
      return json({
        items:
          world.create === 'ok' ? [{ id: 'run-9', conversationId: 'conv-9', createdAt: 'x' }] : [],
      });
    if (url.pathname === '/api/conversations/conv-9/outcome') return json(outcome([]));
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
const view = (code: string, message: string, computers: Json[]): Json => ({
  available: true,
  code,
  message,
  computers,
  installMac: INSTALL,
  installWindows: null,
});

describe('K-379: run_test ve cihaz köprüsü', () => {
  it('köprü hazır değilse test başlamaz: hata değil, kod + cümle + bağlantı', async () => {
    world.create = 'blocked';
    world.view = view('not_connected', SENTENCE, []);
    posted.length = 0;
    const d = data(
      await call('run_test', {
        criterion: 'Android uygulamasında ilan ara',
        environment: 'deneme',
      }),
    );
    expect(d).toMatchObject({
      started: false,
      conversationId: null,
      runId: null,
      deviceBridge: {
        code: 'not_connected',
        message: SENTENCE,
        link: 'https://studio.ornek.invalid/settings',
      },
    });
    expect(d.next).toContain(SENTENCE);
    // Tek istek: başlamayan test yeniden denenmez.
    expect(posted).toHaveLength(1);
  });

  it('köprüsü olmayan Studio aynı cümleyi verir, bağlantı yoktur', async () => {
    world.create = 'blocked';
    world.view = null;
    const d = data(
      await call('run_test', {
        criterion: 'Android uygulamasında ilan ara',
        environment: 'deneme',
      }),
    );
    expect(d.deviceBridge).toEqual({ code: 'not_connected', message: SENTENCE, link: null });
  });

  it('başka çakışma ve başka hata bugünkü gibi araç hatasıdır', async () => {
    world.create = 'other-conflict';
    const conflict = await call('run_test', { criterion: 'x testi', environment: 'deneme' });
    expect(JSON.stringify(conflict)).toContain('Koşu sınırı dolu');
    expect(JSON.stringify(conflict)).not.toContain('deviceBridge');
    world.create = 'broken';
    const broken = await call('run_test', { criterion: 'x testi', environment: 'deneme' });
    expect(JSON.stringify(broken)).toContain('Studio 500');
  });

  it('başlayan testte alan yok; get_run_status köprüyü yalnız bilgisayarı olan kişide gösterir', async () => {
    world.create = 'ok';
    world.view = view('not_connected', SENTENCE, []);
    const started = data(await call('run_test', { criterion: 'web testi', environment: 'deneme' }));
    expect(started).toMatchObject({ conversationId: 'conv-9', runId: 'run-9' });
    expect(started.deviceBridge).toBeUndefined();

    world.create = 'blocked';
    const none = data(await call('get_run_status', { conversationId: 'conv-9' }));
    expect(none.status).toBe('no_run_yet');
    expect(none.deviceBridge).toBeUndefined();

    world.view = view('disconnected', "Deneme Mac şu an Studio'ya bağlı değil.", [
      { computerId: 'aaaaaaaa-0001', computer: 'Deneme Mac', connected: false },
    ]);
    const gone = data(await call('get_run_status', { conversationId: 'conv-9' }));
    expect(gone.deviceBridge).toEqual({
      code: 'disconnected',
      message: "Deneme Mac şu an Studio'ya bağlı değil.",
      link: 'https://studio.ornek.invalid/settings',
    });
  });
});
