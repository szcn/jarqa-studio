import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DEFINITION_MARKDOWN_MAX, DefinitionName, DefinitionRevision } from '@studio/contracts';
import type { DefinitionSource, RevisionOrigin } from '@studio/contracts';
import { NotFoundError, PayloadTooLargeError, ValidationError } from '../errors.ts';
import { DefinitionConflictError, DefinitionPathError } from './errors.ts';

/**
 * Versioned, file-based store for Markdown definitions (`SKILL.md`, `AGENT.md`).
 *
 *   <builtinDir>/<name>/<fileName>            shipped with the product; NEVER written
 *   <userDir>/<name>/<fileName>               user definitions and user copies of builtins
 *   <userDir>/<name>/.studio/index.json       revisions, archive flag, source
 *   <userDir>/<name>/.studio/revisions/NNNNNN.md
 *
 * The file is the single source of truth. A user directory shadows the builtin of the same
 * name. A main file edited outside Studio (its digest differs from the latest revision) is
 * adopted as a new revision the next time the definition is read, so file and index never
 * drift apart.
 *
 * Every write goes: revision file, then temp file + rename of the main file, then the index.
 * A crash between the steps leaves a valid main file; the next read repairs the index.
 *
 * Everything is synchronous: one call is one uninterrupted unit of work, so concurrent HTTP
 * requests cannot interleave inside a write. The store publishes no events; callers do.
 */

export type DefinitionWriteStep = 'files' | 'revision' | 'main' | 'index';

export interface DefinitionStoreOptions {
  /** Main file of a definition directory: `SKILL.md` or `AGENT.md`. */
  fileName: string;
  /** Used in user-facing messages: "Skill", "Ajan". */
  label: string;
  /** Read-only library directory holding the builtins; null when there are none. */
  builtinDir: string | null;
  /** Writable directory for user definitions; created on first write. */
  userDir: string;
  /** Reads the semver version out of a definition's text; null when there is none. */
  versionOf?: (markdown: string) => string | null;
  now?: () => Date;
  /** Runs after each step of a write. Tests throw from it to simulate a crash. */
  afterStep?: (step: DefinitionWriteStep, name: string) => void;
}

export interface DefinitionFileInput {
  /** Relative to the definition directory, `/` separated. */
  path: string;
  data: Buffer;
}

export interface DefinitionFileInfo {
  path: string;
  size: number;
}

export interface DefinitionRecord {
  name: string;
  source: DefinitionSource;
  /** Where the current content lives. `builtin` means there is no user copy. */
  location: 'builtin' | 'user';
  /** A builtin of the same name exists underneath a user copy. */
  shadowsBuiltin: boolean;
  dir: string;
  /** Full text of the main file; empty when `oversize`. */
  markdown: string;
  sha256: string;
  /** The main file on disk exceeds the size limit; its content was not read. */
  oversize: boolean;
  archived: boolean;
  /** Latest revision number. */
  revision: number;
  revisions: DefinitionRevision[];
  updatedAt: string;
}

export interface SaveDefinitionInput {
  name: string;
  markdown: string;
  origin: RevisionOrigin;
  note?: string | null;
  /** Optimistic concurrency: must equal the latest revision, else 409 `stale_revision`. */
  baseRevision?: number;
  /** Supporting files written before the main file (import). */
  files?: DefinitionFileInput[];
}

export interface CreateDefinitionInput {
  name: string;
  markdown: string;
  origin: RevisionOrigin;
  note?: string | null;
  source?: 'user' | 'imported';
  files?: DefinitionFileInput[];
}

export const DEFINITION_PATH_MAX = 300;
export const DEFINITION_FILE_MAX = 2_000_000;
export const DEFINITION_MAX_FILES = 200;
export const DEFINITION_TOTAL_MAX = 10_000_000;
export const EXTERNAL_EDIT_NOTE = 'Studio dışında değiştirildi';

const STUDIO_DIR = '.studio';
const REVISIONS_DIR = 'revisions';
const INDEX_FILE = 'index.json';
const STAGING_PREFIX = '.staging-';
const TEMP_MARK = '.tmp-';
const INDEX_MAX_BYTES = 5_000_000;
const WALK_MAX_DEPTH = 8;
const WALK_MAX_ENTRIES = 2000;
const VERSION = /^\d+\.\d+\.\d+$/;
const DEFAULT_VERSION = '1.0.0';

const IndexFile = z.object({
  format: z.literal(1),
  source: z.enum(['user', 'imported']),
  archived: z.boolean(),
  revisions: z.array(DefinitionRevision).min(1),
});
type IndexFile = z.infer<typeof IndexFile>;

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function lstat(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function isRealDir(target: string): boolean {
  return lstat(target)?.isDirectory() === true;
}

function isRealFile(target: string): boolean {
  return lstat(target)?.isFile() === true;
}

function revisionFileName(revision: number): string {
  return `${String(revision).padStart(6, '0')}.md`;
}

/** Temp file in the same directory, fsync, rename: readers see the old or the new content. */
function writeAtomic(file: string, data: string | Buffer): void {
  const temp = `${file}${TEMP_MARK}${randomBytes(6).toString('hex')}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * Splits an untrusted relative path into its segments. Rejects anything but a plain
 * `/`-separated relative path: no `..` or `.`, no absolute path, no empty segment, no
 * backslash, no NUL or control character.
 */
export function splitRelativePath(relPath: string): string[] {
  if (typeof relPath !== 'string' || relPath.length === 0)
    throw new DefinitionPathError(String(relPath), 'Yol boş');
  if (relPath.length > DEFINITION_PATH_MAX) throw new DefinitionPathError(relPath, 'Yol çok uzun');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(relPath))
    throw new DefinitionPathError(relPath, 'Yolda denetim karakteri var');
  if (relPath.includes('\\')) throw new DefinitionPathError(relPath, 'Yol ayracı "/" olmalı');
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath))
    throw new DefinitionPathError(relPath, 'Mutlak yol kabul edilmez');
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment === '') throw new DefinitionPathError(relPath, 'Yolda boş parça var');
    if (segment === '.' || segment === '..')
      throw new DefinitionPathError(relPath, 'Yol üst dizine çıkamaz');
  }
  return segments;
}

/**
 * Resolves `relPath` under `dir` without ever following a symbolic link. Every existing
 * component is checked with lstat; the real path of the deepest existing component must stay
 * under the real path of `dir`. With `mustExist` the target has to be a regular file.
 */
export function resolveInside(dir: string, relPath: string, mustExist: boolean): string {
  const segments = splitRelativePath(relPath);
  let current = dir;
  let existing = dir;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]!);
    const stat = lstat(current);
    if (!stat) {
      if (mustExist) throw new NotFoundError('Dosya bulunamadı');
      break;
    }
    if (stat.isSymbolicLink()) throw new DefinitionPathError(relPath, 'Simgesel bağ izlenmez');
    const last = i === segments.length - 1;
    if (!last && !stat.isDirectory()) {
      if (mustExist) throw new NotFoundError('Dosya bulunamadı');
      throw new DefinitionPathError(relPath, 'Yolun bir parçası dizin değil');
    }
    if (last && mustExist && !stat.isFile()) throw new NotFoundError('Dosya bulunamadı');
    if (last && !mustExist && !stat.isFile())
      throw new DefinitionPathError(relPath, 'Hedef bir dosya değil');
    existing = current;
  }
  const realDir = fs.realpathSync(dir);
  const realExisting = fs.realpathSync(existing);
  if (realExisting !== realDir && !realExisting.startsWith(realDir + path.sep))
    throw new DefinitionPathError(relPath, 'Yol tanım dizininin dışına çıkıyor');
  return path.join(dir, ...segments);
}

export class DefinitionStore {
  readonly fileName: string;
  readonly builtinDir: string | null;
  readonly userDir: string;
  private readonly label: string;
  private readonly versionOf: (markdown: string) => string | null;
  private readonly now: () => Date;
  private readonly afterStep: (step: DefinitionWriteStep, name: string) => void;

  constructor(options: DefinitionStoreOptions) {
    this.fileName = options.fileName;
    this.label = options.label;
    this.builtinDir = options.builtinDir;
    this.userDir = options.userDir;
    this.versionOf = options.versionOf ?? (() => null);
    this.now = options.now ?? (() => new Date());
    this.afterStep = options.afterStep ?? (() => {});
    this.sweepStaging();
  }

  /* ------------------------------ reading ------------------------------ */

  /** Every definition, user copies shadowing builtins, sorted by name. */
  list(): DefinitionRecord[] {
    const names = new Set<string>();
    for (const root of [this.builtinDir, this.userDir]) {
      if (root === null) continue;
      let entries: string[];
      try {
        entries = fs.readdirSync(root);
      } catch {
        continue;
      }
      for (const entry of entries) if (DefinitionName.safeParse(entry).success) names.add(entry);
    }
    const records: DefinitionRecord[] = [];
    for (const name of [...names].sort()) {
      const record = this.get(name);
      if (record) records.push(record);
    }
    return records;
  }

  /** The current definition, or null. Adopts an external edit of a user file. */
  get(name: string): DefinitionRecord | null {
    if (!DefinitionName.safeParse(name).success) return null;
    return this.loadUser(name) ?? this.loadBuiltin(name);
  }

  require(name: string): DefinitionRecord {
    const record = this.get(name);
    if (!record) throw new NotFoundError(`${this.label} bulunamadı`);
    return record;
  }

  exists(name: string): boolean {
    return this.get(name) !== null;
  }

  hasBuiltin(name: string): boolean {
    return DefinitionName.safeParse(name).success && this.loadBuiltin(name) !== null;
  }

  /** Immutable content of one revision. */
  readRevision(name: string, revision: number): string {
    const record = this.require(name);
    if (!record.revisions.some((entry) => entry.revision === revision))
      throw new NotFoundError('Revizyon bulunamadı');
    if (record.location === 'builtin') return record.markdown;
    if (revision === record.revision && !record.oversize) return record.markdown;
    const studio = path.join(record.dir, STUDIO_DIR);
    const file = path.join(studio, REVISIONS_DIR, revisionFileName(revision));
    if (!isRealDir(studio) || !isRealDir(path.dirname(file)) || !isRealFile(file))
      throw new NotFoundError('Revizyon içeriği bulunamadı');
    return fs.readFileSync(file, 'utf8');
  }

  /**
   * Regular files of the definition directory, sorted. Symbolic links are neither followed
   * nor listed; Studio's own bookkeeping (`.studio`) is left out.
   */
  listFiles(name: string): DefinitionFileInfo[] {
    return this.walk(this.require(name).dir);
  }

  /**
   * Reads at most `maxBytes` of a file inside the definition directory. Rejects unsafe paths
   * and symbolic links; `.studio` is not reachable.
   */
  readFile(
    name: string,
    relPath: string,
    maxBytes: number,
  ): { data: Buffer; size: number; truncated: boolean } {
    const record = this.require(name);
    const segments = splitRelativePath(relPath);
    if (segments[0]!.toLowerCase() === STUDIO_DIR) throw new NotFoundError('Dosya bulunamadı');
    const file = resolveInside(record.dir, relPath, true);
    let fd: number;
    try {
      // O_NOFOLLOW: a link swapped in after the check above is still not followed.
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      throw new NotFoundError('Dosya bulunamadı');
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new NotFoundError('Dosya bulunamadı');
      const length = Math.min(stat.size, maxBytes);
      const data = Buffer.alloc(length);
      const read = fs.readSync(fd, data, 0, length, 0);
      return { data: data.subarray(0, read), size: stat.size, truncated: stat.size > read };
    } finally {
      fs.closeSync(fd);
    }
  }

  /* ------------------------------ writing ------------------------------ */

  /** Creates a new user definition at revision 1. 409 `name_conflict` when the name is taken. */
  create(input: CreateDefinitionInput): DefinitionRecord {
    this.assertName(input.name);
    this.assertMarkdown(input.markdown);
    if (this.exists(input.name))
      throw new DefinitionConflictError(
        'name_conflict',
        `"${input.name}" adında bir ${this.label.toLowerCase()} zaten var`,
      );
    const files = this.checkFiles(input.files ?? []);
    const entry = this.entry(1, input.markdown, input.origin, input.note ?? null, null);
    this.stage(input.name, (dir) => {
      this.writeFiles(dir, files);
      this.afterStep('files', input.name);
      this.commit(dir, input.name, input.markdown, {
        format: 1,
        source: input.source ?? 'user',
        archived: false,
        revisions: [entry],
      });
    });
    return this.require(input.name);
  }

  /**
   * Writes new content as the next revision. Saving a builtin creates the user copy first
   * (revision 1 = the builtin content, then this content as revision 2); the library is not
   * touched. Content identical to the current one (and no files) is a no-op: the current
   * record is returned and no revision is added.
   */
  save(input: SaveDefinitionInput): DefinitionRecord {
    const current = this.require(input.name);
    if (input.baseRevision !== undefined && input.baseRevision !== current.revision)
      throw new DefinitionConflictError(
        'stale_revision',
        `${this.label} bu arada değişti (güncel revizyon ${current.revision}); yeniden yükleyin`,
        [{ path: 'currentRevision', message: String(current.revision) }],
      );
    this.assertMarkdown(input.markdown);
    const files = this.checkFiles(input.files ?? []);
    if (files.length === 0 && !current.oversize && sha256(input.markdown) === current.sha256)
      return current;

    const entry = this.entry(
      current.revision + 1,
      input.markdown,
      input.origin,
      input.note ?? null,
      current.revisions[current.revisions.length - 1]?.version ?? null,
    );
    if (current.location === 'builtin') {
      this.stage(input.name, (dir) => {
        this.copyBuiltin(current, dir);
        this.writeFiles(dir, files);
        this.afterStep('files', input.name);
        this.commit(
          dir,
          input.name,
          input.markdown,
          { format: 1, source: 'user', archived: false, revisions: [...current.revisions, entry] },
          [[current.revision, current.markdown]],
        );
      });
    } else {
      // The supporting files wait under temporary names (not listed, not readable by their
      // real name) and take their place only once the new main file is there: a write that
      // fails before that leaves every file of the definition as it was.
      const pending = this.prepareFiles(current.dir, files);
      try {
        this.afterStep('files', input.name);
        this.commit(
          current.dir,
          input.name,
          input.markdown,
          {
            format: 1,
            source: current.source === 'imported' ? 'imported' : 'user',
            archived: current.archived,
            revisions: [...current.revisions, entry],
          },
          [],
          pending.promote,
        );
      } finally {
        pending.discard();
      }
    }
    return this.require(input.name);
  }

  /**
   * Copies a definition (supporting files included) under a new name, at revision 1. The
   * caller supplies the main file's text, with the name inside it already rewritten.
   */
  duplicate(from: string, to: string, markdown: string, note?: string | null): DefinitionRecord {
    const source = this.require(from);
    const files = this.walk(source.dir)
      .filter((file) => file.path !== this.fileName)
      .map((file) => ({
        path: file.path,
        data: fs.readFileSync(resolveInside(source.dir, file.path, true)),
      }));
    return this.create({
      name: to,
      markdown,
      origin: 'duplicate',
      note: note ?? null,
      source: 'user',
      files,
    });
  }

  /** Archive flag. Archiving a builtin creates its user copy (the flag lives in the index). */
  setArchived(name: string, archived: boolean): DefinitionRecord {
    const current = this.require(name);
    if (current.archived === archived) return current;
    if (current.oversize) throw new PayloadTooLargeError(`${this.fileName} boyut sınırını aşıyor`);
    if (current.location === 'builtin') {
      this.stage(name, (dir) => {
        this.copyBuiltin(current, dir);
        this.commit(dir, name, current.markdown, {
          format: 1,
          source: 'user',
          archived,
          revisions: current.revisions,
        });
      });
    } else {
      this.writeIndex(current.dir, {
        format: 1,
        source: current.source === 'imported' ? 'imported' : 'user',
        archived,
        revisions: current.revisions,
      });
    }
    return this.require(name);
  }

  /** Writes the content of an old revision as a NEW revision; history is kept. */
  rollback(name: string, revision: number, baseRevision?: number): DefinitionRecord {
    const markdown = this.readRevision(name, revision);
    return this.save({
      name,
      markdown,
      origin: 'rollback',
      note: `Revizyon ${revision} geri yüklendi`,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
    });
  }

  /**
   * Removes the user definition or the user copy of a builtin (revisions included). Returns
   * the builtin that becomes visible again, or null. A builtin without a user copy cannot be
   * deleted: 409 `builtin_read_only`.
   */
  delete(name: string): DefinitionRecord | null {
    const current = this.require(name);
    if (current.location === 'builtin')
      throw new DefinitionConflictError(
        'builtin_read_only',
        `Yerleşik ${this.label.toLowerCase()} silinemez`,
      );
    fs.rmSync(current.dir, { recursive: true, force: true });
    return this.loadBuiltin(name);
  }

  /* ------------------------------ internals ------------------------------ */

  private assertName(name: string): void {
    const parsed = DefinitionName.safeParse(name);
    if (!parsed.success)
      throw new ValidationError(
        [{ path: 'name', message: 'Ad küçük harf, rakam ve tireden oluşmalı (en çok 64)' }],
        'Geçersiz ad',
      );
  }

  private assertMarkdown(markdown: string): void {
    if (markdown.length > DEFINITION_MARKDOWN_MAX)
      throw new PayloadTooLargeError(
        `${this.fileName} en çok ${DEFINITION_MARKDOWN_MAX} karakter olabilir`,
      );
    if (markdown.length === 0)
      throw new ValidationError([{ path: 'markdown', message: 'İçerik boş' }]);
  }

  private entry(
    revision: number,
    markdown: string,
    origin: RevisionOrigin,
    note: string | null,
    previousVersion: string | null,
  ): DefinitionRevision {
    return {
      revision,
      version: this.version(markdown, previousVersion),
      origin,
      note: note === null ? null : note.slice(0, 300),
      sha256: sha256(markdown),
      createdAt: this.now().toISOString(),
    };
  }

  private version(markdown: string, fallback: string | null): string {
    try {
      const found = this.versionOf(markdown);
      if (found !== null && VERSION.test(found)) return found;
    } catch {
      // an unreadable definition has no version of its own
    }
    return fallback ?? DEFAULT_VERSION;
  }

  private userPath(name: string): string {
    return path.join(this.userDir, name);
  }

  private loadBuiltin(name: string): DefinitionRecord | null {
    if (this.builtinDir === null) return null;
    const dir = path.join(this.builtinDir, name);
    const main = path.join(dir, this.fileName);
    if (!isRealDir(dir)) return null;
    const stat = lstat(main);
    if (!stat?.isFile()) return null;
    const read = this.readMain(main, stat);
    const createdAt = stat.mtime.toISOString();
    return {
      name,
      source: 'builtin',
      location: 'builtin',
      shadowsBuiltin: false,
      dir,
      markdown: read.markdown,
      sha256: read.sha256,
      oversize: read.oversize,
      archived: false,
      revision: 1,
      revisions: [
        {
          revision: 1,
          version: this.version(read.markdown, null),
          origin: 'builtin',
          note: null,
          sha256: read.sha256,
          createdAt,
        },
      ],
      updatedAt: createdAt,
    };
  }

  private readMain(
    main: string,
    stat: fs.Stats,
  ): { markdown: string; sha256: string; oversize: boolean } {
    // Characters, not bytes, are limited; four bytes per character is the UTF-8 worst case.
    if (stat.size <= DEFINITION_MARKDOWN_MAX * 4) {
      const markdown = fs.readFileSync(main, 'utf8');
      if (markdown.length <= DEFINITION_MARKDOWN_MAX)
        return { markdown, sha256: sha256(markdown), oversize: false };
    }
    return { markdown: '', sha256: sha256(''), oversize: true };
  }

  private loadUser(name: string): DefinitionRecord | null {
    const dir = this.userPath(name);
    const main = path.join(dir, this.fileName);
    if (!isRealDir(dir)) return null;
    const stat = lstat(main);
    if (!stat?.isFile()) return null;
    const read = this.readMain(main, stat);

    const stored = this.readIndex(dir);
    let index = stored ?? this.rebuildIndex(dir);
    const latest = index.revisions[index.revisions.length - 1];
    if (!read.oversize && latest?.sha256 !== read.sha256) {
      // Edited outside Studio, dropped in by hand, or a write that stopped before the index.
      const entry = this.entry(
        (latest?.revision ?? 0) + 1,
        read.markdown,
        'user',
        latest ? EXTERNAL_EDIT_NOTE : null,
        latest?.version ?? null,
      );
      index = { ...index, revisions: [...index.revisions, entry] };
      try {
        this.writeRevision(dir, entry.revision, read.markdown);
        this.writeIndex(dir, index);
      } catch {
        // Read-only data directory: the definition is still served; adoption is retried
        // on the next read.
      }
    } else if (!stored && index.revisions.length > 0) {
      try {
        this.writeIndex(dir, index);
      } catch {
        // as above
      }
    }
    if (index.revisions.length === 0) {
      // Oversize file that was never indexed: there is no content to record a revision of.
      index = {
        ...index,
        revisions: [
          {
            revision: 1,
            version: DEFAULT_VERSION,
            origin: 'user',
            note: null,
            sha256: read.sha256,
            createdAt: stat.mtime.toISOString(),
          },
        ],
      };
    }
    const last = index.revisions[index.revisions.length - 1]!;
    return {
      name,
      source: index.source,
      location: 'user',
      shadowsBuiltin: this.loadBuiltin(name) !== null,
      dir,
      markdown: read.markdown,
      sha256: read.sha256,
      oversize: read.oversize,
      archived: index.archived,
      revision: last.revision,
      revisions: index.revisions,
      updatedAt: last.createdAt,
    };
  }

  private readIndex(dir: string): IndexFile | null {
    const studio = path.join(dir, STUDIO_DIR);
    const file = path.join(studio, INDEX_FILE);
    if (!isRealDir(studio)) return null;
    const stat = lstat(file);
    if (!stat?.isFile() || stat.size > INDEX_MAX_BYTES) return null;
    try {
      const parsed = IndexFile.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (!parsed.success) return null;
      const sequential = parsed.data.revisions.every((entry, i) => entry.revision === i + 1);
      return sequential ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** The index is missing or unreadable: recover what the revision files still tell. */
  private rebuildIndex(dir: string): IndexFile {
    const revisions: DefinitionRevision[] = [];
    const studio = path.join(dir, STUDIO_DIR);
    const revisionsDir = path.join(studio, REVISIONS_DIR);
    if (isRealDir(studio) && isRealDir(revisionsDir)) {
      for (let n = 1; ; n += 1) {
        const file = path.join(revisionsDir, revisionFileName(n));
        const stat = lstat(file);
        if (!stat?.isFile() || stat.size > DEFINITION_MARKDOWN_MAX * 4) break;
        const markdown = fs.readFileSync(file, 'utf8');
        revisions.push({
          revision: n,
          version: this.version(markdown, revisions[revisions.length - 1]?.version ?? null),
          origin: 'user',
          note: null,
          sha256: sha256(markdown),
          createdAt: stat.mtime.toISOString(),
        });
      }
    }
    return { format: 1, source: 'user', archived: false, revisions };
  }

  private ensureStudioDirs(dir: string): string {
    const studio = path.join(dir, STUDIO_DIR);
    const revisions = path.join(studio, REVISIONS_DIR);
    for (const target of [studio, revisions]) {
      const stat = lstat(target);
      if (!stat) fs.mkdirSync(target, { mode: 0o700 });
      else if (!stat.isDirectory())
        throw new DefinitionPathError(STUDIO_DIR, 'Kayıt dizini bir dizin değil');
    }
    return revisions;
  }

  private writeRevision(dir: string, revision: number, markdown: string): void {
    const revisions = this.ensureStudioDirs(dir);
    writeAtomic(path.join(revisions, revisionFileName(revision)), markdown);
  }

  private writeIndex(dir: string, index: IndexFile): void {
    this.ensureStudioDirs(dir);
    writeAtomic(path.join(dir, STUDIO_DIR, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`);
  }

  /** Revision file → main file (temp + rename) → index. */
  private commit(
    dir: string,
    name: string,
    markdown: string,
    index: IndexFile,
    /** Earlier revisions a freshly staged user copy starts from (the builtin content). */
    earlier: Array<[number, string]> = [],
    /** Runs right after the main file was replaced, before anything else can fail. */
    afterMain: () => void = () => {},
  ): void {
    const main = path.join(dir, this.fileName);
    const existing = lstat(main);
    if (existing && !existing.isFile())
      throw new DefinitionPathError(this.fileName, 'Tanım dosyası sıradan bir dosya değil');
    const latest = index.revisions[index.revisions.length - 1]!;
    for (const [revision, content] of earlier) this.writeRevision(dir, revision, content);
    this.writeRevision(dir, latest.revision, markdown);
    this.afterStep('revision', name);
    writeAtomic(main, markdown);
    afterMain();
    this.afterStep('main', name);
    this.writeIndex(dir, index);
    this.afterStep('index', name);
  }

  private copyBuiltin(builtin: DefinitionRecord, dir: string): void {
    for (const file of this.walk(builtin.dir)) {
      if (file.path === this.fileName) continue;
      const target = path.join(dir, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, fs.readFileSync(resolveInside(builtin.dir, file.path, true)), {
        mode: 0o600,
      });
    }
  }

  /**
   * Builds a definition directory aside and moves it into place with one rename, so a
   * half-built directory is never visible under its name.
   */
  private stage(name: string, build: (dir: string) => void): void {
    fs.mkdirSync(this.userDir, { recursive: true, mode: 0o700 });
    const staging = path.join(this.userDir, `${STAGING_PREFIX}${randomBytes(6).toString('hex')}`);
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
      build(staging);
      this.clearLeftover(name);
      fs.renameSync(staging, this.userPath(name));
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  /** Something without a main file sits where the new directory goes. */
  private clearLeftover(name: string): void {
    const target = this.userPath(name);
    const stat = lstat(target);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(target);
      return;
    }
    const removable =
      stat.isDirectory() && fs.readdirSync(target).every((entry) => entry === STUDIO_DIR);
    if (!removable)
      throw new DefinitionConflictError(
        'name_conflict',
        `"${name}" dizini var ama içinde ${this.fileName} yok; elle temizlenmeli`,
      );
    fs.rmSync(target, { recursive: true, force: true });
  }

  /** Staging directories left behind by a process that died mid-create. */
  private sweepStaging(): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.userDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.startsWith(STAGING_PREFIX)) continue;
      try {
        fs.rmSync(path.join(this.userDir, entry), { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }

  /** Validates supporting files before anything is written. */
  private checkFiles(files: DefinitionFileInput[]): DefinitionFileInput[] {
    if (files.length > DEFINITION_MAX_FILES)
      throw new PayloadTooLargeError(`En çok ${DEFINITION_MAX_FILES} dosya kabul edilir`);
    const seen = new Set<string>();
    let total = 0;
    for (const file of files) {
      const segments = splitRelativePath(file.path);
      const folded = file.path.toLowerCase().normalize('NFC');
      if (segments[0]!.toLowerCase() === STUDIO_DIR)
        throw new DefinitionPathError(file.path, 'Ayrılmış dizin');
      if (segments.some((segment) => segment.includes(TEMP_MARK)))
        throw new DefinitionPathError(file.path, 'Ayrılmış dosya adı');
      if (folded === this.fileName.toLowerCase())
        throw new DefinitionPathError(file.path, 'Tanım dosyası ayrıca verilir');
      for (const other of seen) {
        if (other === folded || other.startsWith(`${folded}/`) || folded.startsWith(`${other}/`))
          throw new DefinitionPathError(file.path, 'Yol başka bir dosyayla çakışıyor');
      }
      seen.add(folded);
      if (file.data.length > DEFINITION_FILE_MAX)
        throw new PayloadTooLargeError(`Dosya çok büyük: ${file.path}`);
      total += file.data.length;
      if (total > DEFINITION_TOTAL_MAX)
        throw new PayloadTooLargeError('Dosyaların toplam boyutu sınırı aşıyor');
    }
    return files;
  }

  private writeFiles(dir: string, files: DefinitionFileInput[]): void {
    // Every target is resolved before the first byte is written: all or nothing on bad paths.
    for (const file of files) resolveInside(dir, file.path, false);
    for (const file of files) {
      const target = resolveInside(dir, file.path, false);
      const segments = file.path.split('/');
      let current = dir;
      for (const segment of segments.slice(0, -1)) {
        current = path.join(current, segment);
        const stat = lstat(current);
        if (!stat) fs.mkdirSync(current, { mode: 0o700 });
        else if (!stat.isDirectory())
          throw new DefinitionPathError(file.path, 'Yolun bir parçası dizin değil');
      }
      writeAtomic(target, file.data);
    }
  }

  /**
   * Writes the files next to their targets under temporary names. `promote` renames each into
   * place; `discard` removes whatever was not promoted (and the directories made for it).
   */
  private prepareFiles(
    dir: string,
    files: DefinitionFileInput[],
  ): { promote: () => void; discard: () => void } {
    // Every target is checked before the first byte is written: all or nothing on bad paths.
    for (const file of files) {
      const stat = lstat(resolveInside(dir, file.path, false));
      if (stat && !stat.isFile())
        throw new DefinitionPathError(file.path, 'Hedef sıradan bir dosya değil');
    }
    const pending: Array<{ temp: string; target: string }> = [];
    const madeDirs: string[] = [];
    const discard = (): void => {
      for (const { temp } of pending.splice(0)) fs.rmSync(temp, { force: true });
      for (const made of madeDirs.splice(0).reverse()) {
        try {
          fs.rmdirSync(made);
        } catch {
          // not empty: a promoted file lives in it
        }
      }
    };
    try {
      for (const file of files) {
        const target = resolveInside(dir, file.path, false);
        let current = dir;
        for (const segment of file.path.split('/').slice(0, -1)) {
          current = path.join(current, segment);
          const stat = lstat(current);
          if (!stat) {
            fs.mkdirSync(current, { mode: 0o700 });
            madeDirs.push(current);
          } else if (!stat.isDirectory())
            throw new DefinitionPathError(file.path, 'Yolun bir parçası dizin değil');
        }
        const temp = `${target}${TEMP_MARK}${randomBytes(6).toString('hex')}`;
        pending.push({ temp, target });
        const fd = fs.openSync(temp, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, file.data);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch (err) {
      discard();
      throw err;
    }
    return {
      promote: () => {
        for (const entry of pending.splice(0)) fs.renameSync(entry.temp, entry.target);
      },
      discard,
    };
  }

  private walk(root: string): DefinitionFileInfo[] {
    const files: DefinitionFileInfo[] = [];
    const visit = (dir: string, prefix: string, depth: number): void => {
      if (depth > WALK_MAX_DEPTH) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (files.length >= WALK_MAX_ENTRIES) return;
        if (prefix === '' && entry.name === STUDIO_DIR) continue;
        if (entry.name.includes(TEMP_MARK)) continue;
        const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
        // Dirent types come from lstat: a link is neither a file nor a directory here.
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) visit(path.join(dir, entry.name), rel, depth + 1);
        else if (entry.isFile()) {
          const stat = lstat(path.join(dir, entry.name));
          if (stat?.isFile()) files.push({ path: rel, size: stat.size });
        }
      }
    };
    visit(root, '', 0);
    return files;
  }
}
