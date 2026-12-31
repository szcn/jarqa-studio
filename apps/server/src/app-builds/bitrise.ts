/**
 * The Bitrise READ client (`docs/APP-BUILDS.md`) and the place of its token.
 *
 * - It sends only GET, only to the configured API address; a redirect is an error, not followed.
 * - The token is sent as the bare `Authorization` value (Bitrise's documented form for personal
 *   and workspace tokens) and appears nowhere else.
 * - 429 and 5xx are tried once more, waiting at least `Retry-After`. One instance serves one
 *   resolution and sends at most 40 requests, retries included.
 * - Bitrise's answers also carry commit messages, people's names and install page addresses. Only
 *   the fields named in the schemas below leave this file; a body is never logged and never part of
 *   an error.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { AppBuildInfo, AppBuildNumber, AppPackageName, BitriseId } from '@studio/contracts';
import type { AppBuildAccessCode, AppBuildDefinition } from '@studio/contracts';
import { z } from 'zod';
import { parseRetryAfter } from '../jira/client.ts';
import type { JiraSecretStore } from '../jira/credentials.ts';
import { BitriseError } from './types.ts';
import type {
  BitriseArtifact,
  BitriseBuild,
  BitriseErrorReason,
  BitriseReader,
  DownloadAddress,
} from './types.ts';

/* ----------------------------------------------------------------------- token */

/** The token's name in the secret store; also carried to the pod (`secrets/export.ts`). */
export const BITRISE_TOKEN_ACCOUNT = 'bitrise-api-token';

/** The installation's one Bitrise token. Its value goes to the client below and nowhere else. */
export class BitriseToken {
  readonly #store: JiraSecretStore;

  constructor(store: JiraSecretStore) {
    this.#store = store;
  }

  get available(): boolean {
    return this.#store.available;
  }

  /** Whether one is stored, without reading its value where the store can tell. */
  async stored(): Promise<boolean> {
    return this.#store.has ? this.#store.has(BITRISE_TOKEN_ACCOUNT) : (await this.read()) !== null;
  }

  read(): Promise<string | null> {
    return this.#store.get(BITRISE_TOKEN_ACCOUNT);
  }

  save(value: string): Promise<void> {
    return this.#store.set(BITRISE_TOKEN_ACCOUNT, value);
  }

  remove(): Promise<void> {
    return this.#store.delete(BITRISE_TOKEN_ACCOUNT);
  }
}

/* --------------------------------------------------------------------- answers */

const RawBuild = z.object({
  slug: BitriseId,
  build_number: AppBuildNumber,
  status: z.number(),
  branch: z.string().nullish(),
  commit_hash: z.string().nullish(),
  triggered_workflow: z.string().nullish(),
});
const RawArtifact = z.object({
  slug: BitriseId,
  artifact_type: z.string().nullish(),
  file_size_bytes: z.unknown(),
  artifact_meta: z
    .object({
      app_info: z
        .object({
          package_name: z.unknown(),
          version_name: z.unknown(),
          version_code: z.unknown(),
        })
        .nullish()
        .catch(null),
    })
    .nullish()
    .catch(null),
});
const RawDownload = z.object({
  expiring_download_url: z.string().nullish(),
  file_size_bytes: z.unknown(),
});
const one = <T extends z.ZodType>(item: T) => z.object({ data: item });
const many = <T extends z.ZodType>(item: T) =>
  z.object({
    data: z.array(item),
    paging: z.object({ next: z.string().nullish() }).nullish(),
  });

/** A non-empty text of at most `max` characters; Bitrise gives some numbers as text. */
const textOf = (value: unknown, max: number): string | null => {
  const text = typeof value === 'number' ? String(value) : value;
  return typeof text === 'string' && text !== '' && text.length <= max ? text : null;
};
const sizeOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

const buildOf = (appSlug: string, raw: z.output<typeof RawBuild>): BitriseBuild => ({
  appSlug,
  buildSlug: raw.slug,
  buildNumber: raw.build_number,
  status: raw.status === 1 ? 'success' : raw.status === 0 ? 'running' : 'failed',
  branch: raw.branch?.slice(0, 300) || null,
  commit: AppBuildInfo.shape.commit.safeParse(raw.commit_hash?.toLowerCase()).data ?? null,
  workflow: raw.triggered_workflow || null,
});
const artifactOf = (raw: z.output<typeof RawArtifact>): BitriseArtifact => {
  const info = raw.artifact_meta?.app_info;
  return {
    artifactSlug: raw.slug,
    kind:
      raw.artifact_type === 'android-apk'
        ? 'apk'
        : raw.artifact_type === 'ios-ipa'
          ? 'ipa'
          : 'other',
    packageName: AppPackageName.safeParse(info?.package_name).data ?? null,
    versionName: textOf(info?.version_name, 100),
    versionCode: textOf(info?.version_code, 40),
    sizeBytes: sizeOf(raw.file_size_bytes),
  };
};

/* ---------------------------------------------------------------------- client */

const API_ORIGIN = 'https://api.bitrise.io';
const PAGE_MAX = 50;
/** What a header can carry; anything else would come back inside the runtime's own error text. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

export interface BitriseClientOptions {
  /** `https://api.bitrise.io` or, only in test mode, `http://127.0.0.1:<port>`. */
  apiBase: string;
  testMode: boolean;
  /** Read once per instance, at the first request. */
  token: () => Promise<string | null>;
  /** Default 40. */
  maxRequests?: number | undefined;
  /** Per attempt, the body included. Default 15 s. */
  timeoutMs?: number | undefined;
  /** A longer `Retry-After` is not waited for. Default 30 s. */
  maxWaitMs?: number | undefined;
  /** Largest answer read. 50 builds with long commit messages stay well below. Default 10 MB. */
  maxBodyBytes?: number | undefined;
  /** For tests. */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

const unreachable = (reason: BitriseErrorReason): BitriseError =>
  new BitriseError('bitrise_ulasilamadi', reason);
const noAccess = (reason: 'token_yok' | 'yetki'): BitriseError =>
  new BitriseError('yetki_yok', reason);

export class BitriseClient implements BitriseReader {
  readonly #options: BitriseClientOptions;
  readonly #maxBodyBytes: number;
  #token: Promise<string> | null = null;
  #requests = 0;

  constructor(options: BitriseClientOptions) {
    const loopback = /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(options.apiBase);
    if (options.apiBase !== API_ORIGIN && !(options.testMode && loopback))
      throw new Error('Bitrise adresi kabul edilmiyor');
    this.#options = options;
    this.#maxBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
  }

  /** Requests sent so far. */
  get requests(): number {
    return this.#requests;
  }

  async build(
    { appSlug, buildSlug }: { appSlug: string; buildSlug: string },
    signal?: AbortSignal,
  ): Promise<BitriseBuild | null> {
    const answer = await this.#get(one(RawBuild), [appSlug, 'builds', buildSlug], {}, signal);
    return answer && buildOf(appSlug, answer.data);
  }

  async builds(
    query: { appSlug: string; branch?: string; buildNumber?: number; limit: number },
    signal?: AbortSignal,
  ): Promise<BitriseBuild[]> {
    const { appSlug, branch, buildNumber } = query;
    const answer = await this.#get(
      many(RawBuild),
      [appSlug, 'builds'],
      { branch, build_number: buildNumber, limit: Math.min(query.limit, PAGE_MAX) },
      signal,
    );
    // The app comes from the definition file, so "not found" means this token does not see it.
    if (!answer) throw noAccess('yetki');
    // The filters are checked again: were one ignored, the app's latest build would come instead.
    return answer.data
      .filter((raw) => branch === undefined || raw.branch === branch)
      .filter((raw) => buildNumber === undefined || raw.build_number === buildNumber)
      .map((raw) => buildOf(appSlug, raw))
      .sort((a, b) => b.buildNumber - a.buildNumber);
  }

  async artifacts(
    { appSlug, buildSlug }: { appSlug: string; buildSlug: string },
    signal?: AbortSignal,
  ): Promise<BitriseArtifact[]> {
    const found: BitriseArtifact[] = [];
    let next: string | undefined;
    // Ends at the request ceiling at the latest.
    do {
      const answer = await this.#get(
        many(RawArtifact),
        [appSlug, 'builds', buildSlug, 'artifacts'],
        { limit: PAGE_MAX, next },
        signal,
      );
      found.push(...(answer?.data ?? []).map(artifactOf));
      next = answer?.paging?.next || undefined;
    } while (next !== undefined);
    return found;
  }

  async downloadAddress(
    query: { appSlug: string; buildSlug: string; artifactSlug: string },
    signal?: AbortSignal,
  ): Promise<DownloadAddress> {
    const { appSlug, buildSlug, artifactSlug } = query;
    const answer = await this.#get(
      one(RawDownload),
      [appSlug, 'builds', buildSlug, 'artifacts', artifactSlug],
      {},
      signal,
    );
    const url = answer?.data.expiring_download_url;
    if (!answer || !url) throw new BitriseError('artifact_yok', 'dosya_yok');
    const sizeBytes = sizeOf(answer.data.file_size_bytes);
    if (sizeBytes === null) throw unreachable('gecersiz_yanit');
    return { url, sizeBytes };
  }

  /** The only request this class makes. Null: 404. */
  async #get<S extends z.ZodType>(
    schema: S,
    path: readonly string[],
    query: Record<string, string | number | undefined>,
    signal: AbortSignal | undefined,
  ): Promise<z.output<S> | null> {
    if (!path.every((segment) => BitriseId.safeParse(segment).success || FIXED.has(segment)))
      throw unreachable('gecersiz_yanit');
    const url = new URL(`/v0.1/apps/${path.join('/')}`, this.#options.apiBase);
    for (const [name, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(name, String(value));
    this.#token ??= this.#readToken();
    const token = await this.#token;

    for (let attempt = 0; ; attempt += 1) {
      const { status, retryAfterSec, body } = await this.#send(url, token, signal);
      if (status === 200) {
        const parsed = schema.safeParse(jsonOf(body));
        if (!parsed.success) throw unreachable('gecersiz_yanit');
        return parsed.data;
      }
      if (status === 404) return null;
      if (status === 401 || status === 403) throw noAccess('yetki');
      if (status !== 429 && status < 500) throw unreachable('gecersiz_yanit');
      const waitMs = Math.max(1000, (retryAfterSec ?? 0) * 1000);
      if (attempt > 0 || waitMs > (this.#options.maxWaitMs ?? 30_000))
        throw unreachable(status === 429 ? 'hiz_siniri' : 'sunucu');
      try {
        await (this.#options.sleep ?? wait)(waitMs, signal);
      } catch {
        throw unreachable('iptal');
      }
    }
  }

  async #readToken(): Promise<string> {
    const token = await this.#options.token().catch(() => null);
    if (token === null || !HEADER_SAFE.test(token)) throw noAccess('token_yok');
    return token;
  }

  /** One attempt. The body is read only for a 200. */
  async #send(
    url: URL,
    token: string,
    signal: AbortSignal | undefined,
  ): Promise<{ status: number; retryAfterSec: number | null; body: string }> {
    if (signal?.aborted) throw unreachable('iptal');
    if (this.#requests >= (this.#options.maxRequests ?? 40)) throw unreachable('istek_tavani');
    this.#requests += 1;
    const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? 15_000);
    try {
      const response = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { accept: 'application/json', authorization: token },
      });
      const { status, headers } = response;
      const retryAfterSec = parseRetryAfter(headers.get('retry-after'));
      if (status === 200) return { status, retryAfterSec, body: await this.#bodyOf(response) };
      await response.body?.cancel().catch(() => undefined);
      return { status, retryAfterSec, body: '' };
    } catch (err) {
      if (err instanceof BitriseError) throw err;
      // The runtime's error is dropped here: it may name the address or a header.
      throw unreachable(signal?.aborted ? 'iptal' : timeout.aborted ? 'zaman_asimi' : 'ag');
    }
  }

  async #bodyOf(response: Response): Promise<string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      // Leaving the loop cancels the rest of the body.
      if (size > this.#maxBodyBytes) throw unreachable('gecersiz_yanit');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
}

/** The path words that are not ids. */
const FIXED = new Set(['builds', 'artifacts']);

const wait = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await delay(ms, undefined, { signal });
};

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/* ---------------------------------------------------------------- access check */

/** `POST /api/app-builds/test` for one app: reads its latest build. iOS is not asked. */
export async function accessTo(
  app: AppBuildDefinition,
  reader: BitriseReader,
  signal?: AbortSignal,
): Promise<AppBuildAccessCode> {
  if (app.platform !== 'android') return 'denenmedi';
  try {
    const builds = await reader.builds({ appSlug: app.slug, limit: 1 }, signal);
    return builds.length > 0 ? 'tamam' : 'build_yok';
  } catch (err) {
    if (!(err instanceof BitriseError)) throw err;
    return err.code === 'yetki_yok' ? 'yetki_yok' : 'bitrise_ulasilamadi';
  }
}
