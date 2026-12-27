import type { ApiAssertionSpec } from '@studio/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ApiAssertionOutcome, HttpExchange, HttpSession } from '../src/execution/ports.ts';
import {
  OPENAPI_DOCUMENT,
  OPENAPI_YAML,
  SERVER_TOKEN,
  callOptions,
  policyFor,
  sessionFor,
  startTarget,
} from './http-helpers.ts';
import type { TargetServer } from './http-helpers.ts';
import { createHttpEngine } from '../src/execution/http/index.ts';
import { hasNestedQuantifier } from '../src/execution/http/schema-guard.ts';

let target: TargetServer;
let other: TargetServer;
let session: HttpSession;
let login: HttpExchange;

beforeAll(async () => {
  target = await startTarget();
  other = await startTarget();
  session = sessionFor(policyFor(target.origin));
  login = await session.request({ method: 'POST', url: '/login' }, callOptions());
});
afterAll(async () => {
  await target.close();
  await other.close();
});

const one = (exchange: HttpExchange, spec: ApiAssertionSpec): ApiAssertionOutcome => {
  const [outcome] = session.check(exchange, [spec]);
  if (!outcome) throw new Error('sonuç yok');
  return outcome;
};

const ALL_TYPES: ApiAssertionSpec[] = [
  { type: 'status', expected: 200 },
  { type: 'status_in', expected: [200, 201] },
  { type: 'field_exists', path: 'user.id' },
  { type: 'field_absent', path: 'user.nope' },
  { type: 'field_equals', path: 'user.name', expected: 'Ada' },
  { type: 'field_type', path: 'user.id', expected: 'integer' },
  { type: 'array_length', path: 'user.tags', expected: 3 },
  { type: 'header', name: 'X-Request-Id', expected: 'req-42' },
  { type: 'response_time', maxMs: 60_000 },
  { type: 'schema', schema: { type: 'object', required: ['token'] } },
  { type: 'openapi' },
];

describe('http doğrulamaları', () => {
  it('her sonuç kararlı tür, Türkçe açıklama, beklenen ve gerçek değer taşır', () => {
    const outcomes = session.check(login, ALL_TYPES.slice(0, 10));
    expect(outcomes.map((outcome) => outcome.type)).toEqual([
      'api.status',
      'api.status_in',
      'api.field_exists',
      'api.field_absent',
      'api.field_equals',
      'api.field_type',
      'api.array_length',
      'api.header',
      'api.response_time',
      'api.schema',
    ]);
    for (const [index, outcome] of outcomes.entries()) {
      expect(outcome.status, outcome.type).toBe('passed');
      expect(outcome.reason).toBeNull();
      expect(outcome.description.length).toBeGreaterThan(5);
      expect(outcome.spec).toBe(ALL_TYPES[index]);
      expect(outcome.expected).not.toBeUndefined();
      expect(outcome.actual).not.toBeUndefined();
    }
    expect(outcomes[0]?.description).toBe('Durum kodu 200 olmalı');
    expect(outcomes[0]?.actual).toBe(200);
  });

  it('status ve status_in', () => {
    const failed = one(login, { type: 'status', expected: 201 });
    expect(failed).toMatchObject({ status: 'failed', expected: 201, actual: 200 });
    expect(failed.reason).toContain('200');
    expect(one(login, { type: 'status_in', expected: [201, 204] })).toMatchObject({
      status: 'failed',
      expected: [201, 204],
      actual: 200,
    });
  });

  it('field_exists ve field_absent', () => {
    expect(one(login, { type: 'field_exists', path: 'user.nope' })).toMatchObject({
      status: 'failed',
      actual: null,
      reason: 'alan yok',
    });
    expect(one(login, { type: 'field_exists', path: 'nothing' }).status).toBe('passed');
    expect(one(login, { type: 'field_exists', path: 'user.tags[2]' }).status).toBe('passed');
    expect(one(login, { type: 'field_exists', path: 'user.tags[3]' }).status).toBe('failed');
    expect(one(login, { type: 'field_absent', path: 'user.name' })).toMatchObject({
      status: 'failed',
      actual: 'Ada',
      reason: 'alan var',
    });
  });

  it('field_equals derin eşitlik kullanır', () => {
    expect(
      one(login, { type: 'field_equals', path: '$.user.tags', expected: ['a', 'b', 'c'] }).status,
    ).toBe('passed');
    expect(
      one(login, { type: 'field_equals', path: 'user.tags', expected: ['a', 'c', 'b'] }),
    ).toMatchObject({ status: 'failed', actual: ['a', 'b', 'c'] });
    expect(one(login, { type: 'field_equals', path: 'nothing', expected: null }).status).toBe(
      'passed',
    );
    expect(one(login, { type: 'field_equals', path: 'user.id', expected: '7' }).status).toBe(
      'failed',
    );
    expect(one(login, { type: 'field_equals', path: 'user.nope', expected: 1 })).toMatchObject({
      status: 'failed',
      actual: null,
      reason: 'alan yok',
    });
    // Anahtar sırası önemsiz; hassas alt alanlar gerçek değerde maskeli.
    const user = one(login, {
      type: 'field_equals',
      path: 'user',
      expected: { tags: ['a', 'b', 'c'], password: 'hunter2-plain', name: 'Ada', id: 7 },
    });
    expect(user.status).toBe('passed');
    expect(JSON.stringify(user.actual)).not.toContain('hunter2-plain');
    // Hassas alan gerçek değerle karşılaştırılır, maskeli raporlanır.
    const token = one(login, { type: 'field_equals', path: 'token', expected: SERVER_TOKEN });
    expect(token).toMatchObject({ status: 'passed', actual: '••••••' });
    expect(one(login, { type: 'field_equals', path: 'token', expected: 'x' })).toMatchObject({
      status: 'failed',
      actual: '••••••',
    });
  });

  it('field_type tamsayı ile sayıyı ayırır', () => {
    const type = (path: string, expected: string): ApiAssertionOutcome =>
      one(login, { type: 'field_type', path, expected } as ApiAssertionSpec);
    expect(type('user.id', 'integer').status).toBe('passed');
    expect(type('user.id', 'number').status).toBe('passed');
    expect(type('ratio', 'number')).toMatchObject({ status: 'passed', actual: 'number' });
    expect(type('ratio', 'integer')).toMatchObject({ status: 'failed', actual: 'number' });
    expect(type('user.name', 'string').status).toBe('passed');
    expect(type('active', 'boolean').status).toBe('passed');
    expect(type('user.tags', 'array').status).toBe('passed');
    expect(type('user', 'object').status).toBe('passed');
    expect(type('nothing', 'null').status).toBe('passed');
    expect(type('user.tags', 'object')).toMatchObject({ status: 'failed', actual: 'array' });
    expect(type('nothing', 'object')).toMatchObject({ status: 'failed', actual: 'null' });
    expect(type('user.nope', 'string')).toMatchObject({
      status: 'failed',
      actual: null,
      reason: 'alan yok',
    });
  });

  it('array_length eq, gte, lte', () => {
    const length = (expected: number, compare?: 'eq' | 'gte' | 'lte'): ApiAssertionOutcome =>
      one(login, { type: 'array_length', path: 'user.tags', expected, compare });
    expect(length(3)).toMatchObject({ status: 'passed', actual: 3 });
    expect(length(2)).toMatchObject({ status: 'failed', actual: 3 });
    expect(length(3, 'gte').status).toBe('passed');
    expect(length(4, 'gte').status).toBe('failed');
    expect(length(3, 'lte').status).toBe('passed');
    expect(length(2, 'lte').status).toBe('failed');
    expect(one(login, { type: 'array_length', path: 'user.nope', expected: 0 })).toMatchObject({
      status: 'failed',
      actual: null,
      reason: 'alan yok',
    });
    expect(one(login, { type: 'array_length', path: 'user.name', expected: 3 })).toMatchObject({
      status: 'failed',
      actual: null,
    });
  });

  it('header: ad büyük/küçük harfe duyarsız; hassas başlık maskeli raporlanır', () => {
    expect(one(login, { type: 'header', name: 'x-REQUEST-id', expected: 'req-42' })).toMatchObject({
      status: 'passed',
      actual: 'req-42',
    });
    expect(one(login, { type: 'header', name: 'X-Request-Id', expected: 'req' }).status).toBe(
      'failed',
    );
    expect(
      one(login, { type: 'header', name: 'Content-Type', expected: 'json', match: 'contains' })
        .status,
    ).toBe('passed');
    expect(one(login, { type: 'header', name: 'X-Nope', expected: 'x' })).toMatchObject({
      status: 'failed',
      actual: null,
      reason: 'başlık yok',
    });
    // Maskesiz değerle karşılaştırır, maskeli raporlar.
    expect(
      one(login, { type: 'header', name: 'X-Auth-Token', expected: 'header-token-value' }),
    ).toMatchObject({ status: 'passed', actual: '••••••' });
    expect(
      one(login, { type: 'header', name: 'Set-Cookie', expected: 'theme=dark', match: 'contains' }),
    ).toMatchObject({ status: 'passed', actual: '••••••' });
    expect(
      one(login, { type: 'header', name: 'Set-Cookie', expected: 'nope', match: 'contains' }),
    ).toMatchObject({ status: 'failed', actual: '••••••' });
  });

  it('response_time', () => {
    const slow = { ...login, durationMs: 500 };
    expect(one(slow, { type: 'response_time', maxMs: 500 })).toMatchObject({
      status: 'passed',
      actual: 500,
    });
    expect(one(slow, { type: 'response_time', maxMs: 499 })).toMatchObject({
      status: 'failed',
      actual: 500,
      expected: { maxMs: 499 },
    });
  });

  it('schema: uygun, uygunsuz (en çok 10 hata) ve geçersiz şema', () => {
    const good = one(login, {
      type: 'schema',
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        required: ['token', 'user'],
        properties: {
          token: { type: 'string', minLength: 5 },
          user: {
            type: 'object',
            properties: { id: { type: 'integer' }, tags: { prefixItems: [{ const: 'a' }] } },
          },
        },
      },
    });
    expect(good.status).toBe('passed');

    const bad = one(login, {
      type: 'schema',
      schema: {
        type: 'object',
        required: ['missing'],
        properties: {
          token: { type: 'string', format: 'email' },
          user: { type: 'object', properties: { id: { type: 'string' } } },
        },
      },
    });
    expect(bad.status).toBe('failed');
    expect(bad.actual).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\/: must have required property 'missing'/),
        expect.stringMatching(/^\/token: must match format "email"/),
        expect.stringMatching(/^\/user\/id: must be string/),
      ]),
    );
    expect(JSON.stringify(bad.actual)).not.toContain(SERVER_TOKEN);

    const many = one(login, {
      type: 'schema',
      schema: {
        type: 'object',
        required: Array.from({ length: 15 }, (_unused, index) => `eksik${index}`),
      },
    });
    expect(many.status).toBe('failed');
    expect(many.actual).toHaveLength(10);
    expect(many.reason).toContain('15');

    const invalid = one(login, { type: 'schema', schema: { type: 'nesne' } });
    expect(invalid.status).toBe('error');
    expect(invalid.reason).toMatch(/Şema geçersiz/);
    const badRef = one(login, { type: 'schema', schema: { $ref: 'https://x.invalid/s.json' } });
    expect(badRef.status).toBe('error');
  });

  it('yol sözdizimi hatası error verir', () => {
    for (const path of ['a..b', 'a[', 'a[x]', '', 'a[0', '.a']) {
      const outcome = one(login, { type: 'field_exists', path });
      expect(outcome.status, path).toBe('error');
      expect(outcome.reason).toMatch(/Alan yolu geçersiz/);
    }
  });

  it('JSON olmayan gövdede alan doğrulamaları başarısız, kesilmiş gövdede error', async () => {
    const html = await session.request({ method: 'GET', url: '/html' }, callOptions());
    expect(one(html, { type: 'field_exists', path: 'a' })).toMatchObject({
      status: 'failed',
      reason: 'yanıt gövdesi JSON değil',
    });
    expect(one(html, { type: 'schema', schema: { type: 'object' } }).status).toBe('failed');
    expect(one(html, { type: 'status', expected: 500 }).status).toBe('passed');

    const cut = sessionFor(policyFor(target.origin), {
      maxReadBytes: 10,
      fetch: async () => Response.json({ a: 'uzun bir metin', b: 2 }),
    });
    const exchange = await cut.request({ method: 'GET', url: '/x' }, callOptions());
    expect(cut.check(exchange, [{ type: 'field_exists', path: 'a' }])[0]?.status).toBe('error');
  });

  it('yanıt yoksa her doğrulama error döner, asla failed değil', async () => {
    const strict = sessionFor(policyFor(target.origin, { allowWrites: false }));
    await strict.loadOpenApi({ document: JSON.stringify(OPENAPI_DOCUMENT) }, callOptions());
    const blocked = await strict.request({ method: 'POST', url: '/api/users' }, callOptions());
    expect(blocked.response).toBeNull();
    const outcomes = strict.check(blocked, [...ALL_TYPES, { type: 'field_exists', path: 'a[' }]);
    expect(outcomes).toHaveLength(12);
    for (const outcome of outcomes) {
      expect(outcome.status, outcome.type).toBe('error');
      expect(outcome.reason).toMatch(/Yanıt alınamadı \(blocked\)/);
      expect(outcome.actual).toBeNull();
    }
    const timeout = await strict.request(
      { method: 'GET', url: '/slow', timeoutMs: 100 },
      callOptions(),
    );
    expect(strict.check(timeout, [{ type: 'status', expected: 200 }])[0]).toMatchObject({
      status: 'error',
    });
  });
});

describe('http boş doğrulamalar', () => {
  it.each<[string, ApiAssertionSpec]>([
    ['boş şema', { type: 'schema', schema: {} }],
    ['yalnız açıklama taşıyan şema', { type: 'schema', schema: { title: 'x', description: 'y' } }],
    ['boş alt şemalar', { type: 'schema', schema: { properties: { token: {} }, items: true } }],
    ['boş dallı anyOf', { type: 'schema', schema: { anyOf: [{ type: 'string' }, {}] } }],
    ['en az 0 öğe', { type: 'array_length', path: 'user.tags', expected: 0, compare: 'gte' }],
    ['boş metni içerme', { type: 'header', name: 'X-Request-Id', expected: '', match: 'contains' }],
  ])('%s: geçti de kaldı da değil, teknik hata', (_name, spec) => {
    const outcome = one(login, spec);
    expect(outcome.status).toBe('error');
    expect(outcome.reason).toMatch(/hiçbir şeyi sınamıyor/);
  });

  it.each<[string, ApiAssertionSpec]>([
    ['tür', { type: 'schema', schema: { type: 'object' } }],
    ['iç içe kısıt', { type: 'schema', schema: { properties: { token: { minLength: 1 } } } }],
    ['additionalProperties: false', { type: 'schema', schema: { additionalProperties: false } }],
    ['tam 0 öğe', { type: 'array_length', path: 'user.none', expected: 0, compare: 'lte' }],
    ['en az 1 öğe', { type: 'array_length', path: 'user.tags', expected: 1, compare: 'gte' }],
    ['boş başlığa eşitlik', { type: 'header', name: 'X-Request-Id', expected: '' }],
  ])('%s: gerçek doğrulama boş sayılmaz', (_name, spec) => {
    expect(one(login, spec).reason ?? '').not.toMatch(/hiçbir şeyi sınamıyor/);
    expect(one(login, spec).status).not.toBe('error');
  });

  it('openapi: snapshot ile tohumlanan oturum belgeyi bilir; tohumsuz oturum bilmez', async () => {
    const first = sessionFor(policyFor(target.origin));
    await first.loadOpenApi({ document: JSON.stringify(OPENAPI_DOCUMENT) }, callOptions());
    const exchange = await first.request({ method: 'GET', url: '/api/users/7' }, callOptions());
    const [expected] = first.check(exchange, [{ type: 'openapi' }]);
    expect(expected?.reason ?? '').not.toMatch(/yüklenmedi/);

    const seeded = createHttpEngine().createSession({
      runId: 'yineleme',
      policy: policyFor(target.origin),
      variables: first.snapshot(),
    });
    const again = await seeded.request({ method: 'GET', url: '/api/users/7' }, callOptions());
    const [outcome] = seeded.check(again, [{ type: 'openapi' }]);
    expect(outcome).toMatchObject({ status: expected!.status, actual: expected!.actual });

    const bare = sessionFor(policyFor(target.origin));
    const plain = await bare.request({ method: 'GET', url: '/api/users/7' }, callOptions());
    expect(bare.check(plain, [{ type: 'openapi' }])[0]).toMatchObject({
      status: 'error',
      reason: expect.stringMatching(/yüklenmedi/) as string,
    });
  });

  it('openapi: şeması boş olan yanıt da error verir', async () => {
    const api = sessionFor(policyFor(target.origin));
    await api.loadOpenApi(
      {
        document: JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Boş', version: '1' },
          paths: {
            '/login': {
              post: {
                responses: {
                  '200': { description: 'ok', content: { 'application/json': { schema: {} } } },
                },
              },
            },
          },
        }),
      },
      callOptions(),
    );
    const outcome = api.check(login, [{ type: 'openapi' }])[0];
    expect(outcome?.status).toBe('error');
    expect(outcome?.reason).toMatch(/hiçbir şeyi sınamıyor/);
  });
});

describe('http düzenli ifade güvenliği', () => {
  it.each<[string, boolean]>([
    ['(a+)+$', true],
    ['(a*)*', true],
    ['(a+)*', true],
    ['^(\\w+\\s?)+$', true],
    ['((a+))+', true],
    ['(?:a{2,})+b', true],
    ['^[a-z]+$', false],
    ['^(abc)+$', false],
    ['^(\\d{1,3}\\.){3}\\d{1,3}$', false],
    ['^[(a+)+]$', false],
    ['^\\(a+\\)+$', false],
    ['^(a+)?$', false],
  ])('%s iç içe yineleme: %s', (source, nested) => {
    expect(hasNestedQuantifier(source)).toBe(nested);
  });

  it('(a+)+$ içeren şema çalıştırılmadan reddedilir', () => {
    const started = performance.now();
    const outcomes = [
      one(login, {
        type: 'schema',
        schema: { properties: { token: { type: 'string', pattern: '(a+)+$' } } },
      }),
      one(login, {
        type: 'schema',
        schema: { patternProperties: { '(a+)+$': { type: 'string' } } },
      }),
      one(login, {
        type: 'schema',
        schema: { $ref: '#/$defs/kötü', $defs: { kötü: { pattern: '(x*)*y' } } },
      }),
      one(login, { type: 'schema', schema: { pattern: `^${'a'.repeat(200)}$` } }),
    ];
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('error');
      expect(outcome.reason).toMatch(/Şema reddedildi: düzenli ifade/);
    }
    expect(outcomes[0]?.reason).toMatch(/iç içe yineleme/);
    expect(outcomes[3]?.reason).toMatch(/200 karakterden uzun/);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('güvenli pattern çalışır; "pattern" adlı alan ve örnek veri reddedilmez', () => {
    expect(
      one(login, {
        type: 'schema',
        schema: { properties: { token: { type: 'string', pattern: '^tok-[0-9a-f]+$' } } },
      }).status,
    ).toBe('passed');
    expect(
      one(login, {
        type: 'schema',
        schema: {
          type: 'object',
          properties: { pattern: { type: 'string' } },
          examples: [{ pattern: '(a+)+$' }],
        },
      }).status,
    ).toBe('passed');
  });

  it('düzenli ifadeli şema 100 000 karakterden uzun metne uygulanmaz', async () => {
    const big = await session.request({ method: 'GET', url: '/long-json' }, callOptions());
    expect(big.response?.json).toMatchObject({ short: 'ok' });
    const withPattern = one(big, {
      type: 'schema',
      schema: { properties: { text: { pattern: '^a' } } },
    });
    expect(withPattern.status).toBe('error');
    expect(withPattern.reason).toMatch(/100000 karakterden uzun/);
    expect(
      one(big, { type: 'schema', schema: { properties: { text: { format: 'email' } } } }).status,
    ).toBe('error');
    // Düzenli ifade çalıştırmayan şema uzun metinde de çalışır.
    expect(
      one(big, { type: 'schema', schema: { properties: { text: { type: 'string' } } } }).status,
    ).toBe('passed');
  });

  it('openapi: yanıt şemasının ulaştığı güvensiz pattern error verir, ötekiler etkilenmez', async () => {
    const api = sessionFor(policyFor(target.origin));
    const document = structuredClone(OPENAPI_DOCUMENT) as unknown as {
      components: { schemas: Record<string, { properties: Record<string, object> }> };
    };
    document.components.schemas.Problem!.properties.error = { type: 'string', pattern: '(a+)+$' };
    await api.loadOpenApi({ document: JSON.stringify(document) }, callOptions());
    const check = async (url: string) =>
      api.check(await api.request({ method: 'GET', url }, callOptions()), [{ type: 'openapi' }])[0];
    const unsafe = await check('/api/users/missing');
    expect(unsafe?.status).toBe('error');
    expect(unsafe?.reason).toMatch(/OpenAPI şeması reddedildi: düzenli ifade iç içe yineleme/);
    expect((await check('/api/users/1'))?.status).toBe('passed');
  });
});

describe('http OpenAPI', () => {
  it('uzak $ref indirilmez: doğrulama error verir, hiçbir adrese istek gitmez', async () => {
    const api = sessionFor(policyFor(target.origin, { extraOrigins: [other.origin] }));
    const remote = (ref: string): string =>
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Uzak', version: '1' },
        paths: {
          '/login': {
            post: {
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: ref } } },
                },
              },
            },
          },
        },
      });
    for (const ref of [
      `${other.origin}/openapi.json#/components/schemas/User`,
      'other.json#/User',
    ]) {
      target.seen.length = 0;
      other.seen.length = 0;
      await api.loadOpenApi({ document: remote(ref) }, callOptions());
      const outcome = api.check(login, [{ type: 'openapi' }])[0];
      expect(outcome?.status).toBe('error');
      expect(outcome?.reason).toMatch(/derlenemedi/);
      expect(target.seen).toHaveLength(0);
      expect(other.seen).toHaveLength(0);
    }
    // Yanıt nesnesinin kendisi uzak başvuruysa da aynı.
    await api.loadOpenApi(
      {
        document: JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Uzak', version: '1' },
          paths: {
            '/login': {
              post: { responses: { '200': { $ref: `${other.origin}/openapi.json#/x` } } },
            },
          },
        }),
      },
      callOptions(),
    );
    expect(api.check(login, [{ type: 'openapi' }])[0]).toMatchObject({
      status: 'error',
      reason: expect.stringMatching(/Yalnız belge içi \$ref/) as unknown,
    });
    expect(other.seen).toHaveLength(0);
  });

  it('belge yüklenmeden openapi doğrulaması error verir', () => {
    const outcome = one(login, { type: 'openapi' });
    expect(outcome.type).toBe('api.openapi');
    expect(outcome.status).toBe('error');
    expect(outcome.reason).toMatch(/OpenAPI belgesi yüklenmedi/);
  });

  it('JSON belgeyi adresten yükler ve işlemleri listeler', async () => {
    const api = sessionFor(policyFor(target.origin));
    const loaded = await api.loadOpenApi({ url: '/openapi.json' }, callOptions());
    expect(loaded.title).toBe('Pazar API');
    expect(loaded.version).toBe('1.2.0');
    expect(loaded.operations).toEqual([
      {
        method: 'GET',
        path: '/users',
        operationId: 'listUsers',
        summary: 'Kullanıcıları listeler',
        requiresAuth: true,
        responses: ['200'],
      },
      {
        method: 'POST',
        path: '/users',
        operationId: 'createUser',
        summary: null,
        requiresAuth: true,
        responses: ['201'],
      },
      {
        method: 'GET',
        path: '/users/me',
        operationId: 'me',
        summary: null,
        requiresAuth: true,
        responses: ['200'],
      },
      {
        method: 'GET',
        path: '/users/{id}',
        operationId: 'getUser',
        summary: null,
        requiresAuth: false,
        responses: ['200', 'default'],
      },
      {
        method: 'DELETE',
        path: '/users/{id}',
        operationId: null,
        summary: null,
        requiresAuth: true,
        responses: ['204'],
      },
    ]);
  });

  it('yol şablonu, $ref, sunucu öneki, default ve belgelenmemiş durum', async () => {
    const api = sessionFor(policyFor(target.origin));
    await api.loadOpenApi({ document: JSON.stringify(OPENAPI_DOCUMENT) }, callOptions());
    const check = async (method: 'GET' | 'POST' | 'DELETE', url: string) => {
      const exchange = await api.request({ method, url }, callOptions());
      const [outcome] = api.check(exchange, [{ type: 'openapi' }]);
      if (!outcome) throw new Error('sonuç yok');
      return outcome;
    };

    // Dizi + özyinelemeli $ref + nullable.
    expect(await check('GET', '/api/users')).toMatchObject({
      status: 'passed',
      expected: { operation: 'GET /users', status: '200', mediaType: 'application/json' },
    });
    // Yol şablonu.
    expect(await check('GET', '/api/users/1?x=1')).toMatchObject({
      status: 'passed',
      expected: { operation: 'GET /users/{id}' },
    });
    // Sabit yol şablondan önce gelir.
    expect(await check('GET', '/api/users/me')).toMatchObject({
      status: 'passed',
      expected: { operation: 'GET /users/me' },
    });
    // Yanıt nesnesi $ref ile.
    expect((await check('POST', '/api/users')).status).toBe('passed');
    // Gövde şeması olmayan belgeli durum: sınanacak bir şey yok, "geçti" denmez.
    const noSchema = await check('DELETE', '/api/users/1');
    expect(noSchema.status).toBe('error');
    expect(noSchema.reason).toMatch(/hiçbir şeyi sınamıyor.*DELETE \/users\/\{id\}.*204/);
    // default yanıtı.
    expect(await check('GET', '/api/users/missing')).toMatchObject({
      status: 'passed',
      expected: { status: 'default' },
    });

    const bad = await check('GET', '/api/users/bad');
    expect(bad.status).toBe('failed');
    expect(bad.actual).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\/id: must be > 0/),
        expect.stringMatching(/^\/name: must be string/),
        expect.stringMatching(/^\/email: must match format "email"/),
      ]),
    );

    // POST /users yalnız 201 belgeliyor; DELETE yalnız 204.
    const undocumented = await api.request({ method: 'POST', url: '/api/users/1' }, callOptions());
    expect(api.check(undocumented, [{ type: 'openapi' }])[0]).toMatchObject({ status: 'error' });
    const created = await api.request(
      { method: 'DELETE', url: '/api/users/created' },
      callOptions(),
    );
    expect(created.response?.status).toBe(201);
    const outcome = api.check(created, [{ type: 'openapi' }])[0];
    expect(outcome?.status).toBe('failed');
    expect(outcome?.reason).toMatch(/^durum kodu sözleşmede yok/);

    // Belgede olmayan yol.
    const unknown = await check('GET', '/echo');
    expect(unknown.status).toBe('error');
    expect(unknown.reason).toMatch(/işlem yok: GET \/echo/);
  });

  it('YAML (3.1) belgeyi yükler; 4XX aralığı ve tür dizisi', async () => {
    const api = sessionFor(policyFor(target.origin));
    const loaded = await api.loadOpenApi({ url: `${target.origin}/openapi.yaml` }, callOptions());
    expect(loaded).toMatchObject({ title: 'YAML API', version: '2' });
    expect(loaded.operations).toEqual([
      {
        method: 'GET',
        path: '/status/{code}',
        operationId: null,
        summary: 'Durum döner',
        requiresAuth: false,
        responses: ['200', '4XX'],
      },
    ]);
    const status = async (code: number) => {
      const exchange = await api.request({ method: 'GET', url: `/status/${code}` }, callOptions());
      return api.check(exchange, [{ type: 'openapi' }])[0];
    };
    expect((await status(200))?.status).toBe('passed');
    expect(await status(404)).toMatchObject({ status: 'error', expected: { status: '4XX' } });
    expect(await status(500)).toMatchObject({ status: 'failed' });

    const inline = await api.loadOpenApi({ document: OPENAPI_YAML }, callOptions());
    expect(inline.title).toBe('YAML API');
  });

  it('Swagger 2, bozuk belge ve sürümsüz belge reddedilir', async () => {
    const api = sessionFor(policyFor(target.origin));
    await expect(
      api.loadOpenApi(
        { document: JSON.stringify({ swagger: '2.0', info: { title: 'x', version: '1' } }) },
        callOptions(),
      ),
    ).rejects.toThrow(/Swagger 2\.0 belgesi desteklenmiyor/);
    await expect(
      api.loadOpenApi({ document: 'swagger: "2.0"\ninfo: {title: x}\n' }, callOptions()),
    ).rejects.toThrow(/Swagger/);
    await expect(api.loadOpenApi({ document: '{"info": {}}' }, callOptions())).rejects.toThrow(
      /3\.0\.x ya da 3\.1\.x/,
    );
    await expect(api.loadOpenApi({ document: '[1, 2' }, callOptions())).rejects.toThrow();
    await expect(
      api.loadOpenApi({ document: ' '.repeat(5 * 1024 * 1024 + 1) }, callOptions()),
    ).rejects.toThrow(/5 MB/);
    // Başarısız yükleme oturuma belge koymaz.
    expect(api.check(login, [{ type: 'openapi' }])[0]?.reason).toMatch(/yüklenmedi/);
  });

  it('belge adresi de politikaya tabidir; sunucu hatası ve iptal', async () => {
    const api = sessionFor(policyFor(target.origin));
    other.seen.length = 0;
    await expect(
      api.loadOpenApi({ url: `${other.origin}/openapi.json` }, callOptions()),
    ).rejects.toThrow(/izinli değil/);
    expect(other.seen).toHaveLength(0);
    await expect(api.loadOpenApi({ url: '/yok' }, callOptions())).rejects.toThrow(/404/);
    const controller = new AbortController();
    controller.abort();
    await expect(
      api.loadOpenApi({ url: '/openapi.json' }, callOptions({ signal: controller.signal })),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
