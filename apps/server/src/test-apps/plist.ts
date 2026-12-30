/**
 * K-391: reads the identity keys of an "Info.plist" given as bytes, in either of its two forms:
 * binary ("bplist00") or XML. Only the top-level dictionary's values are returned.
 *
 * The input is hostile. Binary: every offset is bounds-checked, the object count and the nesting
 * depth are capped and a reference cycle is refused. XML: a small reader of the plist tags only;
 * a DOCTYPE is skipped without being processed and no entity other than the five predefined ones
 * and numeric references is expanded.
 */

export type PlistErrorCode =
  | 'not-plist'
  | 'truncated'
  | 'bad-trailer'
  | 'bad-object'
  | 'too-many-objects'
  | 'too-deep'
  | 'cycle'
  | 'bad-xml'
  | 'not-dict';

export class PlistError extends Error {
  readonly code: PlistErrorCode;

  constructor(code: PlistErrorCode, message: string) {
    super(message);
    this.name = 'PlistError';
    this.code = code;
  }
}

export interface InfoPlistFields {
  CFBundleIdentifier: string | null;
  CFBundleShortVersionString: string | null;
  CFBundleVersion: string | null;
  CFBundleDisplayName: string | null;
  CFBundleName: string | null;
  /** "iphonesimulator" or "iphoneos": what Xcode built the app for. */
  DTPlatformName: string | null;
}

/** A binary plist may not hold more objects than this. */
export const PLIST_MAX_OBJECTS = 100_000;
/** Containers may not be nested deeper than this (both forms). */
export const PLIST_MAX_DEPTH = 32;
/** An XML plist may not hold more tags and text runs than this. */
export const PLIST_MAX_XML_TOKENS = 500_000;

type PlistValue =
  | null
  | string
  | number
  | bigint
  | boolean
  | Date
  | Buffer
  | PlistValue[]
  | Map<string, PlistValue>;

const TRAILER_BYTES = 32;
const MAGIC = 'bplist00';
/** Seconds between 1970-01-01 and 2001-01-01, the epoch of plist dates. */
const APPLE_EPOCH = 978_307_200;

function readBinary(bytes: Buffer): PlistValue {
  if (bytes.length < MAGIC.length + 1 + TRAILER_BYTES) {
    throw new PlistError('truncated', 'too short to be a binary plist');
  }
  const trailer = bytes.length - TRAILER_BYTES;

  /** A big-endian unsigned integer of 1 to 8 bytes that lies before the trailer. */
  const uint = (offset: number, size: number): number => {
    if (size < 1 || size > 8 || offset < 0 || offset + size > trailer) {
      throw new PlistError('truncated', 'a field points past the end');
    }
    if (size <= 6) return bytes.readUIntBE(offset, size);
    let value = 0n;
    for (let i = 0; i < size; i++) value = (value << 8n) | BigInt(bytes.readUInt8(offset + i));
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PlistError('bad-object', 'a number is out of range');
    }
    return Number(value);
  };
  const trailerU64 = (offset: number): number => {
    const value = bytes.readBigUInt64BE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PlistError('bad-trailer', 'a trailer field is out of range');
    }
    return Number(value);
  };

  const offsetSize = bytes.readUInt8(trailer + 6);
  const refSize = bytes.readUInt8(trailer + 7);
  const objectCount = trailerU64(trailer + 8);
  const top = trailerU64(trailer + 16);
  const tableOffset = trailerU64(trailer + 24);
  if (objectCount > PLIST_MAX_OBJECTS) {
    throw new PlistError('too-many-objects', 'the plist holds too many objects');
  }
  if (
    offsetSize < 1 ||
    offsetSize > 8 ||
    refSize < 1 ||
    refSize > 8 ||
    objectCount < 1 ||
    top >= objectCount ||
    tableOffset < MAGIC.length ||
    tableOffset + objectCount * offsetSize > trailer
  ) {
    throw new PlistError('bad-trailer', 'the trailer does not fit the bytes');
  }

  const done = new Map<number, PlistValue>();
  const open = new Set<number>();

  /** The length of a string, data or container: in the marker, or in an int object after it. */
  const countAt = (offset: number, low: number): { count: number; next: number } => {
    if (low !== 0x0f) return { count: low, next: offset + 1 };
    const marker = uint(offset + 1, 1);
    if (marker >> 4 !== 0x1) throw new PlistError('bad-object', 'a length is not an integer');
    const size = 1 << (marker & 0x0f);
    if (size > 8) throw new PlistError('bad-object', 'a length is too wide');
    return { count: uint(offset + 2, size), next: offset + 2 + size };
  };
  const span = (start: number, length: number): Buffer => {
    if (length < 0 || start + length > trailer) {
      throw new PlistError('truncated', 'an object points past the end');
    }
    return bytes.subarray(start, start + length);
  };

  const object = (index: number, depth: number): PlistValue => {
    if (index >= objectCount) throw new PlistError('bad-object', 'a reference is out of range');
    if (open.has(index)) throw new PlistError('cycle', 'an object contains itself');
    if (done.has(index)) return done.get(index) ?? null;
    if (depth > PLIST_MAX_DEPTH) throw new PlistError('too-deep', 'containers are nested too deep');
    const offset = uint(tableOffset + index * offsetSize, offsetSize);
    if (offset < MAGIC.length) throw new PlistError('bad-object', 'an object lies in the header');
    const marker = uint(offset, 1);
    const high = marker >> 4;
    const low = marker & 0x0f;
    let value: PlistValue;
    if (high === 0x0) {
      if (marker === 0x08) value = false;
      else if (marker === 0x09) value = true;
      else if (marker === 0x00 || marker === 0x0f) value = null;
      else throw new PlistError('bad-object', 'unknown simple object');
    } else if (high === 0x1) {
      const size = 1 << low;
      if (size > 16) throw new PlistError('bad-object', 'an integer is too wide');
      const raw = span(offset + 1, size);
      // 8 bytes are signed; 16 bytes carry the value in the low 8.
      if (size < 8) value = raw.readUIntBE(0, size);
      else {
        const wide = raw.readBigInt64BE(size - 8);
        value =
          BigInt(Number(wide)) === wide && Number.isSafeInteger(Number(wide)) ? Number(wide) : wide;
      }
    } else if (high === 0x2) {
      if (low === 2) value = span(offset + 1, 4).readFloatBE(0);
      else if (low === 3) value = span(offset + 1, 8).readDoubleBE(0);
      else throw new PlistError('bad-object', 'a real of unknown width');
    } else if (high === 0x3) {
      if (low !== 3) throw new PlistError('bad-object', 'a date of unknown width');
      value = new Date((APPLE_EPOCH + span(offset + 1, 8).readDoubleBE(0)) * 1000);
    } else if (high === 0x4) {
      const { count, next } = countAt(offset, low);
      value = Buffer.from(span(next, count));
    } else if (high === 0x5 || high === 0x7) {
      const { count, next } = countAt(offset, low);
      value = span(next, count).toString(high === 0x5 ? 'latin1' : 'utf8');
    } else if (high === 0x6) {
      const { count, next } = countAt(offset, low);
      value = Buffer.from(span(next, count * 2))
        .swap16()
        .toString('utf16le');
    } else if (high === 0x8) {
      value = uint(offset + 1, low + 1);
    } else if (high === 0xa || high === 0xc) {
      const { count, next } = countAt(offset, low);
      span(next, count * refSize);
      open.add(index);
      const items: PlistValue[] = [];
      for (let i = 0; i < count; i++)
        items.push(object(uint(next + i * refSize, refSize), depth + 1));
      open.delete(index);
      value = items;
    } else if (high === 0xd) {
      const { count, next } = countAt(offset, low);
      span(next, count * refSize * 2);
      open.add(index);
      const map = new Map<string, PlistValue>();
      for (let i = 0; i < count; i++) {
        const key = object(uint(next + i * refSize, refSize), depth + 1);
        if (typeof key !== 'string') throw new PlistError('bad-object', 'a key is not a string');
        map.set(key, object(uint(next + (count + i) * refSize, refSize), depth + 1));
      }
      open.delete(index);
      value = map;
    } else {
      throw new PlistError('bad-object', 'unknown object type');
    }
    done.set(index, value);
    return value;
  };

  return object(top, 0);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Only the predefined entities and numeric references; anything else stays as written. */
function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g,
    (whole, name: string) => {
      if (!name.startsWith('#')) return ENTITIES[name] ?? whole;
      const code = name.startsWith('#x')
        ? parseInt(name.slice(2), 16)
        : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
}

type XmlToken = { kind: 'text'; text: string } | { kind: 'open' | 'close' | 'self'; name: string };

function readXml(text: string): PlistValue {
  let position = 0;
  let tokens = 0;

  const until = (needle: string, from: number): number => {
    const at = text.indexOf(needle, from);
    if (at === -1) throw new PlistError('bad-xml', 'an unterminated construct');
    return at;
  };

  const next = (): XmlToken | null => {
    while (position < text.length) {
      if (++tokens > PLIST_MAX_XML_TOKENS) throw new PlistError('bad-xml', 'too many tags');
      const lt = text.indexOf('<', position);
      if (lt === -1) {
        const rest = text.slice(position);
        position = text.length;
        return { kind: 'text', text: decodeEntities(rest) };
      }
      if (lt > position) {
        const raw = text.slice(position, lt);
        position = lt;
        return { kind: 'text', text: decodeEntities(raw) };
      }
      if (text.startsWith('<!--', lt)) {
        position = until('-->', lt + 4) + 3;
      } else if (text.startsWith('<![CDATA[', lt)) {
        const end = until(']]>', lt + 9);
        position = end + 3;
        return { kind: 'text', text: text.slice(lt + 9, end) };
      } else if (text.startsWith('<?', lt)) {
        position = until('?>', lt + 2) + 2;
      } else if (text.startsWith('<!', lt)) {
        // DOCTYPE: skipped as a whole, an internal subset included; nothing in it is processed.
        const close = until('>', lt + 2);
        const subset = text.indexOf('[', lt + 2);
        position =
          subset !== -1 && subset < close ? until('>', until(']', subset + 1)) + 1 : close + 1;
      } else {
        const end = until('>', lt + 1);
        position = end + 1;
        let inner = text.slice(lt + 1, end);
        if (inner.startsWith('/')) return { kind: 'close', name: inner.slice(1).trim() };
        const self = inner.endsWith('/');
        if (self) inner = inner.slice(0, -1);
        const name = inner.trim().split(/\s/)[0] ?? '';
        if (name === '') throw new PlistError('bad-xml', 'a tag without a name');
        return { kind: self ? 'self' : 'open', name };
      }
    }
    return null;
  };

  /** The next tag; text between tags must be white space. */
  const tag = (): Exclude<XmlToken, { kind: 'text' }> => {
    for (;;) {
      const token = next();
      if (token === null) throw new PlistError('bad-xml', 'the document ends early');
      if (token.kind !== 'text') return token;
      if (token.text.trim() !== '') throw new PlistError('bad-xml', 'text where a tag is expected');
    }
  };

  /** The text of a leaf element, up to its closing tag. */
  const leaf = (name: string): string => {
    let out = '';
    for (;;) {
      const token = next();
      if (token === null) throw new PlistError('bad-xml', 'the document ends early');
      if (token.kind === 'text') out += token.text;
      else if (token.kind === 'close' && token.name === name) return out;
      else throw new PlistError('bad-xml', 'a tag inside <' + name + '>');
    }
  };

  const value = (token: Exclude<XmlToken, { kind: 'text' }>, depth: number): PlistValue => {
    if (token.kind === 'close') throw new PlistError('bad-xml', 'a closing tag out of place');
    if (depth > PLIST_MAX_DEPTH) throw new PlistError('too-deep', 'containers are nested too deep');
    const self = token.kind === 'self';
    switch (token.name) {
      case 'dict': {
        const map = new Map<string, PlistValue>();
        while (!self) {
          const item = tag();
          if (item.kind === 'close' && item.name === 'dict') break;
          if (item.name !== 'key' || item.kind === 'close') {
            throw new PlistError('bad-xml', 'a dictionary entry without <key>');
          }
          const key = item.kind === 'self' ? '' : leaf('key');
          map.set(key, value(tag(), depth + 1));
        }
        return map;
      }
      case 'array': {
        const items: PlistValue[] = [];
        while (!self) {
          const item = tag();
          if (item.kind === 'close' && item.name === 'array') break;
          items.push(value(item, depth + 1));
        }
        return items;
      }
      case 'string':
      case 'date':
      case 'data':
        return self ? '' : leaf(token.name);
      case 'integer':
      case 'real': {
        const raw = self ? '' : leaf(token.name).trim();
        const parsed = Number(raw);
        return token.name === 'integer' && /^[+-]?\d+$/.test(raw) && !Number.isSafeInteger(parsed)
          ? raw
          : parsed;
      }
      case 'true':
      case 'false':
        if (!self && leaf(token.name).trim() !== '') {
          throw new PlistError('bad-xml', 'text inside a boolean');
        }
        return token.name === 'true';
      default:
        throw new PlistError('bad-xml', 'unknown tag <' + token.name + '>');
    }
  };

  let root = tag();
  if (root.kind === 'open' && root.name === 'plist') root = tag();
  return value(root, 0);
}

function decodeText(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes.readUInt16BE(0) === 0xfffe) return bytes.toString('utf16le', 2);
  if (bytes.length >= 2 && bytes.readUInt16BE(0) === 0xfeff) {
    const even = bytes.subarray(2, 2 + ((bytes.length - 2) & ~1));
    return Buffer.from(even).swap16().toString('utf16le');
  }
  const start = bytes.length >= 3 && bytes.readUIntBE(0, 3) === 0xefbbbf ? 3 : 0;
  return bytes.toString('utf8', start);
}

/** Reads the identity keys; throws PlistError when the bytes are not a readable plist dictionary. */
export function readInfoPlist(bytes: Buffer): InfoPlistFields {
  let root: PlistValue;
  if (bytes.length >= MAGIC.length && bytes.toString('latin1', 0, MAGIC.length) === MAGIC) {
    root = readBinary(bytes);
  } else {
    const text = decodeText(bytes);
    if (!text.trimStart().startsWith('<')) throw new PlistError('not-plist', 'not a plist');
    root = readXml(text);
  }
  if (!(root instanceof Map))
    throw new PlistError('not-dict', 'the top object is not a dictionary');
  const top = root;
  const field = (key: string): string | null => {
    const value = top.get(key);
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'bigint') return String(value);
    return null;
  };
  return {
    CFBundleIdentifier: field('CFBundleIdentifier'),
    CFBundleShortVersionString: field('CFBundleShortVersionString'),
    CFBundleVersion: field('CFBundleVersion'),
    CFBundleDisplayName: field('CFBundleDisplayName'),
    CFBundleName: field('CFBundleName'),
    DTPlatformName: field('DTPlatformName'),
  };
}
