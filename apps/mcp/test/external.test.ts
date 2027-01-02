/**
 * K-436: şirketin bir başka uygulaması bağlanır: tek anahtarla ve kişinin adıyla. Sahte bir Studio'ya karşı HTTP; bütün değerler sentetiktir.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const SECRET = 'test-ortak-sir-0123456789abcdef';
const KEY = 'jsa_' + 'S'.repeat(43);
const AYSE = 'ayse@example.test';
const RUN = '3f0f3d5e-0000-4000-8000-000000000001';

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}
let seen: Seen[] = [];
let keys = new Set<string>();
let studio: Server;
const servers: Server[] = [];
let base = '';
let prefixed = '';
let without = '';
let orphan = '';

const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    seen.push({ method: req.method ?? '', path: p, headers: req.headers });
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const h = req.headers;
    if (p === '/api/external/person') {
      if (h['x-studio-delegate-service'] !== SECRET) return json({ error: { code: 'x' } }, 401);
      if (!keys.has(String(h['x-studio-external-key'])))
        return json({ error: { code: 'identity_required' } }, 401);
      const person = h['x-studio-person'];
      if (person === undefined) return json({ error: { code: 'validation_failed' } }, 400);
      return person === AYSE
        ? json({ identity: AYSE, name: 'Ayşe' })
        : json({ error: { code: 'person_unknown' } }, 403);
    }
    if (p === '/api/environments') return json({ items: [] });
    if (p === `/api/test-runs/${RUN}`) return json({ run: { id: RUN, title: 'x' } });
    json({ error: { message: 'yok' } }, 404);
  });
  const studioBase = await listen(studio);
  const config = {
    studioBase,
    token: TOKEN,
    timeoutMs: 5000,
    publicBase: 'https://studio.ornek.invalid/mcp',
    linkTtlSec: 3600,
    mediaTtlSec: 3600,
    studioPublicUrl: 'https://studio.ornek.invalid',
  };
  base = await listen(createServer(createApp({ ...config, identitySecret: SECRET })));
  prefixed = await listen(
    createServer(createApp({ ...config, identitySecret: SECRET, basePath: '/mcp' })),
  );
  without = await listen(createServer(createApp(config)));
  orphan = await listen(
    createServer(
      createApp({ ...config, studioBase: 'http://127.0.0.1:1', identitySecret: SECRET }),
    ),
  );
});
afterAll(async () => {
  for (const server of servers) await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen = [];
  keys = new Set([KEY]);
});

async function call(
  options: { key?: string; person?: string; url?: string; method?: string; notify?: true } = {},
): Promise<{ status: number; body: Json; raw: string; headers: Headers }> {
  const method = options.method ?? 'tools/call';
  const res = await fetch(options.url ?? `${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${options.key ?? KEY}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(options.person !== undefined ? { 'x-studio-person': options.person } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      ...(options.notify ? {} : { id: 7 }),
      method,
      params:
        method === 'tools/call'
          ? { name: 'list_environments', arguments: {} }
          : method === 'initialize'
            ? {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'deneme', version: '1' },
              }
            : {},
    }),
  });
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  const text = line ? line[1]! : raw;
  return {
    status: res.status,
    body: (text === '' ? {} : JSON.parse(text)) as Json,
    raw,
    headers: res.headers,
  };
}

describe('K-436: dış sistemin anahtarı', () => {
  it('iş, adı verilen kişinin adına ve sıradan kullanıcı yetkisiyle gider', async () => {
    const answer = await call({ person: ' Ayse@Example.Test ' });
    expect(answer.status).toBe(200);
    expect(answer.body.result.isError).toBeUndefined();
    expect(seen.map((s) => s.path)).toEqual(['/api/external/person', '/api/environments']);
    const asked = seen[1]!.headers;
    expect(asked['x-studio-delegate-user']).toBe(AYSE);
    expect(asked['x-studio-delegate-secret']).toBe(SECRET);
    expect(asked['x-studio-delegate-role']).toBe('user');
    // Anahtar yalnız sorulduğu yere gider; araçların Studio çağrılarına karışmaz.
    expect(JSON.stringify(asked)).not.toContain(KEY);
  });

  it('neden reddedildiği koduyla söylenir ve Studio’ya başka istek gitmez', async () => {
    // Kişiyle ilgili ret bir araç sonucudur: istemci metni kişiye olduğu gibi gösterebilir.
    const unknown = await call({ person: 'yeni@example.test' });
    expect(unknown.status).toBe(200);
    expect(unknown.body.id).toBe(7);
    expect(unknown.body.result.isError).toBe(true);
    expect(unknown.body.result.structuredContent).toMatchObject({
      code: 'person_unknown',
      studioUrl: 'https://studio.ornek.invalid',
    });
    expect(unknown.body.result.content[0].text).toMatch(
      /90 gündür kendisi girmemiş.*https:\/\/studio\.ornek\.invalid$/,
    );

    const nobody = await call();
    expect(nobody.body.result.isError).toBe(true);
    expect(nobody.body.result.structuredContent.code).toBe('person_missing');
    const spaced = await call({ person: 'iki kelime' });
    expect(spaced.body.result.structuredContent.code).toBe('person_missing');

    // Anahtarın kendisi geçersizse HTTP düzeyinde biter.
    const wrong = await call({ key: 'jsa_' + 'Y'.repeat(43), person: AYSE });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toContain('invalid_token');
    expect(wrong.body.error.data).toEqual({ code: 'external_key_invalid' });
    expect(new Set(seen.map((s) => s.path))).toEqual(new Set(['/api/external/person']));
    for (const answer of [unknown, nobody, spaced, wrong]) expect(answer.raw).not.toContain('jsa_');
  });

  it('iptal edilen anahtar sıradaki istekte kapanır', async () => {
    expect((await call({ person: AYSE })).status).toBe(200);
    keys.clear();
    expect((await call({ person: AYSE })).status).toBe(401);
  });

  it('yol önekinde de çalışır; rapor sayfasını açmaz', async () => {
    expect((await call({ url: `${prefixed}/mcp`, person: AYSE })).status).toBe(200);
    expect((await call({ url: `${prefixed}/mcp/mcp`, person: AYSE })).status).toBe(200);
    const page = await fetch(`${base}/r/${RUN}`, {
      headers: { authorization: `Bearer ${KEY}`, 'x-studio-person': AYSE },
    });
    expect(page.status).toBe(401);
  });

  it('ortak sırrı olmayan kurulumda böyle bir anahtar yoktur; Studio kapalıysa öyle denir', async () => {
    expect((await call({ url: `${without}/mcp`, person: AYSE })).status).toBe(401);
    const down = await call({ url: `${orphan}/mcp`, person: AYSE });
    expect(down.body.result.isError).toBe(true);
    expect(down.body.result.structuredContent.code).toBe('studio_unreachable');
    const start = await call({ url: `${orphan}/mcp`, person: AYSE, method: 'initialize' });
    expect(start.status).toBe(502);
    expect(start.body.error.data).toEqual({ code: 'studio_unreachable' });
  });

  it('kişi belli değilken yalnız araçlar tanınır; Studio’ya hiçbir istek gitmez', async () => {
    expect((await call({ method: 'initialize' })).body.result.serverInfo.name).toBeTruthy();
    const listed = await call({ method: 'tools/list' });
    const names = listed.body.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('run_jira_test');
    expect((await call({ method: 'notifications/initialized', notify: true })).status).toBe(202);
    expect(new Set(seen.map((s) => s.path))).toEqual(new Set(['/api/external/person']));
    // Kalan her istek kişisiz reddedilir.
    for (const method of ['resources/read', 'prompts/get', 'uydurma/istek']) {
      const answer = await call({ method });
      expect(answer.status, method).toBe(400);
      expect(answer.body.error.data, method).toEqual({ code: 'person_missing' });
    }
    const silent = await call({ notify: true });
    expect(silent.status).toBe(400);
    expect(new Set(seen.map((s) => s.path))).toEqual(new Set(['/api/external/person']));
  });

  it('kişi başlığı başka hiçbir anahtarla kimse adına çalışmaz', async () => {
    const answer = await call({ key: TOKEN, person: AYSE });
    expect(answer.status).toBe(200);
    expect(seen.map((s) => s.path)).toEqual(['/api/environments']);
    expect(seen[0]!.headers['x-studio-delegate-user']).toBeUndefined();
  });
});
