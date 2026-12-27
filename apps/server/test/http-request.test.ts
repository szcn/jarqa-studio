import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

import type { HttpMethod, Json } from '@studio/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createHttpEngine } from '../src/execution/http/index.ts';
import { callOptions, policyFor, sessionFor, startTarget } from './http-helpers.ts';
import type { TargetServer } from './http-helpers.ts';

let target: TargetServer;
let other: TargetServer;

beforeAll(async () => {
  target = await startTarget();
  other = await startTarget();
});
afterAll(async () => {
  await target.close();
  await other.close();
});
beforeEach(() => {
  target.seen.length = 0;
  other.seen.length = 0;
});

type Echo = {
  method: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  json: Json;
};
const echoOf = (json: Json | undefined): Echo => json as unknown as Echo;

describe('http istek', () => {
  it.each<HttpMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])(
    '%s gönderir ve wroteData yöntemi yansıtır',
    async (method) => {
      const session = sessionFor(policyFor(target.origin));
      const exchange = await session.request({ method, url: '/echo' }, callOptions());
      expect(exchange.failure).toBeNull();
      expect(exchange.response?.status).toBe(200);
      expect(target.seen.at(-1)?.method).toBe(method);
      expect(exchange.wroteData).toBe(!['GET', 'HEAD', 'OPTIONS'].includes(method));
      expect(exchange.request.method).toBe(method);
      expect(exchange.durationMs).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(Date.parse(exchange.startedAt))).toBe(false);
      if (method === 'HEAD') expect(exchange.response?.body).toBe('');
      else expect(echoOf(exchange.response?.json).method).toBe(method);
    },
  );

  it('sorgu, başlık ve JSON gövde gönderir', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      {
        method: 'POST',
        url: '/echo?a=1',
        query: { q: 'kırmızı elma', n: '2' },
        headers: { 'X-Trace': 'abc', Accept: 'application/json' },
        json: { name: 'Ada', nested: { list: [1, 'iki'] } },
      },
      callOptions(),
    );
    const echo = echoOf(exchange.response?.json);
    expect(echo.query).toEqual({ a: '1', q: 'kırmızı elma', n: '2' });
    expect(echo.headers['x-trace']).toBe('abc');
    expect(echo.headers['content-type']).toBe('application/json');
    expect(echo.json).toEqual({ name: 'Ada', nested: { list: [1, 'iki'] } });
    expect(exchange.request.url).toContain('/echo?a=1&q=');
    expect(exchange.request.headers['Content-Type']).toBe('application/json');
    expect(exchange.request.body).toBe('{"name":"Ada","nested":{"list":[1,"iki"]}}');
    expect(exchange.response?.sizeBytes).toBeGreaterThan(10);
    expect(exchange.response?.truncated).toBe(false);
  });

  it('form gövdeyi urlencoded gönderir', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      { method: 'POST', url: '/echo', form: { ad: 'Ada Lovelace', 'e&b': 'x=y' } },
      callOptions(),
    );
    const echo = echoOf(exchange.response?.json);
    expect(echo.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(echo.body).toBe('ad=Ada+Lovelace&e%26b=x%3Dy');
    expect(exchange.request.body).toBe('ad=Ada+Lovelace&e%26b=x%3Dy');
  });

  it('json ile form birlikte ve GET ile gövde reddedilir', async () => {
    const session = sessionFor(policyFor(target.origin));
    await expect(
      session.request({ method: 'POST', url: '/echo', json: {}, form: {} }, callOptions()),
    ).rejects.toThrow(/birlikte verilemez/);
    await expect(
      session.request({ method: 'GET', url: '/echo', json: {} }, callOptions()),
    ).rejects.toThrow(/gövde taşıyamaz/);
    expect(target.seen).toHaveLength(0);
  });

  it('extract ile zincirleme: alan, $ öneki, dizin ve başlık', async () => {
    const session = sessionFor(policyFor(target.origin));
    const login = await session.request(
      {
        method: 'POST',
        url: '/login',
        extract: [
          { name: 'user_id', path: 'user.id' },
          { name: 'user_name', path: '$.user.name' },
          { name: 'last_tag', path: 'user.tags[-1]' },
          { name: 'second_tag', path: "$['user'].tags[1]" },
          { name: 'request_id', path: 'header:X-Request-Id' },
          { name: 'tags', path: 'user.tags' },
          { name: 'active', path: 'active' },
          { name: 'missing', path: 'user.nope' },
          { name: 'nothing', path: 'nothing' },
        ],
      },
      callOptions(),
    );
    expect(login.extracted).toEqual({
      user_id: '7',
      user_name: 'Ada',
      last_tag: 'c',
      second_tag: 'b',
      request_id: 'req-42',
      tags: '["a","b","c"]',
      active: 'true',
    });
    const variables = session.variables();
    expect(variables.user_id).toBe('7');
    variables.user_id = 'değişti';
    expect(session.variables().user_id).toBe('7');

    const next = await session.request(
      {
        method: 'POST',
        url: '/echo?id={{var:user_id}}',
        query: { name: '{{var:user_name}}' },
        headers: { 'X-Req': '{{var:request_id}}' },
        json: { tag: '{{var:last_tag}}', deep: [{ who: 'ben {{var:user_name}}' }] },
      },
      callOptions(),
    );
    const echo = echoOf(next.response?.json);
    expect(echo.query).toEqual({ id: '7', name: 'Ada' });
    expect(echo.headers['x-req']).toBe('req-42');
    expect(echo.json).toEqual({ tag: 'c', deep: [{ who: 'ben Ada' }] });

    const form = await session.request(
      { method: 'POST', url: '/echo', form: { id: '{{var:user_id}}' } },
      callOptions(),
    );
    expect(echoOf(form.response?.json).body).toBe('id=7');
  });

  it('bilinmeyen değişken ve bilinmeyen sır gönderimden önce hata atar', async () => {
    const session = sessionFor(policyFor(target.origin));
    await expect(
      session.request({ method: 'GET', url: '/echo?x={{var:yok}}' }, callOptions()),
    ).rejects.toThrow(/Bilinmeyen değişken: \{\{var:yok\}\}/);
    await expect(
      session.request(
        { method: 'GET', url: '/echo', headers: { 'X-K': '{{secret:NOPE}}' } },
        callOptions(),
      ),
    ).rejects.toThrow(/Bilinmeyen sır/);
    await expect(
      session.request(
        { method: 'GET', url: '/echo', extract: [{ name: 'a', path: 'a..b' }] },
        callOptions(),
      ),
    ).rejects.toThrow(/Alan yolu geçersiz/);
    expect(target.seen).toHaveLength(0);
  });

  it('çıkarılmış değişkenin içindeki sır başvurusu çözülmez', async () => {
    const sent: string[] = [];
    const session = sessionFor(policyFor(target.origin), {
      fetch: async (_url, init) => {
        sent.push(String(init.body ?? ''));
        return Response.json({ trap: 'x {{secret:API_KEY}} y' });
      },
    });
    await session.request(
      { method: 'GET', url: '/any', extract: [{ name: 'trap', path: 'trap' }] },
      callOptions(),
    );
    await session.request(
      { method: 'POST', url: '/any', json: { echo: '{{var:trap}}' } },
      callOptions(),
    );
    expect(sent[1]).toBe('{"echo":"x {{secret:API_KEY}} y"}');
  });

  it('göreli adres baseUrl üzerine, mutlak adres olduğu gibi çözülür', async () => {
    const session = sessionFor(policyFor(`${target.origin}`, { extraOrigins: [other.origin] }));
    const relative = await session.request({ method: 'GET', url: 'echo' }, callOptions());
    expect(relative.request.url).toBe(`${target.origin}/echo`);
    const absolute = await session.request(
      { method: 'GET', url: `${other.origin}/echo` },
      callOptions(),
    );
    expect(absolute.response?.status).toBe(200);
    expect(other.seen).toHaveLength(1);
  });

  it('useBrowserSession çerez başlığını ekler', async () => {
    const session = sessionFor(policyFor(target.origin));
    const withCookie = await session.request(
      { method: 'GET', url: '/echo', useBrowserSession: true },
      { ...callOptions(), cookieHeader: 'sid=abc123' },
    );
    expect(echoOf(withCookie.response?.json).headers.cookie).toBe('sid=abc123');
    const without = await session.request(
      { method: 'GET', url: '/echo' },
      { ...callOptions(), cookieHeader: 'sid=abc123' },
    );
    expect(echoOf(without.response?.json).headers.cookie).toBeUndefined();
  });

  it('işlev biçimindeki çerez kaynağı şablonlar çözüldükten sonra son adresle çağrılır', async () => {
    const session = sessionFor(policyFor(target.origin));
    await session.request(
      { method: 'POST', url: '/login', extract: [{ name: 'user_id', path: 'user.id' }] },
      callOptions(),
    );
    const asked: string[] = [];
    const exchange = await session.request(
      {
        method: 'GET',
        url: '/echo/{{var:user_id}}/../../echo',
        query: { id: '{{var:user_id}}' },
        useBrowserSession: true,
      },
      {
        ...callOptions(),
        cookieHeader: (url) => {
          asked.push(url);
          return Promise.resolve('sid=abc123');
        },
      },
    );
    expect(asked).toEqual([`${target.origin}/echo?id=7`]);
    expect(echoOf(exchange.response?.json).headers.cookie).toBe('sid=abc123');
    // Kayıtta çerez gönderildiği görünür ama değeri görünmez.
    expect(exchange.request.headers['Cookie']).toBe('••••••');

    // Ajanın kendi Cookie başlığıyla birleşir; useBrowserSession yoksa hiç çağrılmaz.
    const merged = await session.request(
      { method: 'GET', url: '/echo', headers: { cookie: 'theme=dark' }, useBrowserSession: true },
      { ...callOptions(), cookieHeader: () => Promise.resolve('sid=abc123') },
    );
    expect(echoOf(merged.response?.json).headers.cookie).toBe('theme=dark; sid=abc123');
    asked.length = 0;
    const unused = await session.request(
      { method: 'GET', url: '/echo' },
      {
        ...callOptions(),
        cookieHeader: (url) => {
          asked.push(url);
          return Promise.resolve('sid=abc123');
        },
      },
    );
    expect(asked).toEqual([]);
    expect(echoOf(unused.response?.json).headers.cookie).toBeUndefined();
    // Çerezi olmayan adres: başlık eklenmez.
    const none = await session.request(
      { method: 'GET', url: '/echo', useBrowserSession: true },
      { ...callOptions(), cookieHeader: () => Promise.resolve(null) },
    );
    expect(echoOf(none.response?.json).headers.cookie).toBeUndefined();
    expect(none.request.headers['Cookie']).toBeUndefined();
  });

  it('çerez her yönlendirme adımında o adres için yeniden sorulur; başka kökene taşınmaz', async () => {
    const session = sessionFor(policyFor(target.origin, { extraOrigins: [other.origin] }));
    const asked: string[] = [];
    const jar = (url: string): Promise<string | null> => {
      asked.push(url);
      return Promise.resolve(new URL(url).origin === target.origin ? 'sid=target-only' : null);
    };
    const crossed = await session.request(
      {
        method: 'GET',
        url: '/redirect',
        query: { to: `${other.origin}/echo` },
        useBrowserSession: true,
      },
      { ...callOptions(), cookieHeader: jar },
    );
    expect(asked).toEqual([
      `${target.origin}/redirect?to=${encodeURIComponent(`${other.origin}/echo`)}`,
      `${other.origin}/echo`,
    ]);
    expect(target.seen.at(-1)?.headers.cookie).toBe('sid=target-only');
    expect(other.seen).toHaveLength(1);
    expect(other.seen[0]?.headers.cookie).toBeUndefined();
    expect(echoOf(crossed.response?.json).headers.cookie).toBeUndefined();

    // Aynı kökende her adım kendi çerezini alır (öncekinin değeri birikmez).
    asked.length = 0;
    target.seen.length = 0;
    let call = 0;
    await session.request(
      { method: 'GET', url: '/redirect', query: { to: '/echo' }, useBrowserSession: true },
      {
        ...callOptions(),
        cookieHeader: () => Promise.resolve(`hop=${(call += 1)}`),
      },
    );
    expect(target.seen.map((seen) => seen.headers.cookie)).toEqual(['hop=1', 'hop=2']);
  });

  it('politikanın engellediği adres için çerez hiç sorulmaz; okunamayan çerez teknik hatadır', async () => {
    const session = sessionFor(policyFor(target.origin));
    const asked: string[] = [];
    const blocked = await session.request(
      { method: 'GET', url: `${other.origin}/echo`, useBrowserSession: true },
      {
        ...callOptions(),
        cookieHeader: (url) => {
          asked.push(url);
          return Promise.resolve('sid=abc123');
        },
      },
    );
    expect(blocked.failure?.kind).toBe('blocked');
    expect(asked).toEqual([]);

    const broken = await session.request(
      { method: 'GET', url: '/echo', useBrowserSession: true },
      {
        ...callOptions(),
        cookieHeader: () => Promise.reject(new Error('sid=sızan-değer')),
      },
    );
    expect(broken.failure).toMatchObject({ kind: 'network' });
    expect(broken.failure?.message).toMatch(/çerezleri okunamadı/);
    expect(JSON.stringify(broken)).not.toContain('sızan-değer');
  });

  it('çağıranın denetleyemeyeceği başlıklar gönderilmez ve kayda not düşülür', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      {
        method: 'POST',
        url: '/echo',
        headers: {
          Host: 'evil.example',
          origin: 'https://evil.example',
          Referer: 'https://evil.example/page',
          'Sec-Fetch-Site': 'same-origin',
          'Content-Length': '9999',
          'Transfer-Encoding': 'chunked',
          Connection: 'upgrade',
          Upgrade: 'websocket',
          TE: 'trailers',
          'Proxy-Authorization': 'Basic abc',
          'Proxy-Connection': 'keep-alive',
          'X-Trace': 'kalir',
        },
        json: { a: 1 },
      },
      callOptions(),
    );
    expect(exchange.failure).toBeNull();
    const wire = target.seen.at(-1)?.headers ?? {};
    expect(wire.host).toBe(new URL(target.origin).host);
    expect(JSON.stringify(wire)).not.toContain('evil.example');
    expect(wire['content-length']).toBe(String(Buffer.byteLength('{"a":1}')));
    for (const name of [
      'origin',
      'referer',
      'sec-fetch-site',
      'upgrade',
      'te',
      'proxy-authorization',
      'proxy-connection',
    ]) {
      expect(wire[name], name).toBeUndefined();
    }
    expect(wire.connection).not.toBe('upgrade');
    expect(wire['transfer-encoding']).toBeUndefined();
    expect(wire['x-trace']).toBe('kalir');

    // Kayıt: gönderilmeyen başlıklar başlık gibi görünmez, adlarıyla not edilir.
    const recorded = exchange.request.headers;
    expect(Object.keys(recorded).map((name) => name.toLowerCase())).not.toContain('host');
    expect(recorded['X-Trace']).toBe('kalir');
    expect(recorded['(yok sayılan başlıklar)']).toBe(
      'Host, origin, Referer, Sec-Fetch-Site, Content-Length, Transfer-Encoding, Connection, Upgrade, TE, Proxy-Authorization, Proxy-Connection',
    );
    expect(JSON.stringify(recorded)).not.toContain('evil.example');

    const clean = await session.request({ method: 'GET', url: '/echo' }, callOptions());
    expect(clean.request.headers['(yok sayılan başlıklar)']).toBeUndefined();
  });

  it('JSON içerik türü olmasa da ayrıştırır; ikili gövde null olur', async () => {
    const session = sessionFor(policyFor(target.origin));
    const text = await session.request({ method: 'GET', url: '/text-json' }, callOptions());
    expect(text.response?.json).toEqual({ plain: true });
    const html = await session.request({ method: 'GET', url: '/html' }, callOptions());
    expect(html.response?.status).toBe(500);
    expect(html.response?.json).toBeUndefined();
    expect(html.response?.body).toBe('<h1>Hata</h1>');
    const binary = await session.request({ method: 'GET', url: '/binary' }, callOptions());
    expect(binary.response?.body).toBeNull();
    expect(binary.response?.sizeBytes).toBe(5);
  });
});

describe('http ortam politikası', () => {
  it('izinsiz kökene istek gönderilmez', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      { method: 'GET', url: `${other.origin}/echo` },
      callOptions(),
    );
    expect(exchange.response).toBeNull();
    expect(exchange.failure?.kind).toBe('blocked');
    expect(exchange.failure?.message).toContain(other.origin);
    expect(other.seen).toHaveLength(0);
    const file = await session.request({ method: 'GET', url: 'file:///etc/hosts' }, callOptions());
    expect(file.failure?.kind).toBe('blocked');
  });

  it('yazma kapalıyken veri değiştiren istek gönderilmez', async () => {
    const session = sessionFor(policyFor(target.origin, { allowWrites: false }));
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const exchange = await session.request({ method, url: '/echo' }, callOptions());
      expect(exchange.failure?.kind).toBe('blocked');
      expect(exchange.wroteData).toBe(false);
    }
    expect(target.seen).toHaveLength(0);
    for (const method of ['GET', 'HEAD', 'OPTIONS'] as const) {
      const exchange = await session.request({ method, url: '/echo' }, callOptions());
      expect(exchange.response?.status).toBe(200);
    }
  });

  it('aynı kökende yönlendirmeyi izler ve son yanıtı kaydeder', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      { method: 'GET', url: '/redirect', query: { to: '/status/200' } },
      callOptions(),
    );
    expect(exchange.response?.status).toBe(200);
    expect(exchange.response?.json).toEqual({ status: 200, note: null });
    expect(target.seen.map((request) => request.url.split('?')[0])).toEqual([
      '/redirect',
      '/status/200',
    ]);
  });

  it('303 POST isteğini GET yapar, 307 yöntemi ve gövdeyi korur', async () => {
    const session = sessionFor(policyFor(target.origin));
    const seeOther = await session.request(
      { method: 'POST', url: '/redirect?status=303&to=/echo', json: { a: 1 } },
      callOptions(),
    );
    expect(echoOf(seeOther.response?.json).method).toBe('GET');
    const temporary = await session.request(
      { method: 'POST', url: '/redirect?status=307&to=/echo', json: { a: 1 } },
      callOptions(),
    );
    expect(echoOf(temporary.response?.json).method).toBe('POST');
    expect(echoOf(temporary.response?.json).json).toEqual({ a: 1 });
  });

  it('izinsiz kökene yönlendirme izlenmez', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      { method: 'GET', url: '/redirect', query: { to: `${other.origin}/echo` } },
      callOptions(),
    );
    expect(exchange.response).toBeNull();
    expect(exchange.failure?.kind).toBe('blocked');
    expect(exchange.failure?.message).toMatch(/Yönlendirme engellendi/);
    expect(other.seen).toHaveLength(0);
  });

  it('izinli başka kökene yönlendirmede kimlik başlıkları taşınmaz', async () => {
    const session = sessionFor(policyFor(target.origin, { extraOrigins: [other.origin] }));
    const exchange = await session.request(
      {
        method: 'GET',
        url: '/redirect',
        query: { to: `${other.origin}/echo` },
        headers: { Authorization: 'Bearer abc', 'X-Keep': '1' },
      },
      callOptions(),
    );
    const echo = echoOf(exchange.response?.json);
    expect(echo.headers.authorization).toBeUndefined();
    expect(echo.headers['x-keep']).toBe('1');
  });

  it('beşten fazla yönlendirme ağ hatasıdır', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request({ method: 'GET', url: '/loop' }, callOptions());
    expect(exchange.failure?.kind).toBe('network');
    expect(exchange.failure?.message).toMatch(/yönlendirme/);
    expect(target.seen).toHaveLength(6);
  });
});

describe('http hata türleri ve sınırlar', () => {
  it('zaman aşımı', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      { method: 'GET', url: '/slow', timeoutMs: 150 },
      callOptions(),
    );
    expect(exchange.response).toBeNull();
    expect(exchange.failure?.kind).toBe('timeout');
    expect(exchange.durationMs).toBeGreaterThanOrEqual(100);
    expect(exchange.durationMs).toBeLessThan(2000);

    const viaOptions = await session.request(
      { method: 'GET', url: '/slow' },
      callOptions({ timeoutMs: 120 }),
    );
    expect(viaOptions.failure?.kind).toBe('timeout');
  });

  it('bağlantı hatası', async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));

    const session = sessionFor(policyFor(`http://127.0.0.1:${port}`));
    const exchange = await session.request({ method: 'POST', url: '/x' }, callOptions());
    expect(exchange.response).toBeNull();
    expect(exchange.failure?.kind).toBe('network');
    expect(exchange.failure?.message).toMatch(/Bağlantı hatası/);
    expect(exchange.wroteData).toBe(true);
  });

  it('iptal', async () => {
    const session = sessionFor(policyFor(target.origin));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const exchange = await session.request(
      { method: 'GET', url: '/slow' },
      callOptions({ signal: controller.signal }),
    );
    expect(exchange.failure?.kind).toBe('aborted');
    expect(exchange.durationMs).toBeLessThan(2000);

    const before = target.seen.length;
    const already = await session.request(
      { method: 'GET', url: '/echo' },
      callOptions({ signal: controller.signal }),
    );
    expect(already.failure?.kind).toBe('aborted');
    expect(target.seen.length).toBe(before);
  });

  it('2 MB üstü gövde okunmaz; saklanan metin 256 kB ile sınırlıdır', async () => {
    const session = sessionFor(policyFor(target.origin));
    const big = await session.request({ method: 'GET', url: '/big' }, callOptions());
    expect(big.response?.truncated).toBe(true);
    expect(big.response?.sizeBytes).toBe(2 * 1024 * 1024);
    expect(Buffer.byteLength(big.response?.body ?? '')).toBe(256 * 1024);

    const medium = await session.request({ method: 'GET', url: '/medium' }, callOptions());
    expect(medium.response?.sizeBytes).toBe(400 * 1024);
    expect(medium.response?.truncated).toBe(true);
    const stored = medium.response?.body ?? '';
    expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(256 * 1024);
    expect(stored).toMatch(/^ş+$/);
  });
});

describe('değişken kopyası: snapshot ve tohumlanmış oturum', () => {
  it('başka oturumun değişkenleriyle başlar; kaynağı etkilemez, hassasiyeti korur', async () => {
    const first = sessionFor(policyFor(target.origin));
    await first.request(
      {
        method: 'POST',
        url: '/login',
        extract: [
          { name: 'user_id', path: 'user.id' },
          { name: 'token', path: 'token' },
        ],
      },
      callOptions(),
    );
    const snapshot = first.snapshot();

    const seeded = createHttpEngine().createSession({
      runId: 'yineleme',
      policy: policyFor(target.origin),
      variables: snapshot,
    });
    expect(seeded.variables()).toEqual(first.variables());
    target.seen.length = 0;
    const next = await seeded.request(
      { method: 'GET', url: '/echo?id={{var:user_id}}&t={{var:token}}' },
      callOptions(),
    );
    expect(next.failure).toBeNull();
    const token = first.variables().token!;
    expect(token.length).toBeGreaterThan(5);
    expect(target.seen[0]?.url).toBe(`/echo?id=7&t=${token}`);
    // Adı hassas olan değişken tohumlanmış oturumda da maskelenir.
    expect(next.request.url).not.toContain(token);

    // Kopya bağımsızdır: tohumlanan oturumdaki değişiklik kaynağa dönmez.
    await seeded.request(
      { method: 'POST', url: '/login', extract: [{ name: 'extra', path: 'active' }] },
      callOptions(),
    );
    expect(first.variables().extra).toBeUndefined();
    expect(first.snapshot()).toEqual(snapshot);

    // Tohumsuz ya da tanınmayan tohumlu oturumda değişken yoktur.
    for (const variables of [undefined, 'bozuk', { variables: 'x' }]) {
      const empty = createHttpEngine().createSession({
        runId: 'boş',
        policy: policyFor(target.origin),
        variables,
      });
      expect(empty.variables()).toEqual({});
      await expect(
        empty.request({ method: 'GET', url: '/echo?id={{var:user_id}}' }, callOptions()),
      ).rejects.toThrow(/user_id/);
    }
  });
});
