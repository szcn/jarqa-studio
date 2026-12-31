import { describe, expect, it } from 'vitest';
import { BitriseClient, BitriseToken, accessTo } from '../src/app-builds/bitrise.ts';
import type { BitriseClientOptions } from '../src/app-builds/bitrise.ts';
import { BitriseError } from '../src/app-builds/types.ts';
import {
  MOCK_BITRISE_TOKEN,
  MOCK_COMMIT_MESSAGE,
  MOCK_PERSON,
  MOCK_SIGNATURE,
  mockArtifactSlug,
  mockBuildSlug,
  startBitriseMock,
} from '../../../tests/fixtures/bitrise-mock/server.ts';
import type { MockBuild } from '../../../tests/fixtures/bitrise-mock/server.ts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { ANDROID_APP, IOS_APP } from './app-build-helpers.ts';
import { onCleanup, waitFor } from './helpers.ts';

const BRANCH = 'feature/XYZ-1';
const app = { appSlug: ANDROID_APP };

async function rig(builds: MockBuild[] = [], options: Partial<BitriseClientOptions> = {}) {
  const mock = await startBitriseMock();
  onCleanup(() => mock.close());
  mock.setBuilds(ANDROID_APP, builds);
  const waits: number[] = [];
  const client = new BitriseClient({
    apiBase: mock.url,
    testMode: true,
    token: async () => MOCK_BITRISE_TOKEN,
    sleep: async (ms) => void waits.push(ms),
    ...options,
  });
  return { mock, client, waits };
}

/** What a failed call says; nothing but the code and the reason may be in it. */
async function failureOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (err) {
    expect(err).toBeInstanceOf(BitriseError);
    const { code, reason, message, cause } = err as BitriseError;
    expect(message).toBe(`Bitrise okunamadı: ${reason}`);
    expect(cause).toBeUndefined();
    return `${code}/${reason}`;
  }
  throw new Error('hata bekleniyordu');
}

describe('Bitrise istemcisi: okuma', () => {
  it('build: alanları sözleşme biçimine getirir; ileti ve kişi adı taşımaz', async () => {
    const { mock, client } = await rig([{ number: 10, branch: BRANCH, commit: 'ABCDEF012345' }]);
    const build = await client.build({ ...app, buildSlug: mockBuildSlug(10) });
    expect(build).toEqual({
      appSlug: ANDROID_APP,
      buildSlug: mockBuildSlug(10),
      buildNumber: 10,
      status: 'success',
      branch: BRANCH,
      commit: 'abcdef012345',
      workflow: 'deploy-to-bitrise',
    });
    expect(JSON.stringify(build)).not.toContain(MOCK_COMMIT_MESSAGE);
    expect(JSON.stringify(build)).not.toContain(MOCK_PERSON);
    expect(mock.requests).toEqual([
      {
        method: 'GET',
        url: `/v0.1/apps/${ANDROID_APP}/builds/${mockBuildSlug(10)}`,
        auth: 'valid',
      },
    ]);
  });

  it('build: yoksa null', async () => {
    const { client } = await rig();
    expect(await client.build({ ...app, buildSlug: mockBuildSlug(10) })).toBeNull();
  });

  it('durum: yalnız 1 başarılı, 0 sürüyor, gerisi hatalı', async () => {
    const { client } = await rig(
      [0, 1, 2, 3, 4].map((status) => ({ number: 10 + status, branch: BRANCH, status })),
    );
    const builds = await client.builds({ ...app, branch: BRANCH, limit: 50 });
    expect(builds.map(({ buildNumber, status }) => [buildNumber, status])).toEqual([
      [14, 'failed'],
      [13, 'failed'],
      [12, 'failed'],
      [11, 'success'],
      [10, 'running'],
    ]);
  });

  it('biçime uymayan commit, dal ve iş akışı null olur ya da kesilir', async () => {
    const { client } = await rig([
      { number: 13, commit: 'geçersiz-commit', branch: null, workflow: null },
      { number: 12, commit: null, branch: `feature/${'x'.repeat(400)}` },
      { number: 11, commit: '', branch: '' },
    ]);
    const [first, second, third] = await client.builds({ ...app, limit: 50 });
    expect(first).toMatchObject({ commit: null, branch: null, workflow: null });
    expect(second!.commit).toBeNull();
    expect(second!.branch).toHaveLength(300);
    expect(third).toMatchObject({ commit: null, branch: null });
  });

  it('dal ve numara süzgecine güvenmez: API yok sayarsa başka build dönmez', async () => {
    const { mock, client } = await rig([
      { number: 10, branch: BRANCH },
      { number: 11, branch: 'develop' },
    ]);
    mock.ignoreFilters('branch', 'build_number');
    expect(
      (await client.builds({ ...app, branch: BRANCH, limit: 50 })).map((b) => b.buildNumber),
    ).toEqual([10]);
    expect(await client.builds({ ...app, buildNumber: 9, limit: 50 })).toEqual([]);
  });

  it('dal adı sorguda kaçışlanır; sınır 50’yi aşmaz', async () => {
    const { mock, client } = await rig();
    await client.builds({ ...app, branch: 'feature/A&limit=1#x', limit: 500 });
    const url = new URL(mock.requests[0]!.url, mock.url);
    expect(url.searchParams.get('branch')).toBe('feature/A&limit=1#x');
    expect(url.searchParams.getAll('limit')).toEqual(['50']);
  });

  it('artifact: paket, sürüm, boyut; biçime uymayan null olur', async () => {
    const { client } = await rig([
      {
        number: 10,
        artifacts: [
          { slug: 'file-good-1', versionCode: 579, size: 105 },
          { slug: 'file-bad-01', packageName: 'com.x; rm -rf /', versionName: 'v'.repeat(101) },
          { slug: 'file-none-1', packageName: null, size: 0 },
          { slug: 'file-ipa-01', type: 'ios-ipa' },
          { slug: 'file-map-01', type: 'file' },
        ],
      },
    ]);
    const artifacts = await client.artifacts({ ...app, buildSlug: mockBuildSlug(10) });
    expect(artifacts[0]).toEqual({
      artifactSlug: 'file-good-1',
      kind: 'apk',
      packageName: 'com.example.shop.test',
      versionName: '6.1.8',
      versionCode: '579',
      sizeBytes: 105,
    });
    expect(artifacts[1]).toMatchObject({ kind: 'apk', packageName: null, versionName: null });
    expect(artifacts[2]).toMatchObject({ packageName: null, versionName: null, sizeBytes: null });
    expect(artifacts.map(({ kind }) => kind)).toEqual(['apk', 'apk', 'apk', 'ipa', 'other']);
    expect(JSON.stringify(artifacts)).not.toContain(MOCK_PERSON);
  });

  it('artifact: sonraki sayfalar da okunur; build yoksa boş', async () => {
    const files = Array.from({ length: 60 }, (_, i) => ({ slug: `file-page-${i}`, type: 'file' }));
    const { mock, client } = await rig([{ number: 10, artifacts: files }]);
    const artifacts = await client.artifacts({ ...app, buildSlug: mockBuildSlug(10) });
    expect(artifacts).toHaveLength(60);
    expect(mock.requests).toHaveLength(2);
    expect(await client.artifacts({ ...app, buildSlug: mockBuildSlug(99) })).toEqual([]);
  });

  it('indirme adresi: her çağrıda yeniden istenir; dosya yoksa artifact_yok', async () => {
    const { mock, client } = await rig([{ number: 10 }]);
    const query = { ...app, buildSlug: mockBuildSlug(10), artifactSlug: mockArtifactSlug(10) };
    const address = await client.downloadAddress(query);
    expect(address.sizeBytes).toBe(1000);
    expect(address.url).toContain(MOCK_SIGNATURE);
    await client.downloadAddress(query);
    expect(mock.requests).toHaveLength(2);
    expect(
      await failureOf(client.downloadAddress({ ...query, artifactSlug: mockArtifactSlug(11) })),
    ).toBe('artifact_yok/dosya_yok');
  });
});

describe('Bitrise istemcisi: güvenlik sınırları', () => {
  it('yalnız ayardaki adres: test sunucusu ancak test kipinde ve 127.0.0.1’de', () => {
    const make = (apiBase: string, testMode: boolean) => () =>
      new BitriseClient({ apiBase, testMode, token: async () => null });
    expect(make('https://api.bitrise.io', false)).not.toThrow();
    expect(make('http://127.0.0.1:4000', true)).not.toThrow();
    for (const [apiBase, testMode] of [
      ['http://127.0.0.1:4000', false],
      ['http://localhost:4000', true],
      ['http://127.0.0.1.ornek.com:4000', true],
      ['http://api.bitrise.io', true],
      ['https://api.bitrise.io.ornek.com', true],
      ['https://api.bitrise.io@ornek.com', true],
    ] as const)
      expect(make(apiBase, testMode), apiBase).toThrow('Bitrise adresi');
  });

  it('kimlik deseni tutmayan değer adrese girmez, istek gitmez', async () => {
    const { mock, client } = await rig([{ number: 10 }]);
    for (const buildSlug of ['..', 'a/../../me', '', 'BUILD-0001'])
      expect(await failureOf(client.build({ ...app, buildSlug })), buildSlug).toBe(
        'bitrise_ulasilamadi/gecersiz_yanit',
      );
    expect(mock.requests).toEqual([]);
  });

  it('yönlendirme izlenmez: öbür sunucuya hiçbir istek (ve belirteç) gitmez', async () => {
    const other = await startBitriseMock();
    onCleanup(() => other.close());
    const { mock, client } = await rig([{ number: 10 }]);
    for (const status of [301, 302, 307, 308]) {
      mock.fail({ status, headers: { location: `${other.url}/v0.1/apps/${ANDROID_APP}/builds` } });
      expect(await failureOf(client.builds({ ...app, limit: 1 }))).toBe(
        'bitrise_ulasilamadi/gecersiz_yanit',
      );
    }
    expect(mock.requests).toHaveLength(4);
    expect(other.requests).toEqual([]);
  });

  it('belirteç yoksa, okunamıyorsa ya da başlığa yazılamıyorsa istek gitmez', async () => {
    const readers: Array<() => Promise<string | null>> = [
      async () => null,
      async () => '',
      async () => 'satır\nsonu',
      () => Promise.reject(new Error('depo kilitli')),
    ];
    for (const token of readers) {
      const { mock, client } = await rig([{ number: 10 }], { token });
      expect(await failureOf(client.builds({ ...app, limit: 1 }))).toBe('yetki_yok/token_yok');
      expect(mock.requests).toEqual([]);
    }
  });
});

describe('Bitrise istemcisi: hatalar', () => {
  const list = (client: BitriseClient, signal?: AbortSignal) =>
    client.builds({ ...app, limit: 1 }, signal);

  it('401 ve 403 → yetki_yok; yinelenmez', async () => {
    for (const status of [401, 403]) {
      const { mock, client } = await rig([{ number: 10 }]);
      mock.fail({ status });
      expect(await failureOf(list(client))).toBe('yetki_yok/yetki');
      expect(mock.requests).toHaveLength(1);
    }
  });

  it('uygulama listesi 404 → yetki_yok: belirteç bu uygulamayı görmüyor', async () => {
    const { client } = await rig();
    expect(await failureOf(client.builds({ appSlug: 'baska-uygulama', limit: 1 }))).toBe(
      'yetki_yok/yetki',
    );
  });

  it('429 ve 5xx bir kez, Retry-After kadar beklenip yinelenir', async () => {
    for (const status of [429, 500, 502, 503]) {
      const { mock, client, waits } = await rig([{ number: 10 }]);
      mock.fail({ status, headers: { 'retry-after': '7' } });
      expect(await list(client)).toHaveLength(1);
      expect(waits).toEqual([7000]);
      expect(mock.requests).toHaveLength(2);
    }
  });

  it('Retry-After yoksa kısa bir süre beklenir', async () => {
    const { mock, client, waits } = await rig([{ number: 10 }]);
    mock.fail({ status: 503 });
    await list(client);
    expect(waits).toEqual([1000]);
  });

  it('ikinci kez de düşerse hata; üçüncü istek yok', async () => {
    for (const [status, reason] of [
      [429, 'hiz_siniri'],
      [503, 'sunucu'],
    ] as const) {
      const { mock, client } = await rig([{ number: 10 }]);
      mock.fail({ status, times: 5 });
      expect(await failureOf(list(client))).toBe(`bitrise_ulasilamadi/${reason}`);
      expect(mock.requests).toHaveLength(2);
    }
  });

  it('çok uzun Retry-After beklenmez', async () => {
    const { mock, client, waits } = await rig([{ number: 10 }]);
    mock.fail({ status: 429, headers: { 'retry-after': '3600' } });
    expect(await failureOf(list(client))).toBe('bitrise_ulasilamadi/hiz_siniri');
    expect(waits).toEqual([]);
    expect(mock.requests).toHaveLength(1);
  });

  it('beklenmeyen yanıt: JSON değil, alan eksik, çok büyük, başka durum kodu', async () => {
    const { mock, client } = await rig([{ number: 10 }], { maxBodyBytes: 2000 });
    mock.fail(
      { status: 200, body: '<html>giriş</html>' },
      { status: 200, body: '{"data":[{"slug":"build-0001"}]}' },
      { status: 200, body: '{}' },
      { status: 200, body: JSON.stringify({ data: [], dolgu: 'x'.repeat(3000) }) },
      { status: 400 },
    );
    for (let i = 0; i < 5; i += 1)
      expect(await failureOf(list(client))).toBe('bitrise_ulasilamadi/gecersiz_yanit');
  });

  it('yanıt gelmezse zaman aşımı; ulaşılamazsa ağ hatası', async () => {
    const { mock, client } = await rig([{ number: 10 }], { timeoutMs: 50 });
    mock.fail({ hang: true });
    expect(await failureOf(list(client))).toBe('bitrise_ulasilamadi/zaman_asimi');
    await mock.close();
    expect(await failureOf(list(client))).toBe('bitrise_ulasilamadi/ag');
  });

  it('iptal: istek sürerken, beklerken ve başlamadan', async () => {
    const { mock, client } = await rig([{ number: 10 }]);
    mock.fail({ hang: true });
    const during = new AbortController();
    const cut = failureOf(list(client, during.signal));
    await waitFor(() => mock.requests.length === 1);
    during.abort();
    expect(await cut).toBe('bitrise_ulasilamadi/iptal');
    expect(await failureOf(list(client, AbortSignal.abort()))).toBe('bitrise_ulasilamadi/iptal');
    expect(mock.requests).toHaveLength(1);

    // The real wait (not the test's): it ends with the abort, not after 20 seconds.
    const waiting = await rig([{ number: 10 }], { sleep: undefined });
    waiting.mock.fail({ status: 429, headers: { 'retry-after': '20' } });
    const later = new AbortController();
    const cutWait = failureOf(list(waiting.client, later.signal));
    await waitFor(() => waiting.mock.requests.length === 1);
    // Time for the answer to arrive and the wait to begin.
    setTimeout(() => later.abort(), 50);
    expect(await cutWait).toBe('bitrise_ulasilamadi/iptal');
    expect(waiting.mock.requests).toHaveLength(1);
  });

  it('istek tavanı: 40 istek gider, 41. gitmez; yinelenen istek de sayılır', async () => {
    const { mock, client } = await rig([{ number: 10 }]);
    mock.fail({ status: 503 });
    for (let i = 0; i < 39; i += 1) await list(client);
    expect(client.requests).toBe(40);
    expect(await failureOf(list(client))).toBe('bitrise_ulasilamadi/istek_tavani');
    expect(mock.requests).toHaveLength(40);
  });
});

describe('erişim denemesi', () => {
  const definition = (slug: string, platform: 'android' | 'ios') => ({
    slug,
    title: 'x',
    platform,
    packages: ['com.example.shop.test'],
    workflows: ['deploy-to-bitrise'],
    branchTemplates: ['feature/{KEY}'],
  });
  const android = definition(ANDROID_APP, 'android');

  it('tek build okur; iOS’a sorgu göndermez', async () => {
    const { mock, client } = await rig([{ number: 10 }, { number: 11 }]);
    expect(await accessTo(android, client)).toBe('tamam');
    expect(mock.requests.map(({ url }) => url)).toEqual([
      `/v0.1/apps/${ANDROID_APP}/builds?limit=1`,
    ]);
    expect(await accessTo(definition(IOS_APP, 'ios'), client)).toBe('denenmedi');
    expect(mock.requests).toHaveLength(1);
  });

  it('build yok, yetki yok, ulaşılamadı ayrı ayrı söylenir', async () => {
    const { mock, client } = await rig();
    expect(await accessTo(android, client)).toBe('build_yok');
    mock.fail({ status: 403 }, { status: 500, times: 2 });
    expect(await accessTo(android, client)).toBe('yetki_yok');
    expect(await accessTo(android, client)).toBe('bitrise_ulasilamadi');
  });
});

describe('belirteç deposu', () => {
  it('güvenli depoda tek girdi; değeri yalnız okuyucu alır', async () => {
    const secrets = new MemoryJiraSecrets();
    const token = new BitriseToken(secrets);
    expect(await token.stored()).toBe(false);
    await token.save(MOCK_BITRISE_TOKEN);
    expect([...secrets.values.keys()]).toEqual(['bitrise-api-token']);
    expect(await token.stored()).toBe(true);
    expect(await token.read()).toBe(MOCK_BITRISE_TOKEN);
    expect(JSON.stringify(token)).not.toContain(MOCK_BITRISE_TOKEN);
    await token.remove();
    expect(await token.stored()).toBe(false);
    expect(await token.read()).toBeNull();
  });
});
