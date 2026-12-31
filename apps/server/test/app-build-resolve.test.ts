import { describe, expect, it } from 'vitest';
import { AppResolveResponse } from '@studio/contracts';
import type { AppBuildDefinition } from '@studio/contracts';
import { BitriseClient } from '../src/app-builds/bitrise.ts';
import { loadBuildDefinitions } from '../src/app-builds/definitions.ts';
import { bitriseLinksOf } from '../src/app-builds/links.ts';
import { resolveBuild } from '../src/app-builds/resolve.ts';
import type { SelectionRequest } from '../src/app-builds/select.ts';
import type { BitriseRef, BitriseRefs } from '../src/app-builds/types.ts';
import { JiraError } from '../src/jira/errors.ts';
import { REPO_ROOT } from '../src/paths.ts';
import {
  MOCK_BITRISE_TOKEN,
  mockArtifactSlug,
  mockBuildSlug,
  startBitriseMock,
} from '../../../tests/fixtures/bitrise-mock/server.ts';
import type { MockBuild, MockFault } from '../../../tests/fixtures/bitrise-mock/server.ts';
import {
  EXAMPLES,
  KLM_7008,
  KLM_7049_REFS,
  XYZ_6940,
  installLink,
  outcomeOf,
  picked,
  refused,
  template,
} from './app-build-examples.ts';
import {
  ANDROID_APP,
  IOS_APP,
  SITE,
  buildUrl,
  manualComment,
  templateComment,
} from './app-build-helpers.ts';
import { onCleanup } from './helpers.ts';

/*
 * `resolve.ts` with the real client against the mock Bitrise; Jira is a stand-in source.
 */

const DEFINITIONS = loadBuildDefinitions(`${REPO_ROOT}/config/mobile-builds/example.json`).apps;
interface Case {
  /** Null: the token does not see the app, Bitrise answers 404 to everything about it. */
  builds?: MockBuild[] | null;
  refs?: BitriseRef[] | (() => Promise<BitriseRefs>);
  request: SelectionRequest;
  faults?: MockFault[];
  token?: string | null;
  definitions?: AppBuildDefinition[];
  signal?: AbortSignal;
}

async function resolve(options: Case) {
  const { builds = [], refs = [], faults = [], token = MOCK_BITRISE_TOKEN } = options;
  const mock = await startBitriseMock();
  onCleanup(() => mock.close());
  if (builds !== null) mock.setBuilds(ANDROID_APP, builds);
  mock.fail(...faults);
  const reader = new BitriseClient({
    apiBase: mock.url,
    testMode: true,
    token: async () => token,
    sleep: async () => undefined,
  });
  const asked: string[] = [];
  const resolved = await resolveBuild(
    {
      definitions: options.definitions ?? DEFINITIONS,
      refs: {
        bitriseRefs: async (issueKey) => {
          asked.push(issueKey);
          return typeof refs === 'function' ? refs() : { refs, incomplete: false };
        },
      },
      reader,
    },
    options.request,
    options.signal ? { signal: options.signal } : {},
  );
  // Everything the endpoint would send fits the contract, with nothing extra in it.
  expect(AppResolveResponse.parse(resolved.result)).toEqual(resolved.result);
  return { ...resolved, mock, asked };
}

const outcome = ({ result }: Awaited<ReturnType<typeof resolve>>) => outcomeOf(result);

describe('resolve: örnek işler', () => {
  it.each(EXAMPLES)('$name', async ({ builds, refs, request, expected }) => {
    const resolved = await resolve({ builds, refs, request });
    expect(outcome(resolved)).toEqual(expected);
    expect(resolved.failure).toBeNull();
    expect(resolved.asked).toEqual([request.issueKey]);
    expect(resolved.picked?.build.buildNumber ?? null).toBe(expected.build);
    // An iOS link never leads to a request.
    expect(resolved.mock.requests.some(({ url }) => url.includes(IOS_APP))).toBe(false);
  });

  it('XYZ-6940: build’in bütün alanları; Bitrise kimlikleri yalnız sunucunun kendi çağıranına', async () => {
    const resolved = await resolve({
      builds: XYZ_6940,
      refs: [template(1937, 'XYZ-6940')],
      request: { issueKey: 'XYZ-6940' },
    });
    expect(resolved.result.build).toEqual({
      appSlug: ANDROID_APP,
      appTitle: 'shop-android',
      platform: 'android',
      packageName: 'com.example.shop.test',
      versionName: '6.1.8',
      versionCode: '579',
      buildNumber: 1937,
      branch: 'feature/XYZ-6940',
      commit: 'aaaaaaaa1937',
      sha256: null,
      sizeBytes: 1000,
    });
    // What the download needs.
    expect(resolved.picked).toMatchObject({
      build: { buildSlug: mockBuildSlug(1937) },
      artifact: { artifactSlug: mockArtifactSlug(1937) },
    });
    expect(JSON.stringify(resolved.result)).not.toContain(mockBuildSlug(1937));
    expect(JSON.stringify(resolved.result)).not.toContain(mockArtifactSlug(1937));
  });

  it('KLM-7049: sorunun nedeni ve seçenekleri; üretim build’i kurulabilir görünmez', async () => {
    const { result } = await resolve({
      builds: KLM_7008,
      refs: KLM_7049_REFS,
      request: { issueKey: 'KLM-7049' },
    });
    expect(result.questionReason).toBe('insan_yorumu');
    expect(
      result.candidates.map((c) => [c.buildNumber, c.origin, c.packageName, c.installable]),
    ).toEqual([
      [1612, 'branch', 'com.example.shop.test', true],
      [1410, 'manual', 'com.example.shop', false],
      [1409, 'template', 'com.example.shop.test', true],
    ]);
  });

  it('iOS linki: Bitrise’a istek gitmez, belirteç de gerekmez', async () => {
    const resolved = await resolve({
      refs: [template(500, 'ABC-6732', { appSlug: IOS_APP })],
      request: { issueKey: 'ABC-6732' },
      token: null,
    });
    expect(outcome(resolved)).toEqual(refused('platform_desteklenmiyor'));
    expect(resolved.mock.requests).toEqual([]);
  });
});

describe('resolve: okumalar', () => {
  const urls = ({ mock }: Awaited<ReturnType<typeof resolve>>): string[] =>
    mock.requests.map(({ url }) => decodeURIComponent(url.replace(/^\/v0\.1\/apps\/[^/]+/, '')));

  it('kurulum linki: önce adayların dalı, sonra son build’ler; aynı liste iki kez okunmaz', async () => {
    const resolved = await resolve({
      builds: KLM_7008,
      refs: KLM_7049_REFS,
      request: { issueKey: 'KLM-7049' },
    });
    expect(urls(resolved)).toEqual([
      '/builds?branch=feature/KLM-7008&limit=50',
      `/builds/${mockBuildSlug(1612)}/artifacts?limit=50`,
      `/builds/${mockBuildSlug(1410)}/artifacts?limit=50`,
      `/builds/${mockBuildSlug(1409)}/artifacts?limit=50`,
    ]);
  });

  it('kurulum linki en çok 20 build’in çıktısında aranır; bulunamazsa tahmin yok', async () => {
    const resolved = await resolve({
      builds: Array.from({ length: 60 }, (_, i) => ({ number: 100 + i, branch: 'develop' })),
      refs: [installLink(100, 'XYZ-1'), installLink(101, 'XYZ-1')],
      request: { issueKey: 'XYZ-1' },
    });
    expect(outcome(resolved)).toEqual(refused('build_yok'));
    // The second link looks through the same answers: every list is read once per resolution.
    expect(urls(resolved).filter((url) => url.includes('/artifacts'))).toHaveLength(20);
    expect(urls(resolved).filter((url) => !url.includes('/artifacts'))).toEqual([
      '/builds?branch=feature/XYZ-1&limit=50',
      '/builds?branch=fix/XYZ-1&limit=50',
      '/builds?branch=bugfix/XYZ-1&limit=50',
      '/builds?limit=50',
    ]);
  });

  it('hatalı build’in yüklediği dosya da bulunur, ama başarılılardan sonra bakılır', async () => {
    const branch = 'feature/XYZ-1';
    const resolved = await resolve({
      builds: [
        { number: 10, branch },
        { number: 11, branch, status: 2, artifacts: [{ slug: mockArtifactSlug(11) }] },
      ],
      refs: [installLink(11, 'XYZ-1')],
      request: { issueKey: 'XYZ-1' },
    });
    expect(outcome(resolved)).toEqual(picked(10, 'issue', ['guncel_olmayabilir', 11]));
    expect(urls(resolved).slice(1, 6)).toEqual([
      `/builds/${mockBuildSlug(10)}/artifacts?limit=50`,
      // The successful builds of every source come before the first failed one.
      '/builds?branch=fix/XYZ-1&limit=50',
      '/builds?branch=bugfix/XYZ-1&limit=50',
      '/builds?limit=50',
      `/builds/${mockBuildSlug(11)}/artifacts?limit=50`,
    ]);
  });

  it('dosya başka daldaysa: işin kendi dalındaki hatalı build’ler 20’lik sınırı doldurmaz (B8)', async () => {
    const branch = 'feature/XYZ-1';
    const resolved = await resolve({
      builds: [
        ...Array.from({ length: 3 }, (_, i) => ({ number: 100 + i, branch })),
        ...Array.from({ length: 17 }, (_, i) => ({ number: 200 + i, branch, status: 2 })),
        { number: 300, branch: 'bugfix/x' },
      ],
      refs: [installLink(300, 'XYZ-1')],
      request: { issueKey: 'XYZ-1' },
    });
    expect(outcome(resolved)).toEqual(picked(300, 'issue', ['farkli_dal']));
    // Of the failed builds none had to be opened.
    expect(urls(resolved).filter((url) => url.includes('/artifacts'))).toHaveLength(4);
  });

  it('en geniş arama da istek tavanına sığar: on bağlı iş, dosya hiçbir build’de yok', async () => {
    const keys = Array.from({ length: 11 }, (_, i) => `XYZ-${i + 1}`);
    const resolved = await resolve({
      // Only failed builds: every list is read before the first of them is opened.
      builds: keys.flatMap((key, k) =>
        Array.from({ length: 5 }, (_, i) => ({
          number: 100 + 10 * k + i,
          branch: `feature/${key}`,
          status: 2,
        })),
      ),
      refs: keys.map((key, k) => ({
        ...installLink(900 + k, key),
        relation: k === 0 ? ('issue' as const) : ('related' as const),
      })),
      request: { issueKey: 'XYZ-1' },
    });
    expect(outcome(resolved)).toEqual(refused('build_yok'));
    // 11 main branches, the issue's own `fix/` and `bugfix/`, the app's last builds, 20 builds'
    // files; the ceiling is 40.
    expect(resolved.mock.requests).toHaveLength(34);
  });

  it('dosya ilk dalın başarılı build’indeyse öbür dallar ve son build’ler listelenmez', async () => {
    const resolved = await resolve({
      builds: [
        { number: 10, branch: 'feature/XYZ-1' },
        { number: 11, branch: 'feature/XYZ-1', status: 2 },
        { number: 12, branch: 'feature/XYZ-2' },
      ],
      refs: [
        installLink(10, 'XYZ-1'),
        { ...installLink(10, 'XYZ-2'), relation: 'related' as const },
      ],
      request: { issueKey: 'XYZ-1' },
    });
    expect(outcome(resolved).build).toBe(10);
    expect(urls(resolved).filter((url) => !url.includes('/artifacts'))).toEqual([
      '/builds?branch=feature/XYZ-1&limit=50',
    ]);
  });

  it('Jira’nın tamamı okunamadıysa sonuç bunu uyarı olarak taşır', async () => {
    const resolved = await resolve({
      builds: XYZ_6940,
      refs: async () => ({ refs: [template(1937, 'XYZ-6940')], incomplete: true }),
      request: { issueKey: 'XYZ-6940' },
    });
    expect(outcome(resolved)).toEqual(picked(1937, 'issue', ['jira_eksik_okundu']));
  });

  it('build numarası: önce işin dalı, sonra numara süzgeci', async () => {
    const onBranch = await resolve({
      builds: KLM_7008,
      request: { issueKey: 'KLM-7008', buildNumber: 1409 },
    });
    expect(outcome(onBranch)).toEqual(picked(1409, 'user'));
    expect(urls(onBranch).some((url) => url.includes('build_number'))).toBe(false);

    const elsewhere = await resolve({
      builds: KLM_7008,
      request: { issueKey: 'XYZ-1', buildNumber: 1409 },
    });
    expect(outcome(elsewhere)).toEqual(picked(1409, 'user', ['farkli_dal']));
    expect(urls(elsewhere)).toContain('/builds?build_number=1409&limit=50');

    expect(
      outcome(await resolve({ builds: KLM_7008, request: { issueKey: 'XYZ-1', buildNumber: 1 } })),
    ).toEqual(refused('build_yok'));
  });
});

/*
 * S1: the automatic comment's two links stand alone when somebody else wrote or edited it. The
 * build is then read by its id, and the file is looked for like any pasted install link.
 */
describe('resolve: otomatik biçimli yorum elle yazılmış sayılınca (S1)', () => {
  const OWN = 'feature/XYZ-1';
  const commentRefs = (number: number, automatic: boolean, key = 'XYZ-1'): BitriseRef[] =>
    bitriseLinksOf(
      templateComment({ build: mockBuildSlug(number), artifact: mockArtifactSlug(number), key }),
      { site: { origin: SITE, basePath: '' }, allowTemplate: automatic },
    ).links.map((link) => ({
      ...link,
      at: new Date(Date.UTC(2026, 9, 14) + number * 60_000).toISOString(),
      issueKey: 'XYZ-1',
      relation: 'issue' as const,
    }));
  const request = { issueKey: 'XYZ-1' };
  /** Other people's builds: the app's last 50 are all newer than the linked one. */
  const others = Array.from({ length: 60 }, (_, i) => ({ number: 500 + i, branch: 'develop' }));
  const ownBuilds = (count: number): MockBuild[] =>
    Array.from({ length: count }, (_, i) => ({ number: 100 + i, branch: OWN }));

  it('tek yorum: aynı build, bir istek fazla', async () => {
    const builds = [...ownBuilds(1), ...others];
    for (const [automatic, requests] of [
      [true, 2],
      [false, 3],
    ] as const) {
      const resolved = await resolve({ builds, refs: commentRefs(100, automatic), request });
      expect(outcome(resolved)).toEqual(picked(100, 'issue'));
      expect(resolved.mock.requests).toHaveLength(requests);
    }
  });

  it('tek yorum, dosyası Bitrise’dan silinmiş: aynı sonuç, 20 build’lik arama tavana sığar', async () => {
    const builds = [{ number: 100, branch: OWN, artifacts: [] }, ...others];
    const automatic = await resolve({ builds, refs: commentRefs(100, true), request });
    expect(outcome(automatic)).toEqual(refused('artifact_yok'));
    expect(automatic.mock.requests).toHaveLength(2);
    const byHand = await resolve({ builds, refs: commentRefs(100, false), request });
    expect(outcome(byHand)).toEqual(refused('artifact_yok', ['link_build_bulunamadi']));
    expect(byHand.mock.requests).toHaveLength(25);
  });

  it('gerçek otomatik yorumun yanında: seçim değişmez, sorulur', async () => {
    const resolved = await resolve({
      builds: [...ownBuilds(1), { number: 200, branch: 'feature/XYZ-9' }, ...others],
      refs: [...commentRefs(100, true), ...commentRefs(200, false, 'XYZ-9')],
      request,
    });
    expect(outcome(resolved)).toEqual(refused('secim_gerekli'));
    expect(resolved.result.questionReason).toBe('insan_yorumu');
    expect(resolved.mock.requests).toHaveLength(5);
  });

  it('bilinen sınır: işteki 19 yoruma kadar sığar, 20’de yanlış build değil hata döner', async () => {
    const byHand = (count: number) =>
      resolve({
        builds: [...ownBuilds(count), ...others],
        refs: Array.from({ length: count }, (_, i) => commentRefs(100 + i, false)).flat(),
        request,
      });
    // Two requests for every comment: its build and its files.
    const most = await byHand(19);
    expect(most.result.build?.buildNumber).toBe(118);
    expect(most.mock.requests).toHaveLength(39);
    const tooMany = await byHand(20);
    expect(outcome(tooMany)).toEqual(refused('bitrise_ulasilamadi'));
    expect(tooMany.failure).toBe('istek_tavani');
  });
});

describe('resolve: build 404’ü, uygulamanın göründüğü bilinmeden "yok" sayılmaz (B7)', () => {
  /** A person's pasted build link, as the link reader gives it: no file, no branch. */
  const pasted = (...numbers: number[]): BitriseRef[] =>
    numbers.flatMap((n) =>
      bitriseLinksOf(manualComment(buildUrl(mockBuildSlug(n))), {
        site: { origin: SITE, basePath: '' },
        allowTemplate: false,
      }).links.map((link) => ({ ...link, at: null, issueKey: 'XYZ-1', relation: 'issue' })),
    );
  const request = { issueKey: 'XYZ-1' };
  const paths = ({ mock }: Awaited<ReturnType<typeof resolve>>): string[] =>
    mock.requests.map(({ url }) => url.replace(/^\/v0\.1\/apps\/[^/]+/, ''));

  it('belirteç uygulamayı görmüyorsa yetki_yok', async () => {
    const refs = pasted(100);
    expect(refs).toMatchObject([{ buildSlug: mockBuildSlug(100), branchKey: null }]);
    const resolved = await resolve({ builds: null, refs, request });
    expect(outcome(resolved)).toEqual(refused('yetki_yok'));
    expect(resolved.failure).toBe('yetki');
    expect(paths(resolved)).toEqual([`/builds/${mockBuildSlug(100)}`, '/builds?limit=50']);
  });

  it('uygulama görünüyor, build silinmiş: build_yok; kaç build olursa olsun tek ek istek', async () => {
    const resolved = await resolve({ builds: XYZ_6940, refs: pasted(100, 101), request });
    expect(outcome(resolved)).toEqual(refused('build_yok'));
    expect(resolved.failure).toBeNull();
    expect(paths(resolved)).toEqual([
      `/builds/${mockBuildSlug(100)}`,
      '/builds?limit=50',
      `/builds/${mockBuildSlug(101)}`,
    ]);
  });

  it('uygulamanın bir listesi zaten okunduysa ek istek yok; okunan liste sonra da kullanılır', async () => {
    const afterBranch = await resolve({
      builds: XYZ_6940,
      refs: [template(1937, 'XYZ-6940'), ...pasted(100)],
      request: { issueKey: 'XYZ-6940' },
    });
    expect(outcome(afterBranch)).toEqual(refused('secim_gerekli'));
    expect(paths(afterBranch)).not.toContain('/builds?limit=50');

    const beforeSearch = await resolve({
      builds: [{ number: 300, branch: 'bugfix/x' }],
      refs: [...pasted(100), installLink(300, 'XYZ-1')],
      request,
    });
    expect(outcome(beforeSearch).build).toBe(300);
    expect(paths(beforeSearch).filter((path) => path === '/builds?limit=50')).toHaveLength(1);
  });

  it('build bulunduysa doğrulama isteği yok', async () => {
    const resolved = await resolve({
      builds: [{ number: 100, branch: 'feature/XYZ-1' }],
      refs: pasted(100),
      request,
    });
    expect(outcome(resolved)).toEqual(picked(100, 'issue'));
    expect(paths(resolved)).not.toContain('/builds?limit=50');
  });
});

describe('resolve: Jira ve Bitrise hataları sonuç koduna çevrilir', () => {
  const request = { issueKey: 'XYZ-6940' };
  const refs = [template(1937, 'XYZ-6940')];

  it('Jira okunamadı → jira_okunamadi; Bitrise’a istek gitmez', async () => {
    const resolved = await resolve({
      refs: () =>
        Promise.reject(
          new JiraError('jira_issue_not_found', 'Kayıt bulunamadı', { httpStatus: 404 }),
        ),
      request,
    });
    expect(outcome(resolved)).toEqual(refused('jira_okunamadi'));
    expect(resolved.failure).toBe('jira_issue_not_found');
    expect(resolved.mock.requests).toEqual([]);
  });

  it('Bitrise: yetki, belirteç yok, kesinti', async () => {
    const run = async (more: Partial<Case>) => {
      const resolved = await resolve({ builds: XYZ_6940, refs, request, ...more });
      expect(resolved.picked).toBeNull();
      return [resolved.result.code, resolved.failure];
    };
    expect(await run({ faults: [{ status: 401 }] })).toEqual(['yetki_yok', 'yetki']);
    expect(await run({ token: null })).toEqual(['yetki_yok', 'token_yok']);
    expect(await run({ faults: [{ status: 503, times: 2 }] })).toEqual([
      'bitrise_ulasilamadi',
      'sunucu',
    ]);
    // An error in a later read is not taken for "no file".
    expect(await run({ faults: [{ match: /artifacts/, status: 503, times: 2 }] })).toEqual([
      'bitrise_ulasilamadi',
      'sunucu',
    ]);
    expect(await run({ signal: AbortSignal.abort() })).toEqual(['bitrise_ulasilamadi', 'iptal']);
  });

  it('beklenmeyen hata kod diye gösterilmez, yukarı çıkar', async () => {
    await expect(
      resolve({ refs: () => Promise.reject(new TypeError('hata')), request }),
    ).rejects.toThrow(TypeError);
  });
});
