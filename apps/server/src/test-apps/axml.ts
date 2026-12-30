/**
 * K-391: a reader for Android's binary XML, enough to take the identity of an app out of the
 * "AndroidManifest.xml" of an APK: the string pool (UTF-8 and UTF-16), the resource map and the
 * start-element chunks. A label or version name given as a resource reference ("@string/app_name")
 * comes back as null, with the resource's id beside it for `arsc.ts`.
 *
 * The input is hostile: every offset is bounds-checked and every chunk must move the cursor forward.
 */

export type AxmlErrorCode =
  'not-axml' | 'truncated' | 'bad-chunk' | 'bad-string' | 'no-string-pool' | 'no-manifest';

export class AxmlError extends Error {
  readonly code: AxmlErrorCode;

  constructor(code: AxmlErrorCode, message: string) {
    super(message);
    this.name = 'AxmlError';
    this.code = code;
  }
}

export interface AndroidManifestInfo {
  package: string | null;
  versionName: string | null;
  /** Decimal digits. */
  versionCode: string | null;
  /** Only a literal label; null when the manifest points at a resource. */
  label: string | null;
  /** The string resource the label, or the version name, points at; null when it is a literal. */
  labelResource: number | null;
  versionNameResource: number | null;
}

const CHUNK_XML = 0x0003;
const CHUNK_STRING_POOL = 0x0001;
const CHUNK_RESOURCE_MAP = 0x0180;
const CHUNK_START_ELEMENT = 0x0102;
const CHUNK_END_ELEMENT = 0x0103;
const POOL_UTF8 = 0x100;
const NO_INDEX = 0xffffffff;
const TYPE_REFERENCE = 0x01;
const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const ATTR_BYTES = 20;

const RES_LABEL = 0x01010001;
const RES_VERSION_CODE = 0x0101021b;
const RES_VERSION_NAME = 0x0101021c;

type Wanted = 'package' | 'versionCode' | 'versionName' | 'label';
const BY_ID = new Map<number, Wanted>([
  [RES_LABEL, 'label'],
  [RES_VERSION_CODE, 'versionCode'],
  [RES_VERSION_NAME, 'versionName'],
]);
const BY_NAME = new Map<string, Wanted>([
  ['package', 'package'],
  ['label', 'label'],
  ['versionCode', 'versionCode'],
  ['versionName', 'versionName'],
]);

function need(buffer: Buffer, offset: number, length: number, end: number): void {
  if (offset < 0 || length < 0 || offset + length > end || end > buffer.length) {
    throw new AxmlError('truncated', 'a field points past the end');
  }
}

export function u8(buffer: Buffer, offset: number, end: number): number {
  need(buffer, offset, 1, end);
  return buffer.readUInt8(offset);
}

export function u16(buffer: Buffer, offset: number, end: number): number {
  need(buffer, offset, 2, end);
  return buffer.readUInt16LE(offset);
}

export function u32(buffer: Buffer, offset: number, end: number): number {
  need(buffer, offset, 4, end);
  return buffer.readUInt32LE(offset);
}

export interface StringPool {
  count: number;
  get(index: number): string;
}

export function readStringPool(
  buffer: Buffer,
  start: number,
  headerSize: number,
  end: number,
): StringPool {
  const count = u32(buffer, start + 8, end);
  const utf8 = (u32(buffer, start + 16, end) & POOL_UTF8) !== 0;
  const stringsStart = start + u32(buffer, start + 20, end);
  const offsetsStart = start + headerSize;
  if (headerSize < 28 || count > (end - offsetsStart) / 4 || stringsStart > end) {
    throw new AxmlError('bad-chunk', 'the string pool does not fit in its chunk');
  }
  const cache = new Map<number, string>();
  return {
    count,
    get(index) {
      const known = cache.get(index);
      if (known !== undefined) return known;
      if (index >= count) throw new AxmlError('bad-string', 'a string index is out of range');
      let at = stringsStart + u32(buffer, offsetsStart + index * 4, end);
      let text: string;
      if (utf8) {
        // Length in characters (not needed), then length in bytes; each one or two bytes long.
        if ((u8(buffer, at++, end) & 0x80) !== 0) at++;
        let bytes = u8(buffer, at++, end);
        if ((bytes & 0x80) !== 0) bytes = ((bytes & 0x7f) << 8) | u8(buffer, at++, end);
        need(buffer, at, bytes, end);
        text = buffer.toString('utf8', at, at + bytes);
      } else {
        let units = u16(buffer, at, end);
        at += 2;
        if ((units & 0x8000) !== 0) {
          units = (units & 0x7fff) * 0x10000 + u16(buffer, at, end);
          at += 2;
        }
        need(buffer, at, units * 2, end);
        text = buffer.toString('utf16le', at, at + units * 2);
      }
      cache.set(index, text);
      return text;
    },
  };
}

/** Reads the manifest's identity; throws AxmlError when the bytes are not a readable binary manifest. */
export function readAndroidManifest(buffer: Buffer): AndroidManifestInfo {
  const length = buffer.length;
  if (length < 8 || buffer.readUInt16LE(0) !== CHUNK_XML) {
    throw new AxmlError('not-axml', 'not Android binary XML');
  }
  const fileHeader = buffer.readUInt16LE(2);
  const total = buffer.readUInt32LE(4);
  if (fileHeader < 8 || total < fileHeader || total > length) {
    throw new AxmlError('bad-chunk', 'the document size does not fit the bytes');
  }

  const info: AndroidManifestInfo = {
    package: null,
    versionName: null,
    versionCode: null,
    label: null,
    labelResource: null,
    versionNameResource: null,
  };
  let pool: StringPool | null = null;
  let resourceIds: number[] = [];
  let depth = 0;
  let sawManifest = false;
  let offset = fileHeader;

  scan: while (offset < total) {
    if (total - offset < 8) throw new AxmlError('truncated', 'a chunk header is cut');
    const type = buffer.readUInt16LE(offset);
    const headerSize = buffer.readUInt16LE(offset + 2);
    const size = buffer.readUInt32LE(offset + 4);
    // "size >= headerSize >= 8" is what guarantees the loop always moves forward.
    if (headerSize < 8 || size < headerSize || size > total - offset) {
      throw new AxmlError('bad-chunk', 'a chunk size does not fit the document');
    }
    const end = offset + size;

    if (type === CHUNK_STRING_POOL && pool === null) {
      pool = readStringPool(buffer, offset, headerSize, end);
    } else if (type === CHUNK_RESOURCE_MAP) {
      const count = Math.floor((size - headerSize) / 4);
      resourceIds = [];
      for (let i = 0; i < count; i++)
        resourceIds.push(buffer.readUInt32LE(offset + headerSize + i * 4));
    } else if (type === CHUNK_END_ELEMENT) {
      depth--;
      if (depth <= 0) break scan;
    } else if (type === CHUNK_START_ELEMENT) {
      if (pool === null) throw new AxmlError('no-string-pool', 'an element before the string pool');
      const body = offset + headerSize;
      const element = pool.get(u32(buffer, body + 4, end));
      const attributeStart = u16(buffer, body + 8, end);
      const attributeSize = u16(buffer, body + 10, end);
      const attributeCount = u16(buffer, body + 12, end);
      const isManifest = depth === 0;
      const isApplication = depth === 1 && element === 'application';
      if (isManifest && element !== 'manifest') {
        throw new AxmlError('no-manifest', 'the root element is not <manifest>');
      }
      if ((isManifest || isApplication) && attributeCount > 0) {
        if (attributeSize < ATTR_BYTES)
          throw new AxmlError('bad-chunk', 'attributes are too short');
        need(buffer, body + attributeStart, attributeCount * attributeSize, end);
        for (let i = 0; i < attributeCount; i++) {
          const at = body + attributeStart + i * attributeSize;
          const nameIndex = buffer.readUInt32LE(at + 4);
          const rawIndex = buffer.readUInt32LE(at + 8);
          const dataType = buffer.readUInt8(at + 15);
          const data = buffer.readUInt32LE(at + 16);
          // The resource id is what Android itself goes by; the name is only a fallback, because
          // a shrinker may empty the names of attributes that have an id.
          const resourceId = resourceIds[nameIndex] ?? 0;
          const wanted =
            resourceId !== 0 ? BY_ID.get(resourceId) : BY_NAME.get(pool.get(nameIndex));
          if (wanted === undefined) continue;
          if (isManifest ? wanted === 'label' : wanted !== 'label') continue;
          let literal: string | null = null;
          if (dataType === TYPE_STRING) literal = pool.get(data);
          if (wanted === 'versionCode') {
            if (dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX) literal = String(data);
            else if (literal === null && rawIndex !== NO_INDEX) literal = pool.get(rawIndex);
            if (literal !== null && !/^\d{1,20}$/.test(literal.trim())) literal = null;
            else if (literal !== null) literal = literal.trim();
          }
          info[wanted] = literal;
          if (dataType === TYPE_REFERENCE && data !== 0) {
            if (wanted === 'label') info.labelResource = data;
            else if (wanted === 'versionName') info.versionNameResource = data;
          }
        }
      }
      if (isManifest) sawManifest = true;
      if (isApplication) break scan;
      depth++;
    }
    offset = end;
  }

  if (!sawManifest) throw new AxmlError('no-manifest', 'no <manifest> element');
  return info;
}
