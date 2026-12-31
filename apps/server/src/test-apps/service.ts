/**
 * K-391: test apps: uploads in chunks, the limits, and the list other code reads.
 *
 * An upload in progress lives in memory plus one preallocated file under
 * `<dataDir>/test-apps/uploads/`; each chunk is written at its own offset, so chunks may come in
 * any order and a retried chunk overwrites itself. Nothing of a file is kept in memory beyond the
 * chunk being written. A restart drops the uploads in progress (their files are removed at
 * start-up); a half-finished one is removed an hour after it was created.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, readdirSync, rmSync } from 'node:fs';
import { open, rename, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import {
  TEST_APP_CHUNK_BYTES,
  TEST_APP_MAX_BYTES,
  TEST_APP_NOTICE,
  TEST_APP_VERSIONS_KEPT,
} from '@studio/contracts';
import type {
  CreateTestAppUploadRequest,
  CreateTestAppUploadResponse,
  ErrorCode,
  TestApp,
  TestAppNoticeCode,
  TestAppPlatform,
} from '@studio/contracts';
import { AppError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { ensurePrivateDir, restrictFile } from '../paths.ts';
import { inspectTestApp } from './inspect.ts';
import type { InspectResult } from './inspect.ts';
import { TEST_APP_ID, TestAppStore } from './store.ts';

/** A half-finished upload is removed this long after it was created. */
export const UPLOAD_TTL_MS = 60 * 60_000;
export const UPLOADS_PER_PERSON = 3;
export const UPLOADS_TOTAL = 10;
/** Free space asked for beyond twice the file (the upload and its place in the store). */
const DISK_MARGIN_BYTES = 64 * 1024 * 1024;
const SWEEP_EVERY_MS = 5 * 60_000;
const FILE_NAME_MAX = 200;
/** All stored apps together, where the configuration names no limit (a hand-built config). */
const DEFAULT_MAX_TOTAL_BYTES = 5 * 1024 * 1024 * 1024;

/** Who is uploading; both null where nobody is signed in (a local installation). */
export interface TestAppUploader {
  id: string | null;
  name: string | null;
}

export interface TestAppServiceOptions {
  sqlite: BetterSqlite3.Database;
  dataDir: string;
  /** All stored apps together (`STUDIO_TEST_APPS_MAX_BYTES`). */
  maxTotalBytes?: number;
  logger?: Pick<Logger, 'info' | 'warn'>;
  /** Tests: the file reader. */
  inspect?: (filePath: string, fileName: string) => Promise<InspectResult>;
  /** Tests: the clock. */
  now?: () => number;
  /** Tests: free bytes on the data disk. */
  freeBytes?: () => Promise<number>;
  /** Tests: a smaller chunk (never larger than the contract's). */
  chunkBytes?: number;
}

export interface CompletedUpload {
  app: TestApp;
  /** False: the same file of the same app was there already; nothing was stored. */
  created: boolean;
  /** Older versions deleted to keep `TEST_APP_VERSIONS_KEPT`. */
  removed: TestApp[];
}

interface Upload {
  id: string;
  fileName: string;
  sizeBytes: number;
  chunks: number;
  received: Set<number>;
  createdAt: number;
  by: TestAppUploader;
  file: string;
  /** Chunk writes in flight. */
  writing: number;
  completing: boolean;
}

const refusal = (
  notice: TestAppNoticeCode,
  code: ErrorCode,
  status: number,
  message: string = TEST_APP_NOTICE[notice],
): AppError => new AppError(code, status, message, [{ path: 'testApp', message: notice }]);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * The base name of what the browser called the file: no directory part, no control characters,
 * at most 200 characters (the extension is kept). For display and for the extension check only.
 */
export function sanitizeFileName(given: string): string {
  const base = (given.split(/[/\\]/).pop() ?? '').replace(CONTROL, '').trim();
  if (base.length <= FILE_NAME_MAX) return base;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : '';
  return base.slice(0, FILE_NAME_MAX - ext.length) + ext;
}

/** One line of what the file says about itself, cut to the contract's length. */
const field = (value: unknown, max: number): string =>
  (typeof value === 'string' ? value : '').replace(CONTROL, ' ').trim().slice(0, max);

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export class TestAppService {
  readonly #store: TestAppStore;
  readonly #uploadsDir: string;
  readonly #dataDir: string;
  readonly #maxTotalBytes: number;
  readonly #chunkBytes: number;
  readonly #logger: Pick<Logger, 'info' | 'warn'> | undefined;
  readonly #inspect: (filePath: string, fileName: string) => Promise<InspectResult>;
  readonly #now: () => number;
  readonly #freeBytes: () => Promise<number>;
  readonly #uploads = new Map<string, Upload>();
  #timer: NodeJS.Timeout | null;

  constructor(options: TestAppServiceOptions) {
    this.#store = new TestAppStore(options.sqlite, options.dataDir);
    this.#dataDir = options.dataDir;
    this.#uploadsDir = path.join(this.#store.dir, 'uploads');
    this.#maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.#chunkBytes = Math.max(
      1,
      Math.min(Math.floor(options.chunkBytes ?? TEST_APP_CHUNK_BYTES), TEST_APP_CHUNK_BYTES),
    );
    this.#logger = options.logger;
    this.#inspect = options.inspect ?? inspectTestApp;
    this.#now = options.now ?? Date.now;
    this.#freeBytes =
      options.freeBytes ??
      (async () => {
        const disk = await statfs(this.#dataDir);
        return disk.bavail * disk.bsize;
      });
    // Uploads are in memory: whatever an earlier process left behind belongs to nobody.
    ensurePrivateDir(this.#uploadsDir);
    let leftovers = 0;
    for (const name of readdirSync(this.#uploadsDir)) {
      rmSync(path.join(this.#uploadsDir, name), { recursive: true, force: true });
      leftovers += 1;
    }
    if (leftovers > 0)
      this.#logger?.info({ leftovers }, 'unfinished test app uploads of an earlier start removed');
    this.#timer = setInterval(() => {
      void this.sweep().catch((err: unknown) =>
        this.#logger?.warn({ err }, 'test app upload sweep failed'),
      );
    }, SWEEP_EVERY_MS);
    this.#timer.unref();
  }

  /** The chunk length this service hands out (the body limit of the chunk route). */
  get chunkBytes(): number {
    return this.#chunkBytes;
  }

  /* ------------------------------ what other code reads ------------------------------ */

  /** Every stored app, newest first. */
  list(): TestApp[] {
    return this.#store.list();
  }

  get(id: string): TestApp | null {
    return this.#store.get(id);
  }

  /** The newest stored app of a platform; null when there is none. */
  latestFor(platform: TestAppPlatform): TestApp | null {
    return this.#store.latestFor(platform);
  }

  /** The stored file of an app; null when the app is unknown. */
  filePathOf(id: string): string | null {
    return this.#store.get(id) === null ? null : this.#store.fileOf(id);
  }

  /** K-429: who uploaded it (null: nobody known); undefined: no such app. */
  uploaderOf(id: string): string | null | undefined {
    return this.#store.uploaderOf(id);
  }

  /** Deletes row and file. Null: unknown. */
  remove(id: string): Promise<TestApp | null> {
    return this.#store.remove(id);
  }

  /* ----------------------------------- uploads ----------------------------------- */

  /** Uploads open right now. */
  openUploads(): number {
    return this.#uploads.size;
  }

  async createUpload(
    by: TestAppUploader,
    request: CreateTestAppUploadRequest,
  ): Promise<CreateTestAppUploadResponse> {
    const fileName = sanitizeFileName(request.fileName);
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.aab')) throw refusal('aab', 'unsupported_media_type', 415);
    if (lower.endsWith('.ipa')) throw refusal('ipa', 'unsupported_media_type', 415);
    if (!lower.endsWith('.apk') && !lower.endsWith('.zip'))
      throw refusal('unsupported', 'unsupported_media_type', 415);
    const sizeBytes = request.sizeBytes;
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)
      throw refusal('invalid', 'bad_request', 400);
    if (sizeBytes > TEST_APP_MAX_BYTES) throw refusal('too_large', 'payload_too_large', 413);

    await this.sweep();
    let free = Number.POSITIVE_INFINITY;
    try {
      free = await this.#freeBytes();
    } catch (err) {
      // A file system that cannot be measured does not stop an upload; a full one fails later.
      this.#logger?.warn({ err }, 'free disk space could not be read');
    }

    // From here to the registration nothing awaits: two requests cannot both take the last slot.
    const current = [...this.#uploads.values()];
    if (
      current.length >= UPLOADS_TOTAL ||
      current.filter((upload) => upload.by.id === by.id).length >= UPLOADS_PER_PERSON
    )
      throw refusal('busy', 'too_many_requests', 429);
    const pending = current.reduce((sum, upload) => sum + upload.sizeBytes, 0);
    if (this.#store.totalBytes() + pending + sizeBytes > this.#maxTotalBytes)
      throw refusal('storage_full', 'conflict', 409);
    // The upload's own file and, for a moment, its copy in the store; plus what is on its way.
    if (free < sizeBytes * 2 + pending + DISK_MARGIN_BYTES)
      throw refusal('disk_full', 'conflict', 409);

    const id = randomUUID();
    const upload: Upload = {
      id,
      fileName,
      sizeBytes,
      chunks: Math.ceil(sizeBytes / this.#chunkBytes),
      received: new Set(),
      createdAt: this.#now(),
      by: { id: by.id, name: by.name },
      file: path.join(this.#uploadsDir, id + '.part'),
      writing: 1,
      completing: false,
    };
    this.#uploads.set(id, upload);
    try {
      ensurePrivateDir(this.#uploadsDir);
      const handle = await open(upload.file, 'wx', 0o600);
      try {
        await handle.truncate(sizeBytes);
      } finally {
        await handle.close();
      }
    } catch (err) {
      this.#uploads.delete(id);
      await rm(upload.file, { force: true });
      throw err;
    } finally {
      upload.writing -= 1;
    }
    return { uploadId: id, chunkBytes: this.#chunkBytes };
  }

  #upload(uploadId: string): Upload {
    const upload = TEST_APP_ID.test(uploadId) ? this.#uploads.get(uploadId) : undefined;
    if (upload === undefined) throw refusal('upload_not_found', 'not_found', 404);
    return upload;
  }

  /** Chunk `n` (0-based) of an upload. The same chunk again overwrites itself. */
  async writeChunk(uploadId: string, n: number, body: Buffer): Promise<void> {
    const upload = this.#upload(uploadId);
    if (upload.completing) throw refusal('completing', 'conflict', 409);
    if (!Number.isSafeInteger(n) || n < 0 || n >= upload.chunks)
      throw refusal('chunk_index', 'bad_request', 400);
    const expected =
      n < upload.chunks - 1
        ? this.#chunkBytes
        : upload.sizeBytes - this.#chunkBytes * (upload.chunks - 1);
    if (body.length !== expected) throw refusal('chunk_size', 'bad_request', 400);
    upload.writing += 1;
    try {
      const handle = await open(upload.file, 'r+');
      try {
        let written = 0;
        while (written < body.length) {
          const result = await handle.write(
            body,
            written,
            body.length - written,
            n * this.#chunkBytes + written,
          );
          written += result.bytesWritten;
        }
      } finally {
        await handle.close();
      }
    } finally {
      upload.writing -= 1;
    }
    upload.received.add(n);
  }

  /** All chunks are there: read the file, store it, keep the newest versions. */
  async complete(uploadId: string): Promise<CompletedUpload> {
    const upload = this.#upload(uploadId);
    if (upload.completing) throw refusal('completing', 'conflict', 409);
    // Not the end of the upload: the missing chunk may still come.
    if (upload.writing > 0 || upload.received.size !== upload.chunks)
      throw refusal('incomplete', 'conflict', 409);
    upload.completing = true;
    let stored = false;
    try {
      if ((await stat(upload.file)).size !== upload.sizeBytes)
        throw refusal('incomplete', 'conflict', 409);
      const sha256 = await sha256Of(upload.file);
      const inspected = await this.#inspect(upload.file, upload.fileName);
      if (!inspected.ok)
        throw refusal(
          inspected.code,
          'validation_failed',
          422,
          field(inspected.message, 500) || TEST_APP_NOTICE[inspected.code],
        );
      const platform: TestAppPlatform = inspected.app.platform === 'ios' ? 'ios' : 'android';
      const pkg = field(inspected.app.package, 200);
      if (pkg === '') throw refusal('invalid', 'validation_failed', 422);

      const same = this.#store.findSame(platform, pkg, sha256);
      if (same !== null) return { app: same, created: false, removed: [] };

      const id = randomUUID();
      const target = this.#store.fileOf(id);
      // Same directory tree, so the same file system: the move is a rename, not a copy.
      await rename(upload.file, target);
      restrictFile(target);
      const app: TestApp = {
        id,
        platform,
        fileName: upload.fileName,
        name: field(inspected.app.name, 200) || upload.fileName,
        package: pkg,
        version: field(inspected.app.version, 100),
        build: field(inspected.app.build, 100),
        sizeBytes: upload.sizeBytes,
        sha256,
        uploadedBy: upload.by.name === null ? null : field(upload.by.name, 200) || null,
        uploadedAt: new Date(this.#now()).toISOString(),
      };
      try {
        this.#store.insert({ ...app, uploadedById: upload.by.id });
      } catch (err) {
        await rm(target, { force: true });
        throw err;
      }
      stored = true;
      const removed: TestApp[] = [];
      for (const old of this.#store.versionsOf(platform, pkg).slice(TEST_APP_VERSIONS_KEPT)) {
        if (old.id === id) continue;
        if ((await this.#store.remove(old.id)) !== null) removed.push(old);
      }
      return { app, created: true, removed };
    } finally {
      // Whatever happened, the upload is over; a refused file is not kept.
      this.#uploads.delete(upload.id);
      if (!stored) await rm(upload.file, { force: true });
    }
  }

  /** Removes uploads older than an hour that nobody is writing or completing. */
  async sweep(): Promise<number> {
    const now = this.#now();
    let removed = 0;
    for (const upload of [...this.#uploads.values()]) {
      if (now - upload.createdAt < UPLOAD_TTL_MS || upload.writing > 0 || upload.completing)
        continue;
      this.#uploads.delete(upload.id);
      await rm(upload.file, { force: true });
      removed += 1;
    }
    if (removed > 0) this.#logger?.info({ removed }, 'half-finished test app uploads removed');
    return removed;
  }

  /** Stops the timer. Open uploads stay on disk until the next start removes them. */
  close(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }
}
