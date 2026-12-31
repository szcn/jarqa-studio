import type { AppAcquireCode, AppBuildPlatform, DeviceBridgeAppReason } from '@studio/contracts';

/*
 * Interfaces of the mobile build module (`docs/APP-BUILDS.md`). They are what
 * lets the Bitrise client (`BitriseReader`) and the downloader (`ApkDownloader`) be written side
 * by side: neither imports the other. The downloader asks for a fresh address
 * through a function, so it never sees the token or the Bitrise API.
 *
 * Nothing here may put an address, a token, a commit message or a person's name in an error
 * message: errors carry a code and a reason only.
 */

/* ------------------------------------------------------------------ Jira links */

/** One Bitrise link found in Jira: identifiers only, never the text around it. */
export interface BitriseRef {
  appSlug: string;
  /** From a `/build/<id>` link; null when only an install link was given. */
  buildSlug: string | null;
  /** From an `/installable-artifacts/<id>` link; null when only a build link was given. */
  artifactSlug: string | null;
  /** `template`: Bitrise's automatic comment (both ids belong together); `manual`: anything else. */
  kind: 'template' | 'manual';
  /** When the comment was written (UTC ISO). Null: the issue's description. Not a build time. */
  at: string | null;
  /** The issue the link was found in. */
  issueKey: string;
  /** `related`: found in a linked issue, subtask or parent, because the issue itself had none. */
  relation: 'issue' | 'related';
  /** The Jira key in the comment's branch name (`feature/<KEY>`); only a hint where to look. */
  branchKey: string | null;
}

export interface BitriseRefs {
  refs: BitriseRef[];
  /** Not everything could be read (comment or issue ceiling, a related issue without access). */
  incomplete: boolean;
}

export interface BitriseRefsOptions {
  /** The conversation whose Jira connection is preferred, as in `JiraService.related`. */
  conversationId?: string | null | undefined;
  connectionId?: string | null | undefined;
  signal?: AbortSignal | undefined;
}

/** What `resolve.ts` needs from Jira (`JiraService` implements it). Throws `JiraError`. */
export interface BitriseRefsSource {
  bitriseRefs(issueKey: string, options?: BitriseRefsOptions): Promise<BitriseRefs>;
}

/* --------------------------------------------------------------- Bitrise reader */

/*
 * The values below go into `AppBuildInfo` and `AppBuildCandidate` unchanged, so the client brings
 * them into the contract's shape: a package name, commit or version that does not fit becomes
 * null, a branch is cut to 300 characters.
 */

export interface BitriseBuild {
  appSlug: string;
  buildSlug: string;
  buildNumber: number;
  /** Only Bitrise status 1 is `success` and 0 is `running`; every other value is `failed`. */
  status: 'success' | 'running' | 'failed';
  branch: string | null;
  /** Lower-case hex as Bitrise gives it (short or full); null for a build started by hand. */
  commit: string | null;
  workflow: string | null;
}

export interface BitriseArtifact {
  artifactSlug: string;
  kind: 'apk' | 'ipa' | 'other';
  /** Null when Bitrise gives no app info: such a file is never installed. */
  packageName: string | null;
  versionName: string | null;
  versionCode: string | null;
  sizeBytes: number | null;
}

/** A signed download address. Short-lived and secret: never logged, stored or returned. */
export interface DownloadAddress {
  url: string;
  /** The size Bitrise reports; the downloaded file must match it exactly. */
  sizeBytes: number;
}

/**
 * Read-only Bitrise client (`bitrise.ts`). One instance serves one resolution, so its request
 * ceiling (40) covers everything that resolution reads. Every method throws `BitriseError`.
 */
export interface BitriseReader {
  /** Null: no such build (404). */
  build(
    query: { appSlug: string; buildSlug: string },
    signal?: AbortSignal,
  ): Promise<BitriseBuild | null>;
  /** Newest first. Without `branch` and `buildNumber`: the app's latest builds. */
  builds(
    query: { appSlug: string; branch?: string; buildNumber?: number; limit: number },
    signal?: AbortSignal,
  ): Promise<BitriseBuild[]>;
  /** Empty: the build has no artifacts, or they expired. */
  artifacts(
    query: { appSlug: string; buildSlug: string },
    signal?: AbortSignal,
  ): Promise<BitriseArtifact[]>;
  /** A new address on every call. `BitriseError('artifact_yok')` when the file is gone. */
  downloadAddress(
    query: { appSlug: string; buildSlug: string; artifactSlug: string },
    signal?: AbortSignal,
  ): Promise<DownloadAddress>;
}

export type BitriseErrorCode = Extract<
  AppAcquireCode,
  'yetki_yok' | 'bitrise_ulasilamadi' | 'artifact_yok'
>;

export type BitriseErrorReason =
  /** `yetki_yok`: no token stored, or Bitrise answered 401/403. */
  | 'token_yok'
  | 'yetki'
  /** `bitrise_ulasilamadi`. */
  | 'zaman_asimi'
  | 'ag'
  | 'sunucu'
  | 'hiz_siniri'
  /** The resolution used up its request ceiling. */
  | 'istek_tavani'
  /** The answer did not have the expected shape. */
  | 'gecersiz_yanit'
  /** The caller aborted. */
  | 'iptal'
  /** `artifact_yok`. */
  | 'dosya_yok';

export class BitriseError extends Error {
  readonly code: BitriseErrorCode;
  readonly reason: BitriseErrorReason;

  constructor(code: BitriseErrorCode, reason: BitriseErrorReason) {
    super(`Bitrise okunamadı: ${reason}`);
    this.name = 'BitriseError';
    this.code = code;
    this.reason = reason;
  }
}

/* ------------------------------------------------------------------- downloader */

export interface ApkDownloadRequest {
  /** The cache key: one artifact is one immutable file. */
  artifactSlug: string;
  /**
   * Gives a new signed address. Called when the file is not cached, and once more if the first
   * address turns out to be expired. Its error (`BitriseError`) is passed on unchanged. The signal
   * is the shared download's, not one caller's.
   */
  freshAddress: (signal: AbortSignal) => Promise<DownloadAddress>;
  /** This caller's cancellation. */
  signal?: AbortSignal | undefined;
}

export interface DownloadedApk {
  /** Absolute path in the cache; for the server only, never sent to a client or a model. */
  path: string;
  sizeBytes: number;
  sha256: string;
  fromCache: boolean;
}

/**
 * Downloads and caches APK files (`download.ts`).
 *
 * - Two callers asking for the same artifact share one download. A caller that aborts gets
 *   `DownloadError('iptal')` at once; the download itself stops, and its partial file is removed,
 *   only when no caller is left.
 * - The request carries no `Authorization` header, uses `https` to an allowed host and follows no
 *   redirect.
 */
export interface ApkDownloader {
  /** Throws `DownloadError`, or what `freshAddress` threw. */
  download(request: ApkDownloadRequest): Promise<DownloadedApk>;
  /**
   * Removes leftover partial files, then files older than `maxAgeMs`, then the least recently used
   * ones until the cache fits `maxBytes`. Files named by `inUse` and running downloads stay.
   */
  cleanUp(): Promise<void>;
}

export interface ApkDownloaderOptions {
  /** `<dir>/<artifact>/app.apk`. */
  dir: string;
  /** The whole cache; also the largest single file accepted. */
  maxBytes: number;
  maxAgeMs: number;
  /** Exact host names (`AppBuildDefinitionFile.downloadHosts`). */
  allowedHosts: readonly string[];
  /** Test mode only: `http://127.0.0.1:<port>` is accepted too. */
  allowLoopback: boolean;
  /** Artifacts installed by a run that is still going. */
  inUse: () => ReadonlySet<string>;
  /** For tests. */
  fetch?: typeof globalThis.fetch | undefined;
  now?: (() => number) | undefined;
}

/* ------------------------------------------------------------ the device bridge */

/** A checked build on its way to the device of a run that the device bridge drives. */
export interface BridgedBuild {
  /** The record's id: what the person's computer asks for the file by. */
  id: string;
  /** The file in the cache. */
  file: string;
  sha256: string;
  title: string;
  packageName: string;
  versionName: string;
  versionCode: string;
}

/** Where `app.acquire` can install for a run (`AppBuildService.target`). */
export type AppBuildTarget = 'bridge' | 'here' | 'nowhere';

/**
 * K-413: the device a run drives on the person's own computer (`device-bridge/index.ts`). It is
 * that run's alone, so nobody else can be testing on it.
 */
export interface BridgedDevice {
  /** Null: the run has none. */
  name: string | null;
  platform: AppBuildPlatform | null;
  /** Why the run has no device (the sentence for the person); null when it has one. */
  blocked: string | null;
  /** Throws only when `signal` is aborted. */
  install(
    build: BridgedBuild,
    signal: AbortSignal,
  ): Promise<
    /** `device`: the one that really got it. */
    | { status: 'present' | 'installed'; kept: boolean | null; device: string }
    | { status: 'failed'; reason: DeviceBridgeAppReason; message: string }
  >;
}

export type DownloadErrorReason =
  | 'iptal'
  /** The address is not https, or its host is not allowed. */
  | 'izinsiz_sunucu'
  | 'yonlendirme'
  /** Expired twice in a row. */
  | 'adres_suresi_doldu'
  | 'boyut_tutmadi'
  /** Larger than the whole cache. */
  | 'cok_buyuk'
  | 'disk'
  | 'ag'
  | 'http';

/** Always reported as `indirme_basarisiz`; the reason is for the log and the record. */
export class DownloadError extends Error {
  readonly code = 'indirme_basarisiz' satisfies AppAcquireCode;
  readonly reason: DownloadErrorReason;

  constructor(reason: DownloadErrorReason) {
    super(`APK indirilemedi: ${reason}`);
    this.name = 'DownloadError';
    this.reason = reason;
  }
}
