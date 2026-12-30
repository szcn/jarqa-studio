/**
 * K-391: a bounded ZIP reader that works on a file on disk by random access. The archive is never
 * loaded whole (uploads go up to 500 MB) and nothing is extracted to disk: the central directory is
 * listed, and one entry at a time can be read into memory under a hard cap on its inflated size.
 *
 * Everything in the file is treated as hostile: every offset and length is checked against the file
 * size, the directory size and the entry count are capped, the declared uncompressed size is not
 * trusted, and encrypted entries are refused.
 */
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { crc32, inflateRawSync } from 'node:zlib';

export type ZipErrorCode =
  | 'not-zip'
  | 'truncated'
  | 'bad-directory'
  | 'directory-too-large'
  | 'too-many-entries'
  | 'unsupported'
  | 'bad-entry'
  | 'encrypted'
  | 'entry-too-large'
  | 'bad-data'
  | 'crc-mismatch';

export class ZipError extends Error {
  readonly code: ZipErrorCode;

  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

/** The central directory may not be larger than this. */
export const ZIP_MAX_DIRECTORY_BYTES = 32 * 1024 * 1024;
/** An archive may not list more entries than this. */
export const ZIP_MAX_ENTRIES = 200_000;
/** Default cap on the inflated size of one entry read into memory. */
export const ZIP_MAX_ENTRY_BYTES = 5 * 1024 * 1024;

export interface ZipLimits {
  maxDirectoryBytes?: number;
  maxEntries?: number;
}

export interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  /** 0 = stored, 8 = deflate; anything else cannot be read. */
  method: number;
  flags: number;
  crc32: number;
  localHeaderOffset: number;
  isDirectory: boolean;
  /** The name could escape a directory when extracted; the caller refuses the file. */
  unsafe: boolean;
}

export interface ZipArchive {
  fileSize: number;
  entries: ZipEntry[];
  /** Reads one entry into memory; throws "entry-too-large" as soon as "maxBytes" is exceeded. */
  readEntry(entry: ZipEntry, maxBytes?: number): Promise<Buffer>;
  close(): Promise<void>;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const END_BYTES = 22;
const LOCATOR64_BYTES = 20;
const END64_BYTES = 56;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const MAX_COMMENT = 0xffff;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
/** Bits 0 (encrypted), 6 (strong encryption) and 13 (masked header values). */
const ENCRYPTION_FLAGS = 0x2041;

/** True for a name with a ".." segment, an absolute path, a backslash or a NUL (or no name at all). */
export function isUnsafeZipName(name: string): boolean {
  if (name.length === 0) return true;
  if (name.includes('\0') || name.includes('\\')) return true;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return true;
  return name.split('/').includes('..');
}

async function readAt(
  fh: FileHandle,
  position: number,
  length: number,
  fileSize: number,
): Promise<Buffer> {
  if (
    !Number.isSafeInteger(position) ||
    !Number.isSafeInteger(length) ||
    position < 0 ||
    length < 0 ||
    position + length > fileSize
  ) {
    throw new ZipError('truncated', 'a range points outside the file');
  }
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new ZipError('truncated', 'the file ended early');
    done += bytesRead;
  }
  return buffer;
}

function u64(buffer: Buffer, offset: number): number {
  if (offset + 8 > buffer.length) throw new ZipError('bad-directory', 'a 64-bit field is cut');
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipError('bad-directory', 'a 64-bit field is out of range');
  }
  return Number(value);
}

interface DirectoryPlace {
  entryCount: number;
  size: number;
  offset: number;
  /** Where the end records start: the directory must end at or before this. */
  limit: number;
}

async function findDirectory(fh: FileHandle, fileSize: number): Promise<DirectoryPlace> {
  if (fileSize < END_BYTES) throw new ZipError('not-zip', 'too short to be a zip');
  const tailLength = Math.min(fileSize, END_BYTES + MAX_COMMENT);
  const tailStart = fileSize - tailLength;
  const tail = await readAt(fh, tailStart, tailLength, fileSize);
  let at = -1;
  for (let i = tailLength - END_BYTES; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== SIG_END) continue;
    if (i + END_BYTES + tail.readUInt16LE(i + 20) <= tailLength) {
      at = i;
      break;
    }
  }
  if (at === -1) throw new ZipError('not-zip', 'no end-of-central-directory record');
  const endOffset = tailStart + at;
  const disk = tail.readUInt16LE(at + 4);
  const directoryDisk = tail.readUInt16LE(at + 6);
  const entriesHere = tail.readUInt16LE(at + 8);
  const entryCount = tail.readUInt16LE(at + 10);
  const size = tail.readUInt32LE(at + 12);
  const offset = tail.readUInt32LE(at + 16);

  const needs64 =
    disk === U16_MAX ||
    directoryDisk === U16_MAX ||
    entriesHere === U16_MAX ||
    entryCount === U16_MAX ||
    size === U32_MAX ||
    offset === U32_MAX;
  if (needs64 && endOffset >= LOCATOR64_BYTES) {
    const locator = await readAt(fh, endOffset - LOCATOR64_BYTES, LOCATOR64_BYTES, fileSize);
    if (locator.readUInt32LE(0) === SIG_LOCATOR64) {
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) > 1) {
        throw new ZipError('unsupported', 'multi-disk archive');
      }
      const end64Offset = u64(locator, 8);
      const end64 = await readAt(fh, end64Offset, END64_BYTES, fileSize);
      if (end64.readUInt32LE(0) !== SIG_END64) {
        throw new ZipError('bad-directory', 'no ZIP64 end record where the locator points');
      }
      if (end64.readUInt32LE(16) !== 0 || end64.readUInt32LE(20) !== 0) {
        throw new ZipError('unsupported', 'multi-disk archive');
      }
      const count64 = u64(end64, 32);
      if (u64(end64, 24) !== count64) throw new ZipError('unsupported', 'multi-disk archive');
      return {
        entryCount: count64,
        size: u64(end64, 40),
        offset: u64(end64, 48),
        limit: end64Offset,
      };
    }
  }
  if (needs64) throw new ZipError('bad-directory', 'ZIP64 values without a ZIP64 end record');
  if (disk !== 0 || directoryDisk !== 0 || entriesHere !== entryCount) {
    throw new ZipError('unsupported', 'multi-disk archive');
  }
  return { entryCount, size, offset, limit: endOffset };
}

/** Replaces the 32-bit placeholders of a directory record with the values of its ZIP64 extra field. */
function applyZip64(extra: Buffer, entry: ZipEntry): void {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    const start = at + 4;
    if (start + length > extra.length) throw new ZipError('bad-directory', 'an extra field is cut');
    if (id === 0x0001) {
      const field = extra.subarray(start, start + length);
      let cursor = 0;
      if (entry.uncompressedSize === U32_MAX) {
        entry.uncompressedSize = u64(field, cursor);
        cursor += 8;
      }
      if (entry.compressedSize === U32_MAX) {
        entry.compressedSize = u64(field, cursor);
        cursor += 8;
      }
      if (entry.localHeaderOffset === U32_MAX) entry.localHeaderOffset = u64(field, cursor);
      return;
    }
    at = start + length;
  }
  throw new ZipError('bad-directory', 'ZIP64 values without a ZIP64 extra field');
}

async function readDirectory(
  fh: FileHandle,
  fileSize: number,
  limits: Required<ZipLimits>,
): Promise<ZipEntry[]> {
  const place = await findDirectory(fh, fileSize);
  if (place.entryCount > limits.maxEntries) {
    throw new ZipError('too-many-entries', 'the archive lists too many entries');
  }
  if (place.size > limits.maxDirectoryBytes) {
    throw new ZipError('directory-too-large', 'the central directory is too large');
  }
  if (place.offset + place.size > place.limit || place.entryCount * CENTRAL_BYTES > place.size) {
    throw new ZipError('bad-directory', 'the central directory does not fit in the file');
  }
  const directory = await readAt(fh, place.offset, place.size, fileSize);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < place.entryCount; i++) {
    if (at + CENTRAL_BYTES > directory.length || directory.readUInt32LE(at) !== SIG_CENTRAL) {
      throw new ZipError('bad-directory', 'a central directory record is missing');
    }
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    const nameStart = at + CENTRAL_BYTES;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > directory.length) {
      throw new ZipError('bad-directory', 'a central directory record is cut');
    }
    const name = directory.toString('utf8', nameStart, nameStart + nameLength);
    const entry: ZipEntry = {
      name,
      flags: directory.readUInt16LE(at + 8),
      method: directory.readUInt16LE(at + 10),
      crc32: directory.readUInt32LE(at + 16),
      compressedSize: directory.readUInt32LE(at + 20),
      uncompressedSize: directory.readUInt32LE(at + 24),
      localHeaderOffset: directory.readUInt32LE(at + 42),
      isDirectory: name.endsWith('/'),
      unsafe: isUnsafeZipName(name),
    };
    if (
      entry.compressedSize === U32_MAX ||
      entry.uncompressedSize === U32_MAX ||
      entry.localHeaderOffset === U32_MAX
    ) {
      applyZip64(directory.subarray(nameStart + nameLength, next - commentLength), entry);
    }
    if (
      entry.localHeaderOffset + LOCAL_BYTES > place.offset ||
      entry.compressedSize > place.offset - entry.localHeaderOffset - LOCAL_BYTES
    ) {
      throw new ZipError('bad-directory', 'an entry does not fit before the central directory');
    }
    entries.push(entry);
    at = next;
  }
  return entries;
}

async function readEntry(
  fh: FileHandle,
  fileSize: number,
  entry: ZipEntry,
  maxBytes: number,
): Promise<Buffer> {
  if ((entry.flags & ENCRYPTION_FLAGS) !== 0) throw new ZipError('encrypted', 'encrypted entry');
  if (entry.method !== 0 && entry.method !== 8) {
    throw new ZipError('unsupported', 'compression method ' + String(entry.method));
  }
  if (entry.uncompressedSize > maxBytes) {
    throw new ZipError('entry-too-large', 'the entry is larger than the cap');
  }
  // A deflate stream of at most "maxBytes" has no reason to be much longer than its content.
  const maxCompressed = entry.method === 0 ? maxBytes : maxBytes + (maxBytes >>> 3) + 1024;
  if (entry.compressedSize > maxCompressed) {
    throw new ZipError('entry-too-large', 'the compressed entry is larger than the cap');
  }
  if (entry.method === 0 && entry.compressedSize !== entry.uncompressedSize) {
    throw new ZipError('bad-entry', 'a stored entry with two different sizes');
  }

  const local = await readAt(fh, entry.localHeaderOffset, LOCAL_BYTES, fileSize);
  if (local.readUInt32LE(0) !== SIG_LOCAL) {
    throw new ZipError('bad-entry', 'no local header where the directory points');
  }
  if ((local.readUInt16LE(6) & ENCRYPTION_FLAGS) !== 0) {
    throw new ZipError('encrypted', 'encrypted entry');
  }
  if (local.readUInt16LE(8) !== entry.method) {
    throw new ZipError('bad-entry', 'the local header names another compression method');
  }
  const dataStart =
    entry.localHeaderOffset + LOCAL_BYTES + local.readUInt16LE(26) + local.readUInt16LE(28);
  const compressed = await readAt(fh, dataStart, entry.compressedSize, fileSize);

  let data = compressed;
  if (entry.method === 8) {
    try {
      // The declared size is only an upper bound here: inflating stops at the first byte past it,
      // so a small declared size on a huge stream costs one output chunk, not the whole output.
      data = inflateRawSync(compressed, {
        maxOutputLength: Math.max(1, Math.min(maxBytes, entry.uncompressedSize)),
      });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
        throw new ZipError(
          'entry-too-large',
          'the entry inflates past its declared size or the cap',
        );
      }
      throw new ZipError('bad-data', 'the deflate stream is damaged');
    }
  }
  if (data.length !== entry.uncompressedSize) {
    throw new ZipError('bad-data', 'the entry is not as long as declared');
  }
  if (crc32(data) !== entry.crc32) throw new ZipError('crc-mismatch', 'CRC-32 does not match');
  return data;
}

/**
 * Opens the archive and lists its central directory. Throws ZipError for anything wrong with the
 * content; an I/O error on the file itself is thrown as it is. The caller closes the archive.
 */
export async function openZip(filePath: string, limits: ZipLimits = {}): Promise<ZipArchive> {
  const fh = await open(filePath, 'r');
  try {
    const fileSize = (await fh.stat()).size;
    const entries = await readDirectory(fh, fileSize, {
      maxDirectoryBytes: limits.maxDirectoryBytes ?? ZIP_MAX_DIRECTORY_BYTES,
      maxEntries: limits.maxEntries ?? ZIP_MAX_ENTRIES,
    });
    return {
      fileSize,
      entries,
      readEntry: (entry, maxBytes = ZIP_MAX_ENTRY_BYTES) =>
        readEntry(fh, fileSize, entry, maxBytes),
      close: () => fh.close(),
    };
  } catch (error) {
    await fh.close();
    throw error;
  }
}
