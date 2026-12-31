import { symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { apkPackageName } from '../src/app-builds/apk.ts';
import { binaryManifest, chunk, mockApk, zip } from '../../../tests/fixtures/adb-mock/apk.ts';
import { tempDir } from './helpers.ts';

/*
 * The package name an APK declares in its own manifest. Whatever cannot be read for certain is
 * null: such a file is never installed.
 */

const PACKAGE = 'com.example.shop.test';
const PRODUCTION = 'com.example.shop';

const nameOf = (body: Buffer): Promise<string | null> => {
  const file = path.join(tempDir(), 'app.apk');
  writeFileSync(file, body);
  return apkPackageName(file);
};
const manifestEntry = (body: Buffer) => ({ name: 'AndroidManifest.xml', body, deflated: true });
/** The bytes of a zip whose end record, which starts at `end`, was changed. */
const patched = (body: Buffer, change: (body: Buffer, end: number) => void): Buffer => {
  change(body, body.length - 22);
  return body;
};
const commented = (body: Buffer, comment: Buffer): Buffer => {
  body.writeUInt16LE(comment.length, body.length - 2);
  return Buffer.concat([body, comment]);
};
const withManifest = (...options: Parameters<typeof binaryManifest>): Buffer =>
  zip([manifestEntry(binaryManifest(...options))]);

describe('APK paket adı', () => {
  it.each([
    { strings: 'utf16', deflated: true },
    { strings: 'utf16', deflated: false },
    { strings: 'utf8', deflated: true },
    { strings: 'utf8', deflated: false },
  ] as const)('okunur: $strings, sıkıştırma $deflated', async (options) => {
    expect(await nameOf(mockApk({ packageName: PACKAGE, ...options }))).toBe(PACKAGE);
    expect(await nameOf(mockApk({ packageName: 'com.example.shop', ...options }))).toBe(
      'com.example.shop',
    );
  });

  it('zip yorumu okumayı bozmaz', async () => {
    const apk = mockApk({ packageName: PACKAGE });
    expect(await nameOf(commented(apk, Buffer.from('uydurma yorum')))).toBe(PACKAGE);
  });

  /* Android skips all of this and reads the same name (checked with `aapt`): not a reason to refuse. */
  it.each<[string, () => Buffer]>([
    [
      'ad alanı parçaları yok',
      () =>
        withManifest(PACKAGE, {
          chunks: ([pool, map, , start, end]) => [pool!, map!, start!, end!],
        }),
    ],
    [
      "kök elemandan önce Android'in tanımadığı bir parça",
      () =>
        withManifest(PACKAGE, {
          chunks: ([pool, ...rest]) => [
            pool!,
            chunk(0x0777, Buffer.alloc(8), Buffer.alloc(20)),
            ...rest,
          ],
        }),
    ],
    [
      'kaynak haritası metin tablosundan önce',
      () => withManifest(PACKAGE, { chunks: ([pool, map, ...rest]) => [map!, pool!, ...rest] }),
    ],
    [
      'manifestten sonra fazla bayt',
      () => zip([manifestEntry(Buffer.concat([binaryManifest(PACKAGE), Buffer.alloc(4)]))]),
    ],
  ])('okunur: %s', async (_name, body) => {
    expect(await nameOf(body())).toBe(PACKAGE);
  });

  /*
   * Android installs the production app from each of these (ResourceTypes.cpp), while a careless
   * reader sees the test app.
   */
  it.each<[string, () => Buffer]>([
    [
      'ikinci metin tablosu: Android sonuncuyu kullanır',
      () =>
        withManifest(PACKAGE, {
          chunks: ([pool, ...rest]) => {
            const other = binaryManifest(PRODUCTION);
            return [pool!, other.subarray(8, 8 + other.readUInt32LE(12)), ...rest];
          },
        }),
    ],
    ...([0xfffffffe, 9999] as const).map((namespace): [string, () => Buffer] => [
      `bulunamayan ad alanı (${namespace}): Android ad alanı yok sayar`,
      () => withManifest(PACKAGE, { before: { packageName: PRODUCTION, namespace } }),
    ]),
    ...(['utf8', 'utf16'] as const).map((strings): [string, () => Buffer] => [
      `öznitelik adının uzunluğu uzun biçimde, ${strings}`,
      () =>
        withManifest(PACKAGE, {
          strings,
          before: { packageName: PRODUCTION, name: 'longLength' },
        }),
    ]),
    [
      'öznitelik adının konumu tek sayı: Android aşağı yuvarlar',
      () => withManifest(PACKAGE, { before: { packageName: PRODUCTION, name: 'oddPosition' } }),
    ],
  ])('null, Android üretim paketini okur: %s', async (_name, body) => {
    expect(await nameOf(body())).toBeNull();
  });

  it.each<[string, () => Buffer]>([
    ['boş dosya', () => Buffer.alloc(0)],
    ['zip değil', () => Buffer.from('uydurma indirme sayfası '.repeat(200))],
    ['yarım dosya', () => mockApk({ packageName: PACKAGE }).subarray(0, 300)],
    ['manifest yok', () => mockApk({ packageName: PACKAGE, manifest: null })],
    [
      'metin manifest',
      () => mockApk({ packageName: PACKAGE, manifest: Buffer.from('<manifest/>') }),
    ],
    [
      'iki manifest: Android ile farklı olan okunabilir',
      () =>
        zip([manifestEntry(binaryManifest(PACKAGE)), manifestEntry(binaryManifest(PRODUCTION))]),
    ],
    [
      'kök eleman manifest değil',
      () => zip([manifestEntry(binaryManifest(PACKAGE, { element: 'paket' }))]),
    ],
    [
      'özniteliğin iki değeri farklı',
      () => zip([manifestEntry(binaryManifest(PACKAGE, { typedPackage: PRODUCTION }))]),
    ],
    [
      'zip yorumunun içinde ikinci bitiş kaydı: Android onu alır ve dosyayı reddeder',
      () => {
        const apk = mockApk({ packageName: PACKAGE });
        return commented(apk, Buffer.concat([apk.subarray(apk.length - 22), Buffer.from('xx')]));
      },
    ],
    ...([8, 10] as const).map((field): [string, () => Buffer] => [
      `kayıt sayısı zip64'e bırakılmış (${field}): Android başka dizin okuyabilir`,
      () =>
        patched(mockApk({ packageName: PACKAGE }), (body, end) =>
          body.writeUInt16LE(0xffff, end + field),
        ),
    ]),
    [
      "dizinin yeri zip64'e bırakılmış",
      () =>
        patched(mockApk({ packageName: PACKAGE }), (body, end) =>
          body.writeUInt32LE(0xffffffff, end + 16),
        ),
    ],
    [
      "manifestin yeri zip64'e bırakılmış",
      () =>
        patched(zip([manifestEntry(binaryManifest(PACKAGE))]), (body, end) =>
          body.writeUInt32LE(0xffffffff, body.readUInt32LE(end + 16) + 42),
        ),
    ],
    [
      'manifest, bitiş kaydının saydığı girdilerden sonra',
      () =>
        patched(
          zip([
            { name: 'classes.dex', body: Buffer.from('uydurma'), deflated: true },
            manifestEntry(binaryManifest(PACKAGE)),
          ]),
          (body, end) => body.writeUInt16LE(1, end + 10),
        ),
    ],
    [
      'boyu 4 baytın katı olmayan parça',
      () =>
        withManifest(PACKAGE, {
          chunks: ([pool, , ...rest]) => [
            pool!,
            chunk(0x0180, Buffer.alloc(0), Buffer.alloc(5)),
            ...rest,
          ],
        }),
    ],
    ...([4, 10, 0x4000] as const).map((size): [string, () => Buffer] => [
      `parça başlığının boyu ${size}`,
      () =>
        withManifest(PACKAGE, {
          chunks: ([pool, map, ...rest]) => {
            map!.writeUInt16LE(size, 2);
            return [pool!, map!, ...rest];
          },
        }),
    ]),
    [
      'manifestin bildirdiği boy dosyadakinden uzun',
      () => {
        const manifest = binaryManifest(PACKAGE);
        manifest.writeUInt32LE(manifest.length + 4, 4);
        return zip([manifestEntry(manifest)]);
      },
    ],
    ...(['utf8', 'utf16'] as const).map((strings): [string, () => Buffer] => [
      `sonunda sıfır olmayan metin, ${strings}`,
      () => {
        const manifest = binaryManifest(PACKAGE, { strings });
        const text = Buffer.from(PACKAGE, strings === 'utf8' ? 'utf8' : 'utf16le');
        manifest.writeUInt8(0x78, manifest.indexOf(text) + text.length);
        return zip([manifestEntry(manifest)]);
      },
    ]),
    ['paket adı desene uymuyor', () => mockApk({ packageName: 'com.example.shop.test; id' })],
    ['yarım manifest', () => zip([manifestEntry(binaryManifest(PACKAGE).subarray(0, 120))])],
  ])('null: %s', async (_name, body) => {
    expect(await nameOf(body())).toBeNull();
  });

  it('null: dosya yok, dizin ya da bağlantı', async () => {
    const dir = tempDir();
    expect(await apkPackageName(path.join(dir, 'yok.apk'))).toBeNull();
    expect(await apkPackageName(dir)).toBeNull();
    writeFileSync(path.join(dir, 'app.apk'), mockApk({ packageName: PACKAGE }));
    symlinkSync(path.join(dir, 'app.apk'), path.join(dir, 'link.apk'));
    expect(await apkPackageName(path.join(dir, 'link.apk'))).toBeNull();
  });
});
