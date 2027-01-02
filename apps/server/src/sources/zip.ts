/**
 * K-442: a small zip reader for the Office files among an issue's attachments (xlsx, docx). The
 * whole file is in memory already (at most 20 MB), so this works on a buffer.
 *
 * It is a reader for untrusted files: an entry is inflated only when asked for, never past the
 * size the directory declares, never past the per-entry and per-archive ceilings, and not when the
 * declared size is implausible for its compressed size (a zip bomb). Encrypted entries, zip64 and
 * any other compression than "stored" and "deflate" are refused.
 */
import { inflateRawSync } from 'node:zlib';
import { SourceError } from './types.ts';

export interface ZipLimits {
  /** Entries in the directory. */
  maxEntries: number;
  /** One entry, inflated. */
  maxEntryBytes: number;
  /** Everything read from this archive, inflated. */
  maxTotalBytes: number;
  /** Inflated / compressed, for an entry above 1 MB inflated. */
  maxRatio: number;
}

export const OFFICE_ZIP_LIMITS: ZipLimits = {
  maxEntries: 5000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
  maxRatio: 200,
};

interface Entry {
  method: number;
  flags: number;
  packed: number;
  size: number;
  at: number;
}

const NONE = 0xffffffff;

export class ZipArchive {
  readonly #data: Buffer;
  readonly #limits: ZipLimits;
  readonly #entries = new Map<string, Entry>();
  #read = 0;

  constructor(data: Buffer, limits: ZipLimits = OFFICE_ZIP_LIMITS) {
    this.#data = data;
    this.#limits = limits;
    try {
      this.#directory();
    } catch (err) {
      if (err instanceof SourceError) throw err;
      // A read past the end of a cut file.
      throw new SourceError('damaged');
    }
  }

  get names(): string[] {
    return [...this.#entries.keys()];
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  #directory(): void {
    const data = this.#data;
    const from = Math.max(0, data.length - 22 - 0xffff);
    const end = data.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'), data.length - 22);
    if (end < from) throw new SourceError('damaged');
    const count = data.readUInt16LE(end + 10);
    const size = data.readUInt32LE(end + 12);
    const start = data.readUInt32LE(end + 16);
    // Any field at its maximum: the real values are in a zip64 record, which is not read.
    if (count === 0xffff || size === NONE || start === NONE) throw new SourceError('damaged');
    if (count > this.#limits.maxEntries) throw new SourceError('expands_too_much');
    if (start + size > data.length) throw new SourceError('damaged');
    let at = start;
    for (let i = 0; i < count; i += 1) {
      if (data.readUInt32LE(at) !== 0x02014b50) throw new SourceError('damaged');
      const nameLength = data.readUInt16LE(at + 28);
      const name = data.toString('utf8', at + 46, at + 46 + nameLength);
      // The first entry of a name wins; a second one could be what another reader sees.
      if (!this.#entries.has(name))
        this.#entries.set(name, {
          flags: data.readUInt16LE(at + 8),
          method: data.readUInt16LE(at + 10),
          packed: data.readUInt32LE(at + 20),
          size: data.readUInt32LE(at + 24),
          at: data.readUInt32LE(at + 42),
        });
      at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    }
  }

  /** The entry's bytes; null when the archive has no such entry. */
  read(name: string): Buffer | null {
    const entry = this.#entries.get(name);
    if (!entry) return null;
    const { maxEntryBytes, maxTotalBytes, maxRatio } = this.#limits;
    if ((entry.flags & 1) !== 0) throw new SourceError('encrypted');
    if (entry.packed === NONE || entry.size === NONE || entry.at === NONE)
      throw new SourceError('damaged');
    if (entry.size > maxEntryBytes || this.#read + entry.size > maxTotalBytes)
      throw new SourceError('expands_too_much');
    if (entry.size > 1024 * 1024 && entry.size > entry.packed * maxRatio)
      throw new SourceError('expands_too_much');
    const data = this.#data;
    try {
      if (data.readUInt32LE(entry.at) !== 0x04034b50) throw new SourceError('damaged');
      const from =
        entry.at + 30 + data.readUInt16LE(entry.at + 26) + data.readUInt16LE(entry.at + 28);
      if (from + entry.packed > data.length) throw new SourceError('damaged');
      const packed = data.subarray(from, from + entry.packed);
      let out: Buffer;
      if (entry.method === 0) {
        if (entry.size !== entry.packed) throw new SourceError('damaged');
        out = packed;
      } else if (entry.method === 8) {
        // One byte more than declared is allowed out, so that a lying directory is noticed
        // without inflating the rest.
        out = inflateRawSync(packed, { maxOutputLength: entry.size + 1 });
        if (out.length !== entry.size) throw new SourceError('damaged');
      } else throw new SourceError('damaged');
      this.#read += out.length;
      return out;
    } catch (err) {
      if (err instanceof SourceError) throw err;
      // `ERR_BUFFER_TOO_LARGE`: the stream holds more than the directory declared.
      const code = (err as NodeJS.ErrnoException | null)?.code;
      throw new SourceError(code === 'ERR_BUFFER_TOO_LARGE' ? 'expands_too_much' : 'damaged');
    }
  }

  /** An entry as UTF-8 text (with or without a byte order mark). */
  text(name: string): string | null {
    const data = this.read(name);
    if (data === null) return null;
    const text = data.toString('utf8');
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }
}
