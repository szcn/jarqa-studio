/**
 * K-391: the default text of one string resource, out of the "resources.arsc" of an APK. Real
 * apps do not carry their name in the manifest but point at it ("@string/app_name"), and a
 * mobile test is matched to an uploaded app by that name.
 *
 * The input is hostile: every offset is bounds-checked, every chunk must move the cursor forward
 * and a chain of references is followed only a few steps.
 */
import { AxmlError, readStringPool, u16, u32, u8 } from './axml.ts';

const CHUNK_STRING_POOL = 0x0001;
const CHUNK_TABLE = 0x0002;
const CHUNK_PACKAGE = 0x0200;
const CHUNK_TYPE = 0x0201;
const TYPE_REFERENCE = 0x01;
const TYPE_STRING = 0x03;
/** How a type chunk lists its entries: as index and offset pairs, or as 16-bit offsets. */
const LIST_SPARSE = 0x01;
const LIST_16_BIT = 0x02;
/** An entry that is a map (a style, a plural), and the short form that is the value itself. */
const ENTRY_COMPLEX = 0x0001;
const ENTRY_COMPACT = 0x0008;
/** Where the configuration (language, density, …) starts in a type chunk. */
const CONFIG = 20;
/** Configurations are 64 bytes today; nothing further out is looked at. */
const CONFIG_MAX = 256;
const NO_CONDITION = Buffer.alloc(CONFIG_MAX);
const MAX_REFERENCES = 5;
/** A real table is one string pool and a few packages. */
const TOP_CHUNKS_MAX = 100;

interface Chunk {
  type: number;
  start: number;
  headerSize: number;
  end: number;
}
interface Value {
  type: number;
  data: number;
}

function* chunks(buffer: Buffer, from: number, to: number): Generator<Chunk> {
  for (let start = from; start < to;) {
    const type = u16(buffer, start, to);
    const headerSize = u16(buffer, start + 2, to);
    const size = u32(buffer, start + 4, to);
    // "size >= headerSize >= 8" is what guarantees the loop always moves forward.
    if (headerSize < 8 || size < headerSize || size > to - start) {
      throw new AxmlError('bad-chunk', 'a chunk size does not fit the table');
    }
    yield { type, start, headerSize, end: start + size };
    start += size;
  }
}

/** 0: the text for every device; 1: the same language under another condition; 2: a translation. */
function distance(buffer: Buffer, chunk: Chunk): 0 | 1 | 2 {
  const config = chunk.start + CONFIG;
  const size = u32(buffer, config, chunk.end);
  if (size < 4 || CONFIG + size > chunk.headerSize) {
    throw new AxmlError('bad-chunk', 'a configuration does not fit its header');
  }
  const conditions = Math.min(size, CONFIG_MAX) - 4;
  if (buffer.compare(NO_CONDITION, 0, conditions, config + 4, config + 4 + conditions) === 0)
    return 0;
  return size >= 12 && buffer.readUInt16LE(config + 8) !== 0 ? 2 : 1;
}

function entryStart(buffer: Buffer, chunk: Chunk, index: number): number | null {
  const { start, headerSize, end } = chunk;
  const flags = u8(buffer, start + 9, end);
  const count = u32(buffer, start + 12, end);
  const entries = start + u32(buffer, start + 16, end);
  const list = start + headerSize;
  if ((flags & LIST_SPARSE) !== 0) {
    if (count > (end - list) / 4) throw new AxmlError('truncated', 'an entry list is cut');
    for (let i = 0; i < count; i++)
      if (buffer.readUInt16LE(list + i * 4) === index)
        return entries + buffer.readUInt16LE(list + i * 4 + 2) * 4;
    return null;
  }
  if (index >= count) return null;
  if ((flags & LIST_16_BIT) !== 0) {
    const offset = u16(buffer, list + index * 2, end);
    return offset === 0xffff ? null : entries + offset * 4;
  }
  const offset = u32(buffer, list + index * 4, end);
  return offset === 0xffffffff ? null : entries + offset;
}

function readValue(buffer: Buffer, chunk: Chunk, index: number): Value | null {
  const at = entryStart(buffer, chunk, index);
  if (at === null) return null;
  const flags = u16(buffer, at + 2, chunk.end);
  if ((flags & ENTRY_COMPACT) !== 0)
    return { type: flags >>> 8, data: u32(buffer, at + 4, chunk.end) };
  if ((flags & ENTRY_COMPLEX) !== 0) return null;
  const value = at + u16(buffer, at, chunk.end);
  return { type: u8(buffer, value + 3, chunk.end), data: u32(buffer, value + 4, chunk.end) };
}

/** The value of a resource (0xPPTTEEEE) in the configuration closest to "any device". */
function find(buffer: Buffer, packages: readonly Chunk[], id: number): Value | null {
  let best: Value | null = null;
  let bestDistance = 3;
  for (const pkg of packages) {
    if (u32(buffer, pkg.start + 8, pkg.end) !== id >>> 24) continue;
    for (const chunk of chunks(buffer, pkg.start + pkg.headerSize, pkg.end)) {
      if (chunk.type !== CHUNK_TYPE) continue;
      if (u8(buffer, chunk.start + 8, chunk.end) !== ((id >>> 16) & 0xff)) continue;
      const far = distance(buffer, chunk);
      if (far >= bestDistance) continue;
      const value = readValue(buffer, chunk, id & 0xffff);
      if (value === null) continue;
      if (far === 0) return value;
      best = value;
      bestDistance = far;
    }
  }
  return best;
}

/**
 * The text a string resource holds; null when the table has none for that id. Throws AxmlError
 * when the bytes are damaged.
 */
export function readStringResource(buffer: Buffer, id: number): string | null {
  if (buffer.length < 12 || buffer.readUInt16LE(0) !== CHUNK_TABLE) return null;
  const headerSize = buffer.readUInt16LE(2);
  const end = u32(buffer, 4, buffer.length);
  if (headerSize < 12 || end < headerSize || end > buffer.length) {
    throw new AxmlError('bad-chunk', 'the table size does not fit the bytes');
  }
  let strings: Chunk | null = null;
  const packages: Chunk[] = [];
  let seen = 0;
  for (const chunk of chunks(buffer, headerSize, end)) {
    if (chunk.type === CHUNK_STRING_POOL) strings ??= chunk;
    else if (chunk.type === CHUNK_PACKAGE) packages.push(chunk);
    if (++seen >= TOP_CHUNKS_MAX) break;
  }
  if (strings === null) return null;
  let wanted = id;
  for (let step = 0; step <= MAX_REFERENCES; step++) {
    const value = find(buffer, packages, wanted);
    if (value === null) return null;
    if (value.type === TYPE_STRING)
      return readStringPool(buffer, strings.start, strings.headerSize, strings.end).get(value.data);
    if (value.type !== TYPE_REFERENCE) return null;
    wanted = value.data;
  }
  return null;
}
