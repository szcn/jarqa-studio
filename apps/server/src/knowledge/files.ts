/**
 * Directory sources (Markdown, and the Git adapter later): authorised roots, recursive discovery
 * and the built-in exclusions (7.3 §6). Read-only: nothing here writes, renames or follows a
 * symbolic link.
 *
 * - The source directory's REAL path must be one of `STUDIO_KNOWLEDGE_ROOTS` or under one.
 * - A missing or unreadable directory is `source_unreachable`: never "every file was deleted".
 * - Built-in exclusions, before any user pattern: `.git` (and every dot directory),
 *   `node_modules`, `.env` files, credential-like names (`secret`, `credential`, `password`,
 *   `token`, private keys, `.npmrc` …), symbolic links (they may point outside the root).
 * - Binary files (a NUL byte or invalid UTF-8) and files over the size limit are listed as skipped,
 *   so an earlier copy of them is removed from the bank.
 */
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { KnowledgeExcludedFile, KnowledgeSkipReason } from '@studio/contracts';
import { SourceError, sha256 } from './adapter.ts';

/** Most directory entries one enumeration visits; past it the enumeration is incomplete. */
export const WALK_MAX_ENTRIES = 20_000;
export const WALK_MAX_DEPTH = 16;
const EXCLUDED_LIST_MAX = 500;

/** Real path of `dir`, which must lie in an authorised root. */
export async function authorizedDirectory(dir: string, roots: readonly string[]): Promise<string> {
  let real: string;
  try {
    real = await realpath(dir);
  } catch {
    throw new SourceError('source_unreachable');
  }
  const stat = await lstat(real).catch(() => null);
  if (!stat?.isDirectory()) throw new SourceError('source_unreachable');
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => null);
    if (realRoot === null) continue;
    if (real === realRoot || real.startsWith(`${realRoot}${path.sep}`)) return real;
  }
  throw new SourceError('source_forbidden');
}

/** Real paths of the roots that exist (for the UI). */
export async function existingRoots(roots: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const root of roots) {
    const real = await realpath(root).catch(() => null);
    if (real !== null) out.push(real);
  }
  return out;
}

/* ----------------------------------------------------------------- globs */

/** `*` within a segment, `**` across segments, `?` one character. No braces or classes. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]!;
    if (char === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else out += '[^/]*';
    } else if (char === '?') out += '[^/]';
    else out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'u');
}

/** A pattern without `/` matches any path segment (like `.gitignore`); with `/`, the whole path. */
export function matchesAny(relative: string, patterns: readonly string[]): boolean {
  const segments = relative.split('/');
  return patterns.some((pattern) => {
    const re = globToRegExp(pattern.replace(/^\/+/, '').replace(/\/+$/, ''));
    if (!pattern.replace(/\/+$/, '').includes('/')) return segments.some((seg) => re.test(seg));
    // A directory pattern covers everything below it.
    return segments.some((_, i) => re.test(segments.slice(0, i + 1).join('/')));
  });
}

/* ------------------------------------------------------------ exclusions */

const ENV_FILE = /^\.env(?:\..*)?$|\.env$/i;
/**
 * A name whose STEM ends with a credential word (`secrets.md`, `prod-credentials.yaml`,
 * `api-keys.txt`). `password-policy.md` or `token-refresh.md` (documentation about the topic)
 * are not excluded by name; their secrets are still detected and counted (K-187).
 */
const CREDENTIAL_STEM =
  /(?:^|[._-])(?:secrets?|credentials?|passwords?|passwd|tokens?|api[-_]?keys?|private[-_]?keys?|htpasswd|kubeconfig)$/i;
const CREDENTIAL_FILE =
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials|\.dockercfg)$|\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|asc|gpg)$/i;

/** Why a file name is never ingested, or null. */
export function excludedName(name: string): KnowledgeExcludedFile['reason'] | null {
  if (ENV_FILE.test(name)) return 'env';
  const stem = name.includes('.', 1) ? name.slice(0, name.lastIndexOf('.')) : name;
  if (CREDENTIAL_FILE.test(name) || CREDENTIAL_STEM.test(stem)) return 'secret';
  return null;
}

/** Why a directory is never walked, or null. */
export function excludedDirectory(name: string): KnowledgeExcludedFile['reason'] | null {
  if (name === '.git') return 'git';
  if (name === 'node_modules' || name.startsWith('.')) return 'other';
  return null;
}

/* ------------------------------------------------------------------ walk */

export interface WalkedFile {
  /** Relative to the source directory, `/` separated, NFC. */
  relative: string;
  absolute: string;
  size: number;
  mtime: string;
  /** sha256 of the bytes; null when the file was not read (too large). */
  hash: string | null;
  /** Content as UTF-8; null when skipped. */
  text: string | null;
  skip?: KnowledgeSkipReason;
}

export interface WalkResult {
  files: WalkedFile[];
  excluded: KnowledgeExcludedFile[];
  excludedTotal: number;
  /** False when a limit was hit or a directory below the root could not be read. */
  complete: boolean;
}

export interface WalkOptions {
  /** File extensions taken (lower case, with the dot). */
  extensions: readonly string[];
  include: readonly string[];
  exclude: readonly string[];
  maxFileBytes: number;
  signal?: AbortSignal;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** Reads one file of a walk (size limit, binary check, hash). */
export async function readCandidate(
  absolute: string,
  relative: string,
  maxFileBytes: number,
): Promise<WalkedFile> {
  const stat = await lstat(absolute);
  const base = {
    relative,
    absolute,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
  };
  if (!stat.isFile()) throw new SourceError('item_unreadable');
  if (stat.size > maxFileBytes)
    return { ...base, hash: `size:${stat.size}:${stat.mtimeMs}`, text: null, skip: 'too_large' };
  const bytes = await readFile(absolute);
  const hash = sha256(bytes);
  const text = decodeText(bytes);
  if (text === null) return { ...base, hash, text: null, skip: 'binary' };
  return { ...base, hash, text };
}

/**
 * Every candidate file under `root` (an authorised real path), breadth first, sorted by path.
 * Throws `source_unreachable` when the root itself cannot be read.
 */
export async function walkDirectory(root: string, options: WalkOptions): Promise<WalkResult> {
  const files: WalkedFile[] = [];
  const excluded: KnowledgeExcludedFile[] = [];
  let excludedTotal = 0;
  let complete = true;
  let visited = 0;
  const exclude = (relative: string, reason: KnowledgeExcludedFile['reason']): void => {
    excludedTotal += 1;
    if (excluded.length < EXCLUDED_LIST_MAX) excluded.push({ path: relative, reason });
  };

  const queue: { dir: string; relative: string; depth: number }[] = [
    { dir: root, relative: '', depth: 0 },
  ];
  while (queue.length > 0) {
    if (options.signal?.aborted) throw new SourceError('source_unreachable', 'aborted');
    const { dir, relative, depth } = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      if (relative === '') throw new SourceError('source_unreachable');
      complete = false;
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      visited += 1;
      if (visited > WALK_MAX_ENTRIES) {
        complete = false;
        queue.length = 0;
        break;
      }
      const name = entry.name.normalize('NFC');
      const rel = relative === '' ? name : `${relative}/${name}`;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        exclude(rel, 'outside_allowed');
        continue;
      }
      if (entry.isDirectory()) {
        const reason = excludedDirectory(name);
        if (reason) {
          exclude(rel, reason);
          continue;
        }
        if (matchesAny(rel, options.exclude)) {
          exclude(rel, 'other');
          continue;
        }
        if (depth + 1 > WALK_MAX_DEPTH) {
          complete = false;
          continue;
        }
        queue.push({ dir: abs, relative: rel, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const nameReason = excludedName(name);
      if (nameReason) {
        exclude(rel, nameReason);
        continue;
      }
      if (!options.extensions.includes(path.extname(name).toLowerCase())) continue;
      if (matchesAny(rel, options.exclude)) {
        exclude(rel, 'other');
        continue;
      }
      if (options.include.length > 0 && !matchesAny(rel, options.include)) continue;
      try {
        files.push(await readCandidate(abs, rel, options.maxFileBytes));
      } catch {
        // Listed but unread: unknown this time, never "deleted".
        complete = false;
      }
    }
  }
  files.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  return { files, excluded, excludedTotal, complete };
}
