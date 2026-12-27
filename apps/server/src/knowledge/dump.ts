/**
 * Read-only JSONL dump directories (FAZ 7.3, K-196): the Jira and Confluence dumps written on
 * another machine by the coordinator's `dokum.py` (`jira.jsonl`, `confluence.jsonl`,
 * `manifest.json`). Shared by the Jira and Confluence dump adapters.
 *
 * - The directory's REAL path must be one of `STUDIO_KNOWLEDGE_DUMP_ROOTS` or under one; the
 *   files must be regular files (not symbolic links). Nothing here writes.
 * - The file is streamed (never read whole); every record is remembered by its byte range, which
 *   is the adapter's locator, so `fetch` reads one line.
 * - Completeness (K-185, K-196): the dump counts as complete only when the manifest says
 *   `status: "complete"` and its byte count, line count and sha256 for the file match what was
 *   read, and every line parsed. Anything else (no manifest, an interrupted or erroring dump, a
 *   truncated or edited file, a bad line) is `complete: false`: the planner deletes nothing.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { SourceError } from './adapter.ts';
import type { AdapterSource } from './adapter.ts';
import { authorizedDirectory } from './files.ts';

export const DUMP_MANIFEST = 'manifest.json';
/** Longest line read (one issue or page with its comments); longer lines are not parsed. */
export const DUMP_LINE_MAX = 16 * 1024 * 1024;
const MANIFEST_MAX = 4 * 1024 * 1024;

export type Json = Record<string, unknown>;

/** Why a dump is not complete (codes only: counted in the dry run, never content). */
export type DumpGap =
  | 'manifest_missing'
  | 'manifest_status'
  | 'manifest_mismatch'
  | 'line_invalid'
  | 'line_too_long'
  | 'line_unterminated'
  | 'record_invalid'
  | 'record_partial'
  | 'selection_truncated'
  /** K-205: the Jira records that select a filtered Confluence source were read only in part. */
  | 'linked_set_incomplete';

export interface DumpManifest {
  status: string | null;
  /** `outputs[<file>]`: what the writer saw when it finished. */
  outputs: Record<string, { bytes: number | null; lines: number | null; sha256: string | null }>;
  raw: Json;
}

export const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** The dump directory of a source: `dump` location under an authorised dump root. */
export async function dumpDirectory(
  source: AdapterSource,
  roots: readonly string[],
): Promise<string> {
  if (source.location.type !== 'dump') throw new SourceError('source_invalid');
  return authorizedDirectory(source.location.path, roots);
}

/** A dump file inside the (real) directory: a regular file, not a link. */
export async function dumpFile(dir: string, name: string): Promise<string> {
  const file = path.join(dir, name);
  const stat = await lstat(file).catch(() => null);
  if (stat === null) throw new SourceError('source_unreachable');
  if (stat.isSymbolicLink()) throw new SourceError('source_forbidden');
  if (!stat.isFile()) throw new SourceError('source_invalid');
  return file;
}

/** The manifest, or null when it is missing or not a JSON object. */
export async function readManifest(dir: string): Promise<DumpManifest | null> {
  const file = path.join(dir, DUMP_MANIFEST);
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > MANIFEST_MAX) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isObject(raw)) return null;
  const outputs: DumpManifest['outputs'] = {};
  if (isObject(raw.outputs))
    for (const [name, info] of Object.entries(raw.outputs))
      if (isObject(info))
        outputs[name] = {
          bytes: num(info.bytes),
          lines: num(info.lines),
          sha256: typeof info.sha256 === 'string' ? info.sha256 : null,
        };
  return { status: typeof raw.status === 'string' ? raw.status : null, outputs, raw };
}

export interface DumpLine {
  /** Byte offset of the line in the file. */
  offset: number;
  /** Byte length, without the newline. */
  length: number;
  record: Json;
  /** sha256 of the line's bytes (when the record has no usable `content_hash`). */
  hash: string;
}

export interface DumpScan {
  gaps: Set<DumpGap>;
  bytes: number;
  lines: number;
  sha256: string;
}

/**
 * Streams a JSONL file and calls `onLine` for every record (a JSON object). Bad, overlong and
 * unterminated lines are not passed on; they make the scan incomplete.
 */
export async function scanDump(
  file: string,
  signal: AbortSignal,
  onLine: (line: DumpLine) => void,
): Promise<DumpScan> {
  const gaps = new Set<DumpGap>();
  const digest = createHash('sha256');
  let bytes = 0;
  let lines = 0;
  let lineStart = 0;
  let pending: Buffer[] = [];
  let pendingLength = 0;
  let overlong = false;

  const handle = (line: Buffer, offset: number): void => {
    lines += 1;
    if (line.length === 0 || line.toString('latin1').trim() === '') return;
    let record: unknown;
    try {
      record = JSON.parse(line.toString('utf8'));
    } catch {
      gaps.add('line_invalid');
      return;
    }
    if (!isObject(record)) {
      gaps.add('line_invalid');
      return;
    }
    onLine({
      offset,
      length: line.length,
      record,
      hash: createHash('sha256').update(line).digest('hex'),
    });
  };

  let stream;
  try {
    stream = createReadStream(file, { highWaterMark: 1024 * 1024, signal });
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      digest.update(chunk);
      bytes += chunk.length;
      let from = 0;
      for (;;) {
        const newline = chunk.indexOf(0x0a, from);
        const end = newline < 0 ? chunk.length : newline;
        const piece = chunk.subarray(from, end);
        if (!overlong) {
          if (pendingLength + piece.length > DUMP_LINE_MAX) {
            overlong = true;
            pending = [];
          } else if (piece.length > 0) pending.push(Buffer.from(piece));
        }
        pendingLength += piece.length;
        if (newline < 0) break;
        if (overlong) {
          lines += 1;
          gaps.add('line_too_long');
        } else handle(Buffer.concat(pending, pendingLength), lineStart);
        lineStart += pendingLength + 1;
        pending = [];
        pendingLength = 0;
        overlong = false;
        from = newline + 1;
      }
    }
  } catch (err) {
    if (signal.aborted) throw err;
    throw new SourceError('source_unreachable');
  }
  // The writer ends every line with a newline: a last line without one was cut off.
  if (pendingLength > 0) {
    lines += 1;
    gaps.add('line_unterminated');
  }
  return { gaps, bytes, lines, sha256: digest.digest('hex') };
}

/** Manifest checks for one dump file (status, size, line count, checksum). */
export function manifestGaps(
  manifest: DumpManifest | null,
  name: string,
  scan: DumpScan,
): DumpGap[] {
  if (manifest === null) return ['manifest_missing'];
  const gaps: DumpGap[] = [];
  if (manifest.status !== 'complete') gaps.push('manifest_status');
  const out = manifest.outputs[name];
  if (
    !out ||
    out.bytes !== scan.bytes ||
    out.lines !== scan.lines ||
    out.sha256?.toLowerCase() !== scan.sha256
  )
    gaps.push('manifest_mismatch');
  return gaps;
}

/** `<offset>:<length>` → numbers, or null. */
export function parseLocator(locator: string): { offset: number; length: number } | null {
  const match = /^(\d{1,15}):(\d{1,9})$/.exec(locator);
  if (!match) return null;
  const offset = Number(match[1]);
  const length = Number(match[2]);
  if (!Number.isSafeInteger(offset) || length < 2 || length > DUMP_LINE_MAX) return null;
  return { offset, length };
}

/** One record by its byte range; null when the bytes there are not a JSON object any more. */
export async function readRecord(file: string, locator: string): Promise<Json | null> {
  const range = parseLocator(locator);
  if (range === null) return null;
  let handle;
  try {
    handle = await open(file, 'r');
  } catch {
    throw new SourceError('item_unreadable');
  }
  try {
    const buffer = Buffer.alloc(range.length);
    const { bytesRead } = await handle.read(buffer, 0, range.length, range.offset);
    if (bytesRead !== range.length) return null;
    const parsed: unknown = JSON.parse(buffer.toString('utf8'));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * A record by id when its byte range moved (the dump was replaced between the plan and the run):
 * a fresh scan, the last occurrence wins. Null when it is not there.
 */
export async function findRecord(
  file: string,
  matches: (record: Json) => boolean,
  signal: AbortSignal,
): Promise<Json | null> {
  let found: Json | null = null;
  await scanDump(file, signal, (line) => {
    if (matches(line.record)) found = line.record;
  });
  return found;
}

/* ---------------------------------------------------------------- values */

export const str = (value: unknown, max = 300): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
};

/** Strings of a list (names, keys, labels), trimmed, at most `max`. */
export const strings = (value: unknown, max = 200): string[] =>
  Array.isArray(value)
    ? value
        .map((item) => str(item, 200))
        .filter((item): item is string => item !== null)
        .slice(0, max)
    : [];

/** Jira (`+0300`) and ISO timestamps → ISO UTC; null when unparseable. */
export function isoTime(value: unknown): string | null {
  const raw = str(value, 60);
  if (raw === null) return null;
  const fixed = raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const time = Date.parse(fixed);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** An `http(s)` URL (≤ 2000 characters) or null. */
export function httpUrl(value: unknown): URL | null {
  const raw = str(value, 2000);
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export const isSha256 = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/**
 * Labels that mark an item as not for the knowledge base (K-196). Matched case-insensitively,
 * whole label. The dump itself already leaves out visibility-restricted comments and 403 pages.
 */
export const RESTRICTED_LABELS = new Set([
  'confidential',
  'restricted',
  'private',
  'secret',
  'gizli',
  'kisitli',
  'kısıtlı',
  'no-knowledge',
  'knowledge-exclude',
]);

export const hasRestrictedLabel = (labels: readonly string[]): boolean =>
  labels.some(
    (label) =>
      RESTRICTED_LABELS.has(label.toLowerCase()) ||
      RESTRICTED_LABELS.has(label.toLocaleLowerCase('tr')),
  );
