import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import type { ReadStream } from 'node:fs';
import path from 'node:path';
import type { Evidence, EvidenceType, Json } from '@studio/contracts';
import { ensurePrivateDir } from '../paths.ts';
import type { RunStore } from './store.ts';

export const RUNS_DIR = 'runs';

/** `<dataDir>/runs/<run>/<directory>/` per evidence type (`docs/EXECUTION.md`, "Kanıt deposu"). */
const DIRECTORY: Record<EvidenceType, string> = {
  screenshot: 'screenshots',
  page_snapshot: 'metadata',
  http_exchange: 'network',
  console: 'logs',
  network: 'network',
  trace: 'traces',
  download: 'metadata',
  test_definition: 'generated-tests',
  log: 'logs',
  summary: 'summary',
};

/** A stored relative path that stays under `runs/` (no absolute path, `..`, `.` or empty part). */
const isSafeRelative = (relative: string): boolean =>
  !path.isAbsolute(relative) &&
  !relative.includes('\\') &&
  !relative.includes('\0') &&
  !relative.split('/').some((part) => part === '..' || part === '.' || part === '') &&
  relative.startsWith(`${RUNS_DIR}/`);

/** Writing this evidence would take the run past its `maxEvidenceBytes`. */
export class EvidenceLimitError extends Error {
  override name = 'EvidenceLimitError';
}

export interface NewEvidence {
  runId: string;
  caseId: string | null;
  stepId: string | null;
  agentId: string | null;
  type: EvidenceType;
  title: string;
  mediaType: string;
  /** Without the dot. */
  extension: string;
  data: Buffer;
  sensitive?: boolean | undefined;
  metadata?: Record<string, Json> | undefined;
  /** Screenshot taken for an assertion: stored under `assertions/`. */
  forAssertion?: boolean | undefined;
}

export type EvidenceContent =
  | { status: 'ok'; stream: ReadStream; sizeBytes: number }
  /** The file is gone (retention, manual cleanup). */
  | { status: 'missing' }
  /** The stored path does not lead to a regular file inside the run directory. */
  | { status: 'unsafe' };

export interface RetentionResult {
  runs: number;
  files: number;
}

/**
 * Evidence files. Written once (exclusive create, 0600) under `<dataDir>/runs/<run>/…`,
 * hashed and measured; the metadata row goes to SQLite. Reads re-validate the path every time
 * and never follow a symbolic link.
 */
export class EvidenceStore {
  readonly #dataDir: string;
  readonly #store: RunStore;

  constructor(options: { dataDir: string; store: RunStore }) {
    this.#dataDir = options.dataDir;
    this.#store = options.store;
    ensurePrivateDir(path.join(this.#dataDir, RUNS_DIR));
  }

  runDir(runId: string): string {
    return path.join(this.#dataDir, RUNS_DIR, runId);
  }

  /** Throws `EvidenceLimitError` (and writes nothing) when the run's byte ceiling would be passed. */
  write(input: NewEvidence, maxRunBytes: number): Evidence {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(input.runId)) throw new Error('invalid run id');
    const used = this.#store.evidenceBytes(input.runId);
    if (used + input.data.byteLength > maxRunBytes)
      throw new EvidenceLimitError(
        `Kanıt tavanı aşıldı: ${used + input.data.byteLength} > ${maxRunBytes} bayt`,
      );

    const id = randomUUID();
    const extension = /^[a-z0-9]{1,8}$/.test(input.extension) ? input.extension : 'bin';
    const directory = input.forAssertion ? 'assertions' : DIRECTORY[input.type];
    const relativePath = [RUNS_DIR, input.runId, directory, `${id}.${extension}`].join('/');
    const dir = path.join(this.runDir(input.runId), directory);
    ensurePrivateDir(this.runDir(input.runId));
    ensurePrivateDir(dir);

    // `wx`: the file must not exist; evidence is never overwritten.
    const fd = openSync(path.join(dir, `${id}.${extension}`), 'wx', 0o600);
    try {
      writeSync(fd, input.data);
    } finally {
      closeSync(fd);
    }

    const evidence: Evidence = {
      id,
      runId: input.runId,
      caseId: input.caseId,
      stepId: input.stepId,
      agentId: input.agentId,
      type: input.type,
      title: input.title.slice(0, 200),
      mediaType: input.mediaType.slice(0, 100),
      sizeBytes: input.data.byteLength,
      sha256: createHash('sha256').update(input.data).digest('hex'),
      relativePath,
      missing: false,
      sensitive: input.sensitive ?? false,
      metadata: input.metadata ?? {},
      createdAt: new Date().toISOString(),
    };
    this.#store.insertEvidence(evidence);
    return evidence;
  }

  /**
   * Opens the file for reading. The path must resolve, link-free, to a regular file under
   * `<dataDir>/runs/`: a stored path that escapes or passes through a symbolic link is refused.
   * The caller must consume or destroy the stream (it owns the file descriptor).
   */
  open(evidence: Evidence, range?: { start: number; end: number }): EvidenceContent {
    if (evidence.missing) return { status: 'missing' };
    const relative = evidence.relativePath;
    if (!isSafeRelative(relative)) return { status: 'unsafe' };

    let root: string;
    try {
      root = realpathSync(this.#dataDir);
    } catch {
      return { status: 'missing' };
    }
    const expected = path.join(root, ...relative.split('/'));
    let fd: number;
    try {
      // A link anywhere on the way makes the real path differ from the expected one.
      if (realpathSync(expected) !== expected) return { status: 'unsafe' };
      fd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.#store.markEvidenceMissing(evidence.id);
        return { status: 'missing' };
      }
      return { status: 'unsafe' };
    }
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      return { status: 'unsafe' };
    }
    return {
      status: 'ok',
      // `range` (inclusive byte positions) reads a window; `sizeBytes` is always the whole file.
      stream: createReadStream('', { fd, autoClose: true, ...range }),
      sizeBytes: stat.size,
    };
  }

  /**
   * Marks `missing` every given record whose file is gone (`lstat`; nothing is opened or read).
   * Called before a report is built, so a deleted file shows at once, and alike, in the report,
   * its JSON and its HTML, not only after somebody tried to read it. A path that is not safe is
   * left to `open` (it answers `unsafe`); when the data directory itself cannot be resolved
   * nothing is marked. Returns how many records became `missing`.
   */
  probe(evidence: readonly Evidence[]): number {
    let root: string;
    try {
      root = realpathSync(this.#dataDir);
    } catch {
      return 0;
    }
    let marked = 0;
    for (const item of evidence) {
      if (item.missing || !isSafeRelative(item.relativePath)) continue;
      try {
        const found = lstatSync(path.join(root, ...item.relativePath.split('/')), {
          throwIfNoEntry: false,
        });
        if (found !== undefined) continue;
      } catch (err) {
        // A file where a directory should be: the evidence file is gone all the same.
        if ((err as NodeJS.ErrnoException).code !== 'ENOTDIR') continue;
      }
      this.#store.markEvidenceMissing(item.id);
      marked += 1;
    }
    return marked;
  }

  /**
   * A cheap stamp of the run's evidence directories: the modification time of the run
   * directory and of each directory in it (removing a file changes its directory's time). The
   * report cache keys on it, so a file removed by hand makes the next read build again (and
   * `probe` marks it). `absent` when the run has no directory.
   */
  directoryStamp(runId: string): string {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(runId)) return 'absent';
    const dir = this.runDir(runId);
    try {
      const parts = [String(statSync(dir, { bigint: true }).mtimeNs)];
      const names = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      for (const name of names)
        parts.push(`${name}:${String(statSync(path.join(dir, name), { bigint: true }).mtimeNs)}`);
      return parts.join(',');
    } catch {
      return 'absent';
    }
  }

  /** Deletes a run's files and marks its evidence `missing`. The records stay. */
  removeRunFiles(runId: string): number {
    rmSync(this.runDir(runId), { recursive: true, force: true });
    return this.#store.markRunEvidenceMissing(runId);
  }

  /**
   * Startup housekeeping over FINISHED runs: files of runs older than `retentionDays` go, then
   * the oldest runs' files until the total is under `maxTotalBytes`.
   */
  applyRetention(options: {
    retentionDays: number;
    maxTotalBytes: number;
    now?: number;
  }): RetentionResult {
    const cutoff = (options.now ?? Date.now()) - options.retentionDays * 24 * 60 * 60 * 1000;
    const runs = this.#store.listFinishedRunsWithBytes().filter((run) => run.bytes > 0);
    let total = runs.reduce((sum, run) => sum + run.bytes, 0);
    const result: RetentionResult = { runs: 0, files: 0 };
    for (const run of runs) {
      const expired = Date.parse(run.finishedAt) < cutoff;
      if (!expired && total <= options.maxTotalBytes) continue;
      result.files += this.removeRunFiles(run.id);
      result.runs += 1;
      total -= run.bytes;
    }
    return result;
  }
}
