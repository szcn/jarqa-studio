/**
 * Made-up APK files: a zip with a binary `AndroidManifest.xml` that names a package, and some
 * filler. Enough for Studio's manifest reader and the mock `adb`; no device would take one.
 */
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';

export interface MockApkOptions {
  packageName: string;
  /** Makes two files of the same package differ. */
  content?: string;
  /** How the manifest's strings are written; real build tools use both. Default `utf16`. */
  strings?: 'utf8' | 'utf16';
  /** Whether the manifest is compressed in the zip. Default true. */
  deflated?: boolean;
  /** Replaces the manifest's bytes; null leaves the entry out. */
  manifest?: Buffer | null;
  /** More entries, after the manifest. */
  entries?: Array<[name: string, body: Buffer]>;
}

const NONE = 0xffffffff;
const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value);
  return out;
};
const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
};
export const chunk = (type: number, header: Buffer, body: Buffer): Buffer =>
  Buffer.concat([
    u16(type),
    u16(8 + header.length),
    u32(8 + header.length + body.length),
    header,
    body,
  ]);

/**
 * Ways to write a string that Android reads all the same: its length in the long form, or (UTF-16
 * only) a position one byte too far, which Android rounds down.
 */
export type OddString = 'longLength' | 'oddPosition';

function stringPool(strings: Array<string | [string, OddString]>, utf8: boolean): Buffer {
  const encoded = strings.map((item) => {
    const [text, odd] = typeof item === 'string' ? [item] : item;
    const long = odd === 'longLength';
    if (!utf8)
      return Buffer.concat([
        ...(long ? [u16(0x8000)] : []),
        u16(text.length),
        Buffer.from(text, 'utf16le'),
        u16(0),
      ]);
    const lengths = [text.length, Buffer.byteLength(text)];
    return Buffer.concat([
      Buffer.from(long ? lengths.flatMap((length) => [0x80, length]) : lengths),
      Buffer.from(text, 'utf8'),
      Buffer.from([0]),
    ]);
  });
  const offsets: Buffer[] = [];
  let at = 0;
  for (const [index, item] of encoded.entries()) {
    offsets.push(u32(strings[index]![1] === 'oddPosition' ? at + 1 : at));
    at += item.length;
  }
  const padding = Buffer.alloc((4 - (at % 4)) % 4);
  const header = Buffer.concat([
    u32(strings.length),
    u32(0),
    u32(utf8 ? 1 << 8 : 0),
    u32(28 + 4 * strings.length),
    u32(0),
  ]);
  return chunk(0x0001, header, Buffer.concat([...offsets, ...encoded, padding]));
}

/** `<manifest xmlns:android="…" versionName="…" package="…"/>` in Android's binary form. */
export function binaryManifest(
  packageName: string,
  options: {
    strings?: 'utf8' | 'utf16';
    element?: string;
    /** The typed value names another string than the raw one. */
    typedPackage?: string;
    /** One more `package` attribute, before the real one, that Android takes for the real one. */
    before?: { packageName: string; name?: OddString; namespace?: number };
    /** Changes the chunks: string pool, resource map, namespace, root element, its end, namespace end. */
    chunks?: (chunks: Buffer[]) => Buffer[];
  } = {},
): Buffer {
  const { before, chunks = (all) => all } = options;
  const strings: Array<string | [string, OddString]> = [
    'versionName',
    'package',
    options.element ?? 'manifest',
    '6.1.8',
    packageName,
    'http://schemas.android.com/apk/res/android',
    options.typedPackage ?? packageName,
    before?.name === undefined ? 'package' : ['package', before.name],
    before?.packageName ?? '',
    'android',
    // As long as a real manifest, and all zero: a careless reader, which takes the length from the
    // wrong place, still finds a string there, with a zero at its end.
    ...(before?.name === undefined ? [] : ['\0'.repeat(0x7000), '\0'.repeat(0x7000)]),
  ];
  const attribute = (ns: number, name: number, raw: number, typed = raw): Buffer =>
    Buffer.concat([u32(ns), u32(name), u32(raw), u16(8), Buffer.from([0, 3]), u32(typed)]);
  const attributes = [
    attribute(5, 0, 3),
    ...(before ? [attribute(before.namespace ?? NONE, 7, 8)] : []),
    attribute(NONE, 1, 4, 6),
  ];
  const node = Buffer.concat([u32(1), u32(NONE)]);
  const start = chunk(
    0x0102,
    node,
    Buffer.concat([
      u32(NONE),
      u32(2),
      u16(20),
      u16(20),
      u16(attributes.length),
      u16(0),
      u16(0),
      u16(0),
      ...attributes,
    ]),
  );
  const end = chunk(0x0103, node, Buffer.concat([u32(NONE), u32(2)]));
  const namespace = Buffer.concat([u32(9), u32(5)]);
  const body = Buffer.concat(
    chunks([
      stringPool(strings, options.strings === 'utf8'),
      chunk(0x0180, Buffer.alloc(0), u32(0x0101021c)),
      chunk(0x0100, node, namespace),
      start,
      end,
      chunk(0x0101, node, namespace),
    ]),
  );
  return Buffer.concat([u16(0x0003), u16(8), u32(8 + body.length), body]);
}

/** A zip file with these entries, in this order; names may repeat. */
export function zip(entries: Array<{ name: string; body: Buffer; deflated: boolean }>): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, body, deflated } of entries) {
    const data = deflated ? deflateRawSync(body) : body;
    const common = Buffer.concat([
      u16(20),
      u16(0),
      u16(deflated ? 8 : 0),
      u16(0),
      u16(0),
      u32(crc32(body)),
      u32(data.length),
      u32(body.length),
      u16(name.length),
      u16(0),
    ]);
    const file = Buffer.concat([u32(0x04034b50), common, Buffer.from(name), data]);
    directory.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        common,
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        Buffer.from(name),
      ]),
    );
    files.push(file);
    offset += file.length;
  }
  const central = Buffer.concat(directory);
  return Buffer.concat([
    ...files,
    central,
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(central.length),
    u32(offset),
    u16(0),
  ]);
}

export function mockApk(options: MockApkOptions): Buffer {
  const { packageName, content = '', strings, deflated = true, entries = [] } = options;
  const manifest =
    options.manifest === undefined
      ? binaryManifest(packageName, strings === undefined ? {} : { strings })
      : options.manifest;
  return zip([
    ...(manifest === null ? [] : [{ name: 'AndroidManifest.xml', body: manifest, deflated }]),
    { name: 'classes.dex', body: Buffer.from(`uydurma dex ${content}`), deflated: true },
    ...entries.map(([name, body]) => ({ name, body, deflated: true })),
  ]);
}

export const sha256Of = (body: Buffer): string => createHash('sha256').update(body).digest('hex');
