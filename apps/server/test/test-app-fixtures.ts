/**
 * K-391: mobile app files built in code, for tests: a ZIP writer (with the hostile shapes a test
 * needs), a binary AndroidManifest, plists, an `.apk` and a simulator `.zip`. No real app file
 * is needed anywhere. Used by the reader's unit tests and by the end-to-end test of the
 * "Test uygulamaları" screen.
 */
import { crc32, deflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------------------------------------
// Little-endian helpers
// ---------------------------------------------------------------------------------------------

export const le16 = (...values: number[]): Buffer => {
  const out = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => out.writeUInt16LE(value, i * 2));
  return out;
};
export const le32 = (...values: number[]): Buffer => {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeUInt32LE(value >>> 0, i * 4));
  return out;
};
export const le64 = (value: number): Buffer => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};

// ---------------------------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------------------------

export interface ZipInput {
  name: string;
  data?: Buffer;
  method?: 0 | 8;
  flags?: number;
  /** Written instead of the real CRC-32. */
  crc?: number;
  /** Written instead of the real uncompressed size. */
  declaredSize?: number;
  /** Written as the compressed bytes, whatever "data" is. */
  raw?: Buffer;
}

export function zip(inputs: ZipInput[], options: { zip64?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const input of inputs) {
    const data = input.data ?? Buffer.alloc(0);
    const method = input.method ?? 0;
    const body = input.raw ?? (method === 8 ? deflateRawSync(data) : data);
    const name = Buffer.from(input.name, 'utf8');
    const common = Buffer.concat([
      le16(input.flags ?? 0, method, 0, 0x21),
      le32(input.crc ?? crc32(data), body.length, input.declaredSize ?? data.length),
    ]);
    const local = Buffer.concat([le32(0x04034b50), le16(20), common, le16(name.length, 0), name]);
    const extra = options.zip64 ? Buffer.concat([le16(0x0001, 8), le64(offset)]) : Buffer.alloc(0);
    central.push(
      Buffer.concat([
        le32(0x02014b50),
        le16(45, 20),
        common,
        le16(name.length, extra.length, 0, 0, 0),
        le32(0, options.zip64 ? 0xffffffff : offset),
        name,
        extra,
      ]),
    );
    parts.push(local, body);
    offset += local.length + body.length;
  }
  const directory = Buffer.concat(central);
  parts.push(directory);
  if (options.zip64) {
    parts.push(
      Buffer.concat([le32(0x06064b50), le64(44), le16(45, 45), le32(0, 0)]),
      Buffer.concat([
        le64(inputs.length),
        le64(inputs.length),
        le64(directory.length),
        le64(offset),
      ]),
      Buffer.concat([le32(0x07064b50, 0), le64(offset + directory.length), le32(1)]),
      Buffer.concat([
        le32(0x06054b50),
        le16(0, 0, 0xffff, 0xffff),
        le32(0xffffffff, 0xffffffff),
        le16(0),
      ]),
    );
  } else {
    parts.push(
      Buffer.concat([
        le32(0x06054b50),
        le16(0, 0, inputs.length, inputs.length),
        le32(directory.length, offset),
        le16(0),
      ]),
    );
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------
// Android binary XML
// ---------------------------------------------------------------------------------------------

export const RES_VERSION_CODE = 0x0101021b;
export const RES_VERSION_NAME = 0x0101021c;
export const RES_LABEL = 0x01010001;
export const NONE = 0xffffffff;

export function chunk(type: number, headerRest: Buffer, body: Buffer): Buffer {
  const headerSize = 8 + headerRest.length;
  return Buffer.concat([le16(type, headerSize), le32(headerSize + body.length), headerRest, body]);
}

export function stringPool(strings: string[], utf8: boolean): Buffer {
  const length = (n: number): Buffer =>
    utf8 ? (n > 0x7f ? Buffer.from([0x80 | (n >> 8), n & 0xff]) : Buffer.from([n])) : le16(n);
  const items = strings.map((s) =>
    utf8
      ? Buffer.concat([
          length(s.length),
          length(Buffer.byteLength(s)),
          Buffer.from(s),
          Buffer.from([0]),
        ])
      : Buffer.concat([length(s.length), Buffer.from(s, 'utf16le'), le16(0)]),
  );
  const offsets: number[] = [];
  let at = 0;
  for (const item of items) {
    offsets.push(at);
    at += item.length;
  }
  const data = Buffer.concat([...items, Buffer.alloc((4 - (at % 4)) % 4)]);
  const headerRest = le32(strings.length, 0, utf8 ? 0x100 : 0, 28 + strings.length * 4, 0);
  return chunk(0x0001, headerRest, Buffer.concat([le32(...offsets), data]));
}

export interface ManifestInput {
  utf8?: boolean;
  pkg?: string | null;
  /** A literal string, or a resource id for "@string/...". */
  versionName?: string | number;
  versionCode?: number;
  /** A literal string, or a resource id for "@string/..."; undefined: no label attribute. */
  label?: string | number;
  /** Empties the names of the attributes that have a resource id, as a shrinker does. */
  emptyNames?: boolean;
  /** Leaves the resource map out, so attributes can only be matched by name. */
  noResourceMap?: boolean;
  root?: string;
}

export function manifest(input: ManifestInput = {}): Buffer {
  const strings = [
    input.emptyNames ? '' : 'versionCode',
    input.emptyNames ? '' : 'versionName',
    input.emptyNames ? '' : 'label',
    'package',
    input.root ?? 'manifest',
    'application',
    'http://schemas.android.com/apk/res/android',
    'android',
    input.pkg ?? 'com.example.app',
    typeof input.versionName === 'number' ? '' : (input.versionName ?? '1.2.3'),
    typeof input.label === 'string' ? input.label : '',
  ];
  const [CODE, NAME, LABEL, PACKAGE, MANIFEST, APPLICATION, URI, PREFIX, PKG_V, NAME_V, LABEL_V] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
  ] as const;
  const attribute = (ns: number, name: number, type: number, data: number): Buffer =>
    Buffer.concat([
      le32(ns, name, type === 0x03 ? data : NONE),
      le16(8),
      Buffer.from([0, type]),
      le32(data),
    ]);
  const element = (name: number, attributes: Buffer[]): Buffer =>
    chunk(
      0x0102,
      le32(1, NONE),
      Buffer.concat([
        le32(NONE, name),
        le16(0x14, 0x14, attributes.length, 0, 0, 0),
        ...attributes,
      ]),
    );
  const endElement = (name: number): Buffer => chunk(0x0103, le32(1, NONE), le32(NONE, name));

  const manifestAttributes = [
    attribute(URI, CODE, 0x10, input.versionCode ?? 42),
    typeof input.versionName === 'number'
      ? attribute(URI, NAME, 0x01, input.versionName)
      : attribute(URI, NAME, 0x03, NAME_V),
  ];
  if (input.pkg !== null) manifestAttributes.push(attribute(NONE, PACKAGE, 0x03, PKG_V));
  const applicationAttributes: Buffer[] = [];
  if (typeof input.label === 'string')
    applicationAttributes.push(attribute(URI, LABEL, 0x03, LABEL_V));
  if (typeof input.label === 'number')
    applicationAttributes.push(attribute(URI, LABEL, 0x01, input.label));

  const body = Buffer.concat([
    stringPool(strings, input.utf8 ?? false),
    ...(input.noResourceMap
      ? []
      : [chunk(0x0180, Buffer.alloc(0), le32(RES_VERSION_CODE, RES_VERSION_NAME, RES_LABEL))]),
    chunk(0x0100, le32(1, NONE), le32(PREFIX, URI)),
    element(MANIFEST, manifestAttributes),
    element(APPLICATION, applicationAttributes),
    endElement(APPLICATION),
    endElement(MANIFEST),
    chunk(0x0101, le32(1, NONE), le32(PREFIX, URI)),
  ]);
  return Buffer.concat([le16(0x0003, 8), le32(8 + body.length), body]);
}

/** The strings of one configuration: entry index → text, a number for a reference, or a map entry. */
export interface TableTypeInput {
  entries: (string | number | 'map' | null)[];
  language?: string;
  /** Another condition than the language, such as the Android version. */
  sdk?: number;
  /** How the entries are listed; all three exist in real files. */
  list?: 'plain' | 'sparse' | 'short';
  /** The 8-byte form of an entry. */
  compact?: boolean;
}

/** A "resources.arsc" with one package whose type 1 is "string": ids are 0x7f01EEEE. */
export function resourceTable(
  types: TableTypeInput[],
  options: { utf8?: boolean; packageId?: number } = {},
): Buffer {
  const utf8 = options.utf8 ?? true;
  const texts = types.flatMap((type) =>
    type.entries.filter((e): e is string => typeof e === 'string' && e !== 'map'),
  );
  const typeChunk = (type: TableTypeInput): Buffer => {
    const offsets: (number | null)[] = [];
    const bodies: Buffer[] = [];
    let at = 0;
    for (const entry of type.entries) {
      if (entry === null) {
        offsets.push(null);
        continue;
      }
      const [kind, data] =
        typeof entry === 'number' ? [0x01, entry] : [0x03, Math.max(0, texts.indexOf(entry))];
      const body =
        entry === 'map'
          ? Buffer.concat([le16(16, 1), le32(0, 0, 0)])
          : type.compact
            ? Buffer.concat([le16(0, 0x0008 | (kind << 8)), le32(data)])
            : Buffer.concat([le16(8, 0), le32(0), le16(8), Buffer.from([0, kind]), le32(data)]);
      offsets.push(at);
      bodies.push(body);
      at += body.length;
    }
    const listed = offsets.flatMap((offset, index) => (offset === null ? [] : [[index, offset]]));
    const list =
      type.list === 'sparse'
        ? Buffer.concat(listed.map(([index, offset]) => le16(index!, offset! / 4)))
        : type.list === 'short'
          ? le16(
              ...offsets.map((o) => (o === null ? 0xffff : o / 4)),
              ...(offsets.length % 2 ? [0] : []),
            )
          : le32(...offsets.map((o) => o ?? NONE));
    const config = Buffer.alloc(64);
    config.writeUInt32LE(64, 0);
    config.write(type.language ?? '', 8, 'latin1');
    config.writeUInt16LE(type.sdk ?? 0, 24);
    const flags = type.list === 'sparse' ? 1 : type.list === 'short' ? 2 : 0;
    const count = type.list === 'sparse' ? listed.length : offsets.length;
    return chunk(
      0x0201,
      Buffer.concat([Buffer.from([1, flags, 0, 0]), le32(count, 84 + list.length), config]),
      Buffer.concat([list, ...bodies]),
    );
  };
  const pkg = chunk(
    0x0200,
    Buffer.concat([le32(options.packageId ?? 0x7f), Buffer.alloc(256), le32(288, 0, 0, 0, 0)]),
    Buffer.concat([
      stringPool(['string'], true),
      stringPool(['app_name'], true),
      chunk(0x0202, Buffer.concat([Buffer.from([1, 0, 0, 0]), le32(0)]), Buffer.alloc(0)),
      ...types.map(typeChunk),
    ]),
  );
  return chunk(0x0002, le32(1), Buffer.concat([stringPool(texts, utf8), pkg]));
}

export const apk = (
  input: ManifestInput = {},
  method: 0 | 8 = 8,
  table: Buffer = Buffer.alloc(64, 7),
): Buffer =>
  zip([
    { name: 'classes.dex', data: Buffer.from('dex\n035') },
    { name: 'AndroidManifest.xml', data: manifest(input), method },
    { name: 'resources.arsc', data: table },
  ]);

// ---------------------------------------------------------------------------------------------
// Property lists
// ---------------------------------------------------------------------------------------------

/** A binary plist from ready-made objects; object 0 is the top. Offsets are 2 bytes, references 1. */
export function rawBplist(objects: Buffer[]): Buffer {
  const offsets: number[] = [];
  let at = 8;
  for (const object of objects) {
    offsets.push(at);
    at += object.length;
  }
  const table = Buffer.alloc(objects.length * 2);
  offsets.forEach((value, i) => table.writeUInt16BE(value, i * 2));
  const trailer = Buffer.alloc(32);
  trailer.writeUInt8(2, 6);
  trailer.writeUInt8(1, 7);
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from('bplist00'), ...objects, table, trailer]);
}

export class Real {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}
export type PlistInput =
  string | number | boolean | Date | Buffer | Real | PlistInput[] | { [key: string]: PlistInput };

export function bplist(root: PlistInput): Buffer {
  const objects: Buffer[] = [];
  const head = (type: number, count: number): Buffer =>
    count < 15 ? Buffer.from([type | count]) : Buffer.from([type | 0x0f, 0x10, count]);
  const float64 = (value: number): Buffer => {
    const out = Buffer.alloc(8);
    out.writeDoubleBE(value);
    return out;
  };
  const add = (value: PlistInput): number => {
    const index = objects.length;
    objects.push(Buffer.alloc(0));
    let bytes: Buffer;
    if (typeof value === 'string') {
      bytes = /^[\x20-\x7e]*$/.test(value)
        ? Buffer.concat([head(0x50, value.length), Buffer.from(value, 'latin1')])
        : Buffer.concat([head(0x60, value.length), Buffer.from(value, 'utf16le').swap16()]);
    } else if (typeof value === 'number') {
      bytes =
        value < 256
          ? Buffer.from([0x10, value])
          : Buffer.concat([Buffer.from([0x12]), le32(value).reverse()]);
    } else if (typeof value === 'boolean') {
      bytes = Buffer.from([value ? 0x09 : 0x08]);
    } else if (value instanceof Date) {
      bytes = Buffer.concat([Buffer.from([0x33]), float64(value.getTime() / 1000 - 978307200)]);
    } else if (Buffer.isBuffer(value)) {
      bytes = Buffer.concat([head(0x40, value.length), value]);
    } else if (value instanceof Real) {
      bytes = Buffer.concat([Buffer.from([0x23]), float64(value.value)]);
    } else if (Array.isArray(value)) {
      bytes = Buffer.concat([head(0xa0, value.length), Buffer.from(value.map(add))]);
    } else {
      const keys = Object.keys(value);
      const keyRefs = keys.map(add);
      const valueRefs = keys.map((key) => add(value[key] as PlistInput));
      bytes = Buffer.concat([
        head(0xd0, keys.length),
        Buffer.from(keyRefs),
        Buffer.from(valueRefs),
      ]);
    }
    objects[index] = bytes;
    return index;
  };
  add(root);
  return rawBplist(objects);
}

export const INFO: { [key: string]: PlistInput } = {
  CFBundleIdentifier: 'com.example.sim',
  CFBundleShortVersionString: '4.5.6',
  CFBundleVersion: '789',
  CFBundleDisplayName: 'Örnek Uygulama',
  CFBundleName: 'Ornek',
  CFBundleExecutable: 'Ornek',
  CFBundleInfoDictionaryVersion: '6.0',
  CFBundlePackageType: 'APPL',
  CFBundleSupportedPlatforms: ['iPhoneSimulator'],
  DTPlatformName: 'iphonesimulator',
  DTXcodeBuild: '16A242d',
  LSRequiresIPhoneOS: true,
  MinimumOSVersion: '17.0',
  UIDeviceFamily: [1, 2],
  UIRequiredDeviceCapabilities: ['arm64'],
  // More than 14 keys, so the dictionary's length is written as an int object after the marker.
  Extras: {
    when: new Date(1_800_000_000_000),
    ratio: new Real(1.5),
    blob: Buffer.from([1, 2, 3]),
    big: 70000,
    off: false,
  },
};

export const XML_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd" [
  <!ENTITY evil SYSTEM "file:///etc/passwd">
]>
<!-- a comment with <dict> inside -->
<plist version="1.0">
<dict>
	<key>UIDeviceFamily</key>
	<array>
		<integer>1</integer>
		<dict><key>CFBundleIdentifier</key><string>com.nested.wrong</string></dict>
		<array><string>CFBundleVersion</string></array>
	</array>
	<key>Nested</key>
	<dict>
		<key>CFBundleName</key>
		<string>Wrong</string>
		<key>Empty</key>
		<array/>
	</dict>
	<key>LSRequiresIPhoneOS</key>
	<true/>
	<key>UIStatusBarHidden</key>
	<false/>
	<key>CFBundleIdentifier</key>
	<string>com.example.xml</string>
	<key>CFBundleShortVersionString</key>
	<string>2.0</string>
	<key>CFBundleVersion</key>
	<integer>17</integer>
	<key>CFBundleName</key>
	<string>Tom &amp; Jerry &#x15E;ube &lt;<![CDATA[<b>]]>&gt; &evil;</string>
	<key>CFBundleSignature</key>
	<string/>
</dict>
</plist>
`;

export const simulatorZip = (plist: Buffer, folder = 'Ornek.app'): Buffer =>
  zip([
    { name: folder + '/' },
    { name: folder + '/Info.plist', data: plist, method: 8 },
    { name: folder + '/Ornek', data: Buffer.alloc(128, 1) },
    { name: folder + '/Base.lproj/Main.storyboardc/Info.plist', data: Buffer.from('other') },
  ]);
