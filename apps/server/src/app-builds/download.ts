/**
 * Downloads APK files from Bitrise's file server and caches them (`ApkDownloader`,
 * `docs/APP-BUILDS.md`). Each artifact has its own directory:
 *
 *     <dir>/<artifact>/app.apk.part   while it is being downloaded
 *     <dir>/<artifact>/app.json       size, sha256 and download time (`FileRecord`)
 *     <dir>/<artifact>/app.apk        the complete file; its mtime is the time of its last use
 *
 * The record is written before the rename, so an `app.apk` without a valid record is never a
 * complete file. A cached file is hashed again every time it is handed out (~50 ms for 100 MB):
 * the sha256 that is later compared with the device is always the one of the bytes on disk.
 *
 * The signed address stays in memory: it is not in the record, and an error never carries the
 * one it was caused by (`fetch` errors name the host).
 */
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { BITRISE_ID_PATTERN } from '@studio/contracts';
import { z } from 'zod';
import {
  DownloadError,
  type ApkDownloader,
  type ApkDownloaderOptions,
  type ApkDownloadRequest,
  type DownloadAddress,
  type DownloadedApk,
} from './types.ts';

const FileRecord = z.object({
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  downloadedAt: z.number().int(),
});
type FileRecord = z.infer<typeof FileRecord>;

interface Files {
  dir: string;
  part: string;
  record: string;
  apk: string;
}

/** One download (or cache check), shared by everyone who asked for the artifact. */
interface Job {
  /** In the order they came. When the last one leaves, `abort` stops the job. */
  waiters: Set<ApkDownloadRequest>;
  abort: AbortController;
  /** Settles only after the job has let go of its files. */
  result: Promise<DownloadedApk>;
}

interface CacheEntry {
  slug: string;
  files: Files;
  isComplete: boolean;
  /** Both 0 when the file is not complete. */
  downloadedAt: number;
  usedAt: number;
  apkBytes: number;
  partBytes: number;
}

/**
 * Answers a file server gives for an address that is no longer valid. Which one Google Cloud
 * Storage uses for an expired signed address is not documented, so all of them get one new address.
 */
const REFUSED: readonly number[] = [400, 401, 403];
const READ_BYTES = 1024 * 1024;

export class CachedApkDownloader implements ApkDownloader {
  readonly #dir: string;
  readonly #options: ApkDownloaderOptions;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #jobs = new Map<string, Job>();
  /** Artifacts `cleanUp` is deleting right now; a job waits for it. */
  readonly #removing = new Map<string, Promise<void>>();
  /** Artifacts with a job since the running `cleanUp` began: what it measured is out of date. */
  #touched = new Set<string>();
  #cleaning: Promise<void> = Promise.resolve();

  constructor(options: ApkDownloaderOptions) {
    this.#options = options;
    this.#dir = path.resolve(options.dir);
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
  }

  async download(request: ApkDownloadRequest): Promise<DownloadedApk> {
    const { artifactSlug: slug, signal } = request;
    // The id becomes a path. No reason of its own in the contract: there is no place to store it.
    if (!BITRISE_ID_PATTERN.test(slug)) throw new DownloadError('disk');
    for (;;) {
      if (signal?.aborted) throw new DownloadError('iptal');
      const job = this.#jobs.get(slug) ?? this.#start(slug, request);
      if (!job.abort.signal.aborted) {
        job.waiters.add(request);
        return await untilAborted(job.result, signal, () => {
          job.waiters.delete(request);
          if (job.waiters.size === 0) job.abort.abort();
        });
      }
      // It is stopping and still has files to remove: wait for that, then start afresh.
      await untilAborted(
        job.result.then(
          () => undefined,
          () => undefined,
        ),
        signal,
      );
    }
  }

  cleanUp(): Promise<void> {
    this.#cleaning = this.#cleaning.then(
      () => this.#clean(),
      () => this.#clean(),
    );
    return this.#cleaning;
  }

  /* ------------------------------------------------------------------ download */

  #start(slug: string, request: ApkDownloadRequest): Job {
    const waiters = new Set([request]);
    const abort = new AbortController();
    const result = this.#run(slug, waiters, abort).finally(() => this.#jobs.delete(slug));
    const job = { waiters, abort, result };
    this.#jobs.set(slug, job);
    this.#touched.add(slug);
    return job;
  }

  async #run(
    slug: string,
    waiters: ReadonlySet<ApkDownloadRequest>,
    abort: AbortController,
  ): Promise<DownloadedApk> {
    await this.#removing.get(slug);
    const files = this.#files(slug);
    const dir = await statOf(files.dir);
    // A link would lead out of the cache.
    if (dir !== null && !dir.isDirectory()) throw new DownloadError('disk');
    // Outside the `try`: a good file stays when everyone leaves while it is being checked.
    const cached = await this.#cached(files, abort.signal);
    if (cached !== null) return cached;
    try {
      return await this.#fetchFile(files, waiters, abort.signal);
    } catch (error) {
      const cancelled = abort.signal.aborted;
      // Closes the connection of an answer that was not read to its end.
      abort.abort();
      // What cannot be removed now is left to `cleanUp`; it is never handed out.
      await discard(files).catch(() => undefined);
      throw cancelled ? new DownloadError('iptal') : error;
    }
  }

  async #cached(files: Files, signal: AbortSignal): Promise<DownloadedApk | null> {
    const record = await readRecord(files.record);
    if (record === null) return null;
    const { sizeBytes, sha256 } = record;
    if ((await hashOf(files.apk, sizeBytes, signal)) !== sha256) return null;
    await this.#markUsed(files);
    return { path: files.apk, sizeBytes, sha256, fromCache: true };
  }

  async #fetchFile(
    files: Files,
    waiters: ReadonlySet<ApkDownloadRequest>,
    signal: AbortSignal,
  ): Promise<DownloadedApk> {
    // Whatever is there is damaged or half: it goes first, so it cannot outlive a failed download.
    await onDisk(discard(files));
    await onDisk(mkdir(files.dir, { recursive: true, mode: 0o700 }));

    let address = await this.#address(waiters, signal);
    let response = await this.#request(address, signal);
    if (REFUSED.includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      address = await this.#address(waiters, signal);
      response = await this.#request(address, signal);
      if (REFUSED.includes(response.status)) throw new DownloadError('adres_suresi_doldu');
    }
    if (response.status !== 200) throw new DownloadError('http');

    const { sizeBytes } = address;
    const sha256 = await save(response, files.part, sizeBytes);
    const record: FileRecord = { sizeBytes, sha256, downloadedAt: this.#now() };
    await onDisk(writeFile(files.record, JSON.stringify(record), { flag: 'wx', mode: 0o600 }));
    await onDisk(rename(files.part, files.apk));
    await this.#markUsed(files);
    return { path: files.apk, sizeBytes, sha256, fromCache: false };
  }

  /** A new address, from a caller that is still waiting, checked before it is used. */
  async #address(
    waiters: ReadonlySet<ApkDownloadRequest>,
    signal: AbortSignal,
  ): Promise<DownloadAddress> {
    const [waiter] = waiters;
    if (waiter === undefined) throw new DownloadError('iptal');
    const address = await untilAborted(waiter.freshAddress(signal), signal);
    if (!this.#isAllowed(address.url)) throw new DownloadError('izinsiz_sunucu');
    if (!Number.isSafeInteger(address.sizeBytes) || address.sizeBytes <= 0)
      throw new DownloadError('boyut_tutmadi');
    if (address.sizeBytes > this.#options.maxBytes) throw new DownloadError('cok_buyuk');
    return address;
  }

  #isAllowed(address: string): boolean {
    if (!URL.canParse(address)) return false;
    const url = new URL(address);
    if (url.username !== '' || url.password !== '') return false;
    if (url.protocol === 'https:')
      return url.port === '' && this.#options.allowedHosts.includes(url.hostname);
    return this.#options.allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1';
  }

  /** No `Authorization` header: the file server is not Bitrise and must not see the token. */
  async #request(address: DownloadAddress, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(address.url, {
        redirect: 'manual',
        signal,
        // The size that is compared is the one of the file, not of a compressed answer.
        headers: { 'accept-encoding': 'identity' },
      });
    } catch {
      throw new DownloadError('ag');
    }
    if (response.status >= 300 && response.status < 400) throw new DownloadError('yonlendirme');
    return response;
  }

  /** Only orders the cache: a file whose time cannot be set is still a good file. */
  async #markUsed(files: Files): Promise<void> {
    const now = new Date(this.#now());
    await utimes(files.apk, now, now).catch(() => undefined);
  }

  /* ------------------------------------------------------------------ clean up */

  async #clean(): Promise<void> {
    this.#touched = new Set(this.#jobs.keys());
    const entries: CacheEntry[] = [];
    for (const slug of await this.#slugs()) entries.push(await this.#inspect(slug));
    let total = entries.reduce((sum, entry) => sum + entry.apkBytes + entry.partBytes, 0);
    let failed = false;

    /** Asks again right before deleting: a run or a download may have begun meanwhile. */
    const remove = async (entry: CacheEntry, what: 'all' | 'part'): Promise<void> => {
      if (this.#touched.has(entry.slug) || this.#options.inUse().has(entry.slug)) return;
      const work = what === 'all' ? discard(entry.files) : rm(entry.files.part, { force: true });
      this.#removing.set(
        entry.slug,
        work.catch(() => undefined),
      );
      try {
        await work;
        total -= entry.partBytes + (what === 'all' ? entry.apkBytes : 0);
        entry.partBytes = 0;
      } catch {
        failed = true;
      } finally {
        this.#removing.delete(entry.slug);
      }
    };

    for (const entry of entries) {
      if (!entry.isComplete) await remove(entry, 'all');
      else if (entry.partBytes > 0) await remove(entry, 'part');
    }

    const complete = entries.filter((entry) => entry.isComplete);
    const oldest = this.#now() - this.#options.maxAgeMs;
    const isOld = (entry: CacheEntry) => entry.downloadedAt < oldest;
    for (const entry of complete.filter(isOld)) await remove(entry, 'all');

    const rest = complete.filter((entry) => !isOld(entry)).sort((a, b) => a.usedAt - b.usedAt);
    for (const entry of rest) {
      if (total <= this.#options.maxBytes) break;
      await remove(entry, 'all');
    }
    if (failed) throw new DownloadError('disk');
  }

  /** Real directories named like an artifact. A link is not a directory here. */
  async #slugs(): Promise<string[]> {
    try {
      const found = await readdir(this.#dir, { withFileTypes: true });
      return found
        .filter((entry) => entry.isDirectory() && BITRISE_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new DownloadError('disk');
    }
  }

  async #inspect(slug: string): Promise<CacheEntry> {
    const files = this.#files(slug);
    const record = await readRecord(files.record);
    // An entry that cannot be looked at must not stop the others; deleting it will report it.
    const apk = await statOf(files.apk).catch(() => null);
    const part = await statOf(files.part).catch(() => null);
    const isComplete = record !== null && apk?.isFile() === true && apk.size === record.sizeBytes;
    return {
      slug,
      files,
      isComplete,
      downloadedAt: isComplete ? record.downloadedAt : 0,
      usedAt: isComplete ? apk.mtimeMs : 0,
      apkBytes: apk?.isFile() ? apk.size : 0,
      partBytes: part?.isFile() ? part.size : 0,
    };
  }

  #files(slug: string): Files {
    const dir = path.join(this.#dir, slug);
    return {
      dir,
      part: path.join(dir, 'app.apk.part'),
      record: path.join(dir, 'app.json'),
      apk: path.join(dir, 'app.apk'),
    };
  }
}

/* ---------------------------------------------------------------------- files */

/** Writes the body to a new file and returns its sha256. Never holds more than one chunk. */
async function save(response: Response, file: string, sizeBytes: number): Promise<string> {
  const hash = createHash('sha256');
  let received = 0;
  const handle = await onDisk(open(file, 'wx', 0o600));
  try {
    for await (const chunk of response.body ?? []) {
      received += chunk.byteLength;
      // Stops here instead of letting a wrong answer fill the disk.
      if (received > sizeBytes) throw new DownloadError('boyut_tutmadi');
      hash.update(chunk);
      await onDisk(handle.writeFile(chunk));
    }
  } catch (error) {
    throw error instanceof DownloadError ? error : new DownloadError('ag');
  } finally {
    await onDisk(handle.close());
  }
  if (received !== sizeBytes) throw new DownloadError('boyut_tutmadi');
  return hash.digest('hex');
}

/** Null: not a regular file of this size, or not readable. Does not follow a link. */
async function hashOf(
  file: string,
  sizeBytes: number,
  signal: AbortSignal,
): Promise<string | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (handle === null) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== sizeBytes) return null;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(READ_BYTES);
    for (;;) {
      if (signal.aborted) throw new DownloadError('iptal');
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return hash.digest('hex');
      hash.update(buffer.subarray(0, bytesRead));
    }
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readRecord(file: string): Promise<FileRecord | null> {
  try {
    return FileRecord.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

/** Removes this module's own files; the directory goes too unless something else is in it. */
async function discard(files: Files): Promise<void> {
  for (const file of [files.apk, files.record, files.part]) await rm(file, { force: true });
  await rmdir(files.dir).catch(() => undefined);
}

/** `lstat`; null when there is nothing. */
async function statOf(file: string): Promise<Stats | null> {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DownloadError('disk');
  }
}

const onDisk = <T>(work: Promise<T>): Promise<T> =>
  work.catch(() => {
    throw new DownloadError('disk');
  });

/** The result of `work`, or `iptal` at once when `signal` aborts; `work` itself goes on. */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      onAbort?.();
      reject(new DownloadError('iptal'));
    };
    signal.addEventListener('abort', stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) stop();
  });
}
