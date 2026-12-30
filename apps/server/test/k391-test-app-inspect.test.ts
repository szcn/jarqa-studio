/**
 * K-391: an uploaded mobile app file is read on disk (platform, package id, version, build, name)
 * by a bounded ZIP reader, a binary-XML reader and a plist reader. Every fixture is built here in
 * code: no real app file is needed, and each hostile shape can be produced exactly.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readStringResource } from '../src/test-apps/arsc.ts';
import { AxmlError, readAndroidManifest } from '../src/test-apps/axml.ts';
import { TEST_APP_REFUSALS, inspectTestApp } from '../src/test-apps/inspect.ts';
import { PlistError, readInfoPlist } from '../src/test-apps/plist.ts';
import { ZipError, isUnsafeZipName, openZip } from '../src/test-apps/zip.ts';
import {
  INFO,
  XML_PLIST,
  apk,
  bplist,
  le16,
  le32,
  manifest,
  rawBplist,
  resourceTable,
  simulatorZip,
  zip,
} from './test-app-fixtures.ts';
import type { TableTypeInput, ZipInput } from './test-app-fixtures.ts';
import { deflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------------------------------------

let dir = '';
let counter = 0;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'k391-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function put(bytes: Buffer): Promise<string> {
  const path = join(dir, 'upload-' + String(++counter));
  await writeFile(path, bytes);
  return path;
}
const inspect = async (bytes: Buffer, fileName: string) =>
  inspectTestApp(await put(bytes), fileName);
const INVALID = { ok: false, code: 'invalid', message: TEST_APP_REFUSALS.invalid };
const UNSUPPORTED = { ok: false, code: 'unsupported', message: TEST_APP_REFUSALS.unsupported };

describe('K-391 sentences', () => {
  it('keeps the four refusals word for word', () => {
    expect(TEST_APP_REFUSALS).toEqual({
      aab: 'AAB dosyası telefona kurulamaz; APK yükle.',
      ipa: 'Gerçek iPhone henüz desteklenmiyor; simülatör için derlenmiş .app dosyasını zip olarak yükle.',
      unsupported:
        'Bu dosya türü desteklenmiyor. Android için .apk, iPhone simülatörü için içinde tek .app olan .zip yükle.',
      invalid: 'Dosya okunamadı: bozuk ya da beklenen biçimde değil.',
    });
  });

  it('refuses by extension, whatever the case and the content', async () => {
    const path = await put(apk());
    expect(await inspectTestApp(path, 'app-release.AAB')).toEqual({
      ok: false,
      code: 'aab',
      message: TEST_APP_REFUSALS.aab,
    });
    expect(await inspectTestApp(path, 'Ornek.ipa')).toEqual({
      ok: false,
      code: 'ipa',
      message: TEST_APP_REFUSALS.ipa,
    });
    for (const name of ['setup.exe', 'app.apk.txt', 'apk', 'noextension', '']) {
      expect(await inspectTestApp(path, name)).toEqual({
        ok: false,
        code: 'unsupported',
        message: TEST_APP_REFUSALS.unsupported,
      });
    }
  });

  it('throws only when the file itself cannot be read', async () => {
    await expect(inspectTestApp(join(dir, 'missing'), 'a.apk')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('K-391 apk', () => {
  it('reads package, version, build and a literal label', async () => {
    const bytes = apk({
      pkg: 'com.example.android',
      versionName: '5.8.1',
      versionCode: 5081,
      label: 'Ornek Şube',
    });
    expect(await inspect(bytes, 'whatever.APK')).toEqual({
      ok: true,
      app: {
        platform: 'android',
        name: 'Ornek Şube',
        package: 'com.example.android',
        version: '5.8.1',
        build: '5081',
      },
    });
  });

  it('uses the file name when the label is missing or its resource cannot be read', async () => {
    const referenced = await inspect(apk({ label: 0x7f100020 }), 'C:\\indirilen\\ornek-test.apk');
    expect(referenced).toMatchObject({ ok: true, app: { name: 'ornek-test', build: '42' } });
    const missing = await inspect(apk(), 'nightly.build.apk');
    expect(missing).toMatchObject({ ok: true, app: { name: 'nightly.build' } });
  });

  it('reads UTF-8 and UTF-16 string pools, stored or deflated', async () => {
    for (const utf8 of [true, false]) {
      for (const method of [0, 8] as const) {
        const result = await inspect(apk({ utf8, label: 'Çiçek 花 😀' }, method), 'a.apk');
        expect(result).toMatchObject({
          ok: true,
          app: { name: 'Çiçek 花 😀', package: 'com.example.app', version: '1.2.3' },
        });
      }
    }
  });

  it('matches attributes by resource id, and by name without a resource map', () => {
    const expected = {
      package: 'com.example.app',
      versionName: '1.2.3',
      versionCode: '42',
      label: 'L',
      labelResource: null,
      versionNameResource: null,
    };
    expect(readAndroidManifest(manifest({ label: 'L', emptyNames: true }))).toEqual(expected);
    expect(readAndroidManifest(manifest({ label: 'L', noResourceMap: true }))).toEqual(expected);
    expect(
      readAndroidManifest(manifest({ label: 0x7f010000, versionName: 0x7f010001 })),
    ).toMatchObject({
      label: null,
      labelResource: 0x7f010000,
      versionName: null,
      versionNameResource: 0x7f010001,
    });
    // Without names and without ids nothing can be told apart but "package".
    expect(
      readAndroidManifest(manifest({ label: 'L', emptyNames: true, noResourceMap: true })),
    ).toEqual({
      package: 'com.example.app',
      versionName: null,
      versionCode: null,
      label: null,
      labelResource: null,
      versionNameResource: null,
    });
  });

  it('clips long values, removes control characters and fills an empty version', async () => {
    const long = await inspect(
      apk({
        utf8: true,
        versionName: '9.'.repeat(100),
        label: '  Ad\x00\x07ı\n ' + 'x'.repeat(300),
      }),
      'a.apk',
    );
    if (!long.ok) throw new Error('expected a readable apk');
    expect(long.app.version).toHaveLength(60);
    expect(long.app.name).toHaveLength(120);
    expect(long.app.name.startsWith('Adı xxx')).toBe(true);
    const empty = await inspect(apk({ versionName: ' \t ' }), 'a.apk');
    expect(empty).toMatchObject({ ok: true, app: { version: '0' } });
  });

  it('refuses a manifest without a usable package id', async () => {
    expect(await inspect(apk({ pkg: null }), 'a.apk')).toEqual(INVALID);
    expect(await inspect(apk({ pkg: '' }), 'a.apk')).toEqual(INVALID);
    expect(await inspect(apk({ pkg: 'com.example/../x' }), 'a.apk')).toEqual(INVALID);
    expect(await inspect(apk({ pkg: 'a' + '.b'.repeat(100) }), 'a.apk')).toEqual(INVALID);
  });

  it('refuses a zip without a root manifest, with a text manifest or with two manifests', async () => {
    const text = Buffer.from('<?xml version="1.0"?><manifest package="com.example.app"/>');
    expect(await inspect(zip([{ name: 'classes.dex', data: Buffer.from('x') }]), 'a.apk')).toEqual(
      INVALID,
    );
    expect(
      await inspect(
        zip([{ name: 'base/manifest/AndroidManifest.xml', data: manifest() }]),
        'a.apk',
      ),
    ).toEqual(INVALID);
    expect(await inspect(zip([{ name: 'AndroidManifest.xml', data: text }]), 'a.apk')).toEqual(
      INVALID,
    );
    const twice = zip([
      { name: 'AndroidManifest.xml', data: manifest() },
      { name: 'AndroidManifest.xml', data: manifest({ pkg: 'com.other' }) },
    ]);
    expect(await inspect(twice, 'a.apk')).toEqual(INVALID);
    expect(await inspect(simulatorZip(bplist(INFO)), 'a.apk')).toEqual(INVALID);
  });

  it('reads the manifest by random access from a large padded file', async () => {
    const padding = (seed: number): Buffer => Buffer.alloc(300 * 1024, seed);
    const bytes = zip([
      { name: 'lib/arm64-v8a/libbig.so', data: padding(3) },
      { name: 'AndroidManifest.xml', data: manifest({ label: 'Büyük' }), method: 8 },
      { name: 'assets/video.mp4', data: padding(9) },
    ]);
    expect(bytes.length).toBeGreaterThan(600 * 1024);
    expect(await inspect(bytes, 'big.apk')).toMatchObject({ ok: true, app: { name: 'Büyük' } });
  });

  it('lists and reads a ZIP64 archive', async () => {
    const bytes = zip(
      [
        { name: 'AndroidManifest.xml', data: manifest({ label: 'Altmış dört' }), method: 8 },
        { name: 'classes.dex', data: Buffer.from('dex') },
      ],
      { zip64: true },
    );
    expect(await inspect(bytes, 'z64.apk')).toMatchObject({
      ok: true,
      app: { name: 'Altmış dört' },
    });
  });
});

describe('K-391 hostile zip', () => {
  it('refuses what is not a zip and a truncated zip', async () => {
    expect(await inspect(Buffer.alloc(0), 'a.apk')).toEqual(INVALID);
    expect(
      await inspect(Buffer.from('not a zip at all, just some text\n'.repeat(20)), 'a.apk'),
    ).toEqual(INVALID);
    expect(await inspect(Buffer.from('not a zip'), 'a.zip')).toEqual(INVALID);
    const whole = apk();
    // The end record is gone.
    expect(await inspect(whole.subarray(0, Math.floor(whole.length / 2)), 'a.apk')).toEqual(
      INVALID,
    );
    // The end record is there, but everything it points at has moved.
    expect(await inspect(whole.subarray(100), 'a.apk')).toEqual(INVALID);
    // A directory that claims to be longer than the file.
    const lying = Buffer.from(whole);
    lying.writeUInt32LE(0x7fffffff, lying.length - 10);
    expect(await inspect(lying, 'a.apk')).toEqual(INVALID);
  });

  it('refuses an archive with an unsafe entry name', async () => {
    for (const name of ['../evil.sh', 'a/../../b', '/etc/passwd', 'a\\b', 'a\0b', 'C:/x']) {
      expect(isUnsafeZipName(name)).toBe(true);
      const bytes = zip([
        { name: 'AndroidManifest.xml', data: manifest() },
        { name, data: Buffer.from('x') },
      ]);
      expect(await inspect(bytes, 'a.apk')).toEqual(INVALID);
    }
    expect(isUnsafeZipName('lib/a..b/..c.so')).toBe(false);
    const withInfo = zip([
      { name: 'Ornek.app/Info.plist', data: bplist(INFO) },
      { name: 'Ornek.app/../../x', data: Buffer.from('x') },
    ]);
    expect(await inspect(withInfo, 'a.zip')).toEqual(INVALID);
  });

  it('stops a zip bomb without inflating it', async () => {
    const huge = 64 * 1024 * 1024;
    const bomb = deflateRawSync(Buffer.alloc(huge));
    expect(bomb.length).toBeLessThan(100 * 1024);
    const small = await put(
      zip([{ name: 'AndroidManifest.xml', method: 8, raw: bomb, declaredSize: 1000 }]),
    );
    const atCap = await put(
      zip([{ name: 'AndroidManifest.xml', method: 8, raw: bomb, declaredSize: 5 * 1024 * 1024 }]),
    );
    const honest = await put(
      zip([{ name: 'AndroidManifest.xml', method: 8, raw: bomb, declaredSize: huge }]),
    );

    for (const path of [small, atCap, honest]) {
      const archive = await openZip(path);
      try {
        const entry = archive.entries[0];
        if (entry === undefined) throw new Error('no entry');
        const before = process.memoryUsage().arrayBuffers;
        await expect(archive.readEntry(entry)).rejects.toMatchObject({ code: 'entry-too-large' });
        // Far below the 64 MB the stream would inflate to.
        expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 * 1024 * 1024);
      } finally {
        await archive.close();
      }
      expect(await inspectTestApp(path, 'bomb.apk')).toEqual(INVALID);
    }
  });

  it('refuses an entry over the cap, also when it is stored', async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 0x20);
    expect(await inspect(zip([{ name: 'AndroidManifest.xml', data: big }]), 'a.apk')).toEqual(
      INVALID,
    );
    expect(
      await inspect(zip([{ name: 'X.app/Info.plist', data: big, method: 8 }]), 'a.zip'),
    ).toEqual(INVALID);
    const path = await put(zip([{ name: 'a.txt', data: Buffer.from('0123456789'), method: 8 }]));
    const archive = await openZip(path);
    try {
      const entry = archive.entries[0];
      if (entry === undefined) throw new Error('no entry');
      await expect(archive.readEntry(entry, 9)).rejects.toMatchObject({ code: 'entry-too-large' });
      expect((await archive.readEntry(entry, 10)).toString()).toBe('0123456789');
    } finally {
      await archive.close();
    }
  });

  it('refuses a wrong CRC, an encrypted entry and an unknown compression method', async () => {
    const data = manifest();
    const cases: [ZipInput, string][] = [
      [{ name: 'AndroidManifest.xml', data, crc: 0x12345678 }, 'crc-mismatch'],
      [{ name: 'AndroidManifest.xml', data, method: 8, crc: 0x12345678 }, 'crc-mismatch'],
      [{ name: 'AndroidManifest.xml', data, flags: 1 }, 'encrypted'],
      [
        { name: 'AndroidManifest.xml', data, method: 8, raw: Buffer.from([0xff, 0xff, 0xff]) },
        'bad-data',
      ],
      [{ name: 'AndroidManifest.xml', data, method: 8, declaredSize: data.length + 1 }, 'bad-data'],
    ];
    for (const [input, code] of cases) {
      const path = await put(zip([input]));
      const archive = await openZip(path);
      try {
        const entry = archive.entries[0];
        if (entry === undefined) throw new Error('no entry');
        const error = await archive.readEntry(entry).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ZipError);
        expect((error as ZipError).code).toBe(code);
      } finally {
        await archive.close();
      }
      expect(await inspectTestApp(path, 'a.apk')).toEqual(INVALID);
    }
    const lzma = zip([{ name: 'AndroidManifest.xml', data }]);
    lzma.writeUInt16LE(14, 8);
    lzma.writeUInt16LE(14, lzma.indexOf(le32(0x02014b50)) + 10);
    expect(await inspect(lzma, 'a.apk')).toEqual(INVALID);
  });

  it('caps the entry count and the directory size', async () => {
    const path = await put(zip([{ name: 'a' }, { name: 'b' }, { name: 'c' }]));
    await expect(openZip(path, { maxEntries: 2 })).rejects.toMatchObject({
      code: 'too-many-entries',
    });
    await expect(openZip(path, { maxDirectoryBytes: 100 })).rejects.toMatchObject({
      code: 'directory-too-large',
    });
    const archive = await openZip(path);
    expect(archive.entries.map((entry) => entry.name)).toEqual(['a', 'b', 'c']);
    await archive.close();
  });
});

describe('K-391 malformed binary XML', () => {
  const POOL_SIZE_AT = 12;

  it('refuses a chunk size that points past the end', async () => {
    const bytes = manifest();
    bytes.writeUInt32LE(bytes.length * 4, POOL_SIZE_AT);
    expect(() => readAndroidManifest(bytes)).toThrow(AxmlError);
    expect(await inspect(zip([{ name: 'AndroidManifest.xml', data: bytes }]), 'a.apk')).toEqual(
      INVALID,
    );
  });

  it('refuses a zero-size chunk instead of looping on it', async () => {
    const bytes = manifest();
    bytes.writeUInt32LE(0, POOL_SIZE_AT);
    expect(() => readAndroidManifest(bytes)).toThrow(AxmlError);
    expect(await inspect(zip([{ name: 'AndroidManifest.xml', data: bytes }]), 'a.apk')).toEqual(
      INVALID,
    );
  });

  it('refuses every truncation and survives every single-byte corruption', () => {
    const bytes = manifest({ label: 'L', utf8: true });
    for (let length = 0; length < bytes.length; length++) {
      expect(() => readAndroidManifest(bytes.subarray(0, length))).toThrow(AxmlError);
    }
    for (let at = 0; at < bytes.length; at++) {
      for (const value of [0x00, 0x7f, 0xff]) {
        const broken = Buffer.from(bytes);
        broken.writeUInt8(value, at);
        try {
          readAndroidManifest(broken);
        } catch (error) {
          expect(error).toBeInstanceOf(AxmlError);
        }
      }
    }
  });

  it('refuses a document whose root is not <manifest> or that has no element', () => {
    expect(() => readAndroidManifest(manifest({ root: 'resources' }))).toThrow(AxmlError);
    expect(() => readAndroidManifest(Buffer.concat([le16(0x0003, 8), le32(8)]))).toThrow(AxmlError);
  });
});

describe('K-391 the name behind "@string/app_name"', () => {
  const NAME = 0x7f010001;
  const nameOf = async (types: TableTypeInput[], label = NAME, options = {}): Promise<string> => {
    const result = await inspect(
      apk({ label }, 8, resourceTable(types, options)),
      'app-release.apk',
    );
    if (!result.ok) throw new Error('expected a readable apk');
    return result.app.name;
  };

  it('reads the text for every device, whatever the order, the encoding and the layout', async () => {
    for (const utf8 of [true, false])
      for (const list of ['plain', 'sparse', 'short'] as const)
        for (const compact of [true, false]) {
          const types: TableTypeInput[] = [
            { language: 'tr', entries: [null, 'Örnek İlanlar'], list, compact },
            { sdk: 33, entries: [null, 'Ornek 13'], list, compact },
            { entries: ['x', 'Ornek Şube 😀'], list, compact },
            { language: 'de', entries: [null, 'Beispiel'], list, compact },
          ];
          expect(await nameOf(types, NAME, { utf8 })).toBe('Ornek Şube 😀');
        }
  });

  it('takes the same language under another condition, then a translation, when there is no other', async () => {
    const tr = { language: 'tr', entries: [null, 'Örnek'] };
    expect(await nameOf([tr, { sdk: 33, entries: [null, 'Ornek 13'] }])).toBe('Ornek 13');
    expect(await nameOf([{ entries: ['x', null] }, tr])).toBe('Örnek');
  });

  it('follows a reference to the text and stops at a circle', async () => {
    expect(await nameOf([{ entries: [null, 0x7f010002, 0x7f010003, 'Uzak ad'] }])).toBe('Uzak ad');
    expect(await nameOf([{ entries: [null, 0x7f010002, 0x7f010001] }])).toBe('app-release');
  });

  it('keeps the file name for an id the table has no text for', async () => {
    const types: TableTypeInput[] = [{ entries: ['x', 'map', 'Ad'] }];
    expect(await nameOf(types)).toBe('app-release');
    expect(await nameOf(types, 0x7f010009)).toBe('app-release');
    expect(await nameOf(types, 0x7f020002)).toBe('app-release');
    expect(await nameOf(types, 0x01010002)).toBe('app-release');
    expect(await nameOf(types, 0x7f010002, { packageId: 0x80 })).toBe('app-release');
    expect(await nameOf(types, 0x7f010002)).toBe('Ad');
  });

  it('reads a version name given as a resource', async () => {
    const table = resourceTable([{ entries: ['Ornek', '7.3.0-test'] }]);
    const bytes = apk({ label: 0x7f010000, versionName: NAME }, 8, table);
    expect(await inspect(bytes, 'a.apk')).toMatchObject({
      ok: true,
      app: { name: 'Ornek', version: '7.3.0-test' },
    });
  });

  it('never refuses the app for its resource table', async () => {
    const parts = (table: Partial<ZipInput>): Buffer =>
      zip([
        { name: 'AndroidManifest.xml', data: manifest({ label: NAME }) },
        { name: 'resources.arsc', ...table },
      ]);
    const table = resourceTable([{ entries: ['x', 'Ad'] }]);
    const fallback = { ok: true, app: { name: 'app-release', package: 'com.example.app' } };
    expect(await inspect(parts({ data: table }), 'app-release.apk')).toMatchObject({
      app: { name: 'Ad' },
    });
    for (const broken of [
      parts({ data: Buffer.alloc(0) }),
      parts({ data: table.subarray(0, table.length - 20) }),
      parts({ data: table, crc: 1 }),
      parts({ data: table, declaredSize: 65 * 1024 * 1024 }),
      zip([{ name: 'AndroidManifest.xml', data: manifest({ label: NAME }) }]),
    ])
      expect(await inspect(broken, 'app-release.apk')).toMatchObject(fallback);
  });

  it('survives every truncation and every single-byte corruption', () => {
    const bytes = resourceTable([
      { language: 'tr', entries: [null, 'Ad'], list: 'sparse' },
      { entries: ['x', 0x7f010002, 'Ad'], list: 'short', compact: true },
    ]);
    expect(readStringResource(bytes, NAME)).toBe('Ad');
    const attempt = (damaged: Buffer): void => {
      try {
        readStringResource(damaged, NAME);
      } catch (error) {
        expect(error).toBeInstanceOf(AxmlError);
      }
    };
    for (let length = 0; length < bytes.length; length++) attempt(bytes.subarray(0, length));
    for (let at = 0; at < bytes.length; at++)
      for (const value of [0x00, 0x01, 0x7f, 0xff]) {
        const broken = Buffer.from(bytes);
        broken.writeUInt8(value, at);
        attempt(broken);
      }
  });
});

describe('K-391 simulator zip', () => {
  const expected = {
    ok: true,
    app: {
      platform: 'ios',
      name: 'Örnek Uygulama',
      package: 'com.example.sim',
      version: '4.5.6',
      build: '789',
    },
  };

  it('reads a binary Info.plist', async () => {
    expect(await inspect(simulatorZip(bplist(INFO)), 'Ornek.ZIP')).toEqual(expected);
  });

  it('reads an XML Info.plist without touching its DOCTYPE', async () => {
    expect(await inspect(simulatorZip(Buffer.from(XML_PLIST)), 'sim.zip')).toEqual({
      ok: true,
      app: {
        platform: 'ios',
        name: 'Tom & Jerry Şube <<b>> &evil;',
        package: 'com.example.xml',
        version: '2.0',
        build: '17',
      },
    });
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(XML_PLIST, 'utf16le')]);
    expect(readInfoPlist(utf16).CFBundleIdentifier).toBe('com.example.xml');
  });

  it('falls back from display name to bundle name to the folder name', async () => {
    const { CFBundleDisplayName: _display, ...noDisplay } = INFO;
    expect(await inspect(simulatorZip(bplist(noDisplay)), 'a.zip')).toMatchObject({
      ok: true,
      app: { name: 'Ornek' },
    });
    const { CFBundleName: _name, CFBundleVersion: _build, ...bare } = noDisplay;
    expect(await inspect(simulatorZip(bplist(bare), 'Klasör Adı.app'), 'a.zip')).toMatchObject({
      ok: true,
      app: { name: 'Klasör Adı', build: '0' },
    });
  });

  it('ignores __MACOSX and .DS_Store', async () => {
    const bytes = zip([
      { name: '.DS_Store', data: Buffer.from('x') },
      { name: '__MACOSX/' },
      { name: '__MACOSX/._Ornek.app', data: Buffer.from('x') },
      { name: '__MACOSX/Ornek.app/._Info.plist', data: Buffer.from('x') },
      { name: '__MACOSX/Diger.app/._Info.plist', data: Buffer.from('x') },
      { name: 'Ornek.app/' },
      { name: 'Ornek.app/.DS_Store', data: Buffer.from('x') },
      { name: 'Ornek.app/Info.plist', data: bplist(INFO) },
    ]);
    expect(await inspect(bytes, 'mac.zip')).toEqual(expected);
  });

  it('answers a Payload layout with the ipa sentence', async () => {
    const bytes = zip([
      { name: 'Payload/' },
      { name: 'Payload/Ornek.app/' },
      { name: 'Payload/Ornek.app/Info.plist', data: bplist(INFO) },
    ]);
    expect(await inspect(bytes, 'renamed.zip')).toEqual({
      ok: false,
      code: 'ipa',
      message: TEST_APP_REFUSALS.ipa,
    });
  });

  it('answers an app built for a real iPhone with the ipa sentence', async () => {
    const device = {
      ...INFO,
      DTPlatformName: 'iphoneos',
      CFBundleSupportedPlatforms: ['iPhoneOS'],
    };
    expect(await inspect(simulatorZip(bplist(device)), 'Ornek.zip')).toEqual({
      ok: false,
      code: 'ipa',
      message: TEST_APP_REFUSALS.ipa,
    });
    const { DTPlatformName: _platform, ...unknown } = INFO;
    expect(await inspect(simulatorZip(bplist(unknown)), 'Ornek.zip')).toMatchObject({ ok: true });
  });

  it('says what a zip must hold: two .app folders, none, or one inside a folder', async () => {
    const plist = bplist(INFO);
    const two = zip([
      { name: 'Bir.app/Info.plist', data: plist },
      { name: 'Iki.app/Info.plist', data: plist },
    ]);
    for (const bytes of [
      two,
      zip([{ name: 'readme.txt', data: Buffer.from('x') }]),
      zip([]),
      zip([{ name: 'build/Ornek.app/Info.plist', data: plist }]),
      zip([{ name: 'Ornek.app', data: plist }]),
      apk(),
    ])
      expect(await inspect(bytes, 'a.zip')).toEqual(UNSUPPORTED);
  });

  it('refuses an .app folder without its Info.plist', async () => {
    expect(
      await inspect(zip([{ name: 'Ornek.app/Ornek', data: Buffer.from('x') }]), 'a.zip'),
    ).toEqual(INVALID);
  });

  it('refuses a plist without a usable bundle id or that is not a dictionary', async () => {
    const { CFBundleIdentifier: _id, ...noId } = INFO;
    expect(await inspect(simulatorZip(bplist(noId)), 'a.zip')).toEqual(INVALID);
    expect(
      await inspect(simulatorZip(bplist({ ...INFO, CFBundleIdentifier: 'kötü kimlik' })), 'a.zip'),
    ).toEqual(INVALID);
    expect(
      await inspect(simulatorZip(bplist(['CFBundleIdentifier', 'com.example.sim'])), 'a.zip'),
    ).toEqual(INVALID);
    expect(await inspect(simulatorZip(Buffer.from('<plist><array/></plist>')), 'a.zip')).toEqual(
      INVALID,
    );
    expect(
      await inspect(simulatorZip(Buffer.from('<plist><dict><key>a</key></dict>')), 'a.zip'),
    ).toEqual(INVALID);
    expect(
      await inspect(simulatorZip(Buffer.from('{ "CFBundleIdentifier": "a.b" }')), 'a.zip'),
    ).toEqual(INVALID);
  });
});

describe('K-391 hostile binary plist', () => {
  it('refuses a reference cycle', async () => {
    // 0: { "a": [ -> 0 ] }
    const cycle = rawBplist([
      Buffer.from([0xd1, 1, 2]),
      Buffer.from([0x51, 0x61]),
      Buffer.from([0xa1, 0]),
    ]);
    const error = (() => {
      try {
        return readInfoPlist(cycle);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(PlistError);
    expect((error as PlistError).code).toBe('cycle');
    expect(await inspect(simulatorZip(cycle), 'a.zip')).toEqual(INVALID);
  });

  it('reads a widely shared object once and refuses nesting past the limit', () => {
    // 20 arrays, each holding the next one twice: a million visits without the cache.
    const shared = [Buffer.from([0xd1, 1, 2]), Buffer.from([0x51, 0x61])];
    for (let i = 0; i < 20; i++) shared.push(Buffer.from([0xa2, 3 + i, 3 + i]));
    shared.push(Buffer.from([0x09]));
    expect(readInfoPlist(rawBplist(shared)).CFBundleIdentifier).toBeNull();

    const deep = [Buffer.from([0xd1, 1, 2]), Buffer.from([0x51, 0x61])];
    for (let i = 0; i < 40; i++) deep.push(Buffer.from([0xa1, 3 + i]));
    deep.push(Buffer.from([0x09]));
    expect(() => readInfoPlist(rawBplist(deep))).toThrow(PlistError);
  });

  it('refuses every truncation and survives every single-byte corruption', () => {
    const bytes = bplist(INFO);
    for (let length = 0; length < bytes.length; length++) {
      expect(() => readInfoPlist(bytes.subarray(0, length))).toThrow(PlistError);
    }
    for (let at = 0; at < bytes.length; at++) {
      for (const value of [0x00, 0x7f, 0xff]) {
        const broken = Buffer.from(bytes);
        broken.writeUInt8(value, at);
        try {
          readInfoPlist(broken);
        } catch (error) {
          expect(error).toBeInstanceOf(PlistError);
        }
      }
    }
  });
});
