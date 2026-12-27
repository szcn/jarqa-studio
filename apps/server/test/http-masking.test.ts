import { HttpExchangeContent } from '@studio/contracts';
import type { Json } from '@studio/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isSensitiveField, isSensitiveHeader } from '../src/execution/http/mask.ts';
import type { HttpExchange } from '../src/execution/ports.ts';
import {
  SECRETS,
  SERVER_TOKEN,
  callOptions,
  policyFor,
  sessionFor,
  startTarget,
} from './http-helpers.ts';
import type { TargetServer } from './http-helpers.ts';

let target: TargetServer;

beforeAll(async () => {
  target = await startTarget();
});
afterAll(async () => {
  await target.close();
});

const MASK = '••••••';

/** Kayda giren her şey: istek, yanıt başlıkları, yanıt gövdesi, hata, çıkarılanlar. */
function persisted(exchange: HttpExchange): string {
  return JSON.stringify([
    exchange.request,
    exchange.response?.headers ?? null,
    exchange.response?.body ?? null,
    exchange.failure,
    exchange.extracted,
  ]);
}

function expectNoLeak(text: string, values: string[]): void {
  for (const value of values) {
    expect(text.includes(value), `sızıntı: ${value}`).toBe(false);
    expect(text.includes(encodeURIComponent(value)), `sızıntı (url): ${value}`).toBe(false);
    expect(text.includes(JSON.stringify(value).slice(1, -1)), `sızıntı (json): ${value}`).toBe(
      false,
    );
  }
}

describe('http maskeleme', () => {
  it('hassas başlıkları istekte ve yanıtta maskeler', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      {
        method: 'POST',
        url: '/login',
        headers: {
          Authorization: 'Bearer plain-bearer-1',
          Cookie: 'sid=plain-cookie-1',
          'X-Api-Key': 'plain-api-key-1',
          'X-CSRF-Token': 'plain-csrf-1',
          'X-Client-Secret': 'plain-client-secret-1',
          'X-Trace': 'gorunur',
        },
      },
      callOptions(),
    );
    expect(exchange.request.headers).toEqual({
      Authorization: MASK,
      Cookie: MASK,
      'X-Api-Key': MASK,
      'X-CSRF-Token': MASK,
      'X-Client-Secret': MASK,
      'X-Trace': 'gorunur',
    });
    // Sunucuya gerçek değerler gitti.
    expect(target.seen.at(-1)?.headers.authorization).toBe('Bearer plain-bearer-1');
    expect(exchange.response?.headers['set-cookie']).toBe(MASK);
    expect(exchange.response?.headers['x-auth-token']).toBe(MASK);
    expect(exchange.response?.headers['x-request-id']).toBe('req-42');
    expectNoLeak(persisted(exchange) + session.evidence(exchange, 'k').data.toString('utf8'), [
      'plain-bearer-1',
      'plain-cookie-1',
      'plain-api-key-1',
      'plain-csrf-1',
      'plain-client-secret-1',
      'cookie-secret-1',
      'header-token-value',
    ]);
  });

  it('hassas JSON alanlarını istek ve yanıt gövdesinde iç içe maskeler', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      {
        method: 'POST',
        url: '/login',
        json: {
          username: 'ada',
          password: 'pw-plain-1',
          profile: { Parola: 'pw-plain-2', şifre: 'pw-plain-3', apiKey: 'pw-plain-4' },
          items: [{ access_token: 'pw-plain-5', note: 'gorunur' }],
          client_secret: { inner: 'pw-plain-6' },
          Authorization: 'pw-plain-7',
        },
      },
      callOptions(),
    );
    const sentBody = JSON.parse(exchange.request.body ?? 'null') as Json;
    expect(sentBody).toEqual({
      username: 'ada',
      password: MASK,
      profile: { Parola: MASK, şifre: MASK, apiKey: MASK },
      items: [{ access_token: MASK, note: 'gorunur' }],
      client_secret: MASK,
      Authorization: MASK,
    });
    expect(target.seen.at(-1)?.body).toContain('pw-plain-6');

    const body = JSON.parse(exchange.response?.body ?? 'null') as { [key: string]: Json };
    expect(body.token).toBe(MASK);
    expect(body.user).toEqual({ id: 7, name: 'Ada', password: MASK, tags: ['a', 'b', 'c'] });
    // Doğrulamalar için maskesiz kalır; kayda girmez.
    expect((exchange.response?.json as { token: string }).token).toBe(SERVER_TOKEN);

    const evidence = session.evidence(exchange, 'giriş').data.toString('utf8');
    expectNoLeak(persisted(exchange) + evidence, [
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => `pw-plain-${n}`),
      SERVER_TOKEN,
      'hunter2-plain',
    ]);
  });

  it('hassas form ve sorgu alanlarını maskeler', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      {
        method: 'POST',
        url: '/form-echo?access_token=query-plain-1&page=2',
        query: { api_key: 'query-plain-2' },
        form: { user: 'ada', password: 'form plain 1', sifre: 'form-plain-2' },
      },
      callOptions(),
    );
    expect(exchange.request.body).toBe(`user=ada&password=${MASK}&sifre=${MASK}`);
    expect(exchange.request.url).toBe(
      `${target.origin}/form-echo?access_token=${MASK}&page=2&api_key=${MASK}`,
    );
    expect(exchange.response?.body).toBe(`user=ada&password=${MASK}&sifre=${MASK}`);
    expect(target.seen.at(-1)?.body).toBe('user=ada&password=form+plain+1&sifre=form-plain-2');
    expectNoLeak(persisted(exchange) + session.evidence(exchange, 'k').data.toString('utf8'), [
      'query-plain-1',
      'query-plain-2',
      'form plain 1',
      'form+plain+1',
      'form-plain-2',
    ]);
  });

  it('çözülmüş sır değeri hiçbir yerde görünmez; yerine başvuru yazılır', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      {
        method: 'POST',
        url: '/echo?k={{secret:API_KEY}}&raw={{secret:SPACED}}',
        query: { again: '{{secret:API_PASSWORD}}', spaced: '{{secret:SPACED}}' },
        headers: {
          'X-Custom': 'v={{secret:API_KEY}}',
          Authorization: 'Bearer {{secret:API_KEY}}',
        },
        json: {
          login: { user: 'ada', word: '{{secret:API_PASSWORD}}' },
          note: 'anahtar {{secret:API_KEY}} ve "{{secret:SPACED}}"',
        },
      },
      callOptions(),
    );
    // Sunucu gerçek değerleri aldı ve gövdesinde geri yansıttı.
    const seen = target.seen.at(-1);
    expect(seen?.headers['x-custom']).toBe(`v=${SECRETS.API_KEY}`);
    expect(seen?.headers.authorization).toBe(`Bearer ${SECRETS.API_KEY}`);
    expect(JSON.parse(seen?.body ?? '{}')).toEqual({
      login: { user: 'ada', word: SECRETS.API_PASSWORD },
      note: `anahtar ${SECRETS.API_KEY} ve "${SECRETS.SPACED}"`,
    });
    expect(new URL(seen?.url ?? '', target.origin).searchParams.get('again')).toBe(
      SECRETS.API_PASSWORD,
    );
    expect(exchange.response?.status).toBe(200);

    expect(exchange.request.url).toContain('k={{secret:API_KEY}}');
    expect(exchange.request.url).toContain('again={{secret:API_PASSWORD}}');
    expect(exchange.request.headers['X-Custom']).toBe('v={{secret:API_KEY}}');
    expect(exchange.request.body).toContain('"word":"{{secret:API_PASSWORD}}"');
    expect(exchange.response?.body).toContain('{{secret:API_KEY}}');

    const evidence = session.evidence(exchange, 'sır').data.toString('utf8');
    expectNoLeak(persisted(exchange) + evidence, Object.values(SECRETS));
    // Maskesiz json yalnız bellekte.
    expect(JSON.stringify(exchange.response?.json)).toContain(SECRETS.API_KEY);
  });

  it('hata iletisinde ve engellenen istekte de sır görünmez', async () => {
    const session = sessionFor(policyFor(target.origin));
    const blocked = await session.request(
      { method: 'GET', url: 'http://{{secret:API_KEY}}.invalid/x?p={{secret:API_PASSWORD}}' },
      callOptions(),
    );
    expect(blocked.failure?.kind).toBe('blocked');
    expectNoLeak(
      persisted(blocked) + session.evidence(blocked, 'k').data.toString('utf8'),
      Object.values(SECRETS),
    );
  });

  it('hassas kaynaktan çıkarılan değişken maskeli raporlanır ve sonraki kayıtlarda görünmez', async () => {
    const session = sessionFor(policyFor(target.origin));
    const login = await session.request(
      {
        method: 'POST',
        url: '/login',
        extract: [
          { name: 'auth', path: 'token' },
          { name: 'csrf', path: 'header:X-Auth-Token' },
        ],
      },
      callOptions(),
    );
    expect(login.extracted).toEqual({ auth: MASK, csrf: MASK });
    expect(session.variables().auth).toBe(SERVER_TOKEN);

    const next = await session.request(
      {
        method: 'GET',
        url: '/echo?t={{var:auth}}',
        headers: { Authorization: 'Bearer {{var:auth}}', 'X-Plain': '{{var:csrf}}' },
      },
      callOptions(),
    );
    expect(target.seen.at(-1)?.headers.authorization).toBe(`Bearer ${SERVER_TOKEN}`);
    expect(next.request.url).toBe(`${target.origin}/echo?t={{var:auth}}`);
    expect(next.request.headers['X-Plain']).toBe('{{var:csrf}}');
    expectNoLeak(persisted(next) + session.evidence(next, 'k').data.toString('utf8'), [
      SERVER_TOKEN,
      'header-token-value',
    ]);
  });

  it('kesilmiş (ayrıştırılamayan) JSON gövdede de hassas alanlar maskelenir', async () => {
    const payload = `{"token":"cut-plain-1","user":{"password":"cut-plain-2","n":1},"pad":"${'x'.repeat(4000)}"}`;
    const session = sessionFor(policyFor(target.origin), {
      maxReadBytes: 1000,
      fetch: async () => new Response(payload, { headers: { 'content-type': 'application/json' } }),
    });
    const exchange = await session.request({ method: 'GET', url: '/x' }, callOptions());
    expect(exchange.response?.truncated).toBe(true);
    expect(exchange.response?.json).toBeUndefined();
    expect(exchange.response?.body).toContain(`"token":"${MASK}"`);
    expectNoLeak(persisted(exchange), ['cut-plain-1', 'cut-plain-2']);
  });
});

describe('hassas ad tanıma', () => {
  it.each([
    'password',
    'userPassword',
    'parola',
    'şifre',
    'token',
    'access_token',
    'refreshToken',
    'client_secret',
    'clientSecret',
    'apiKey',
    'api-key',
    'authorization',
    'access',
    'Access',
    'refresh',
    'jwt',
    'idJwt',
    'pwd',
    'user_pwd',
    'pass',
    'userPass',
    'pass_code',
    'passwd',
    'passphrase',
    'keyPassphrase',
    'sessionId',
    'session_id',
    'SESSIONID',
    'JSESSIONID',
    'sid',
    'connect.sid',
    'access_key',
    'accessKeyId',
    'private_key',
    'privateKey',
    'otp',
    'otpCode',
    'pin',
    'PIN',
    'pinCode',
    'user_pin',
    'userPIN',
    'cvv',
    'cvc',
    'card-cvc',
    'credential',
    'credentials',
    'userCredentials',
    'signature',
    'x_signature',
    'auth',
    'basicAuth',
    'x-auth',
    'x-csrf',
    'xsrf',
  ])('alan "%s" hassastır', (name) => {
    expect(isSensitiveField(name)).toBe(true);
  });

  it.each([
    'shipping',
    'spinner',
    'pinned',
    'opinion',
    'mapping',
    'accessible',
    'accessLevel',
    'access_level',
    'hasAccess',
    'refreshInterval',
    'refreshed',
    'passenger',
    'passed',
    'passport',
    'compass',
    'bypass',
    'side',
    'inside',
    'residence',
    'cvcx',
    'bootp',
    'session',
    'sessionCount',
    'id',
    'name',
    'email',
    'key',
    'publicUrl',
    'keyboard',
    'author',
    'authenticated',
    'design',
    'total',
    'status',
  ])('alan "%s" hassas değildir', (name) => {
    expect(isSensitiveField(name)).toBe(false);
  });

  it.each([
    'Authorization',
    'Proxy-Authorization',
    'cookie',
    'Set-Cookie',
    'X-Api-Key',
    'x-api-key',
    'X-Auth',
    'X-Auth-User',
    'X-Authenticated-As',
    'X-Session',
    'X-Session-Id',
    'X-CSRF',
    'X-CSRF-Token',
    'X-CSRFToken',
    'X-XSRF-TOKEN',
    'x-xsrf',
    'X-Amz-Security-Token',
    'X-Client-Secret',
  ])('başlık "%s" hassastır', (name) => {
    expect(isSensitiveHeader(name)).toBe(true);
  });

  it.each([
    'Content-Type',
    'Accept',
    'X-Request-Id',
    'X-Trace',
    'ETag',
    'Location',
    'Access-Control-Allow-Origin',
    'X-Author',
    'Session-Timeout',
    'X-Forwarded-For',
    'Cache-Control',
  ])('başlık "%s" hassas değildir', (name) => {
    expect(isSensitiveHeader(name)).toBe(false);
  });

  it('genişletilmiş adlar istek kaydında maskelenir', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      {
        method: 'POST',
        url: '/login',
        query: { pin: '4821-sorgu', shipping: 'hızlı' },
        headers: { 'X-Session-Id': 'oturum-baslik-1', 'X-CSRF': 'csrf-baslik-1' },
        json: { card: { cvv: '987-gövde', holder: 'Ada' }, refresh: 'yenile-gövde-1' },
      },
      callOptions(),
    );
    const text = persisted(exchange);
    expectNoLeak(text, [
      '4821-sorgu',
      'oturum-baslik-1',
      'csrf-baslik-1',
      '987-gövde',
      'yenile-gövde-1',
    ]);
    expect(exchange.request.url).toContain('shipping=');
    expect(exchange.request.url).toContain(`pin=${MASK}`);
    expect(exchange.request.body).toContain('"holder":"Ada"');
  });
});

describe('http kanıt', () => {
  it('sözleşmedeki HttpExchangeContent biçimindedir ve maskesiz json içermez', async () => {
    const session = sessionFor(policyFor(target.origin));
    const exchange = await session.request(
      { method: 'POST', url: '/login', json: { password: 'pw-plain-9' } },
      callOptions(),
    );
    const evidence = session.evidence(exchange, 'Giriş isteği');
    expect(evidence.type).toBe('http_exchange');
    expect(evidence.title).toBe('Giriş isteği');
    expect(evidence.mediaType).toBe('application/json');
    expect(evidence.extension).toBe('json');
    expect(evidence.metadata).toEqual({
      method: 'POST',
      url: `${target.origin}/login`,
      status: 200,
      durationMs: exchange.durationMs,
    });
    const text = evidence.data.toString('utf8');
    expect(text).toContain('\n  "request": {');
    const raw = JSON.parse(text) as { response: Record<string, unknown> };
    expect(Object.keys(raw).sort()).toEqual(
      ['durationMs', 'failure', 'request', 'response', 'startedAt'].sort(),
    );
    expect('json' in raw.response).toBe(false);
    const content = HttpExchangeContent.parse(raw);
    expect(content.response?.status).toBe(200);
    expect(content.request.body).toBe(`{"password":"${MASK}"}`);
    expect(content.failure).toBeNull();
  });

  it('yanıtsız değişim için de geçerli kanıt üretir', async () => {
    const session = sessionFor(policyFor(target.origin, { allowWrites: false }));
    const exchange = await session.request({ method: 'DELETE', url: '/echo' }, callOptions());
    const evidence = session.evidence(exchange, 'Engellenen istek');
    const content = HttpExchangeContent.parse(JSON.parse(evidence.data.toString('utf8')));
    expect(content.response).toBeNull();
    expect(content.failure?.kind).toBe('blocked');
    expect(evidence.metadata?.status).toBeNull();
  });
});
