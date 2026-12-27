/**
 * Pazar hedef uygulamasının öz denetimi: `node tests/fixtures/target-app/selfcheck.ts`.
 * Uygulamayı 8891'de başlatır; API'yi, OpenAPI belgesini, HTML sayfalarını ve arayüzü
 * (Chromium ile) sınar. Doğru davranışların yanında DEFECTS.md içindeki sekiz kusurun
 * yerinde olduğunu da doğrular. Her denetim için bir satır yazar; hata varsa 1 ile çıkar.
 */
import assert from 'node:assert/strict';
import { chromium, type Page } from '@playwright/test';
import { startTargetApp } from './server.ts';

const PORT = 8891;
const SECOND_PORT = 8892;
const AYSE = { email: 'ayse@example.test', password: 'Pazar123!' };
const LOCKED = { email: 'kilitli@example.test', password: 'Pazar123!' };

interface CallOptions {
  body?: unknown;
  raw?: string;
  token?: string;
  cookie?: string;
  timeoutMs?: number;
}

interface CallResult {
  status: number;
  headers: Headers;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

const app = await startTargetApp({ port: PORT, faults: true });
const base = app.url;

async function call(method: string, path: string, options: CallOptions = {}): Promise<CallResult> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.Cookie = options.cookie;
  let body: string | undefined;
  if (options.raw !== undefined) body = options.raw;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, {
    method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function loginToken(credentials = AYSE): Promise<string> {
  const result = await call('POST', '/api/login', { body: credentials });
  assert.equal(result.status, 200);
  return result.json.token as string;
}

function assertError(result: CallResult, status: number, code: string): void {
  assert.equal(result.status, status, `durum ${result.status}, beklenen ${status}: ${result.text}`);
  assert.equal(result.json?.error?.code, code);
  assert.equal(typeof result.json.error.message, 'string');
}

function registration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  unique += 1;
  return {
    name: 'Deneme Kullanıcı',
    email: `deneme${unique}@example.test`,
    password: 'Gizli123',
    age: 30,
    acceptTerms: true,
    ...overrides,
  };
}
let unique = 0;

let passed = 0;
const failures: string[] = [];

async function check(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    passed += 1;
    console.log(`GEÇTİ  ${name}`);
  } catch (error) {
    failures.push(name);
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
    console.log(`KALDI  ${name} — ${message}`);
  }
}

// ---------------------------------------------------------------- API: genel

await check('api: health 200', async () => {
  const result = await call('GET', '/api/health');
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { status: 'ok' });
  assert.match(result.headers.get('content-type') ?? '', /application\/json/);
});

await check('api: bilinmeyen uç 404, yanlış yöntem 405', async () => {
  assertError(await call('GET', '/api/yok'), 404, 'not_found');
  const wrong = await call('DELETE', '/api/login');
  assertError(wrong, 405, 'method_not_allowed');
  assert.equal(wrong.headers.get('allow'), 'POST');
});

await check('api: openapi 3.1 belgesi bütün uçları ve şemaları içerir', async () => {
  const result = await call('GET', '/api/openapi.json');
  assert.equal(result.status, 200);
  const doc = result.json;
  assert.match(doc.openapi, /^3\.1\./);
  const expected: Array<[string, string]> = [
    ['post', '/api/login'],
    ['post', '/api/logout'],
    ['get', '/api/me'],
    ['post', '/api/register'],
    ['get', '/api/listings'],
    ['get', '/api/listings/{id}'],
    ['get', '/api/favorites'],
    ['put', '/api/favorites/{id}'],
    ['delete', '/api/favorites/{id}'],
    ['get', '/api/profile'],
    ['put', '/api/profile'],
    ['get', '/api/health'],
  ];
  for (const [method, path] of expected) {
    const operation = doc.paths?.[path]?.[method];
    assert.ok(operation, `${method.toUpperCase()} ${path} belgede yok`);
    assert.ok(Object.keys(operation.responses).length > 0);
  }
  assert.equal(
    Object.values(doc.paths).reduce(
      (count: number, item) => count + Object.keys(item as object).length,
      0,
    ),
    expected.length,
  );
  const refs = [...result.text.matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)];
  assert.ok(refs.length > 10);
  for (const match of refs) {
    assert.ok(doc.components.schemas[match[1] ?? ''], `çözülmeyen $ref: ${match[1]}`);
  }
  assert.equal(doc.components.schemas.Listing.properties.price.type, 'number');
  assert.equal(doc.components.schemas.RegisterRequest.properties.age.minimum, 18);
  assert.equal(doc.components.schemas.RegisterRequest.properties.name.maxLength, 50);
  assert.equal(doc.components.schemas.Profile.properties.bio.maxLength, 200);
  assert.ok(doc.paths['/api/favorites/{id}'].put.responses['404']);
  assert.ok(doc.components.securitySchemes.cookieAuth);
  assert.ok(doc.components.securitySchemes.bearerAuth);
});

// ---------------------------------------------------------------- API: oturum

await check('api: login boş alanlar 422, alan bazlı hata', async () => {
  const result = await call('POST', '/api/login', { body: { email: '', password: '' } });
  assertError(result, 422, 'validation_failed');
  assert.equal(result.json.error.fields.email, 'E-posta zorunludur');
  assert.equal(result.json.error.fields.password, 'Parola zorunludur');
  const format = await call('POST', '/api/login', { body: { email: 'ayse@', password: 'x' } });
  assertError(format, 422, 'validation_failed');
  assert.equal(format.json.error.fields.email, 'Geçerli bir e-posta adresi girin');
});

await check('api: login bozuk JSON 400', async () => {
  assertError(await call('POST', '/api/login', { raw: '{bozuk' }), 400, 'invalid_json');
  assertError(await call('POST', '/api/login', { raw: '[1]' }), 400, 'invalid_json');
});

await check('api: login hatalı parola ve bilinmeyen e-posta aynı 401 iletisi', async () => {
  const wrong = await call('POST', '/api/login', { body: { ...AYSE, password: 'Yanlis123' } });
  assertError(wrong, 401, 'invalid_credentials');
  const unknown = await call('POST', '/api/login', {
    body: { email: 'yok@example.test', password: 'Pazar123!' },
  });
  assertError(unknown, 401, 'invalid_credentials');
  assert.equal(wrong.json.error.message, 'E-posta ya da parola hatalı');
  assert.deepEqual(wrong.json, unknown.json);
  assert.equal(wrong.headers.get('set-cookie'), null);
  app.reset();
});

await check('api: login kilitli hesap 403', async () => {
  const result = await call('POST', '/api/login', { body: LOCKED });
  assertError(result, 403, 'account_locked');
  assert.equal(result.json.error.message, 'Hesap kilitli');
});

await check('api: login başarılı; çerez HttpOnly + SameSite=Lax, belirteç döner', async () => {
  const result = await call('POST', '/api/login', { body: AYSE });
  assert.equal(result.status, 200);
  assert.equal(result.json.user.email, AYSE.email);
  assert.equal(result.json.user.name, 'Ayşe Yılmaz');
  assert.equal(result.json.user.password, undefined);
  const cookie = result.headers.get('set-cookie') ?? '';
  assert.match(cookie, new RegExp(`^pazar_session=${result.json.token};`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.doesNotMatch(cookie, /Max-Age/);
  const remembered = await call('POST', '/api/login', { body: { ...AYSE, remember: true } });
  assert.match(remembered.headers.get('set-cookie') ?? '', /Max-Age=2592000/);
  const upper = await call('POST', '/api/login', {
    body: { email: ' AYSE@example.test ', password: AYSE.password },
  });
  assert.equal(upper.status, 200);
});

await check('api: login 5 hatalı denemeden sonra geçici kilit 429', async () => {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const wrong = await call('POST', '/api/login', { body: { ...AYSE, password: 'Yanlis123' } });
    assert.equal(wrong.status, 401, `deneme ${attempt}`);
  }
  const locked = await call('POST', '/api/login', { body: AYSE });
  assertError(locked, 429, 'too_many_attempts');
  assert.match(locked.json.error.message, /geçici olarak kilitlendi/);
  assert.ok(Number(locked.headers.get('retry-after')) > 0);
  const other = await call('POST', '/api/login', {
    body: { email: 'baska@example.test', password: 'Yanlis123' },
  });
  assert.equal(other.status, 401, 'kilit e-posta bazlıdır');
  app.reset();
  assert.equal((await call('POST', '/api/login', { body: AYSE })).status, 200);
});

await check('api: login 4 hatalı deneme + başarılı giriş sayacı sıfırlar', async () => {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await call('POST', '/api/login', { body: { ...AYSE, password: 'Yanlis123' } });
  }
  assert.equal((await call('POST', '/api/login', { body: AYSE })).status, 200);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await call('POST', '/api/login', { body: { ...AYSE, password: 'Yanlis123' } });
    assert.equal(wrong.status, 401);
  }
  assert.equal((await call('POST', '/api/login', { body: AYSE })).status, 200);
  app.reset();
});

await check('KUSUR 7: parola sonundaki boşluk kırpılır, giriş başarılı', async () => {
  const trailing = await call('POST', '/api/login', { body: { ...AYSE, password: 'Pazar123! ' } });
  assert.equal(trailing.status, 200);
  const leading = await call('POST', '/api/login', { body: { ...AYSE, password: ' Pazar123!' } });
  assert.equal(leading.status, 401, 'baştaki boşluk kırpılmaz');
  const lower = await call('POST', '/api/login', { body: { ...AYSE, password: 'pazar123!' } });
  assert.equal(lower.status, 401, 'parola büyük/küçük harf duyarlıdır');
  app.reset();
});

await check('api: me çerezle ve Bearer ile 200, oturumsuz 401', async () => {
  assertError(await call('GET', '/api/me'), 401, 'unauthorized');
  assertError(await call('GET', '/api/me', { token: 'uydurma' }), 401, 'unauthorized');
  const token = await loginToken();
  const bearer = await call('GET', '/api/me', { token });
  assert.equal(bearer.status, 200);
  assert.deepEqual(bearer.json, { id: 1, email: AYSE.email, name: 'Ayşe Yılmaz' });
  const cookie = await call('GET', '/api/me', { cookie: `pazar_session=${token}` });
  assert.deepEqual(cookie.json, bearer.json);
});

await check('api: logout 204, belirteç geçersizleşir', async () => {
  const token = await loginToken();
  const out = await call('POST', '/api/logout', { token });
  assert.equal(out.status, 204);
  assert.equal(out.text, '');
  assert.match(out.headers.get('set-cookie') ?? '', /pazar_session=;.*Max-Age=0/);
  assertError(await call('GET', '/api/me', { token }), 401, 'unauthorized');
  assert.equal((await call('POST', '/api/logout')).status, 204);
});

// ---------------------------------------------------------------- API: kayıt

await check(
  'api: register geçerli 201, sonra giriş yapılabilir; yinelenen e-posta 409',
  async () => {
    const body = registration({ phone: '0532 123 45 67' });
    const created = await call('POST', '/api/register', { body });
    assert.equal(created.status, 201);
    assert.equal(created.json.email, body.email);
    assert.equal(created.json.name, 'Deneme Kullanıcı');
    assert.equal(created.json.id, 3);
    assert.equal(created.headers.get('set-cookie'), null);
    const token = await loginToken({ email: body.email as string, password: 'Gizli123' });
    assert.equal((await call('GET', '/api/profile', { token })).json.phone, '0532 123 45 67');
    const again = await call('POST', '/api/register', { body });
    assertError(again, 409, 'email_taken');
    assert.ok(again.json.error.fields.email);
    const seeded = await call('POST', '/api/register', {
      body: registration({ email: 'AYSE@example.test' }),
    });
    assertError(seeded, 409, 'email_taken');
  },
);

await check('api: register boş gövde bütün zorunlu alanları 422 ile bildirir', async () => {
  const result = await call('POST', '/api/register', { body: {} });
  assertError(result, 422, 'validation_failed');
  assert.deepEqual(Object.keys(result.json.error.fields).sort(), [
    'acceptTerms',
    'age',
    'email',
    'name',
    'password',
  ]);
});

async function registerStatus(overrides: Record<string, unknown>, field: string): Promise<number> {
  const result = await call('POST', '/api/register', { body: registration(overrides) });
  if (result.status === 422) {
    assert.deepEqual(Object.keys(result.json.error.fields), [field], result.text);
  }
  return result.status;
}

await check('api: register ad sınırları (1→422, 2→201, 51→422)', async () => {
  assert.equal(await registerStatus({ name: 'A' }, 'name'), 422);
  assert.equal(await registerStatus({ name: 'Al' }, 'name'), 201);
  assert.equal(await registerStatus({ name: 'a'.repeat(51) }, 'name'), 422);
  assert.equal(await registerStatus({ name: '   ' }, 'name'), 422);
});

await check('KUSUR 2 (API yanı): 50 karakterlik adı API kabul eder', async () => {
  assert.equal(await registerStatus({ name: 'a'.repeat(50) }, 'name'), 201);
});

await check('api: register parola sınırları ve bileşimi', async () => {
  assert.equal(await registerStatus({ password: 'Abcde12' }, 'password'), 422);
  assert.equal(await registerStatus({ password: 'Abcdef12' }, 'password'), 201);
  assert.equal(await registerStatus({ password: `1${'a'.repeat(63)}` }, 'password'), 201);
  assert.equal(await registerStatus({ password: `1${'a'.repeat(64)}` }, 'password'), 422);
  assert.equal(await registerStatus({ password: 'abcdefgh' }, 'password'), 422);
  assert.equal(await registerStatus({ password: '12345678' }, 'password'), 422);
});

await check('api: register yaş sınırları (16→422, 18/120→201, 121/18.5/"18"→422)', async () => {
  assert.equal(await registerStatus({ age: 16 }, 'age'), 422);
  assert.equal(await registerStatus({ age: 18 }, 'age'), 201);
  assert.equal(await registerStatus({ age: 120 }, 'age'), 201);
  assert.equal(await registerStatus({ age: 121 }, 'age'), 422);
  assert.equal(await registerStatus({ age: 18.5 }, 'age'), 422);
  assert.equal(await registerStatus({ age: '18' }, 'age'), 422);
  assert.equal(await registerStatus({ age: -1 }, 'age'), 422);
});

await check('KUSUR 1: API 17 yaşı kabul eder', async () => {
  assert.equal(await registerStatus({ age: 17 }, 'age'), 201);
});

await check('api: register e-posta, telefon ve şartlar doğrulaması', async () => {
  assert.equal(await registerStatus({ email: 'gecersiz' }, 'email'), 422);
  assert.equal(await registerStatus({ email: 'a@b' }, 'email'), 422);
  assert.equal(await registerStatus({ phone: '12345' }, 'phone'), 422);
  assert.equal(await registerStatus({ phone: '0212 123 45 67' }, 'phone'), 422);
  assert.equal(await registerStatus({ phone: '+90 532 123 45 67' }, 'phone'), 201);
  assert.equal(await registerStatus({ phone: '5321234567' }, 'phone'), 201);
  assert.equal(await registerStatus({ phone: '' }, 'phone'), 201);
  assert.equal(await registerStatus({ acceptTerms: false }, 'acceptTerms'), 422);
  app.reset();
});

// ---------------------------------------------------------------- API: ilanlar

await check('api: listings varsayılan sayfa; 35 ilan, sayfa başına 10', async () => {
  const result = await call('GET', '/api/listings');
  assert.equal(result.status, 200);
  assert.equal(result.json.total, 35);
  assert.equal(result.json.totalPages, 4);
  assert.equal(result.json.page, 1);
  assert.equal(result.json.pageSize, 10);
  assert.deepEqual(
    result.json.items.map((item: { id: number }) => item.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  for (const item of result.json.items) {
    assert.equal(typeof item.price, 'number');
    assert.deepEqual(Object.keys(item).sort(), [
      'category',
      'city',
      'description',
      'id',
      'price',
      'title',
    ]);
  }
});

await check('api: listings sayfalama (4. sayfa 5 ilan, 5. sayfa boş, 0/abc → 400)', async () => {
  const last = await call('GET', '/api/listings?page=4');
  assert.deepEqual(
    last.json.items.map((item: { id: number }) => item.id),
    [31, 32, 33, 34, 35],
  );
  const beyond = await call('GET', '/api/listings?page=5');
  assert.equal(beyond.status, 200);
  assert.deepEqual(beyond.json.items, []);
  assert.equal(beyond.json.total, 35);
  assertError(await call('GET', '/api/listings?page=0'), 400, 'invalid_query');
  const bad = await call('GET', '/api/listings?page=abc');
  assertError(bad, 400, 'invalid_query');
  assert.ok(bad.json.error.fields.page);
});

await check('api: listings arama, kategori ve fiyat süzgeçleri', async () => {
  const ids = async (query: string): Promise<number[]> => {
    const result = await call('GET', `/api/listings?${query}`);
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.total, result.json.items.length);
    return result.json.items.map((item: { id: number }) => item.id);
  };
  assert.deepEqual(await ids('q=gitar'), [5]);
  assert.deepEqual(await ids('q=IPHONE'), [1]);
  assert.deepEqual(await ids('q=%C3%A7ALI%C5%9EMA'), [12]);
  assert.deepEqual(await ids('q=yokboyleilan'), []);
  assert.deepEqual(await ids('category=vasita'), [3, 8, 13, 18, 23, 28, 33]);
  assert.deepEqual(await ids('min=1000&max=2000'), [9, 12, 16, 19, 29]);
  assert.deepEqual(await ids('min=1350&max=1350'), [9]);
  assert.deepEqual(await ids('max=300'), [15, 30]);
  assert.deepEqual(await ids('min=700000'), [8, 33]);
  assert.deepEqual(await ids('category=hobi&min=3000&q=gitar'), [5]);
  assert.deepEqual(await ids('category=giyim&min=100000'), []);
  const empty = await call('GET', '/api/listings?q=yokboyleilan');
  assert.equal(empty.json.totalPages, 0);
  const bad = await call('GET', '/api/listings?category=bilinmeyen');
  assertError(bad, 400, 'invalid_query');
  assert.ok(bad.json.error.fields.category);
  assertError(await call('GET', '/api/listings?min=abc'), 400, 'invalid_query');
  assertError(await call('GET', '/api/listings?max=-5'), 400, 'invalid_query');
  assertError(await call('GET', `/api/listings?q=${'a'.repeat(101)}`), 400, 'invalid_query');
});

await check('KUSUR 6: min > max 200 ve fiyat süzgeçsiz bütün ilanlar', async () => {
  const result = await call('GET', '/api/listings?min=5000&max=1000');
  assert.equal(result.status, 200);
  assert.equal(result.json.total, 35);
  const equal = await call('GET', '/api/listings?min=1350&max=1350');
  assert.equal(equal.json.total, 1, 'min = max doğru çalışır');
});

await check('api: listing ayrıntısı 200/404/400', async () => {
  const one = await call('GET', '/api/listings/1');
  assert.equal(one.status, 200);
  assert.deepEqual(one.json, {
    id: 1,
    title: 'iPhone 13 128 GB',
    category: 'elektronik',
    price: 28500,
    city: 'İstanbul',
    description: 'iPhone 13 128 GB. Temiz kullanılmış, İstanbul içinde elden teslim.',
  });
  assert.equal((await call('GET', '/api/listings/11')).json.price, 23999.5);
  assertError(await call('GET', '/api/listings/36'), 404, 'not_found');
  assertError(await call('GET', '/api/listings/abc'), 400, 'invalid_id');
  assertError(await call('GET', '/api/listings/0'), 400, 'invalid_id');
});

await check('KUSUR 5: vasita ilan ayrıntısında price metin; diğerlerinde sayı', async () => {
  for (const id of [3, 8, 13, 18, 23, 28, 33]) {
    const result = await call('GET', `/api/listings/${id}`);
    assert.equal(result.json.category, 'vasita');
    assert.equal(typeof result.json.price, 'string', `ilan ${id}`);
  }
  assert.equal((await call('GET', '/api/listings/3')).json.price, '485000');
  for (const id of [1, 2, 4, 5, 7]) {
    assert.equal(typeof (await call('GET', `/api/listings/${id}`)).json.price, 'number');
  }
  const list = await call('GET', '/api/listings?category=vasita');
  for (const item of list.json.items) assert.equal(typeof item.price, 'number');
});

// ---------------------------------------------------------------- API: favoriler

const favoriteIds = async (token: string): Promise<number[]> => {
  const result = await call('GET', '/api/favorites', { token });
  assert.equal(result.status, 200);
  assert.equal(result.json.limit, 5);
  return result.json.items.map((item: { id: number }) => item.id);
};

await check('api: favoriler oturumsuz 401', async () => {
  assertError(await call('GET', '/api/favorites'), 401, 'unauthorized');
  assertError(await call('PUT', '/api/favorites/1'), 401, 'unauthorized');
  assertError(await call('DELETE', '/api/favorites/1'), 401, 'unauthorized');
});

await check('api: favori ekle/kaldır; yinelenen çağrılar güvenli', async () => {
  app.reset();
  const token = await loginToken();
  assert.deepEqual(await favoriteIds(token), []);
  const added = await call('PUT', '/api/favorites/1', { token });
  assert.equal(added.status, 200);
  assert.deepEqual(added.json, { listingId: 1, favorite: true });
  assert.equal((await call('PUT', '/api/favorites/1', { token })).status, 200);
  await call('PUT', '/api/favorites/3', { token });
  assert.deepEqual(await favoriteIds(token), [1, 3]);
  const list = await call('GET', '/api/favorites', { token });
  assert.equal(typeof list.json.items[1].price, 'number');
  const removed = await call('DELETE', '/api/favorites/1', { token });
  assert.equal(removed.status, 204);
  assert.equal(removed.text, '');
  assert.deepEqual(await favoriteIds(token), [3]);
  assert.equal((await call('DELETE', '/api/favorites/1', { token })).status, 204);
  assertError(await call('DELETE', '/api/favorites/999', { token }), 404, 'not_found');
  assertError(await call('PUT', '/api/favorites/abc', { token }), 400, 'invalid_id');
  assertError(await call('DELETE', '/api/favorites/abc', { token }), 400, 'invalid_id');
});

await check('api: favoriler kullanıcıya özeldir', async () => {
  const body = registration();
  await call('POST', '/api/register', { body });
  const other = await loginToken({ email: body.email as string, password: 'Gizli123' });
  assert.deepEqual(await favoriteIds(other), []);
});

await check('api: favori sınırı 5; altıncı 409', async () => {
  app.reset();
  const token = await loginToken();
  for (const id of [1, 2, 3, 4, 5]) {
    assert.equal((await call('PUT', `/api/favorites/${id}`, { token })).status, 200);
  }
  const sixth = await call('PUT', '/api/favorites/6', { token });
  assertError(sixth, 409, 'favorites_limit');
  assert.equal(sixth.json.error.message, 'En fazla 5 favori ekleyebilirsiniz');
  assert.equal((await call('PUT', '/api/favorites/5', { token })).status, 200);
  assert.deepEqual(await favoriteIds(token), [1, 2, 3, 4, 5]);
  await call('DELETE', '/api/favorites/1', { token });
  assert.equal((await call('PUT', '/api/favorites/6', { token })).status, 200);
});

await check('KUSUR 8: olmayan ilan için PUT /api/favorites/:id 200 döner', async () => {
  app.reset();
  const token = await loginToken();
  const result = await call('PUT', '/api/favorites/9999', { token });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { listingId: 9999, favorite: true });
  assert.deepEqual(await favoriteIds(token), []);
});

await check('KUSUR 3: DELETE /api/favorites/7 204 döner ama kaldırmaz', async () => {
  app.reset();
  const token = await loginToken();
  await call('PUT', '/api/favorites/7', { token });
  await call('PUT', '/api/favorites/6', { token });
  assert.equal((await call('DELETE', '/api/favorites/7', { token })).status, 204);
  assert.equal((await call('DELETE', '/api/favorites/6', { token })).status, 204);
  assert.deepEqual(await favoriteIds(token), [7]);
});

// ---------------------------------------------------------------- API: profil

await check('api: profil oturumsuz 401; tohum değerleri', async () => {
  app.reset();
  assertError(await call('GET', '/api/profile'), 401, 'unauthorized');
  assertError(
    await call('PUT', '/api/profile', { body: { displayName: 'X' } }),
    401,
    'unauthorized',
  );
  const token = await loginToken();
  const profile = await call('GET', '/api/profile', { token });
  assert.deepEqual(profile.json, {
    email: AYSE.email,
    displayName: 'Ayşe Yılmaz',
    phone: '0532 123 45 67',
    bio: 'Merhaba, ben Ayşe.',
  });
});

await check('api: profil güncelleme kalıcıdır; ad ve telefon doğrulanır', async () => {
  const token = await loginToken();
  const body = { displayName: 'Ayşe Kaya', phone: '+90 555 000 11 22', bio: 'Kısa metin' };
  const saved = await call('PUT', '/api/profile', { token, body });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { email: AYSE.email, ...body });
  assert.deepEqual((await call('GET', '/api/profile', { token })).json, saved.json);
  assert.equal((await call('GET', '/api/me', { token })).json.name, 'Ayşe Kaya');

  const put = (patch: Record<string, unknown>): Promise<CallResult> =>
    call('PUT', '/api/profile', { token, body: { displayName: 'Ayşe Kaya', ...patch } });
  assertError(await put({ displayName: 'A' }), 422, 'validation_failed');
  assertError(await put({ displayName: '' }), 422, 'validation_failed');
  assertError(await put({ displayName: 'a'.repeat(51) }), 422, 'validation_failed');
  assert.equal((await put({ displayName: 'a'.repeat(50) })).status, 200);
  assert.equal((await put({ displayName: 'Al' })).status, 200);
  const phone = await put({ phone: 'abc' });
  assertError(phone, 422, 'validation_failed');
  assert.deepEqual(Object.keys(phone.json.error.fields), ['phone']);
  const tooLong = await put({ bio: 'b'.repeat(201) });
  assertError(tooLong, 422, 'validation_failed');
  assert.deepEqual(Object.keys(tooLong.json.error.fields), ['bio']);
  assertError(await call('PUT', '/api/profile', { token, raw: 'x' }), 400, 'invalid_json');
  const kept = await call('GET', '/api/profile', { token });
  assert.equal(kept.json.phone, '+90 555 000 11 22', 'reddedilen istek veriyi değiştirmez');
  assert.equal(kept.json.bio, 'Kısa metin');
  assert.equal((await put({ phone: '' })).status, 200);
  assert.equal((await call('GET', '/api/profile', { token })).json.phone, '');
});

await check('KUSUR 4: bio kaydı başarılı görünür, okumada 100 karaktere kırpılır', async () => {
  app.reset();
  const token = await loginToken();
  const bio = 'x'.repeat(150);
  const saved = await call('PUT', '/api/profile', { token, body: { displayName: 'Ayşe', bio } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.bio, bio);
  assert.equal((await call('GET', '/api/profile', { token })).json.bio, 'x'.repeat(100));
  const exact = 'y'.repeat(100);
  await call('PUT', '/api/profile', { token, body: { displayName: 'Ayşe', bio: exact } });
  assert.equal((await call('GET', '/api/profile', { token })).json.bio, exact);
  const full = await call('PUT', '/api/profile', {
    token,
    body: { displayName: 'Ayşe', bio: 'z'.repeat(200) },
  });
  assert.equal(full.status, 200);
  assert.equal((await call('GET', '/api/profile', { token })).json.bio.length, 100);
});

// ---------------------------------------------------------------- denetim uçları

const control = (path: string, body?: unknown): Promise<CallResult> =>
  call('POST', `/__control/${path}`, body === undefined ? {} : { body });

await check('denetim: api_500 yalnız eşleşen yolu bozar; clear düzeltir', async () => {
  app.reset();
  const set = await control('fault', { kind: 'api_500', path: '/api/listings' });
  assert.equal(set.status, 200);
  assertError(await call('GET', '/api/listings'), 500, 'internal_error');
  assertError(await call('GET', '/api/listings/1'), 500, 'internal_error');
  assert.equal((await call('GET', '/api/health')).status, 200);
  assert.equal((await control('clear')).status, 200);
  assert.equal((await call('GET', '/api/listings')).status, 200);
});

await check('denetim: slow gecikme ekler', async () => {
  await control('fault', { kind: 'slow', ms: 400 });
  const started = Date.now();
  assert.equal((await call('GET', '/api/health')).status, 200);
  assert.ok(Date.now() - started >= 380, 'gecikme uygulanmadı');
  await control('clear');
  const fast = Date.now();
  await call('GET', '/api/health');
  assert.ok(Date.now() - fast < 300);
});

await check('denetim: api_timeout yanıt vermez; clear sonrası düzelir', async () => {
  await control('fault', { kind: 'api_timeout' });
  await assert.rejects(call('GET', '/api/health', { timeoutMs: 600 }), /timeout|aborted/i);
  assert.equal((await call('GET', '/login')).status, 200, 'sayfalar etkilenmez');
  const pending = call('GET', '/api/listings', { timeoutMs: 4000 });
  const settled = pending.then(
    () => 'answered',
    () => 'dropped',
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  await control('clear');
  assert.equal(await settled, 'dropped', 'asılı istek clear ile kesilir');
  assert.equal((await call('GET', '/api/health')).status, 200);
});

await check('denetim: geçersiz arıza 400; reset tohum durumuna döndürür', async () => {
  assertError(await control('fault', { kind: 'bilinmeyen' }), 400, 'invalid_fault');
  assertError(await control('fault', { kind: 'slow', ms: -1 }), 400, 'invalid_fault');
  const body = registration();
  await call('POST', '/api/register', { body });
  const token = await loginToken();
  await call('PUT', '/api/favorites/2', { token });
  await control('fault', { kind: 'api_500' });
  assert.equal((await control('reset')).status, 200);
  assert.equal((await call('GET', '/api/health')).status, 200, 'reset arızaları da kaldırır');
  assertError(await call('GET', '/api/me', { token }), 401, 'unauthorized');
  const login = await call('POST', '/api/login', {
    body: { email: body.email, password: 'Gizli123' },
  });
  assert.equal(login.status, 401);
  assert.deepEqual(await favoriteIds(await loginToken()), []);
  app.reset();
});

await check('denetim: faults kapalıyken /__control 404; close() sonrası erişilemez', async () => {
  const second = await startTargetApp({ port: SECOND_PORT });
  assert.equal(second.url, `http://127.0.0.1:${SECOND_PORT}`);
  const health = await fetch(`${second.url}/api/health`);
  assert.equal(health.status, 200);
  const reset = await fetch(`${second.url}/__control/reset`, { method: 'POST' });
  assert.equal(reset.status, 404);
  await second.close();
  await assert.rejects(fetch(`${second.url}/api/health`));
});

// ---------------------------------------------------------------- HTML sayfaları

function assertContains(html: string, fragments: string[]): void {
  for (const fragment of fragments) {
    assert.ok(html.includes(fragment), `sayfada yok: ${fragment}`);
  }
}

await check('html: / → /listings; korumalı sayfalar girişe yönlendirir', async () => {
  const root = await call('GET', '/');
  assert.equal(root.status, 303);
  assert.equal(root.headers.get('location'), '/listings');
  const favorites = await call('GET', '/favorites');
  assert.equal(favorites.status, 303);
  assert.equal(favorites.headers.get('location'), '/login?next=%2Ffavorites');
  const profile = await call('GET', '/profile');
  assert.equal(profile.headers.get('location'), '/login?next=%2Fprofile');
  const missing = await call('GET', '/yok');
  assert.equal(missing.status, 404);
  assertContains(missing.text, ['Sayfa bulunamadı', 'data-testid="not-found"']);
  assert.equal((await call('GET', '/logout')).status, 405);
});

await check('html: /login etiketler ve test kimlikleri', async () => {
  const page = await call('GET', '/login');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assertContains(page.text, [
    '<html lang="tr">',
    '<h1>Giriş yap</h1>',
    '<label for="email">E-posta</label>',
    '<label for="password">Parola</label>',
    '<label for="remember">Beni hatırla</label>',
    'data-testid="login-form"',
    'data-testid="email-input"',
    'data-testid="password-input"',
    'data-testid="login-submit"',
    'data-testid="form-error"',
    'role="alert"',
    'aria-live="assertive"',
    'data-testid="nav-toggle"',
    'data-testid="nav-login"',
    'data-next="/listings"',
  ]);
  const next = await call('GET', '/login?next=%2Ffavorites');
  assertContains(next.text, ['data-next="/favorites"']);
  const evil = await call('GET', '/login?next=%2F%2Fevil.example');
  assertContains(evil.text, ['data-next="/listings"']);
  const registered = await call('GET', '/login?registered=1');
  assertContains(registered.text, ['data-testid="registered-notice"']);
});

await check('html: /register etiketler ve test kimlikleri', async () => {
  const page = await call('GET', '/register');
  assert.equal(page.status, 200);
  assertContains(page.text, [
    '<h1>Kayıt ol</h1>',
    '<label for="name">Ad</label>',
    '<label for="email">E-posta</label>',
    '<label for="password">Parola</label>',
    '<label for="age">Yaş</label>',
    '<label for="phone">Cep telefonu <span class="optional">(isteğe bağlı)</span></label>',
    '<label for="acceptTerms">Kullanım şartlarını kabul ediyorum</label>',
    'data-testid="register-form"',
    'data-testid="name-error"',
    'data-testid="age-error"',
    'data-testid="acceptTerms-error"',
    'data-testid="register-submit"',
  ]);
});

await check('html: /listings arama formu ve sonuç alanları', async () => {
  const page = await call('GET', '/listings');
  assert.equal(page.status, 200);
  assertContains(page.text, [
    '<h1>İlanlar</h1>',
    'role="search"',
    '<label for="q">Arama</label>',
    '<label for="min">En düşük fiyat (TL)</label>',
    '<label for="max">En yüksek fiyat (TL)</label>',
    '<label for="category">Kategori</label>',
    '<option value="vasita">Vasıta</option>',
    'data-testid="search-submit"',
    'data-testid="loading"',
    'Yükleniyor…',
    'data-testid="results"',
    'data-testid="empty-state"',
    'data-testid="pagination"',
    'data-authenticated="false"',
  ]);
});

await check('html: oturumla /favorites ve /profile; gezinme oturum durumunu gösterir', async () => {
  app.reset();
  const cookie = `pazar_session=${await loginToken()}`;
  const favorites = await call('GET', '/favorites', { cookie });
  assert.equal(favorites.status, 200);
  assertContains(favorites.text, [
    '<h1>Favorilerim</h1>',
    'data-testid="favorites-list"',
    'data-testid="empty-state"',
    'data-testid="nav-user">Ayşe Yılmaz<',
    'data-testid="logout-button"',
    'data-authenticated="true"',
  ]);
  const profile = await call('GET', '/profile', { cookie });
  assertContains(profile.text, [
    '<h1>Profil</h1>',
    '<label for="displayName">Görünen ad</label>',
    'value="Ayşe Yılmaz"',
    'value="0532 123 45 67"',
    'data-testid="bio-input">Merhaba, ben Ayşe.</textarea>',
    'data-testid="bio-counter">18 / 200<',
    'data-testid="profile-submit"',
    'data-testid="toast"',
  ]);
  const login = await call('GET', '/login', { cookie });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/listings');
  const out = await call('POST', '/logout', { cookie });
  assert.equal(out.status, 303);
  assert.equal(out.headers.get('location'), '/login');
  assert.equal((await call('GET', '/profile', { cookie })).status, 303);
});

await check('html: sunulan içerik kusurları ele vermez; kullanıcı girdisi kaçışlanır', async () => {
  app.reset();
  const token = await loginToken();
  const name = '<script>alert(1)</script>';
  await call('PUT', '/api/profile', { token, body: { displayName: name, bio: '</textarea><b>' } });
  const profile = await call('GET', '/profile', { cookie: `pazar_session=${token}` });
  assert.ok(!profile.text.includes(name));
  assert.ok(profile.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(profile.text.includes('&lt;/textarea&gt;&lt;b&gt;'));
  app.reset();
  const served = [
    profile.text,
    (await call('GET', '/login')).text,
    (await call('GET', '/register')).text,
    (await call('GET', '/listings')).text,
    (await call('GET', '/assets/app.js')).text,
    (await call('GET', '/assets/app.css')).text,
    (await call('GET', '/api/openapi.json')).text,
  ].join('\n');
  assert.doesNotMatch(served, /defect|kusur|bug|kasıtlı|deliberate|off-by-one|<!--|\/\/ |\/\*/i);
  const script = await call('GET', '/assets/app.js');
  assert.match(script.headers.get('content-type') ?? '', /text\/javascript/);
});

// ---------------------------------------------------------------- arayüz (Chromium)

const browser = await chromium.launch();

async function withPage(
  run: (page: Page) => Promise<void>,
  viewport = { width: 1280, height: 800 },
): Promise<void> {
  app.reset();
  const context = await browser.newContext({ viewport, locale: 'tr-TR', baseURL: base });
  context.setDefaultTimeout(5000);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !/status of [45]\d\d/.test(message.text())) {
      errors.push(message.text());
    }
  });
  try {
    await run(page);
    assert.deepEqual(errors, [], 'tarayıcı konsolunda hata var');
  } finally {
    await context.close();
  }
}

async function uiLogin(page: Page, credentials = AYSE, path = '/login'): Promise<void> {
  await page.goto(path);
  await page.getByLabel('E-posta').fill(credentials.email);
  await page.getByLabel('Parola').fill(credentials.password);
  await page.getByRole('button', { name: 'Giriş yap' }).click();
}

const items = (page: Page) => page.getByTestId('listing-item');

await check('arayüz: giriş hataları (boş, biçim, yanlış parola, kilitli hesap)', async () => {
  await withPage(async (page) => {
    await page.goto('/login');
    await page.getByRole('button', { name: 'Giriş yap' }).click();
    assert.equal(await page.getByTestId('email-error').textContent(), 'E-posta zorunludur');
    assert.equal(await page.getByTestId('password-error').textContent(), 'Parola zorunludur');
    assert.equal(await page.getByLabel('E-posta').getAttribute('aria-invalid'), 'true');

    await page.getByLabel('E-posta').fill('ayse@');
    await page.getByLabel('Parola').fill('x');
    await page.getByRole('button', { name: 'Giriş yap' }).click();
    assert.equal(
      await page.getByTestId('email-error').textContent(),
      'Geçerli bir e-posta adresi girin',
    );
    assert.equal(await page.getByTestId('password-error').textContent(), '');

    await uiLogin(page, { ...AYSE, password: 'Yanlis123' });
    const alert = page.getByRole('alert');
    await alert.waitFor();
    assert.equal(await alert.textContent(), 'E-posta ya da parola hatalı');
    assert.equal(new URL(page.url()).pathname, '/login');

    await uiLogin(page, LOCKED);
    await page.getByRole('alert').waitFor();
    assert.equal(await page.getByRole('alert').textContent(), 'Hesap kilitli');
  });
});

await check('arayüz: beşinci hatalı denemeden sonra geçici kilit iletisi', async () => {
  await withPage(async (page) => {
    await page.goto('/login');
    await page.getByLabel('E-posta').fill(AYSE.email);
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await page.getByLabel('Parola').fill('Yanlis123');
      const response = page.waitForResponse('**/api/login');
      await page.getByRole('button', { name: 'Giriş yap' }).click();
      await response;
    }
    await page.getByText(/geçici olarak kilitlendi/).waitFor();
  });
});

await check('arayüz: başarılı giriş → /listings, çıkış → /login', async () => {
  await withPage(async (page) => {
    await uiLogin(page);
    await page.waitForURL('**/listings');
    assert.equal(await page.getByTestId('nav-user').textContent(), 'Ayşe Yılmaz');
    await page.getByRole('link', { name: 'Favoriler' }).waitFor();
    const cookies = await page.context().cookies();
    const session = cookies.find((cookie) => cookie.name === 'pazar_session');
    assert.ok(session);
    assert.equal(session.httpOnly, true);
    assert.equal(session.sameSite, 'Lax');
    await page.reload();
    assert.equal(await page.getByTestId('nav-user').textContent(), 'Ayşe Yılmaz');
    await page.getByRole('button', { name: 'Çıkış yap' }).click();
    await page.waitForURL('**/login');
    await page.goto('/profile');
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).search,
      '/login?next=%2Fprofile',
    );
    await uiLogin(page, AYSE, '/login?next=%2Fprofile');
    await page.waitForURL('**/profile');
  });
});

await check('arayüz: ilanlar yükleniyor durumu, sayfalama, arama, boş durum', async () => {
  await withPage(async (page) => {
    await page.goto('/listings');
    await page.getByText('Yükleniyor…').waitFor({ state: 'visible' });
    await items(page).first().waitFor();
    assert.equal(await page.getByTestId('loading').isVisible(), false);
    assert.equal(await items(page).count(), 10);
    assert.equal(await page.getByTestId('results-summary').textContent(), '35 ilan bulundu');
    assert.equal(await page.getByTestId('page-indicator').textContent(), 'Sayfa 1 / 4');
    assert.equal(await page.getByRole('button', { name: 'Önceki sayfa' }).isDisabled(), true);
    assert.match((await page.getByTestId('listing-price').first().textContent()) ?? '', /28\.500/);

    await page.getByRole('button', { name: 'Sonraki sayfa' }).click();
    await page.getByText('Sayfa 2 / 4').waitFor();
    assert.equal(await items(page).first().getAttribute('data-listing-id'), '11');
    assert.equal(new URL(page.url()).search, '?page=2');
    await page.goto('/listings?page=4');
    await page.getByText('Sayfa 4 / 4').waitFor();
    assert.equal(await items(page).count(), 5);
    assert.equal(await page.getByRole('button', { name: 'Sonraki sayfa' }).isDisabled(), true);
    await page.goBack();
    await page.getByText('Sayfa 2 / 4').waitFor();

    await page.getByLabel('Arama', { exact: true }).fill('gitar');
    await page.getByRole('button', { name: 'Ara', exact: true }).click();
    await page.getByText('1 ilan bulundu').waitFor();
    assert.equal(await items(page).count(), 1);
    assert.equal(await page.getByRole('heading', { name: 'Akustik gitar' }).count(), 1);
    await page.reload();
    await page.getByText('1 ilan bulundu').waitFor();
    assert.equal(await page.getByLabel('Arama', { exact: true }).inputValue(), 'gitar');

    await page.getByLabel('Arama', { exact: true }).fill('');
    await page.getByLabel('Kategori').selectOption('vasita');
    await page.getByLabel('En düşük fiyat (TL)').fill('400000');
    await page.getByLabel('En yüksek fiyat (TL)').fill('700000');
    await page.getByRole('button', { name: 'Ara', exact: true }).click();
    await page.getByText('3 ilan bulundu').waitFor();
    assert.equal(await page.getByTestId('pagination').isVisible(), true);
    assert.equal(await page.getByTestId('page-indicator').textContent(), 'Sayfa 1 / 1');

    await page.getByRole('button', { name: 'Temizle' }).click();
    await page.getByText('35 ilan bulundu').waitFor();
    await page.getByLabel('Arama', { exact: true }).fill('yokboyleilan');
    await page.getByRole('button', { name: 'Ara', exact: true }).click();
    await page.getByText('Aramanıza uygun ilan bulunamadı.').waitFor();
    assert.equal(await items(page).count(), 0);
    assert.equal(await page.getByTestId('pagination').isVisible(), false);
  });
});

await check('arayüz: oturumsuz favori tıklaması girişe yönlendirir, sonra geri döner', async () => {
  await withPage(async (page) => {
    await page.goto('/listings?page=2');
    await page.getByRole('button', { name: 'Favori: Çalışma masası' }).click();
    await page.waitForURL('**/login?next=*');
    assert.equal(new URL(page.url()).searchParams.get('next'), '/listings?page=2');
    await page.getByLabel('E-posta').fill(AYSE.email);
    await page.getByLabel('Parola').fill(AYSE.password);
    await page.getByRole('button', { name: 'Giriş yap' }).click();
    await page.waitForURL('**/listings?page=2');
    await page.getByText('Sayfa 2 / 4').waitFor();
  });
});

await check(
  'arayüz: kayıt doğrulaması; 17 yaş engellenir, geçerli kayıt girişe götürür',
  async () => {
    await withPage(async (page) => {
      await page.goto('/register');
      await page.getByRole('button', { name: 'Kayıt ol' }).click();
      assert.equal(await page.getByTestId('name-error').textContent(), 'Ad zorunludur');
      assert.equal(await page.getByTestId('email-error').textContent(), 'E-posta zorunludur');
      assert.equal(await page.getByTestId('password-error').textContent(), 'Parola zorunludur');
      assert.equal(await page.getByTestId('age-error').textContent(), 'Yaş zorunludur');
      assert.equal(
        await page.getByTestId('acceptTerms-error').textContent(),
        'Kullanım şartlarını kabul etmelisiniz',
      );

      await page.getByLabel('Ad', { exact: true }).fill('a'.repeat(49));
      await page.getByLabel('E-posta').fill('yeni@example.test');
      await page.getByLabel('Parola').fill('Gizli123');
      await page.getByLabel('Yaş').fill('17');
      await page.getByLabel('Cep telefonu').fill('123');
      await page.getByLabel('Kullanım şartlarını kabul ediyorum').check();
      await page.getByRole('button', { name: 'Kayıt ol' }).click();
      assert.equal(
        await page.getByTestId('age-error').textContent(),
        'Yaş 18–120 arasında bir tam sayı olmalıdır',
      );
      assert.match((await page.getByTestId('phone-error').textContent()) ?? '', /cep telefonu/);
      assert.equal(await page.getByTestId('name-error').textContent(), '');

      await page.getByLabel('Yaş').fill('18');
      await page.getByLabel('Cep telefonu').fill('0532 123 45 67');
      await page.getByRole('button', { name: 'Kayıt ol' }).click();
      await page.waitForURL('**/login?registered=1');
      await page.getByText('Kayıt tamamlandı. Şimdi giriş yapabilirsiniz.').waitFor();
      await uiLogin(page, { email: 'yeni@example.test', password: 'Gizli123' }, '/login');
      await page.waitForURL('**/listings');

      await page.getByRole('button', { name: 'Çıkış yap' }).click();
      await page.goto('/register');
      await page.getByLabel('Ad', { exact: true }).fill('Yeni Kişi');
      await page.getByLabel('E-posta').fill('yeni@example.test');
      await page.getByLabel('Parola').fill('Gizli123');
      await page.getByLabel('Yaş').fill('40');
      await page.getByLabel('Kullanım şartlarını kabul ediyorum').check();
      await page.getByRole('button', { name: 'Kayıt ol' }).click();
      await page.getByText('Bu e-posta ile kayıtlı bir hesap var').waitFor();
    });
  },
);

await check('KUSUR 2 (arayüz): 50 karakterlik ad arayüzde reddedilir', async () => {
  await withPage(async (page) => {
    await page.goto('/register');
    await page.getByLabel('Ad', { exact: true }).fill('a'.repeat(50));
    await page.getByLabel('E-posta').fill('elli@example.test');
    await page.getByLabel('Parola').fill('Gizli123');
    await page.getByLabel('Yaş').fill('30');
    await page.getByLabel('Kullanım şartlarını kabul ediyorum').check();
    await page.getByRole('button', { name: 'Kayıt ol' }).click();
    assert.equal(await page.getByTestId('name-error').textContent(), 'Ad 2–50 karakter olmalıdır');
    assert.equal(new URL(page.url()).pathname, '/register');
    const login = await call('POST', '/api/login', {
      body: { email: 'elli@example.test', password: 'Gizli123' },
    });
    assert.equal(login.status, 401, 'hesap oluşmamış olmalı');
  });
});

await check('KUSUR 3 (arayüz): kaldırılan 7 numaralı favori yenilemede geri gelir', async () => {
  await withPage(async (page) => {
    await uiLogin(page);
    await page.waitForURL('**/listings');
    const seven = page.getByRole('button', { name: 'Favori: Ahşap yemek masası' });
    const two = page.getByRole('button', { name: 'Favori: Üç kişilik kanepe' });
    assert.equal(await seven.getAttribute('aria-pressed'), 'false');
    await seven.click();
    await page.locator('[data-listing-id="7"] button[aria-pressed="true"]').waitFor();
    await two.click();
    await page.locator('[data-listing-id="2"] button[aria-pressed="true"]').waitFor();
    await page.reload();
    await page.locator('[data-listing-id="7"] button[aria-pressed="true"]').waitFor();
    await page.locator('[data-listing-id="2"] button[aria-pressed="true"]').waitFor();
    assert.equal(await page.locator('button[aria-pressed="true"]').count(), 2);

    await page.getByRole('link', { name: 'Favoriler' }).click();
    await items(page).first().waitFor();
    assert.equal(await items(page).count(), 2);
    assert.equal(await page.getByTestId('results-summary').textContent(), '2 / 5 favori');
    await page.getByRole('button', { name: 'Favorilerden kaldır: Üç kişilik kanepe' }).click();
    await page.getByText('1 / 5 favori').waitFor();
    await page.getByRole('button', { name: 'Favorilerden kaldır: Ahşap yemek masası' }).click();
    await page.getByText('Henüz favori ilanınız yok.').waitFor();
    assert.equal(await items(page).count(), 0);

    await page.reload();
    await items(page).first().waitFor();
    assert.equal(await items(page).count(), 1);
    assert.equal(await items(page).first().getAttribute('data-listing-id'), '7');
  });
});

await check('arayüz: altıncı favori hata gösterir', async () => {
  await withPage(async (page) => {
    await uiLogin(page);
    await page.waitForURL('**/listings');
    await items(page).first().waitFor();
    for (const id of [1, 2, 3, 4, 5]) {
      await page.locator(`[data-listing-id="${id}"] button`).click();
      await page.locator(`[data-listing-id="${id}"] button[aria-pressed="true"]`).waitFor();
    }
    await page.locator('[data-listing-id="6"] button').click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.getByRole('alert').textContent(), 'En fazla 5 favori ekleyebilirsiniz');
    assert.equal(
      await page.locator('[data-listing-id="6"] button').getAttribute('aria-pressed'),
      'false',
    );
    await page.locator('[data-listing-id="1"] button').click();
    await page.locator('[data-listing-id="1"] button[aria-pressed="false"]').waitFor();
    await page.locator('[data-listing-id="6"] button').click();
    await page.locator('[data-listing-id="6"] button[aria-pressed="true"]').waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);
  });
});

await check('arayüz: profil adı ve telefonu kalıcıdır; sayaç ve doğrulama çalışır', async () => {
  await withPage(async (page) => {
    await uiLogin(page);
    await page.waitForURL('**/listings');
    await page.getByRole('link', { name: 'Profil' }).click();
    assert.equal(await page.getByTestId('bio-counter').textContent(), '18 / 200');
    await page.getByLabel('Görünen ad').fill('A');
    await page.getByRole('button', { name: 'Kaydet' }).click();
    assert.equal(
      await page.getByTestId('displayName-error').textContent(),
      'Görünen ad 2–50 karakter olmalıdır',
    );
    assert.equal(await page.getByTestId('toast').isVisible(), false);

    await page.getByLabel('Görünen ad').fill('b'.repeat(50));
    await page.getByLabel('Cep telefonu').fill('0555 111 22 33');
    await page.getByLabel('Hakkımda').fill('Kısa bir tanıtım');
    assert.equal(await page.getByTestId('bio-counter').textContent(), '16 / 200');
    await page.getByRole('button', { name: 'Kaydet' }).click();
    await page.getByText('Profil kaydedildi').waitFor();
    assert.equal(await page.getByTestId('nav-user').textContent(), 'b'.repeat(50));
    await page.reload();
    assert.equal(await page.getByLabel('Görünen ad').inputValue(), 'b'.repeat(50));
    assert.equal(await page.getByLabel('Cep telefonu').inputValue(), '0555 111 22 33');
    assert.equal(await page.getByLabel('Hakkımda').inputValue(), 'Kısa bir tanıtım');
    assert.equal(await page.getByTestId('nav-user').textContent(), 'b'.repeat(50));
  });
});

await check('KUSUR 4 (arayüz): 150 karakterlik bio yenilemede 100 karaktere iner', async () => {
  await withPage(async (page) => {
    await uiLogin(page);
    await page.waitForURL('**/listings');
    await page.goto('/profile');
    await page.getByLabel('Hakkımda').fill('k'.repeat(150));
    assert.equal(await page.getByTestId('bio-counter').textContent(), '150 / 200');
    await page.getByRole('button', { name: 'Kaydet' }).click();
    const toast = page.getByRole('status').filter({ hasText: 'Profil kaydedildi' });
    await toast.waitFor();
    assert.equal((await page.getByLabel('Hakkımda').inputValue()).length, 150);
    await page.reload();
    assert.equal(await page.getByLabel('Hakkımda').inputValue(), 'k'.repeat(100));
    assert.equal(await page.getByTestId('bio-counter').textContent(), '100 / 200');
  });
});

await check('arayüz: dar ekranda gezinme "Menü" düğmesinin arkasına katlanır', async () => {
  await withPage(
    async (page) => {
      await page.goto('/listings');
      const toggle = page.getByRole('button', { name: 'Menü' });
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await page.getByRole('link', { name: 'Giriş yap' }).isVisible(), false);
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await page.getByRole('link', { name: 'Giriş yap' }).waitFor({ state: 'visible' });
      await toggle.click();
      assert.equal(await page.getByRole('link', { name: 'Giriş yap' }).isVisible(), false);
      const overflow = await page.evaluate(
        'document.documentElement.scrollWidth > document.documentElement.clientWidth',
      );
      assert.equal(overflow, false, 'yatay taşma var');
    },
    { width: 480, height: 800 },
  );
  await withPage(
    async (page) => {
      await page.goto('/listings');
      assert.equal(await page.getByTestId('nav-toggle').isVisible(), false);
      assert.equal(await page.getByRole('link', { name: 'Giriş yap' }).isVisible(), true);
    },
    { width: 481, height: 800 },
  );
});

await check('arayüz: API zaman aşımında ve 500 hatasında ileti gösterilir', async () => {
  await withPage(async (page) => {
    await control('fault', { kind: 'api_500', path: '/api/listings' });
    await page.goto('/listings');
    await page.getByRole('alert').waitFor();
    assert.equal(await page.getByRole('alert').textContent(), 'Sunucu hatası');
    assert.equal(await page.getByTestId('loading').isVisible(), false);
    await control('clear');
    await control('fault', { kind: 'api_timeout', path: '/api/login' });
    await uiLogin(page);
    await page.getByText('İstek zaman aşımına uğradı. Lütfen tekrar deneyin.').waitFor({
      timeout: 12_000,
    });
    await control('clear');
    await page.getByRole('button', { name: 'Giriş yap' }).click();
    await page.waitForURL('**/listings');
  });
});

await browser.close();
await app.close();

await check('kapanış: close() sonrası uygulamaya erişilemez', async () => {
  await assert.rejects(fetch(`${base}/api/health`));
});

console.log(`\n${passed} geçti, ${failures.length} kaldı (toplam ${passed + failures.length})`);
if (failures.length > 0) {
  for (const name of failures) console.log(`  KALDI: ${name}`);
  process.exit(1);
}
