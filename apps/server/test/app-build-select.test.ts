import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppBuildInfo } from '@studio/contracts';
import type { AppBuildDefinition } from '@studio/contracts';
import { branchNames } from '../src/app-builds/definitions.ts';
import { buildInfoOf, emptyFacts, selectBuild } from '../src/app-builds/select.ts';
import type {
  SelectionDecision,
  SelectionRead,
  SelectionRequest,
} from '../src/app-builds/select.ts';
import type { BitriseArtifact, BitriseBuild, BitriseRef } from '../src/app-builds/types.ts';
import { REPO_ROOT } from '../src/paths.ts';
import { ANDROID_APP, IOS_APP } from './app-build-helpers.ts';

/*
 * The selection rule against a table of builds. The driver below does what `resolve.ts` will do:
 * it answers the reads the rule asks for and asks again. Every id and build number is made up.
 */

const DEFINITIONS: AppBuildDefinition[] = [
  {
    slug: ANDROID_APP,
    title: 'shop-android',
    platform: 'android',
    packages: ['com.example.shop.test'],
    workflows: ['deploy-to-bitrise'],
    branchTemplates: ['feature/{KEY}', 'fix/{KEY}', 'bugfix/{KEY}'],
  },
  {
    slug: IOS_APP,
    title: 'shop-ios-dev',
    platform: 'ios',
    packages: ['com.example.shop.ios'],
    workflows: [],
    branchTemplates: ['feature/{KEY}', 'fix/{KEY}', 'bugfix/{KEY}'],
  },
];

const TEST_FLOW = 'deploy-to-bitrise';
const PRODUCTION_FLOW = 'deploy-to-bitrise-production';

const buildId = (n: number) => `build-000${n}`;
const artifactId = (n: number) => `file-000${n}`;

interface WorldBuild {
  n: number;
  branch?: string | null;
  status?: BitriseBuild['status'];
  /** Null: no APK (expired). */
  pkg?: string | null;
  workflow?: string | null;
  commit?: string | null;
  artifacts?: BitriseArtifact[];
}

const apk = (n: number, packageName: string | null, slug = artifactId(n)): BitriseArtifact => ({
  artifactSlug: slug,
  kind: 'apk',
  packageName,
  versionName: '6.1.8',
  versionCode: '579',
  sizeBytes: 1000 + n,
});

const template = (n: number, key: string, more: Partial<BitriseRef> = {}): BitriseRef => ({
  appSlug: ANDROID_APP,
  buildSlug: buildId(n),
  artifactSlug: artifactId(n),
  kind: 'template',
  at: '2026-10-14T09:00:00.000Z',
  issueKey: key,
  relation: 'issue',
  branchKey: key,
  ...more,
});
/** A person's install link: the build is not in it. */
const installLink = (n: number, key: string, more: Partial<BitriseRef> = {}): BitriseRef =>
  template(n, key, { kind: 'manual', buildSlug: null, branchKey: null, ...more });
const buildLink = (n: number, key: string, more: Partial<BitriseRef> = {}): BitriseRef =>
  template(n, key, { kind: 'manual', artifactSlug: null, branchKey: null, ...more });

function select(options: {
  builds: WorldBuild[];
  refs?: BitriseRef[];
  request: SelectionRequest;
  incomplete?: boolean;
  definitions?: AppBuildDefinition[];
}): { decision: SelectionDecision; reads: SelectionRead[] } {
  const world = options.builds.map((entry) => {
    const { n, branch = null, status = 'success', workflow = TEST_FLOW } = entry;
    const commit = entry.commit === undefined ? `${n}`.padStart(12, 'a') : entry.commit;
    const build: BitriseBuild = {
      appSlug: ANDROID_APP,
      buildSlug: buildId(n),
      buildNumber: n,
      status,
      branch,
      commit,
      workflow,
    };
    const pkg = entry.pkg === undefined ? 'com.example.shop.test' : entry.pkg;
    const artifacts =
      entry.artifacts ?? (pkg === null || status !== 'success' ? [] : [apk(n, pkg)]);
    return { build, artifacts };
  });
  const newestFirst = [...world].sort((a, b) => b.build.buildNumber - a.build.buildNumber);
  const facts = emptyFacts();
  const reads: SelectionRead[] = [];
  for (let round = 0; round < 30; round++) {
    const step = selectBuild({
      definitions: options.definitions ?? DEFINITIONS,
      request: options.request,
      refs: options.refs ?? [],
      refsIncomplete: options.incomplete ?? false,
      facts,
    });
    if (step.kind === 'decided') return { decision: step.decision, reads };
    expect(step.reads.length).toBeGreaterThan(0);
    for (const read of step.reads) {
      // Never the same read twice, and never anything of the iOS app.
      expect(reads).not.toContainEqual(read);
      expect(read.appSlug).toBe(ANDROID_APP);
      reads.push(read);
      if (read.kind === 'build')
        facts.builds.set(
          read.buildSlug,
          world.find((w) => w.build.buildSlug === read.buildSlug)?.build ?? null,
        );
      else if (read.kind === 'branch_builds')
        facts.branchBuilds.set(
          read.branch,
          newestFirst.filter((w) => w.build.branch === read.branch).map((w) => w.build),
        );
      else if (read.kind === 'artifact_build')
        facts.artifactBuilds.set(
          read.artifactSlug,
          world.find((w) => w.artifacts.some((a) => a.artifactSlug === read.artifactSlug))?.build ??
            null,
        );
      else if (read.kind === 'build_number')
        facts.numberedBuilds.set(
          read.buildNumber,
          world.find((w) => w.build.buildNumber === read.buildNumber)?.build ?? null,
        );
      else
        facts.artifacts.set(
          read.buildSlug,
          world.find((w) => w.build.buildSlug === read.buildSlug)?.artifacts ?? [],
        );
    }
  }
  throw new Error('seçim sonlanmadı');
}

/** The decision in the shape the plan's table is written in. */
const outcome = ({ decision }: { decision: SelectionDecision }) => ({
  code: decision.code,
  build: decision.picked?.build.buildNumber ?? null,
  source: decision.source,
  warnings: decision.warnings.map(({ code, buildNumbers }) => [code, ...buildNumbers]),
});
const picked = (build: number, source: string, ...warnings: unknown[][]) => ({
  code: 'secildi',
  build,
  source,
  warnings,
});
const refused = (code: string, ...warnings: unknown[][]) => ({
  code,
  build: null,
  source: null,
  warnings,
});

/** KLM-7008's branch as it is in Bitrise: two test builds and a production build in between. */
const KLM_7008: WorldBuild[] = [
  { n: 1409, branch: 'feature/KLM-7008' },
  {
    n: 1410,
    branch: 'feature/KLM-7008',
    pkg: 'com.example.store',
    workflow: PRODUCTION_FLOW,
    commit: null,
  },
  { n: 1612, branch: 'feature/KLM-7008' },
];

beforeEach(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('seçim ağ kullanmamalı');
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('seçim kuralı: örnek işler', () => {
  it('XYZ-6940: tek şablon yorum → #1937, uyarı yok', () => {
    const result = select({
      builds: [{ n: 1937, branch: 'feature/XYZ-6940' }],
      refs: [template(1937, 'XYZ-6940')],
      request: { issueKey: 'XYZ-6940' },
    });
    expect(outcome(result)).toEqual(picked(1937, 'issue'));
    expect(result.decision.candidates).toEqual([]);
  });

  it('KLM-7180: daldaki daha yeni iki build hatalı → #1850 ve "güncel olmayabilir"', () => {
    const result = select({
      builds: [
        { n: 1850, branch: 'feature/KLM-7180' },
        { n: 1910, branch: 'feature/KLM-7180', status: 'failed' },
        { n: 1934, branch: 'feature/KLM-7180', status: 'failed' },
      ],
      refs: [template(1850, 'KLM-7180')],
      request: { issueKey: 'KLM-7180' },
    });
    expect(outcome(result)).toEqual(picked(1850, 'issue', ['guncel_olmayabilir', 1934, 1910]));
  });

  it('KLM-7008 dalı: yorum #1409 → #1612 ve "yorumdakinden yeni"; üretim #1410 atlanır', () => {
    const result = select({
      builds: KLM_7008,
      refs: [template(1409, 'KLM-7008')],
      request: { issueKey: 'KLM-7008' },
    });
    expect(outcome(result)).toEqual(picked(1612, 'issue', ['yorumdakinden_yeni', 1409]));
  });

  it('KLM-7049: üretime yönlendiren insan yorumu → soru; üretim seçilemez', () => {
    const { decision } = select({
      builds: KLM_7008,
      refs: [installLink(1410, 'KLM-7049'), template(1409, 'KLM-7049', { branchKey: 'KLM-7008' })],
      request: { issueKey: 'KLM-7049' },
    });
    expect(decision).toMatchObject({
      code: 'secim_gerekli',
      questionReason: 'insan_yorumu',
      picked: null,
      source: null,
    });
    expect(
      decision.candidates.map((c) => [c.buildNumber, c.origin, c.packageName, c.installable]),
    ).toEqual([
      [1612, 'branch', 'com.example.shop.test', true],
      [1410, 'manual', 'com.example.store', false],
      [1409, 'template', 'com.example.shop.test', true],
    ]);
    // Kullanıcı yine de üretimi seçerse reddedilir; test build'ini seçerse kurulur.
    const choose = (buildNumber: number) =>
      outcome(
        select({
          builds: KLM_7008,
          refs: [template(1409, 'KLM-7049', { branchKey: 'KLM-7008' })],
          request: { issueKey: 'KLM-7049', buildNumber },
        }),
      );
    expect(choose(1410)).toEqual(refused('uretim_paketi'));
    // Build KLM-7008'in dalından: seçilir, ama işin kendi dalı olmadığı söylenir.
    expect(choose(1409)).toEqual(picked(1409, 'user', ['farkli_dal']));
  });

  it('ABC-6732: yalnız kurulum linki → build bulunur; bulunamazsa build_yok, dal tahmini yok', () => {
    const refs = [installLink(1700, 'ABC-6732')];
    const found = select({
      builds: [{ n: 1700, branch: 'feature/ABC-6732' }],
      refs,
      request: { issueKey: 'ABC-6732' },
    });
    expect(outcome(found)).toEqual(picked(1700, 'issue'));
    expect(found.reads[0]).toEqual({
      kind: 'artifact_build',
      appSlug: ANDROID_APP,
      artifactSlug: artifactId(1700),
      branches: ['feature/ABC-6732', 'fix/ABC-6732', 'bugfix/ABC-6732'],
    });
    // Dalda başka bir build var ama link onu göstermiyor.
    const missing = select({
      builds: [{ n: 1650, branch: 'feature/ABC-6732' }],
      refs,
      request: { issueKey: 'ABC-6732' },
    });
    expect(outcome(missing)).toEqual(refused('build_yok'));
  });

  it('üretim numarası elle: buildNumber 1410 → uretim_paketi', () => {
    expect(
      outcome(select({ builds: KLM_7008, request: { issueKey: 'KLM-7008', buildNumber: 1410 } })),
    ).toEqual(refused('uretim_paketi'));
  });

  it('link yok, dalda başarılı build var → build ve kaynak branch', () => {
    expect(outcome(select({ builds: KLM_7008, request: { issueKey: 'KLM-7008' } }))).toEqual(
      picked(1612, 'branch', ['link_yok_daldan']),
    );
  });

  it('link yok, build yok → build_yok', () => {
    expect(outcome(select({ builds: [], request: { issueKey: 'KLM-1' } }))).toEqual(
      refused('build_yok'),
    );
  });

  it('iOS linki → platform_desteklenmiyor; Bitrise’a hiç sorulmaz', () => {
    const result = select({
      builds: KLM_7008,
      refs: [template(500, 'KLM-7008', { appSlug: IOS_APP })],
      request: { issueKey: 'KLM-7008' },
    });
    expect(outcome(result)).toEqual(refused('platform_desteklenmiyor'));
    expect(result.reads).toEqual([]);
  });

  it('iki platform → Android build’i ve "iOS desteklenmiyor"', () => {
    const result = select({
      builds: [{ n: 1937, branch: 'feature/XYZ-6940' }],
      refs: [template(500, 'XYZ-6940', { appSlug: IOS_APP }), template(1937, 'XYZ-6940')],
      request: { issueKey: 'XYZ-6940' },
    });
    expect(outcome(result)).toEqual(picked(1937, 'issue', ['ios_desteklenmiyor']));
  });

  // "Sahte adres" satırı `app-build-links.test.ts`'te: adres hiç aday olmaz.

  it('saklama süresi dolmuş (build var, APK yok) → artifact_yok; daha eskiye inilmez', () => {
    const builds = [
      { n: 90, branch: 'feature/XYZ-1' },
      { n: 100, branch: 'feature/XYZ-1', pkg: null },
    ];
    const request = { issueKey: 'XYZ-1' };
    expect(outcome(select({ builds, refs: [template(100, 'XYZ-1')], request }))).toEqual(
      refused('artifact_yok'),
    );
    expect(outcome(select({ builds, request }))).toEqual(refused('artifact_yok'));
  });
});

describe('seçim kuralı: insan yorumu', () => {
  const request = { issueKey: 'KLM-7049' };

  it('build’i bulunamayan artifact için de sorulur', () => {
    const { decision } = select({
      builds: KLM_7008,
      refs: [installLink(9999, 'KLM-7049'), template(1409, 'KLM-7008', { issueKey: 'KLM-7049' })],
      request,
    });
    expect(decision).toMatchObject({ code: 'secim_gerekli', questionReason: 'insan_yorumu' });
    expect(decision.candidates.at(-1)).toEqual({
      buildNumber: null,
      branch: null,
      commit: null,
      packageName: null,
      versionName: null,
      status: 'missing',
      origin: 'manual',
      issueKey: 'KLM-7049',
      installable: false,
    });
  });

  it('şablondakiyle aynı dosyayı ya da build’i gösteren yorum soru çıkarmaz', () => {
    for (const same of [installLink(1409, 'KLM-7008'), buildLink(1409, 'KLM-7008')])
      expect(
        outcome(
          select({
            builds: KLM_7008,
            refs: [same, template(1409, 'KLM-7008')],
            request: { issueKey: 'KLM-7008' },
          }),
        ),
      ).toEqual(picked(1612, 'issue', ['yorumdakinden_yeni', 1409]));
  });

  it('başka bir build’in linki de insan yorumudur', () => {
    const { decision } = select({
      builds: KLM_7008,
      refs: [buildLink(1410, 'KLM-7049'), template(1409, 'KLM-7008', { issueKey: 'KLM-7049' })],
      request,
    });
    expect(decision.questionReason).toBe('insan_yorumu');
  });

  it('şablon yoksa elle yazılan link normal adaydır', () => {
    expect(
      outcome(
        select({
          builds: KLM_7008,
          refs: [buildLink(1409, 'KLM-7008')],
          request: { issueKey: 'KLM-7008' },
        }),
      ),
    ).toEqual(picked(1612, 'issue', ['yorumdakinden_yeni', 1409]));
  });

  it('kurulum linki önce işteki diğer linklerin dalında aranır', () => {
    const { reads } = select({
      builds: KLM_7008,
      refs: [installLink(1410, 'KLM-7049'), template(1409, 'KLM-7049', { branchKey: 'KLM-7008' })],
      request,
    });
    expect(reads.find((read) => read.kind === 'artifact_build')).toMatchObject({
      branches: ['feature/KLM-7008', 'feature/KLM-7049', 'fix/KLM-7049', 'bugfix/KLM-7049'],
    });
  });
});

describe('seçim kuralı: üretime giden elle link (KLM-7049)', () => {
  const request = { issueKey: 'KLM-7049' };
  /** The comment that looks automatic, written by an account that is not Bitrise's. */
  const lookalike = [installLink(1409, 'KLM-7049'), buildLink(1409, 'KLM-7049')];
  const production = installLink(1410, 'KLM-7049');
  const options = ({ decision }: { decision: SelectionDecision }) =>
    decision.candidates.map((c) => [c.buildNumber, c.origin, c.installable]);
  const asked = (refs: BitriseRef[], builds: WorldBuild[] = KLM_7008) =>
    select({ builds, refs, request }).decision.questionReason;

  it('otomatik yorum yokken de sorulur; kurulabilir seçenekler yalnız test build’leri', () => {
    for (const refs of [
      [...lookalike, production],
      [production, ...lookalike],
      [...lookalike, buildLink(1410, 'KLM-7049')],
      // Açıklamadaki link: ne zaman yazıldığı bilinmez.
      [...lookalike, { ...production, at: null }],
    ]) {
      const result = select({ builds: KLM_7008, refs, request });
      expect(outcome(result)).toEqual(refused('secim_gerekli'));
      expect(result.decision.questionReason).toBe('insan_yorumu');
      expect(options(result)).toEqual([
        [1612, 'branch', true],
        [1410, 'manual', false],
        [1409, 'manual', true],
      ]);
    }
  });

  it('üretim build’i başka daldaysa ya da link bağlı işlerdense de sorulur', () => {
    const elsewhere = KLM_7008.map((build) =>
      build.n === 1410 ? { ...build, branch: 'release/6.1' } : build,
    );
    expect(asked([...lookalike, production], elsewhere)).toBe('insan_yorumu');
    const related = [...lookalike, production].map((ref) => ({
      ...ref,
      relation: 'related' as const,
    }));
    expect(asked(related)).toBe('insan_yorumu');
  });

  it('linkin kendi dosyasına bakılır: aynı build’in test dosyası üretim linkini örtmez', () => {
    const twoFiles = [
      {
        n: 10,
        branch: 'feature/KLM-7049',
        artifacts: [apk(10, 'com.example.shop.test'), apk(10, 'com.example.store', 'file-uretim')],
      },
    ];
    const test = installLink(10, 'KLM-7049');
    const live = { ...test, artifactSlug: 'file-uretim' };
    expect(asked([test, live], twoFiles)).toBe('insan_yorumu');
    // Build linki dosya göstermez: test dosyası varsa üretime gidiyor sayılmaz.
    expect(asked([test, buildLink(10, 'KLM-7049')], twoFiles)).toBeNull();
  });

  it('kurulabilir test build’i yoksa sonuç değişmez', () => {
    expect(asked([production])).toBe('yalniz_uretim');
    const world = (test: Partial<WorldBuild>) => [
      { ...KLM_7008[0]!, ...test },
      ...KLM_7008.slice(1, 2),
    ];
    const answer = (test: Partial<WorldBuild>) =>
      outcome(
        select({
          builds: world(test),
          refs: [buildLink(1409, 'KLM-7049'), production],
          request,
        }),
      );
    const skipped = ['uretim_linki_atlandi', 1410];
    expect(answer({ pkg: null })).toEqual(refused('artifact_yok', skipped));
    expect(answer({ status: 'failed' })).toEqual(refused('build_yok', skipped));
    // Üretim linkinin kendi dalında kurulabilir bir test build'i varsa sunulacak bir şey vardır.
    const elsewhere = [{ n: 1409, branch: 'fix/KLM-7049', pkg: null }, ...KLM_7008.slice(1)];
    expect(asked([buildLink(1409, 'KLM-7049'), production], elsewhere)).toBe('insan_yorumu');
  });

  it('otomatik yorumdaki üretim linki yalnız uyarıdır; bir kişi yinelerse sorulur', () => {
    const automatic = [template(1410, 'KLM-7008'), template(1409, 'KLM-7008')];
    const answer = (...more: BitriseRef[]) =>
      select({
        builds: KLM_7008,
        refs: [...automatic, ...more],
        request: { issueKey: 'KLM-7008' },
      });
    const warned = picked(
      1612,
      'issue',
      ['uretim_linki_atlandi', 1410],
      ['yorumdakinden_yeni', 1409],
    );
    expect(outcome(answer())).toEqual(warned);
    expect(outcome(answer(installLink(1409, 'KLM-7008')))).toEqual(warned);
    for (const same of [installLink(1410, 'KLM-7008'), buildLink(1410, 'KLM-7008')])
      expect(answer(same).decision.questionReason).toBe('insan_yorumu');
  });

  it('sonradan yazılan daha yeni otomatik yorum üretim linkini geride bırakamaz (K4)', () => {
    const later = template(1612, 'KLM-7008', {
      issueKey: 'KLM-7049',
      at: '2026-10-20T09:00:00.000Z',
    });
    expect(asked([production, later])).toBe('insan_yorumu');
    // Aynı koşullarda test build'inin linki geride kalır.
    expect(asked([installLink(1409, 'KLM-7049'), later])).toBeNull();
  });

  it('üretime gitmeyen elle linkler otomatik yorum yokken soru açmaz', () => {
    const answer = (refs: BitriseRef[], builds = KLM_7008) =>
      outcome(select({ builds, refs, request }));
    const chosen = picked(1612, 'issue', ['farkli_dal'], ['yorumdakinden_yeni', 1409]);
    expect(answer(lookalike)).toEqual(chosen);
    // Build'i bulunamayan link üretime mi gidiyor, bilinmez: bugünkü gibi yalnız söylenir.
    expect(answer([...lookalike, installLink(9999, 'KLM-7049')])).toEqual({
      ...chosen,
      warnings: [['link_build_bulunamadi'], ...chosen.warnings],
    });
    // Üretim build'inin APK'sı silinmişse paketi görülemez.
    const expired = KLM_7008.map((build) => (build.n === 1410 ? { ...build, pkg: null } : build));
    expect(answer([...lookalike, buildLink(1410, 'KLM-7049')], expired).code).toBe('secildi');
  });
});

describe('seçim kuralı: otomatik yorumun geride bıraktığı elle link (K4)', () => {
  const request = { issueKey: 'KLM-7170' };
  const branch = 'fix/KLM-7170';
  const before = '2026-10-13T09:00:00.000Z';
  const after = '2026-10-15T09:00:00.000Z';
  const builds: WorldBuild[] = [
    { n: 1719, branch },
    { n: 1731, branch },
  ];
  /** Written on the 14th, between `before` and `after`. */
  const automatic = template(1731, 'KLM-7170');
  const person = installLink(1719, 'KLM-7170', { at: before });
  const asked = (refs: BitriseRef[], world: WorldBuild[] = builds) => {
    const { decision } = select({ builds: world, refs, request });
    return decision.questionReason;
  };

  it('KLM-7170: aynı dalın eski build’ini gösteren eski yorum soru açmaz, söylenir', () => {
    for (const link of [person, buildLink(1719, 'KLM-7170', { at: before })])
      expect(outcome(select({ builds, refs: [link, automatic], request }))).toEqual(
        picked(1731, 'issue', ['yorumdakinden_yeni', 1719]),
      );
    // Dalda ikisinden de yeni build varsa numaralar tek uyarıdadır.
    const newest = [...builds, { n: 1740, branch }];
    expect(outcome(select({ builds: newest, refs: [person, automatic], request }))).toEqual(
      picked(1740, 'issue', ['yorumdakinden_yeni', 1731, 1719]),
    );
    const related = [person, automatic].map((ref) => ({ ...ref, relation: 'related' as const }));
    expect(outcome(select({ builds, refs: related, request }))).toEqual(
      picked(1731, 'related', ['yorumdakinden_yeni', 1719]),
    );
  });

  it('build’i bulunamayan ya da tarihi bilinmeyen link sorulur', () => {
    expect(asked([person, automatic], builds.slice(1))).toBe('insan_yorumu');
    expect(asked([{ ...person, at: null }, automatic])).toBe('insan_yorumu');
    expect(asked([person, { ...automatic, at: null }])).toBe('insan_yorumu');
  });

  it('üretime ya da paketi bilinmeyen dosyaya giden link, eski olsa da sorulur', () => {
    const world = (first: Partial<WorldBuild>) => [{ n: 1719, branch, ...first }, builds[1]!];
    for (const first of [
      { pkg: 'com.example.store', workflow: PRODUCTION_FLOW },
      { artifacts: [apk(1719, null)] },
      { pkg: null },
      { status: 'failed' as const, artifacts: [apk(1719, 'com.example.shop.test')] },
    ])
      expect(asked([person, automatic], world(first)), JSON.stringify(first)).toBe('insan_yorumu');
    // Build linkinde build bulunur, ama hatalıysa ya da APK'sı silinmişse paketi görülemez.
    for (const first of [{ pkg: null }, { status: 'failed' as const }])
      expect(
        asked([buildLink(1719, 'KLM-7170', { at: before }), automatic], world(first)),
        JSON.stringify(first),
      ).toBe('insan_yorumu');
    // Aynı build'in test dosyasını otomatik yorum, üretim dosyasını kişi göstermiş.
    const twoFiles = world({
      artifacts: [
        apk(1719, 'com.example.shop.test'),
        apk(1719, 'com.example.store', 'file-uretim'),
      ],
    });
    expect(
      asked(
        [
          { ...person, artifactSlug: 'file-uretim' },
          template(1719, 'KLM-7170', { at: before }),
          automatic,
        ],
        twoFiles,
      ),
    ).toBe('insan_yorumu');
  });

  it('geride bırakan otomatik build kurulamıyorsa sorulur; kişinin build’i seçenektir', () => {
    const testApk = apk(1731, 'com.example.shop.test', 'file-test');
    for (const second of [
      { pkg: null },
      { status: 'failed' as const },
      { status: 'running' as const },
      { pkg: 'com.example.store', workflow: PRODUCTION_FLOW },
      { artifacts: [apk(1731, null)] },
      // Yorumun gösterdiği dosya üretim; aynı build'de test dosyasının da olması yetmez.
      { artifacts: [testApk, apk(1731, 'com.example.store')] },
    ]) {
      const world = [builds[0]!, { ...builds[1]!, ...second }];
      for (const link of [person, buildLink(1719, 'KLM-7170', { at: before })]) {
        const { decision } = select({ builds: world, refs: [link, automatic], request });
        expect(decision.questionReason, JSON.stringify(second)).toBe('insan_yorumu');
        expect(decision.candidates).toContainEqual(
          expect.objectContaining({ buildNumber: 1719, installable: true }),
        );
      }
    }
  });

  it('birden çok otomatik yorumdan kurulabilir olan biri yeter; en yenisinden başlanır', () => {
    const world = [...builds, { n: 1740, branch, status: 'failed' as const }];
    const newest = template(1740, 'KLM-7170');
    expect(outcome(select({ builds: world, refs: [person, automatic, newest], request }))).toEqual(
      picked(1731, 'issue', ['yorumdakinden_yeni', 1719], ['guncel_olmayabilir', 1740]),
    );
    // Kurulabilir ilk otomatik build bulununca durulur: aradakilerin dosyaları okunmaz.
    const opened = (last: Partial<WorldBuild>) => {
      const result = select({
        builds: [...builds, { n: 1725, branch }, { n: 1740, branch, ...last }],
        refs: [person, template(1725, 'KLM-7170'), automatic, newest],
        request,
      });
      return {
        code: result.decision.code,
        files: result.reads.flatMap((read) => (read.kind === 'artifacts' ? [read.buildSlug] : [])),
      };
    };
    expect(opened({})).toEqual({ code: 'secildi', files: [1740, 1719].map(buildId) });
    // Link #1731'in gerisinde. En yeni yorumun APK'sı yoksa sonuç kişi hiç yazmamış gibidir.
    expect(opened({ pkg: null })).toEqual({
      code: 'artifact_yok',
      files: [1740, 1719, 1731].map(buildId),
    });
  });

  it('başka daldaki, dalı bilinmeyen ya da daha yeni numaralı link sorulur', () => {
    const other = [{ n: 1719, branch: 'feature/KLM-7170' }, builds[1]!];
    expect(asked([person, automatic], other)).toBe('insan_yorumu');
    const unknown = builds.map((build) => ({ ...build, branch: null }));
    expect(asked([person, automatic], unknown)).toBe('insan_yorumu');
    const newer = [...builds, { n: 1740, branch }];
    const link = installLink(1740, 'KLM-7170', { at: before });
    expect(asked([link, automatic], newer)).toBe('insan_yorumu');
  });

  it('otomatik yorumdan sonra ya da onunla aynı anda yazılan link sorulur', () => {
    for (const at of [after, automatic.at])
      expect(asked([{ ...person, at }, automatic])).toBe('insan_yorumu');
    // Aynı eski build otomatik yorumdan sonra bir daha gösterilmişse bu bir tercihtir.
    expect(asked([person, automatic, { ...person, at: after }])).toBe('insan_yorumu');
  });

  it('koşulları tek bir otomatik yorum birlikte sağlamalı; sorulacak tek link yeter', () => {
    const world = [...builds, { n: 1700, branch }];
    // Yeni numaralı yorum önce, sonra yazılan yorum eski numaralı.
    const split = [
      { ...automatic, at: '2026-10-12T09:00:00.000Z' },
      person,
      template(1700, 'KLM-7170', { at: after }),
    ];
    expect(asked(split, world)).toBe('insan_yorumu');
    const two = select({
      builds: world,
      refs: [person, installLink(1700, 'KLM-7170', { at: after }), automatic],
      request,
    });
    expect(two.decision.questionReason).toBe('insan_yorumu');
    expect(two.decision.candidates.map(({ buildNumber }) => buildNumber)).toEqual([
      1731, 1719, 1700,
    ]);
  });
});

describe('seçim kuralı: paket, platform ve uygulama', () => {
  it('linklerin hepsi izin dışı paketse sorulur; daldaki test build’i seçenek olarak gelir', () => {
    const { decision } = select({
      builds: KLM_7008,
      refs: [installLink(1410, 'KLM-7008')],
      request: { issueKey: 'KLM-7008' },
    });
    expect(decision).toMatchObject({ code: 'secim_gerekli', questionReason: 'yalniz_uretim' });
    expect(decision.candidates.map((c) => [c.buildNumber, c.origin, c.installable])).toEqual([
      [1612, 'branch', true],
      [1410, 'manual', false],
    ]);
  });

  it('izin dışı link otomatik yorumdaysa elenir ve söylenir; elle yazılmışsa sorulur', () => {
    const answer = (link: typeof template, test: number) =>
      select({
        builds: KLM_7008,
        refs: [link(1410, 'KLM-7008'), link(test, 'KLM-7008')],
        request: { issueKey: 'KLM-7008' },
      });
    expect(outcome(answer(template, 1409))).toEqual(
      picked(1612, 'issue', ['uretim_linki_atlandi', 1410], ['yorumdakinden_yeni', 1409]),
    );
    for (const test of [1409, 1612])
      expect(answer(buildLink, test).decision.questionReason).toBe('insan_yorumu');
  });

  it('paketi okunamayan APK kurulmaz', () => {
    const builds = [{ n: 10, branch: 'feature/XYZ-1', artifacts: [apk(10, null)] }];
    const request = { issueKey: 'XYZ-1' };
    expect(select({ builds, refs: [template(10, 'XYZ-1')], request }).decision.questionReason).toBe(
      'yalniz_uretim',
    );
    expect(outcome(select({ builds, request: { ...request, buildNumber: 10 } }))).toEqual(
      refused('uretim_paketi'),
    );
    expect(outcome(select({ builds, request }))).toEqual(refused('build_yok'));
  });

  it('build’de birden çok dosya varsa linkteki dosyanın paketine bakılır', () => {
    const builds = [
      {
        n: 10,
        branch: 'feature/XYZ-1',
        artifacts: [
          { ...apk(10, null, 'mapping-0001'), kind: 'other' as const },
          apk(10, 'com.example.store', 'production-0001'),
          apk(10, 'com.example.shop.test'),
        ],
      },
    ];
    const request = { issueKey: 'XYZ-1' };
    const good = select({ builds, refs: [template(10, 'XYZ-1')], request }).decision;
    expect(good.picked?.artifact.artifactSlug).toBe(artifactId(10));
    const bad = select({
      builds,
      refs: [installLink(10, 'XYZ-1', { artifactSlug: 'production-0001' })],
      request,
    }).decision;
    expect(bad.questionReason).toBe('yalniz_uretim');
  });

  it('tanımlı olmayan uygulama elenir', () => {
    const unknown = template(1, 'XYZ-1', { appSlug: 'aaaabbbbccccdddd' });
    const request = { issueKey: 'XYZ-1' };
    const builds = [{ n: 10, branch: 'feature/XYZ-1' }];
    const only = select({ builds, refs: [unknown], request });
    expect(outcome(only)).toEqual(refused('izinsiz_uygulama'));
    expect(only.reads).toEqual([]);
    expect(outcome(select({ builds, refs: [unknown, template(10, 'XYZ-1')], request }))).toEqual(
      picked(10, 'issue', ['baska_uygulama_atlandi']),
    );
    // Kullanıcının verdiği numara bu elemeyi atlatmaz.
    expect(
      outcome(select({ builds, refs: [unknown], request: { ...request, buildNumber: 10 } })),
    ).toEqual(refused('izinsiz_uygulama'));
  });

  it('platform: ios reddedilir; android istenirse iOS linkine rağmen işin dalına bakılır', () => {
    const builds = [{ n: 10, branch: 'feature/XYZ-1' }];
    const refs = [template(500, 'XYZ-1', { appSlug: IOS_APP })];
    const ios = select({ builds, refs, request: { issueKey: 'XYZ-1', platform: 'ios' } });
    expect(outcome(ios)).toEqual(refused('platform_desteklenmiyor'));
    expect(ios.reads).toEqual([]);
    expect(
      outcome(select({ builds, refs, request: { issueKey: 'XYZ-1', platform: 'android' } })),
    ).toEqual(picked(10, 'branch', ['ios_desteklenmiyor'], ['link_yok_daldan']));
    // Android uygulaması tanımlı değilse hiçbir şey aranmaz.
    expect(
      outcome(select({ builds, definitions: [DEFINITIONS[1]!], request: { issueKey: 'XYZ-1' } })),
    ).toEqual(refused('platform_desteklenmiyor'));
  });
});

describe('seçim kuralı: yalnız iOS linki olan iş, platform: android (K4)', () => {
  const request = { issueKey: 'XYZ-1', platform: 'android' as const };
  const ios = template(500, 'XYZ-1', { appSlug: IOS_APP });
  const asked = (builds: WorldBuild[], more: Partial<Parameters<typeof select>[0]> = {}) =>
    select({ builds, refs: [ios], request, ...more });

  it('kendi dallarında build yoksa neden iOS’tur: platform verilmemiş istekle aynı sonuç', () => {
    const other = template(1, 'XYZ-1', { appSlug: 'aaaabbbbccccdddd' });
    for (const refs of [[ios], [ios, other], [{ ...ios, relation: 'related' as const }]])
      for (const incomplete of [false, true]) {
        const android = asked([], { refs, incomplete });
        const unsaid = asked([], { refs, incomplete, request: { issueKey: 'XYZ-1' } });
        expect(android.decision.code).toBe('platform_desteklenmiyor');
        expect(android.decision).toEqual(unsaid.decision);
        // Önce işin bütün kendi dallarına bakılır; platform verilmediyse hiçbir şey okunmaz.
        expect(android.reads.map((read) => 'branch' in read && read.branch)).toEqual([
          'feature/XYZ-1',
          'fix/XYZ-1',
          'bugfix/XYZ-1',
        ]);
        expect(unsaid.reads).toEqual([]);
      }
  });

  it('dalda Android build’i varsa seçilir; hatalı ya da APK’sızsa neden değişmez', () => {
    const branch = 'fix/XYZ-1';
    expect(outcome(asked([{ n: 10, branch }]))).toEqual(
      picked(10, 'branch', ['ios_desteklenmiyor'], ['link_yok_daldan']),
    );
    expect(outcome(asked([{ n: 10, branch, status: 'failed' }]))).toEqual(
      refused('basarili_build_yok', ['ios_desteklenmiyor']),
    );
    expect(outcome(asked([{ n: 10, branch, pkg: null }]))).toEqual(
      refused('artifact_yok', ['ios_desteklenmiyor']),
    );
  });

  it('iOS linki yoksa ya da Android linki de varsa sonuç yine build_yok', () => {
    expect(outcome(asked([], { refs: [] }))).toEqual(refused('build_yok'));
    expect(outcome(asked([], { refs: [ios, template(10, 'XYZ-1')] }))).toEqual(
      refused('build_yok', ['ios_desteklenmiyor']),
    );
    // Kullanıcının verdiği numara yoksa neden numaradır.
    expect(outcome(asked([], { request: { ...request, buildNumber: 10 } }))).toEqual(
      refused('build_yok', ['ios_desteklenmiyor']),
    );
  });
});

describe('seçim kuralı: dallar ve güncellik', () => {
  const related = (n: number, key: string) => template(n, key, { relation: 'related' });

  it('bağlı işlerden farklı dallar gelirse sorulur; aynı daldan gelirse seçilir', () => {
    const builds = [
      { n: 10, branch: 'feature/KLM-1' },
      { n: 20, branch: 'feature/KLM-2' },
      { n: 21, branch: 'feature/KLM-2' },
    ];
    const request = { issueKey: 'QA-1' };
    const { decision } = select({
      builds,
      refs: [related(10, 'KLM-1'), related(20, 'KLM-2')],
      request,
    });
    expect(decision.questionReason).toBe('bagli_isler_farkli');
    expect(decision.candidates.map((c) => [c.buildNumber, c.branch, c.origin, c.issueKey])).toEqual(
      [
        [21, 'feature/KLM-2', 'branch', null],
        [20, 'feature/KLM-2', 'template', 'KLM-2'],
        [10, 'feature/KLM-1', 'template', 'KLM-1'],
      ],
    );
    expect(
      outcome(
        select({
          builds,
          refs: [related(20, 'KLM-2'), { ...related(21, 'KLM-2'), issueKey: 'KLM-3' }],
          request,
        }),
      ),
    ).toEqual(picked(21, 'related', ['farkli_dal']));
  });

  it('bağlı işlerden birinin yalnız üretim linki varsa sorulmaz', () => {
    const builds = [
      { n: 10, branch: 'feature/KLM-1' },
      { n: 20, branch: 'feature/KLM-2', pkg: 'com.example.store' },
    ];
    expect(
      outcome(
        select({
          builds,
          refs: [related(10, 'KLM-1'), related(20, 'KLM-2')],
          request: { issueKey: 'QA-1' },
        }),
      ),
    ).toEqual(picked(10, 'related', ['uretim_linki_atlandi', 20], ['farkli_dal']));
  });

  it('işin kendisinde birden çok dal varsa en büyük numara seçilir ve söylenir', () => {
    expect(
      outcome(
        select({
          builds: [
            { n: 10, branch: 'feature/XYZ-1' },
            { n: 20, branch: 'bugfix/XYZ-1' },
          ],
          refs: [template(10, 'XYZ-1'), template(20, 'XYZ-1', { branchKey: null })],
          request: { issueKey: 'XYZ-1' },
        }),
      ),
    ).toEqual(picked(20, 'issue', ['farkli_dal']));
  });

  it('linkteki build hatalıysa dalın en yeni başarılısı seçilir', () => {
    const at = (n: number, status: BitriseBuild['status'] = 'success') => ({
      n,
      branch: 'feature/XYZ-1',
      status,
    });
    const request = { issueKey: 'XYZ-1' };
    const refs = [template(100, 'XYZ-1')];
    expect(outcome(select({ builds: [at(90), at(100, 'failed')], refs, request }))).toEqual(
      picked(90, 'issue', ['guncel_olmayabilir', 100]),
    );
    expect(
      outcome(select({ builds: [at(90), at(100, 'failed'), at(105)], refs, request })),
    ).toEqual(picked(105, 'issue', ['yorumdakinden_yeni', 100]));
    expect(outcome(select({ builds: [at(100, 'running')], refs, request }))).toEqual(
      refused('basarili_build_yok'),
    );
  });

  it('daha yeni build’in APK’sı yoksa linkteki seçilir ve söylenir', () => {
    expect(
      outcome(
        select({
          builds: [
            { n: 100, branch: 'feature/XYZ-1' },
            { n: 110, branch: 'feature/XYZ-1', pkg: null },
          ],
          refs: [template(100, 'XYZ-1')],
          request: { issueKey: 'XYZ-1' },
        }),
      ),
    ).toEqual(picked(100, 'issue', ['guncel_olmayabilir', 110]));
  });

  it('aynı commit’in yeniden denenen build’i güncellik uyarısı çıkarmaz', () => {
    const run = (commit: string | null) =>
      outcome(
        select({
          builds: [
            { n: 100, branch: 'feature/XYZ-1', commit: 'abcdef012345' },
            { n: 101, branch: 'feature/XYZ-1', status: 'failed', commit },
          ],
          refs: [template(100, 'XYZ-1')],
          request: { issueKey: 'XYZ-1' },
        }),
      ).warnings;
    expect(run('abcdef0')).toEqual([]);
    expect(run('abcdef9')).toEqual([['guncel_olmayabilir', 101]]);
    expect(run(null)).toEqual([['guncel_olmayabilir', 101]]);
  });

  it('daldaki üretim ve iş akışı bilinmeyen build’ler aday olmaz', () => {
    const branch = 'feature/XYZ-1';
    const request = { issueKey: 'XYZ-1' };
    expect(
      outcome(
        select({
          builds: [
            { n: 1, branch, workflow: PRODUCTION_FLOW },
            { n: 2, branch, workflow: null },
          ],
          request,
        }),
      ),
    ).toEqual(refused('build_yok'));
    expect(
      outcome(
        select({
          builds: [
            { n: 1, branch, status: 'failed' },
            { n: 2, branch, status: 'running' },
          ],
          request,
        }),
      ),
    ).toEqual(refused('basarili_build_yok'));
  });

  it('dalı bilinmeyen build yalnız kendisi olarak değerlendirilir; dalın işinki olmadığı söylenir', () => {
    const result = select({
      builds: [{ n: 5, branch: null }],
      refs: [buildLink(5, 'XYZ-1')],
      request: { issueKey: 'XYZ-1' },
    });
    expect(outcome(result)).toEqual(picked(5, 'issue', ['farkli_dal']));
    expect(result.reads.some((read) => read.kind === 'branch_builds')).toBe(false);
  });

  it('bulunamayan link söylenir; Jira eksik okunduysa her sonuçta söylenir', () => {
    expect(
      outcome(
        select({
          builds: [{ n: 10, branch: 'feature/XYZ-1' }],
          refs: [template(10, 'XYZ-1'), template(9, 'XYZ-1')],
          request: { issueKey: 'XYZ-1' },
          incomplete: true,
        }),
      ),
    ).toEqual(picked(10, 'issue', ['link_build_bulunamadi'], ['jira_eksik_okundu']));
    expect(
      outcome(select({ builds: [], request: { issueKey: 'XYZ-1' }, incomplete: true })),
    ).toEqual(refused('build_yok', ['jira_eksik_okundu']));
  });
});

describe('seçim kuralı: kullanıcının verdiği numara', () => {
  const branch = 'feature/KLM-7008';

  it('insan yorumu ve daha yeni build araması atlanır; güncellik uyarısı kalır', () => {
    expect(
      outcome(
        select({
          builds: [...KLM_7008, { n: 1700, branch, status: 'failed' }],
          refs: [installLink(1410, 'KLM-7008'), template(1409, 'KLM-7008')],
          request: { issueKey: 'KLM-7008', buildNumber: 1409 },
        }),
      ),
    ).toEqual(picked(1409, 'user', ['guncel_olmayabilir', 1700]));
  });

  it('bulunamayan, hatalı, APK’sız ve başka dalın build’i', () => {
    const builds = [
      { n: 1, branch, status: 'failed' as const },
      { n: 2, branch, pkg: null },
      { n: 3, branch: 'feature/BASKA-1' },
    ];
    const ask = (buildNumber: number) =>
      outcome(select({ builds, request: { issueKey: 'KLM-7008', buildNumber } }));
    expect(ask(77)).toEqual(refused('build_yok'));
    expect(ask(1)).toEqual(refused('basarili_build_yok'));
    expect(ask(2)).toEqual(refused('artifact_yok'));
    expect(ask(3)).toEqual(picked(3, 'user', ['farkli_dal']));
  });

  it('numara önce işin bilinen dallarında aranır', () => {
    const { reads } = select({
      builds: KLM_7008,
      refs: [template(1409, 'KLM-7049', { branchKey: 'KLM-7008' })],
      request: { issueKey: 'KLM-7049', buildNumber: 1612 },
    });
    expect(reads[0]).toEqual({
      kind: 'build_number',
      appSlug: ANDROID_APP,
      buildNumber: 1612,
      branches: ['feature/KLM-7008', 'feature/KLM-7049'],
    });
  });
});

describe('seçim kuralı: istek sayısı ve saflık', () => {
  it('çok yorumlu işte build’ler tek tek okunmaz: dal listesi yeter', () => {
    const branch = 'feature/XYZ-1';
    const builds = Array.from({ length: 30 }, (_, i) => ({ n: 100 + i, branch }));
    const result = select({
      builds,
      refs: builds.map(({ n }) => template(n, 'XYZ-1')),
      request: { issueKey: 'XYZ-1' },
    });
    expect(outcome(result)).toEqual(picked(129, 'issue'));
    expect(result.reads.map((read) => read.kind)).toEqual(['branch_builds', 'artifacts']);
  });

  it('en çok 10 aday; insanın gösterdiği build listeden düşmez', () => {
    const builds = Array.from({ length: 14 }, (_, i) => ({
      n: 100 + i,
      branch: `feature/A-${i + 1}`,
    }));
    const { decision } = select({
      builds: [...builds, { n: 1, branch: 'feature/X-1', pkg: 'com.example.store' }],
      refs: [
        ...builds.map(({ n }, i) => template(n, 'XYZ-1', { branchKey: `A-${i + 1}` })),
        installLink(1, 'XYZ-1'),
      ],
      request: { issueKey: 'XYZ-1' },
    });
    expect(decision.candidates).toHaveLength(10);
    expect(decision.candidates.at(-1)).toMatchObject({ buildNumber: 1, origin: 'manual' });
  });

  it('seçilen build sözleşmenin build bilgisine çevrilir', () => {
    const { decision } = select({
      builds: [{ n: 1937, branch: 'feature/XYZ-6940' }],
      refs: [template(1937, 'XYZ-6940')],
      request: { issueKey: 'XYZ-6940' },
    });
    const info = buildInfoOf(decision.picked!);
    expect(AppBuildInfo.parse(info)).toEqual(info);
    expect(info).toEqual({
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
      sizeBytes: 2937,
    });
  });

  it('dosya ağ, saat ve dosya sistemi kullanmaz', () => {
    const source = readFileSync(
      path.join(REPO_ROOT, 'apps/server/src/app-builds/select.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/\bfetch\b|\bDate\b|performance|setTimeout|Math\.random|node:/);
    expect(branchNames(DEFINITIONS[0]!, 'XYZ-1')[0]).toBe('feature/XYZ-1');
  });
});

/* Findings of a review of the rule. */

describe('seçim kuralı: elle gösterilen eski build (B1)', () => {
  const branch = 'feature/XYZ-1';
  const request = { issueKey: 'XYZ-1' };
  const builds = [
    { n: 100, branch },
    { n: 110, branch },
  ];
  const templates = [template(110, 'XYZ-1'), template(100, 'XYZ-1')];

  it('iki otomatik yorumdan eskisini bir kişi de gösterdiyse söylenir; soru açılmaz', () => {
    for (const byHand of [buildLink(100, 'XYZ-1'), installLink(100, 'XYZ-1')])
      expect(outcome(select({ builds, refs: [byHand, ...templates], request }))).toEqual(
        picked(110, 'issue', ['yorumdakinden_yeni', 100]),
      );
    // En yenisini gösteren kişiyle seçim aynı: söylenecek bir şey yok.
    expect(
      outcome(select({ builds, refs: [buildLink(110, 'XYZ-1'), ...templates], request })),
    ).toEqual(picked(110, 'issue'));
  });

  it('daldaki daha yeni build seçilince numaralar tek uyarıda, tekrarsız toplanır', () => {
    expect(
      outcome(
        select({
          builds: [...builds, { n: 112, branch }],
          refs: [
            buildLink(100, 'XYZ-1'),
            installLink(100, 'XYZ-1'),
            buildLink(110, 'XYZ-1'),
            ...templates,
          ],
          request,
        }),
      ),
    ).toEqual(picked(112, 'issue', ['yorumdakinden_yeni', 110, 100]));
  });

  it('otomatik yorum yokken de, başka dalda da geçerli; üretim linki yalnız kendi uyarısında', () => {
    expect(
      outcome(
        select({ builds, refs: [buildLink(110, 'XYZ-1'), buildLink(100, 'XYZ-1')], request }),
      ),
    ).toEqual(picked(110, 'issue', ['yorumdakinden_yeni', 100]));
    expect(
      outcome(
        select({
          builds: [
            { n: 90, branch: 'bugfix/x' },
            { n: 110, branch },
          ],
          refs: [buildLink(110, 'XYZ-1'), buildLink(90, 'XYZ-1')],
          request,
        }),
      ),
    ).toEqual(picked(110, 'issue', ['farkli_dal'], ['yorumdakinden_yeni', 90]));
    expect(
      outcome(
        select({
          builds: [
            ...builds,
            { n: 115, branch, pkg: 'com.example.store', workflow: PRODUCTION_FLOW },
          ],
          refs: [
            template(110, 'XYZ-1'),
            template(115, 'XYZ-1'),
            buildLink(100, 'XYZ-1', { at: '2026-10-13T09:00:00.000Z' }),
          ],
          request,
        }),
      ),
    ).toEqual(picked(110, 'issue', ['uretim_linki_atlandi', 115], ['yorumdakinden_yeni', 100]));
  });
});

describe('seçim kuralı: işin kendi dalından gelmeyen build (B2)', () => {
  it('bağlı işin build’i: işin dalında daha yenisi olsa da seçilir, ama söylenir', () => {
    expect(
      outcome(
        select({
          builds: [
            { n: 1000, branch: 'feature/KLM-1' },
            { n: 2000, branch: 'feature/QA-1' },
          ],
          refs: [template(1000, 'KLM-1', { relation: 'related' })],
          request: { issueKey: 'QA-1' },
        }),
      ),
    ).toEqual(picked(1000, 'related', ['farkli_dal']));
  });

  it('işin tek linki başka bir dala gidiyorsa söylenir', () => {
    expect(
      outcome(
        select({
          builds: [{ n: 10, branch: 'develop' }],
          refs: [template(10, 'XYZ-1', { branchKey: null })],
          request: { issueKey: 'XYZ-1' },
        }),
      ),
    ).toEqual(picked(10, 'issue', ['farkli_dal']));
  });

  it('numarayla seçilen: yalnız işin kendi dalı uyarısızdır', () => {
    const builds = [
      { n: 10, branch: 'feature/KLM-1' },
      { n: 20, branch: 'feature/QA-1' },
      { n: 30, branch: null },
    ];
    const ask = (buildNumber: number) =>
      outcome(
        select({
          builds,
          refs: [template(10, 'KLM-1', { relation: 'related' })],
          request: { issueKey: 'QA-1', buildNumber },
        }),
      );
    expect(ask(10)).toEqual(picked(10, 'user', ['farkli_dal']));
    expect(ask(20)).toEqual(picked(20, 'user'));
    expect(ask(30)).toEqual(picked(30, 'user', ['farkli_dal']));
  });
});

describe('seçim kuralı: öbür dalda kullanılamayan daha yeni build (B5)', () => {
  const request = { issueKey: 'XYZ-1' };
  const own = 'feature/XYZ-1';
  const other = 'bugfix/XYZ-1';
  const refs = [template(120, 'XYZ-1', { branchKey: null }), template(100, 'XYZ-1')];

  it('öbür dalın otomatik yorumundaki en yeni build hatalı ya da sürüyorsa söylenir', () => {
    for (const status of ['failed', 'running'] as const)
      expect(
        outcome(
          select({
            builds: [
              { n: 100, branch: own },
              { n: 120, branch: other, status },
            ],
            refs,
            request,
          }),
        ),
      ).toEqual(picked(100, 'issue', ['farkli_dal'], ['guncel_olmayabilir', 120]));
  });

  it('öbür dalın linki verilmemiş yeni build’i de; üretim linki yalnız kendi uyarısında', () => {
    expect(
      outcome(
        select({
          builds: [
            { n: 90, branch: other },
            { n: 100, branch: own },
            { n: 120, branch: other, pkg: 'com.example.store' },
            { n: 130, branch: other, status: 'failed' },
          ],
          refs: [...refs, template(90, 'XYZ-1', { branchKey: null })],
          request,
        }),
      ),
    ).toEqual(
      picked(
        100,
        'issue',
        ['uretim_linki_atlandi', 120],
        ['farkli_dal'],
        ['guncel_olmayabilir', 130],
      ),
    );
  });
});

describe('seçim kuralı: bağlı işin bulunamayan build’i (B6)', () => {
  const request = { issueKey: 'QA-1' };
  const builds = [{ n: 10, branch: 'feature/KLM-1' }];
  const related = (n: number, key: string, more: Partial<BitriseRef> = {}) =>
    template(n, key, { relation: 'related', ...more });
  const manual = (n: number, key: string) => installLink(n, key, { relation: 'related' });

  it('başka bir bağlı işin build’i bulunamazsa sorulur; dalı bilinmiyorsa da', () => {
    for (const lost of [related(20, 'KLM-2'), related(20, 'KLM-2', { branchKey: null })]) {
      const { decision } = select({ builds, refs: [related(10, 'KLM-1'), lost], request });
      expect(decision).toMatchObject({
        code: 'secim_gerekli',
        questionReason: 'bagli_isler_farkli',
        picked: null,
      });
      expect(
        decision.candidates.map((c) => [c.buildNumber, c.status, c.issueKey, c.installable]),
      ).toEqual([
        [10, 'success', 'KLM-1', true],
        [null, 'missing', 'KLM-2', false],
      ]);
    }
  });

  it('kayıp build’i seçilen işin kendisi de göstermiş olsa, yalnız ona dayanan iş için sorulur', () => {
    const { decision } = select({
      builds,
      refs: [related(10, 'KLM-1'), manual(9, 'KLM-1'), manual(9, 'KLM-2')],
      request,
    });
    // `manual` yanında otomatik yorum var: bu neden önce gelir.
    expect(decision.questionReason).toBe('insan_yorumu');
    expect(
      select({
        builds,
        refs: [
          buildLink(10, 'KLM-1', { relation: 'related' }),
          manual(9, 'KLM-1'),
          manual(9, 'KLM-2'),
        ],
        request,
      }).decision.questionReason,
    ).toBe('bagli_isler_farkli');
  });

  it('aynı işin silinmiş eski build’i ve aynı dalın kayıp build’i soru çıkarmaz', () => {
    for (const lost of [
      related(9, 'KLM-1'),
      related(9, 'KLM-1', { branchKey: null }),
      related(9, 'KLM-3', { branchKey: 'KLM-1' }),
    ])
      expect(outcome(select({ builds, refs: [related(10, 'KLM-1'), lost], request }))).toEqual(
        picked(10, 'related', ['link_build_bulunamadi'], ['farkli_dal']),
      );
  });

  it('bulunan build kullanılamıyor, öbür işinki kayıpsa da sorulur', () => {
    for (const state of [{ status: 'failed' as const }, { pkg: null }]) {
      const { decision } = select({
        builds: [{ n: 10, branch: 'feature/KLM-1', ...state }],
        refs: [related(10, 'KLM-1'), related(20, 'KLM-2')],
        request,
      });
      expect(decision.questionReason).toBe('bagli_isler_farkli');
      expect(decision.candidates.map((c) => c.installable)).toEqual([false, false]);
    }
  });

  it('işin kendi linkleri için sorulmaz; hiç bulunan build yoksa sonuç build_yok', () => {
    expect(
      outcome(
        select({
          builds: [{ n: 10, branch: 'feature/QA-1' }],
          refs: [template(10, 'QA-1'), template(20, 'QA-1', { branchKey: 'KLM-2' })],
          request,
        }),
      ),
    ).toEqual(picked(10, 'issue', ['link_build_bulunamadi']));
    expect(
      outcome(select({ builds: [], refs: [related(10, 'KLM-1'), related(20, 'KLM-2')], request }))
        .code,
    ).toBe('build_yok');
  });
});

describe('seçim kuralı: çok sayıda link (S2)', () => {
  const branch = 'feature/XYZ-1';
  const request = { issueKey: 'XYZ-1' };
  /** One call of the rule, without the driver above: its own checks are slow on this many. */
  const firstStep = (refs: BitriseRef[]) => {
    const from = performance.now();
    const step = selectBuild({
      definitions: DEFINITIONS,
      request,
      refs,
      refsIncomplete: false,
      facts: emptyFacts(),
    });
    return { step, ms: performance.now() - from };
  };

  it('40.000 farklı link sunucuyu bekletmez; en çok 200 hedef okunur', () => {
    for (const link of [buildLink, installLink]) {
      const { step, ms } = firstStep(
        Array.from({ length: 40_000 }, (_, i) => link(100_000 + i, 'XYZ-1')),
      );
      expect(step.kind === 'read' && step.reads.length).toBe(200);
      // Bol sınır: doğrusal kod milisaniyeler, eski karesel denetim yaklaşık 7 saniye sürer.
      expect(ms).toBeLessThan(2000);
    }
  });

  it('en yeni yorumlardan 200 hedef kalır; düşen hedef "eksik okundu" uyarısı çıkarır', () => {
    const recent = Array.from({ length: 200 }, (_, i) => buildLink(1000 + i, 'XYZ-1'));
    const old = buildLink(9999, 'XYZ-1', { at: '2020-01-01T00:00:00.000Z' });
    const description = buildLink(9998, 'XYZ-1', { at: null });
    const builds = [
      ...recent.map((_, i) => ({ n: 1000 + i, branch })),
      { n: 9999, branch: 'bugfix/x' },
      { n: 9998, branch: 'bugfix/x' },
    ];
    // Sıraya değil yorumun zamanına bakılır: eski olanlar listenin başında.
    const { decision, reads } = select({ builds, refs: [old, description, ...recent], request });
    expect(decision.picked?.build.buildNumber).toBe(1199);
    expect(decision.warnings.map(({ code }) => code)).toContain('jira_eksik_okundu');
    expect(reads.filter((read) => read.kind === 'build')).toHaveLength(200);
  });

  it('tekrarlar ve başka uygulamanın linkleri sınırdan sayılmaz', () => {
    const ios = Array.from({ length: 300 }, (_, i) =>
      template(5000 + i, 'XYZ-1', { appSlug: IOS_APP }),
    );
    const repeated = Array.from({ length: 300 }, () => [
      template(100, 'XYZ-1'),
      buildLink(100, 'XYZ-1'),
      installLink(100, 'XYZ-1'),
    ]).flat();
    expect(
      outcome(
        select({
          builds: [
            { n: 90, branch },
            { n: 100, branch },
          ],
          refs: [
            ...ios,
            ...repeated,
            template(90, 'XYZ-1', { at: '2020-01-01T00:00:00.000Z' }),
            buildLink(90, 'XYZ-1', { at: '2020-01-01T00:00:00.000Z' }),
          ],
          request,
        }),
      ),
    ).toEqual(picked(100, 'issue', ['ios_desteklenmiyor'], ['yorumdakinden_yeni', 90]));
  });
});

describe('seçim kuralı: işin kendi dalları (K4)', () => {
  const request = { issueKey: 'XYZ-1' };
  const main = 'feature/XYZ-1';
  const fix = 'fix/XYZ-1';
  const bugfix = 'bugfix/XYZ-1';

  it('fix/ ve bugfix/ dalından gelen build uyarısızdır; başka işin fix/ dalı değildir', () => {
    const builds = [
      { n: 10, branch: fix },
      { n: 20, branch: bugfix },
      { n: 30, branch: 'fix/XYZ-2' },
    ];
    for (const [n, warnings] of [
      [10, []],
      [20, []],
      [30, [['farkli_dal']]],
    ] as const) {
      const linked = select({ builds, refs: [template(n, 'XYZ-1')], request });
      expect(outcome(linked)).toEqual(picked(n, 'issue', ...warnings.map((w) => [...w])));
      const numbered = select({ builds, request: { ...request, buildNumber: n } });
      expect(outcome(numbered)).toEqual(picked(n, 'user', ...warnings.map((w) => [...w])));
    }
  });

  it('link yok: işin bütün kendi dalları ilk adımda birlikte istenir', () => {
    const first = selectBuild({
      definitions: DEFINITIONS,
      request,
      refs: [],
      refsIncomplete: false,
      facts: emptyFacts(),
    });
    expect(first).toEqual({
      kind: 'read',
      reads: [main, fix, bugfix].map((branch) => ({
        kind: 'branch_builds',
        appSlug: ANDROID_APP,
        branch,
      })),
    });
    for (const branch of [main, fix, bugfix]) {
      const result = select({ builds: [{ n: 10, branch }], request });
      expect(outcome(result)).toEqual(picked(10, 'branch', ['link_yok_daldan']));
      expect(result.reads).toHaveLength(4);
    }
    // Asıl daldaki build üretimse orada test build'i yoktur.
    const production = select({
      builds: [
        { n: 10, branch: fix },
        { n: 5, branch: main, pkg: 'com.example.store' },
        { n: 21, branch: main, workflow: PRODUCTION_FLOW },
      ],
      request,
    });
    expect(outcome(production)).toEqual(picked(10, 'branch', ['link_yok_daldan']));
  });

  it('link yok, asıl dalda da fix/ dalında da build var: numara karar verir, dal değil', () => {
    const answer = (onMain: Partial<WorldBuild>, onFix: Partial<WorldBuild>) =>
      outcome(
        select({
          builds: [
            { n: 10, branch: main, ...onMain },
            { n: 20, branch: fix, ...onFix },
          ],
          request,
        }),
      );
    const found = ['link_yok_daldan'];
    expect(answer({}, {})).toEqual(picked(20, 'branch', found, ['farkli_dal']));
    expect(answer({ n: 30 }, {})).toEqual(picked(30, 'branch', found, ['farkli_dal']));
    // Yalnız hatalı ya da süren build kurulabilir olanı engellemez; daha yeniyse söylenir.
    for (const status of ['failed', 'running'] as const) {
      expect(answer({ status }, {})).toEqual(picked(20, 'branch', found));
      expect(answer({ n: 30, status }, {})).toEqual(
        picked(20, 'branch', found, ['guncel_olmayabilir', 30]),
      );
      expect(answer({}, { status })).toEqual(
        picked(10, 'branch', found, ['guncel_olmayabilir', 20]),
      );
    }
    // APK'sı silinmiş build daha yeniyse eskisine sessizce inilmez; daha eskiyse önemi yoktur.
    expect(answer({ pkg: null }, {})).toEqual(picked(20, 'branch', found));
    expect(answer({ n: 30, pkg: null }, {})).toEqual(refused('artifact_yok'));
    expect(answer({}, { pkg: null })).toEqual(refused('artifact_yok'));
  });

  it('link yok, iki kendi dalında da kurulabilir build var: en büyük numara ve "farklı dal"', () => {
    for (const [older, newest] of [
      [fix, bugfix],
      [bugfix, fix],
    ] as const) {
      const two = select({
        builds: [
          { n: 10, branch: older },
          { n: 20, branch: newest },
          { n: 5, branch: newest },
        ],
        request,
      });
      expect(outcome(two)).toEqual(picked(20, 'branch', ['link_yok_daldan'], ['farkli_dal']));
      expect(two.decision.picked?.build.branch).toBe(newest);
    }
    // Öbür dalda kurulabilir build yoksa seçenek de yoktur; yenisi hatalıysa söylenir.
    const one = select({
      builds: [
        { n: 10, branch: fix },
        { n: 20, branch: bugfix, status: 'failed' },
      ],
      request,
    });
    expect(outcome(one)).toEqual(
      picked(10, 'branch', ['link_yok_daldan'], ['guncel_olmayabilir', 20]),
    );
  });

  it('link yok, öbür dallarda da kurulabilir build yok: neden ayrı ayrı söylenir', () => {
    const code = (...builds: WorldBuild[]) => outcome(select({ builds, request }));
    expect(code()).toEqual(refused('build_yok'));
    expect(code({ n: 10, branch: fix, status: 'running' })).toEqual(refused('basarili_build_yok'));
    expect(code({ n: 10, branch: bugfix, pkg: null })).toEqual(refused('artifact_yok'));
    // En yeni build'in dosyası silinmişse öbür dalın eskisine sessizce inilmez.
    expect(code({ n: 10, branch: fix }, { n: 20, branch: bugfix, pkg: null })).toEqual(
      refused('artifact_yok'),
    );
  });

  it('kurulum linkinin build’i yalnız sorulan işin öbür dallarında aranır; numarayla aramada hiç', () => {
    const searched = (refs: BitriseRef[], more: Partial<SelectionRequest> = {}) =>
      select({ builds: [], refs, request: { ...request, ...more } }).reads.flatMap((read) =>
        read.kind === 'artifact_build' || read.kind === 'build_number' ? [read.branches] : [],
      );
    expect(searched([installLink(10, 'XYZ-1')])).toEqual([[main, fix, bugfix]]);
    expect(searched([installLink(10, 'XYZ-2', { relation: 'related' })])).toEqual([
      ['feature/XYZ-2', main, fix, bugfix],
    ]);
    // Numara süzgeci build'i tek istekte bulur; öbür dallar yalnız istek ekler.
    expect(searched([], { buildNumber: 10 })).toEqual([[main]]);
  });
});
