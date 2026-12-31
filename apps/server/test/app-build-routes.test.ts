import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  AppBuildAccessResponse,
  AppBuildsOverview,
  AppResolveResponse,
  BitriseTokenStatus,
} from '@studio/contracts';
import type { BitriseRefs, BitriseRefsOptions } from '../src/app-builds/types.ts';
import type { Config } from '../src/config.ts';
import { JiraError } from '../src/jira/errors.ts';
import { createLogger } from '../src/logger.ts';
import { REPO_ROOT } from '../src/paths.ts';
import {
  MOCK_BITRISE_TOKEN,
  MOCK_COMMIT_MESSAGE,
  MOCK_INSTALL_PAGE,
  MOCK_PERSON,
  MOCK_SIGNATURE,
  mockArtifactSlug,
  mockBuildSlug,
  startBitriseMock,
} from '../../../tests/fixtures/bitrise-mock/server.ts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { EXAMPLES, KLM_7008, XYZ_6940, outcomeOf, template } from './app-build-examples.ts';
import { ANDROID_APP, IOS_APP } from './app-build-helpers.ts';
import { listen, onCleanup, startApp, tempDir, waitFor } from './helpers.ts';

/*
 * `/api/app-builds`: the real server against the mock Bitrise. Jira is a stand-in source and the
 * secret store is in memory: nothing here reaches the keychain or the network.
 */

const DEFINITIONS = `${REPO_ROOT}/config/mobile-builds/example.json`;
const BASE = '/api/app-builds';
const ACCOUNT = 'bitrise-api-token';

type Refs = (issueKey: string, options: BitriseRefsOptions) => Promise<BitriseRefs>;

async function rig(
  options: {
    file?: string | null;
    stored?: boolean;
    /** The server's own Jira service instead of the stand-in. */
    ownJira?: boolean;
    settings?: Partial<Config>;
  } = {},
) {
  const mock = await startBitriseMock();
  onCleanup(() => mock.close());
  const lines: string[] = [];
  const dataDir = tempDir();
  // As in production: standard output and `<dataDir>/logs/server.log`, at the most talkative level.
  const logger = await createLogger({
    level: 'debug',
    dataDir,
    stream: new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  });
  const secrets = new MemoryJiraSecrets();
  if (options.stored ?? true) secrets.values.set(ACCOUNT, MOCK_BITRISE_TOKEN);
  const jira: { refs: Refs } = { refs: async () => ({ refs: [], incomplete: false }) };
  const { app } = await startApp({
    dataDir,
    logger,
    environmentSecrets: secrets,
    jira: { secrets: new MemoryJiraSecrets() },
    ...(options.ownJira
      ? {}
      : { bitriseRefs: { bitriseRefs: (issueKey, given = {}) => jira.refs(issueKey, given) } }),
    config: {
      logLevel: 'debug',
      appBuilds: {
        file: options.file === undefined ? DEFINITIONS : options.file,
        testMode: true,
        apiBase: mock.url,
        cacheMaxBytes: 1e9,
        cacheMaxAgeMs: 1e9,
      },
      ...options.settings,
    },
  });
  /** The log lines of the resolutions so far. */
  const resolutions = () =>
    lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(({ msg }) => msg === 'app build resolved')
      .map(({ issueKey, code, reason, requests }) => ({ issueKey, code, reason, requests }));
  /** Everything a client received, headers included. */
  const received: string[] = [];
  const call = async (
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    url: string,
    payload?: object | string,
    more: { headers?: Record<string, string>; remoteAddress?: string } = {},
  ) => {
    const response = await app.inject({
      method,
      url: `${BASE}${url}`,
      ...(payload === undefined ? {} : { payload }),
      ...more,
    });
    received.push(JSON.stringify(response.headers), response.body);
    return response;
  };
  return { app, call, mock, secrets, jira, lines, resolutions, received, dataDir };
}

describe('GET /api/app-builds', () => {
  it('tanım dosyası yok: özellik kapalı, uygulama yok', async () => {
    const { call } = await rig({ file: null, stored: false });
    const response = await call('GET', '');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      enabled: false,
      tokenStored: false,
      secureStoreAvailable: true,
      apps: [],
      items: [],
    });
  });

  it('tanımlı uygulamalar, belirtecin yalnız var olduğu ve boş kayıt listesi', async () => {
    const { call, mock } = await rig();
    const body: unknown = (await call('GET', '')).json();
    expect(AppBuildsOverview.parse(body)).toEqual(body);
    expect(body).toEqual({
      enabled: true,
      tokenStored: true,
      secureStoreAvailable: true,
      apps: [
        {
          slug: ANDROID_APP,
          title: 'shop-android',
          platform: 'android',
          packages: ['com.example.shop.test'],
        },
        {
          slug: IOS_APP,
          title: 'shop-ios-dev',
          platform: 'ios',
          packages: ['com.example.shop.ios'],
        },
      ],
      items: [],
    });
    expect(mock.requests).toEqual([]);
  });
});

describe('tanım dosyası sunucu açılırken okunur', () => {
  it('geçersiz ya da olmayan dosyayla sunucu açılmaz; kilit bırakılır, düzeltince açılır', async () => {
    const dataDir = tempDir();
    const file = path.join(tempDir(), 'tanim.json');
    const start = () =>
      startApp({
        dataDir,
        config: {
          appBuilds: {
            file,
            testMode: false,
            apiBase: 'https://api.bitrise.io',
            cacheMaxBytes: 1e9,
            cacheMaxAgeMs: 1e9,
          },
        },
      });
    await expect(start()).rejects.toThrow('mobil build tanım dosyası okunamadı');
    writeFileSync(file, JSON.stringify({ apps: [{ slug: ANDROID_APP }] }));
    await expect(start()).rejects.toThrow('mobil build tanımı geçersiz');
    writeFileSync(file, readFileSync(DEFINITIONS));
    const { app } = await start();
    expect((await app.inject({ url: BASE })).json()).toMatchObject({ enabled: true });
  });
});

describe('PUT ve DELETE /api/app-builds/token', () => {
  it('kaydeder, değiştirir, siler; yanıtta yalnız var olup olmadığı döner', async () => {
    const { call, secrets } = await rig({ stored: false });
    const status = async (...args: Parameters<typeof call>) => {
      const response = await call(...args);
      expect(response.statusCode).toBe(200);
      return BitriseTokenStatus.strict().parse(response.json()).tokenStored;
    };
    expect(await status('PUT', '/token', { token: `  ${MOCK_BITRISE_TOKEN}\n` })).toBe(true);
    expect([...secrets.values]).toEqual([[ACCOUNT, MOCK_BITRISE_TOKEN]]);
    expect((await call('GET', '')).json()).toMatchObject({ tokenStored: true });
    expect(await status('PUT', '/token', { token: 'uydurma-ikinci-belirtec' })).toBe(true);
    expect(secrets.values.get(ACCOUNT)).toBe('uydurma-ikinci-belirtec');
    expect(await status('DELETE', '/token')).toBe(false);
    expect(secrets.values.size).toBe(0);
    // Removing what is not there is not an error.
    expect(await status('DELETE', '/token')).toBe(false);
    expect((await call('GET', '')).json()).toMatchObject({ tokenStored: false });
  });

  it('özellik kapalıyken de çalışır: belirteç tanım dosyasından önce girilebilir, sonra silinebilir', async () => {
    const { call } = await rig({ file: null, stored: false });
    expect((await call('PUT', '/token', { token: MOCK_BITRISE_TOKEN })).json()).toEqual({
      tokenStored: true,
    });
    expect((await call('DELETE', '/token')).json()).toEqual({ tokenStored: false });
  });

  it('geçersiz istek 400; gönderilen değer yanıtta ve logda geçmez', async () => {
    const { call, secrets, lines, received } = await rig({ stored: false });
    const mark = 'uydurmaisaret';
    for (const payload of [
      {},
      { token: '' },
      { token: `${mark} bosluklu` },
      { token: `${mark}ğ` },
      { token: mark.repeat(200) },
      { token: 42, baska: mark },
    ])
      expect((await call('PUT', '/token', payload)).statusCode).toBe(400);
    const broken = await call('PUT', '/token', `{"token":"${mark}`, {
      headers: { 'content-type': 'application/json' },
    });
    expect(broken.statusCode).toBe(400);
    expect(secrets.values.size).toBe(0);
    expect(received.join('\n')).not.toContain(mark);
    expect(lines.join('')).not.toContain(mark);
  });

  it('güvenli depo yoksa 503 ve hiçbir yere yazılmaz', async () => {
    const { call, secrets } = await rig({ stored: false });
    secrets.available = false;
    const response = await call('PUT', '/token', { token: MOCK_BITRISE_TOKEN });
    expect(response.statusCode).toBe(503);
    expect(secrets.values.size).toBe(0);
    expect((await call('GET', '')).json()).toMatchObject({ secureStoreAvailable: false });
  });

  it('yazılamazsa ya da silinemezse 500; başarılı görünmez', async () => {
    const { call, secrets } = await rig();
    secrets.failWrites = true;
    const saved = await call('PUT', '/token', { token: 'uydurma-ikinci-belirtec' });
    expect(saved.statusCode).toBe(500);
    expect(saved.body).toContain('güvenli depoya yazılamadı');
    expect(secrets.values.get(ACCOUNT)).toBe(MOCK_BITRISE_TOKEN);
    // The keychain command can fail without an error; the entry is still there then.
    secrets.delete = async () => undefined;
    const removed = await call('DELETE', '/token');
    expect(removed.statusCode).toBe(500);
    expect(removed.body).toContain('silinemedi');
  });
});

describe('POST /api/app-builds/test', () => {
  const codes = async ({ call }: Awaited<ReturnType<typeof rig>>) => {
    const response = await call('POST', '/test');
    expect(response.statusCode).toBe(200);
    const body: unknown = response.json();
    expect(AppBuildAccessResponse.parse(body)).toEqual(body);
    return (body as AppBuildAccessResponse).items.map(({ slug, code }) => [slug, code]);
  };

  it('Android uygulamasının tek build’i okunur, iOS’a istek gitmez', async () => {
    const world = await rig();
    world.mock.setBuilds(ANDROID_APP, KLM_7008);
    expect(await codes(world)).toEqual([
      [ANDROID_APP, 'tamam'],
      [IOS_APP, 'denenmedi'],
    ]);
    expect(world.mock.requests.map(({ url }) => url)).toEqual([
      `/v0.1/apps/${ANDROID_APP}/builds?limit=1`,
    ]);
  });

  it('belirteç yok, yetki yok, build yok, Bitrise’a ulaşılamıyor', async () => {
    const world = await rig({ stored: false });
    const android = async () => (await codes(world))[0]?.[1];
    expect(await android()).toBe('yetki_yok');
    expect(world.mock.requests).toEqual([]);
    world.secrets.values.set(ACCOUNT, MOCK_BITRISE_TOKEN);
    // The token does not see the app.
    expect(await android()).toBe('yetki_yok');
    world.mock.setBuilds(ANDROID_APP, []);
    expect(await android()).toBe('build_yok');
    world.mock.fail({ status: 400 });
    expect(await android()).toBe('bitrise_ulasilamadi');
  });
});

describe('POST /api/app-builds/resolve', () => {
  it.each(EXAMPLES)('$name', async ({ builds, refs, request, expected }) => {
    const { call, mock, jira } = await rig();
    mock.setBuilds(ANDROID_APP, builds);
    jira.refs = async () => ({ refs, incomplete: false });
    const response = await call('POST', '/resolve', request);
    expect(response.statusCode).toBe(200);
    const body = AppResolveResponse.parse(response.json());
    expect(body).toEqual(response.json());
    expect(outcomeOf(body)).toEqual(expected);
  });

  it('Bitrise kimlikleri yanıta girmez; log kodu, nedeni ve istek sayısını taşır', async () => {
    const { call, mock, jira, resolutions } = await rig();
    mock.setBuilds(ANDROID_APP, XYZ_6940);
    jira.refs = async () => ({ refs: [template(1937, 'XYZ-6940')], incomplete: false });
    const response = await call('POST', '/resolve', { issueKey: 'XYZ-6940' });
    expect(response.body).not.toContain(mockBuildSlug(1937));
    expect(response.body).not.toContain(mockArtifactSlug(1937));
    mock.fail({ status: 403 });
    await call('POST', '/resolve', { issueKey: 'XYZ-6940' });
    expect(resolutions()).toEqual([
      {
        issueKey: 'XYZ-6940',
        code: 'secildi',
        reason: null,
        requests: mock.requests.length - 1,
      },
      { issueKey: 'XYZ-6940', code: 'yetki_yok', reason: 'yetki', requests: 1 },
    ]);
  });

  it('Studio’nun kendi Jira’sı: bağlantı yoksa ya da birden çoksa jira_okunamadi, neden logda', async () => {
    const { app, call, mock, resolutions } = await rig({ ownJira: true });
    const connect = (id: string) => {
      const at = '2026-12-29T00:00:00.000Z';
      app.studio.jira.store.insertConnection({
        id,
        baseUrl: `https://${id}.atlassian.net`,
        origin: `https://${id}.atlassian.net`,
        deployment: 'cloud',
        authMethod: 'api_token',
        cloudId: null,
        accountLabel: 'uydurma',
        credentialStored: false,
        writesEnabled: false,
        criteriaFields: [],
        contentPolicy: 'local_only',
        extraFields: [],
        state: 'not_checked',
        stateDetail: null,
        httpStatus: null,
        retryAfterSec: null,
        checkedAt: null,
        lastConnectedAt: null,
        remoteDisplayName: null,
        createdAt: at,
        updatedAt: at,
      });
    };
    const reasons = ['jira_not_configured', 'jira_not_configured', 'jira_site_ambiguous'];
    for (const [index, reason] of reasons.entries()) {
      const response = await call('POST', '/resolve', { issueKey: 'XYZ-1' });
      expect([response.statusCode, response.json<AppResolveResponse>().code]).toEqual([
        200,
        'jira_okunamadi',
      ]);
      expect(resolutions().at(-1)).toMatchObject({ reason, requests: 0 });
      // First none; then one without a stored token; then two.
      connect(`ornek${index}`);
    }
    expect(mock.requests).toEqual([]);
  });

  it('Jira okunamadı → sonuç kodu; beklenmeyen hata → ayrıntısız 500', async () => {
    const { call, jira } = await rig();
    jira.refs = () => Promise.reject(new JiraError('jira_not_configured', 'Bağlantı yok'));
    const unread = await call('POST', '/resolve', { issueKey: 'XYZ-1' });
    expect([unread.statusCode, unread.json<AppResolveResponse>().code]).toEqual([
      200,
      'jira_okunamadi',
    ]);
    jira.refs = () => Promise.reject(new TypeError('ic ayrinti'));
    const failed = await call('POST', '/resolve', { issueKey: 'XYZ-1' });
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain('ic ayrinti');
  });

  it('geçersiz istek 400; özellik kapalıysa 409 ve hangi ayarın eksik olduğu', async () => {
    const { call } = await rig();
    for (const payload of [{}, { issueKey: 'abc' }, { issueKey: 'XYZ-1', device: 'emulator-5554' }])
      expect((await call('POST', '/resolve', payload)).statusCode).toBe(400);
    const off = await rig({ file: null });
    for (const [url, payload] of [
      ['/resolve', { issueKey: 'XYZ-1' }],
      ['/test', undefined],
    ] as const) {
      const response = await off.call('POST', url, payload);
      expect(response.statusCode).toBe(409);
      expect(response.body).toContain('STUDIO_MOBILE_BUILDS_FILE');
    }
  });

  it('istemci giderse okuma da durur', async () => {
    const { app, jira } = await rig();
    let signal: AbortSignal | undefined;
    jira.refs = (_key, options) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('iptal')));
      });
    };
    const port = await listen(app);
    const client = new AbortController();
    const request = fetch(`http://127.0.0.1:${port}${BASE}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ issueKey: 'XYZ-1' }),
      signal: client.signal,
    }).catch(() => undefined);
    await waitFor(() => signal !== undefined);
    client.abort();
    await request;
    await waitFor(() => signal?.aborted === true);
  });
});

describe('kim çağırabilir', () => {
  const SHARED = 'uydurma-ortak-deger-0123456789';
  const SAVE = { token: MOCK_BITRISE_TOKEN };
  const CALLS = [
    ['GET', '', undefined],
    ['PUT', '/token', SAVE],
    ['DELETE', '/token', undefined],
    ['POST', '/test', undefined],
    ['POST', '/resolve', { issueKey: 'XYZ-1' }],
  ] as const;

  it('pod: şirket girişinden geçmeyen istek 401, geçen kişi belirteci değiştirebilir', async () => {
    const { call, secrets } = await rig({
      stored: false,
      settings: { deployment: 'pod', identityHeader: 'x-forwarded-email' },
    });
    const remoteAddress = '10.42.0.17';
    for (const [method, url, payload] of CALLS)
      expect((await call(method, url, payload, { remoteAddress })).statusCode).toBe(401);
    expect(secrets.values.size).toBe(0);
    const headers = { 'x-forwarded-email': 'ayse@example.test' };
    const saved = await call('PUT', '/token', SAVE, { remoteAddress, headers });
    expect(saved.json()).toEqual({ tokenStored: true });
  });

  it('kayıtlı sıradan kullanıcıya ve MCP hizmet kimliğine kapalı', async () => {
    // Both come from the MCP server beside Studio, so from the loopback.
    const { call, secrets } = await rig({
      stored: false,
      settings: {
        deployment: 'pod',
        identityHeader: 'x-forwarded-email',
        delegateSecret: SHARED,
      },
    });
    const callers: Record<string, string>[] = [
      {
        'x-studio-delegate-secret': SHARED,
        'x-studio-delegate-user': 'bora@example.test',
        'x-studio-delegate-role': 'user',
      },
      { 'x-studio-delegate-service': SHARED },
    ];
    for (const headers of callers)
      for (const [method, url, payload] of CALLS)
        expect((await call(method, url, payload, { headers })).statusCode).toBe(403);
    expect(secrets.values.size).toBe(0);
  });

  it('başka bir sitenin sayfasından gelen istek reddedilir', async () => {
    const { call, secrets } = await rig({ stored: false });
    const response = await call('PUT', '/token', SAVE, {
      headers: { origin: 'https://ornek.test' },
    });
    expect(response.statusCode).toBe(403);
    expect(secrets.values.size).toBe(0);
  });
});

describe('belirteç sızıntısı', () => {
  it('yanıtta, logda, veritabanında, olaylarda ve veri dizinindeki dosyalarda yok', async () => {
    const world = await rig({ stored: false });
    const { app, call, mock, jira, secrets, lines, received, dataDir } = world;
    const events: string[] = [];
    app.studio.bus.subscribe((event) => events.push(JSON.stringify(event)));
    mock.setBuilds(ANDROID_APP, KLM_7008);
    jira.refs = async () => ({ refs: [template(1409, 'KLM-7008')], incomplete: false });
    const everyCall = async () => {
      await call('GET', '');
      await call('POST', '/test');
      await call('POST', '/resolve', { issueKey: 'KLM-7008' });
    };
    await call('PUT', '/token', { token: MOCK_BITRISE_TOKEN });
    await everyCall();
    // Bitrise sends the header back in the body, in a header and in a redirect's address.
    for (const status of [200, 302, 400, 401, 403, 404, 500]) {
      mock.fail({
        status,
        times: 2,
        body: (authorization) => JSON.stringify({ message: authorization }),
        headers: {
          'x-yansima': MOCK_BITRISE_TOKEN,
          location: `${mock.url}/${MOCK_BITRISE_TOKEN}`,
          'retry-after': '60',
        },
      });
      await everyCall();
    }
    // A store whose own error carries the value.
    secrets.set = (_account, value) => Promise.reject(new Error(`yazılamadı: ${value}`));
    expect((await call('PUT', '/token', { token: MOCK_BITRISE_TOKEN })).statusCode).toBe(500);
    secrets.get = () => Promise.reject(new Error(`okunamadı: ${MOCK_BITRISE_TOKEN}`));
    await everyCall();
    secrets.delete = () => Promise.reject(new Error(`silinemedi: ${MOCK_BITRISE_TOKEN}`));
    expect((await call('DELETE', '/token')).statusCode).toBe(500);

    // The token really was stored and used, and only in the header of GET requests.
    expect(secrets.values.get(ACCOUNT)).toBe(MOCK_BITRISE_TOKEN);
    expect(mock.requests.length).toBeGreaterThan(10);
    expect(new Set(mock.requests.map(({ method, auth }) => `${method} ${auth}`))).toEqual(
      new Set(['GET valid']),
    );
    expect(mock.requests.some(({ url }) => url.includes(MOCK_BITRISE_TOKEN))).toBe(false);

    const { sqlite } = app.studio.database;
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const rows = tables.map(({ name }) =>
      JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()),
    );
    await app.close();
    const files = readdirSync(dataDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    const places = new Map<string, string>([
      ['yanıtlar', received.join('\n')],
      ['loglar', lines.join('')],
      ['tablolar', rows.join('\n')],
      ['olaylar', events.join('\n')],
      ...files.map((file): [string, string] => [
        path.relative(dataDir, file),
        readFileSync(file, 'utf8'),
      ]),
    ]);
    // The places looked at are the real ones.
    expect(places.get('yanıtlar')).toContain('secildi');
    expect(places.get('loglar')).toContain('app build resolved');
    expect(places.get(path.join('logs', 'server.log'))).toContain('app build resolved');
    expect(places.has('studio.db')).toBe(true);
    for (const secret of [
      MOCK_BITRISE_TOKEN,
      Buffer.from(MOCK_BITRISE_TOKEN).toString('base64url').slice(0, 30),
      MOCK_COMMIT_MESSAGE,
      MOCK_PERSON,
      MOCK_SIGNATURE,
      MOCK_INSTALL_PAGE,
    ])
      for (const [place, content] of places)
        expect(content.includes(secret), `${place}: sızıntı`).toBe(false);
  });
});
