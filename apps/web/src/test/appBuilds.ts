import {
  AppAcquireResult,
  AppBuildAccessResponse,
  AppBuildCandidate,
  AppBuildInfo,
  AppBuildsOverview,
  RunAppBuild,
  ToolCallOutcome,
  type AppAcquireCode,
} from '@studio/contracts';

/**
 * Test helpers only: mobile builds as the server would return them. Every factory checks its
 * result against the contract. Applications, packages, branches and ids are invented.
 */

const AT = '2026-12-29T10:00:00.000Z';

export const ANDROID_SLUG = 'aaaa1111bbbb2222';
export const IOS_SLUG = 'cccc3333dddd4444';

export function appBuildInfo(over: Partial<AppBuildInfo> = {}): AppBuildInfo {
  return AppBuildInfo.parse({
    appSlug: ANDROID_SLUG,
    appTitle: 'ornek-android',
    platform: 'android',
    packageName: 'com.ornek.test',
    versionName: '6.1.8',
    versionCode: '579',
    buildNumber: 11937,
    branch: 'feature/ORN-42',
    commit: 'abcdef012345',
    sha256: 'c'.repeat(64),
    sizeBytes: 105_900_000,
    ...over,
  });
}

export function appBuildCandidate(over: Partial<AppBuildCandidate> = {}): AppBuildCandidate {
  return AppBuildCandidate.parse({
    buildNumber: 11409,
    branch: 'feature/ORN-42',
    commit: 'abcdef012345',
    packageName: 'com.ornek.test',
    versionName: '6.1.1',
    status: 'success',
    origin: 'template',
    issueKey: 'ORN-42',
    installable: true,
    ...over,
  });
}

/** What `app.acquire` answered; the two successful codes carry a build, the others none. */
export function appAcquireResult(
  code: AppAcquireCode = 'kuruldu',
  over: Partial<AppAcquireResult> = {},
): AppAcquireResult {
  const done = code === 'kuruldu' || code === 'indirildi';
  return AppAcquireResult.parse({
    code,
    appBuildId: done ? 'app-build-1' : null,
    build: done ? appBuildInfo() : null,
    source: done ? 'issue' : null,
    warnings: [],
    candidates: [],
    questionReason: code === 'secim_gerekli' ? 'insan_yorumu' : null,
    phoneReason: code === 'telefonda_islem_gerekli' ? 'kurulum_engellendi' : null,
    ...over,
  });
}

/** The same as a tool call's record carries it (`toolCalls[].outcome`). */
export const appBuildOutcome = (
  code: AppAcquireCode = 'kuruldu',
  over: Partial<AppAcquireResult> = {},
): ToolCallOutcome => ToolCallOutcome.parse({ kind: 'app_build', ...appAcquireResult(code, over) });

export function runAppBuild(over: Partial<RunAppBuild> = {}): RunAppBuild {
  return RunAppBuild.parse({
    appBuildId: 'app-build-1',
    issueKey: 'ORN-42',
    build: appBuildInfo(),
    source: 'issue',
    warnings: [],
    device: 'ornek-emulator',
    installedAt: AT,
    ...over,
  });
}

/** Defined applications, a secure store and a stored token. */
export function appBuildsOverview(over: Partial<AppBuildsOverview> = {}): AppBuildsOverview {
  return AppBuildsOverview.parse({
    enabled: true,
    tokenStored: true,
    secureStoreAvailable: true,
    apps: [
      {
        slug: ANDROID_SLUG,
        title: 'ornek-android',
        platform: 'android',
        packages: ['com.ornek.test', 'com.ornek.beta'],
      },
      { slug: IOS_SLUG, title: 'ornek-ios', platform: 'ios', packages: ['com.ornek.ios.dev'] },
    ],
    items: [],
    ...over,
  });
}

/** `POST /api/app-builds/test`: the Android application's code; iOS is never asked. */
export function appBuildAccess(
  code: AppBuildAccessResponse['items'][number]['code'] = 'tamam',
): AppBuildAccessResponse {
  return AppBuildAccessResponse.parse({
    items: [
      { slug: ANDROID_SLUG, title: 'ornek-android', platform: 'android', code },
      { slug: IOS_SLUG, title: 'ornek-ios', platform: 'ios', code: 'denenmedi' },
    ],
  });
}
