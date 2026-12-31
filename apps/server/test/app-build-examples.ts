/*
 * Example issues as one table: `resolve.ts` and the endpoint are both held to it. Every key, build
 * number, id, commit and address is made up.
 */
import type { AppResolveResponse } from '@studio/contracts';
import { bitriseLinksOf } from '../src/app-builds/links.ts';
import type { SelectionRequest } from '../src/app-builds/select.ts';
import type { BitriseRef } from '../src/app-builds/types.ts';
import { mockArtifactSlug, mockBuildSlug } from '../../../tests/fixtures/bitrise-mock/server.ts';
import type { MockBuild } from '../../../tests/fixtures/bitrise-mock/server.ts';
import {
  ANDROID_APP,
  IOS_APP,
  SITE,
  adf,
  installUrl,
  manualComment,
  para,
  templateComment,
  text,
} from './app-build-helpers.ts';

/** The link of Bitrise's automatic comment. */
export const template = (n: number, key: string, more: Partial<BitriseRef> = {}): BitriseRef => ({
  appSlug: ANDROID_APP,
  buildSlug: mockBuildSlug(n),
  artifactSlug: mockArtifactSlug(n),
  kind: 'template',
  at: '2026-10-14T09:00:00.000Z',
  issueKey: key,
  relation: 'issue',
  branchKey: key,
  ...more,
});
/** A person's install link: the build is not in it. */
export const installLink = (n: number, key: string, more: Partial<BitriseRef> = {}): BitriseRef =>
  template(n, key, { kind: 'manual', buildSlug: null, branchKey: null, ...more });

/** What an example is about: everything but the build's details and the candidate list. */
export const outcomeOf = (result: AppResolveResponse) => ({
  code: result.code,
  build: result.build?.buildNumber ?? null,
  source: result.source,
  warnings: result.warnings.map(({ code, buildNumbers }) => [code, ...buildNumbers]),
});
export type Outcome = ReturnType<typeof outcomeOf>;

export const picked = (
  build: number,
  source: NonNullable<Outcome['source']>,
  ...warnings: Outcome['warnings']
): Outcome => ({ code: 'secildi', build, source, warnings });
export const refused = (code: Outcome['code'], ...warnings: Outcome['warnings']): Outcome => ({
  code,
  build: null,
  source: null,
  warnings,
});

/** KLM-7008's branch in Bitrise: two test builds, a production build in between. */
export const KLM_7008: MockBuild[] = [
  { number: 1409, branch: 'feature/KLM-7008' },
  {
    number: 1410,
    branch: 'feature/KLM-7008',
    workflow: 'deploy-to-bitrise-production',
    commit: null,
    artifacts: [{ slug: mockArtifactSlug(1410), packageName: 'com.example.shop' }],
  },
  { number: 1612, branch: 'feature/KLM-7008' },
];
export const XYZ_6940: MockBuild[] = [{ number: 1937, branch: 'feature/XYZ-6940' }];
const KLM_7180 = 'feature/KLM-7180';

/** A person sends the reader to the production build of another issue's branch. */
export const KLM_7049_REFS = [
  installLink(1410, 'KLM-7049'),
  template(1409, 'KLM-7049', { branchKey: 'KLM-7008' }),
];

/**
 * The same issue once more: an account the definition file does not name wrote the comment
 * that looks automatic, so nothing in the issue is automatic. Both comments are of one minute.
 */
export const KLM_7049_BY_HAND_REFS: BitriseRef[] = [
  templateComment({
    build: mockBuildSlug(1409),
    artifact: mockArtifactSlug(1409),
    key: 'KLM-7008',
  }),
  manualComment(installUrl(mockArtifactSlug(1410))),
].flatMap((body) =>
  bitriseLinksOf(body, {
    site: { origin: SITE, basePath: '' },
    allowTemplate: false,
  }).links.map((link) => ({
    ...link,
    at: '2026-10-14T09:00:00.000Z',
    issueKey: 'KLM-7049',
    relation: 'issue' as const,
  })),
);

/** What the link reader leaves of a comment whose link only looks like Bitrise's. */
const fakeAddressRefs = (): BitriseRef[] => {
  const fake = `https://app.bitrise.io.ornek.com/app/${ANDROID_APP}/build/${mockBuildSlug(1937)}`;
  const { links } = bitriseLinksOf(adf(para(text(fake, fake))), {
    site: { origin: SITE, basePath: '' },
    allowTemplate: true,
  });
  return links.map((link) => ({ ...link, at: null, issueKey: 'XYZ-1', relation: 'issue' }));
};

export interface Example {
  name: string;
  builds: MockBuild[];
  refs: BitriseRef[];
  request: SelectionRequest;
  expected: Outcome;
}

export const EXAMPLES: Example[] = [
  {
    name: 'XYZ-6940: tek şablon yorum → #1937, uyarı yok',
    builds: XYZ_6940,
    refs: [template(1937, 'XYZ-6940')],
    request: { issueKey: 'XYZ-6940' },
    expected: picked(1937, 'issue'),
  },
  {
    name: 'KLM-7180: daldaki daha yeni iki build hatalı → #1850 ve "güncel olmayabilir"',
    builds: [
      { number: 1850, branch: KLM_7180 },
      { number: 1910, branch: KLM_7180, status: 2 },
      { number: 1934, branch: KLM_7180, status: 2 },
    ],
    refs: [template(1850, 'KLM-7180')],
    request: { issueKey: 'KLM-7180' },
    expected: picked(1850, 'issue', ['guncel_olmayabilir', 1934, 1910]),
  },
  {
    name: 'KLM-7008: yorum #1409 → #1612 ve "yorumdakinden yeni"',
    builds: KLM_7008,
    refs: [template(1409, 'KLM-7008')],
    request: { issueKey: 'KLM-7008' },
    expected: picked(1612, 'issue', ['yorumdakinden_yeni', 1409]),
  },
  {
    name: 'KLM-7049: üretime yönlendiren insan yorumu → soru',
    builds: KLM_7008,
    refs: KLM_7049_REFS,
    request: { issueKey: 'KLM-7049' },
    expected: refused('secim_gerekli'),
  },
  {
    name: 'KLM-7049: soruya cevap üretim build’i → uretim_paketi',
    builds: KLM_7008,
    refs: KLM_7049_REFS,
    request: { issueKey: 'KLM-7049', buildNumber: 1410 },
    expected: refused('uretim_paketi'),
  },
  {
    name: 'KLM-7049: soruya cevap test build’i → o build',
    builds: KLM_7008,
    refs: KLM_7049_REFS,
    request: { issueKey: 'KLM-7049', buildNumber: 1612 },
    expected: picked(1612, 'user', ['farkli_dal']),
  },
  {
    name: 'KLM-7049, otomatik yorum başka hesaptan: üretime yönlendiren yorum → yine soru',
    builds: KLM_7008,
    refs: KLM_7049_BY_HAND_REFS,
    request: { issueKey: 'KLM-7049' },
    expected: refused('secim_gerekli'),
  },
  {
    name: 'KLM-7049, otomatik yorum başka hesaptan: soruya cevap test build’i → o build',
    builds: KLM_7008,
    refs: KLM_7049_BY_HAND_REFS,
    request: { issueKey: 'KLM-7049', buildNumber: 1612 },
    expected: picked(1612, 'user', ['farkli_dal']),
  },
  {
    name: 'KLM-7170: eski elle link, sonra aynı dalın yeni otomatik yorumu → #1731',
    builds: [
      { number: 1719, branch: 'fix/KLM-7170' },
      { number: 1731, branch: 'fix/KLM-7170' },
    ],
    refs: [
      installLink(1719, 'KLM-7170', { at: '2026-10-13T09:00:00.000Z' }),
      template(1731, 'KLM-7170'),
    ],
    request: { issueKey: 'KLM-7170' },
    expected: picked(1731, 'issue', ['yorumdakinden_yeni', 1719]),
  },
  {
    name: 'ABC-6732 biçimi (Android kimliğiyle): yalnız kurulum linki, build işin dalında',
    builds: [{ number: 1700, branch: 'feature/ABC-6732' }],
    refs: [installLink(1700, 'ABC-6732')],
    request: { issueKey: 'ABC-6732' },
    expected: picked(1700, 'issue'),
  },
  {
    name: 'ABC-6732 biçimi: build başka dalda, uygulamanın son build’leri arasında',
    builds: [{ number: 1700, branch: 'bugfix/x' }],
    refs: [installLink(1700, 'ABC-6732')],
    request: { issueKey: 'ABC-6732' },
    expected: picked(1700, 'issue', ['farkli_dal']),
  },
  {
    name: 'ABC-6732 biçimi: link hiçbir build’e gitmiyor → build_yok, daldaki build tahmin edilmez',
    builds: [{ number: 1650, branch: 'feature/ABC-6732' }],
    refs: [installLink(1700, 'ABC-6732')],
    request: { issueKey: 'ABC-6732' },
    expected: refused('build_yok'),
  },
  {
    name: 'üretim numarası elle: 1410 → uretim_paketi',
    builds: KLM_7008,
    refs: [],
    request: { issueKey: 'KLM-7008', buildNumber: 1410 },
    expected: refused('uretim_paketi'),
  },
  {
    name: 'link yok, dalda başarılı build var → build ve kaynak branch',
    builds: KLM_7008,
    refs: [],
    request: { issueKey: 'KLM-7008' },
    expected: picked(1612, 'branch', ['link_yok_daldan']),
  },
  {
    name: 'link yok, build işin fix/ dalında → o build',
    builds: [{ number: 1700, branch: 'fix/XYZ-1' }],
    refs: [],
    request: { issueKey: 'XYZ-1' },
    expected: picked(1700, 'branch', ['link_yok_daldan']),
  },
  {
    name: 'link yok, asıl dalda eski, fix/ dalında yeni build → yenisi ve "farklı dal"',
    builds: [
      { number: 1690, branch: 'feature/XYZ-1' },
      { number: 1700, branch: 'fix/XYZ-1' },
    ],
    refs: [],
    request: { issueKey: 'XYZ-1' },
    expected: picked(1700, 'branch', ['link_yok_daldan'], ['farkli_dal']),
  },
  {
    name: 'link yok, build yok → build_yok',
    builds: [],
    refs: [],
    request: { issueKey: 'KLM-1' },
    expected: refused('build_yok'),
  },
  {
    name: 'iOS linki → platform_desteklenmiyor',
    builds: [],
    refs: [template(500, 'ABC-6732', { appSlug: IOS_APP })],
    request: { issueKey: 'ABC-6732' },
    expected: refused('platform_desteklenmiyor'),
  },
  {
    name: 'iOS linki, Android istendi, dalda build yok → platform_desteklenmiyor',
    builds: [],
    refs: [template(500, 'ABC-6732', { appSlug: IOS_APP })],
    request: { issueKey: 'ABC-6732', platform: 'android' },
    expected: refused('platform_desteklenmiyor'),
  },
  {
    name: 'iki platform → Android build’i ve "iOS desteklenmiyor"',
    builds: XYZ_6940,
    refs: [template(500, 'XYZ-6940', { appSlug: IOS_APP }), template(1937, 'XYZ-6940')],
    request: { issueKey: 'XYZ-6940' },
    expected: picked(1937, 'issue', ['ios_desteklenmiyor']),
  },
  {
    name: 'sahte adres → aday sayılmaz',
    builds: XYZ_6940,
    refs: fakeAddressRefs(),
    request: { issueKey: 'XYZ-1' },
    expected: refused('build_yok'),
  },
  {
    name: 'saklama süresi dolmuş (build var, APK yok) → artifact_yok',
    builds: [
      { number: 90, branch: 'feature/XYZ-1' },
      { number: 100, branch: 'feature/XYZ-1', artifacts: [] },
    ],
    refs: [template(100, 'XYZ-1')],
    request: { issueKey: 'XYZ-1' },
    expected: refused('artifact_yok'),
  },
];
