import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AndroidInstaller } from '../src/app-builds/adb.ts';
import type { InstallRequest, Target } from '../src/app-builds/adb.ts';
import { createAdbMock, MOCK_LOGCAT } from '../../../tests/fixtures/adb-mock/index.ts';
import type { MockApkFacts, MockDevice } from '../../../tests/fixtures/adb-mock/index.ts';
import { mockApk, sha256Of } from '../../../tests/fixtures/adb-mock/apk.ts';
import { waitFor } from './helpers.ts';

/*
 * Finding the emulator, installing and verifying, against a mock `adb` that is a real process: the
 * arguments asserted here are the ones it was started with. Starting processes is slow, so the tests
 * run side by side, each in its own directory (`tempDir` would clear them all after each test).
 */
// Every `adb` call is a process of its own.
vi.setConfig({ testTimeout: 60_000 });

const root = mkdtempSync(path.join(os.tmpdir(), 'app-build-install-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PACKAGE = 'com.example.shop.test';
const PRODUCTION = 'com.example.shop';
const AVD = 'Uydurma_Pixel_API_31';
const PHONE = 'R58UYDURMA1';
const PHONE_LABEL = 'Uydurma Telefon 8 · …RMA1';

const emulator = (more: Partial<MockDevice> = {}): MockDevice => ({
  serials: ['emulator-5554'],
  avd: AVD,
  ...more,
});
/** On a cable: `adb` lists it by the number the phone itself gives. */
const phone = ({ props, ...more }: Partial<MockDevice> = {}): MockDevice => ({
  serials: [PHONE],
  avd: null,
  props: { 'ro.serialno': PHONE, 'ro.product.model': 'Uydurma Telefon 8', ...props },
  ...more,
});

function rig(...devices: MockDevice[]) {
  return rigWith({}, ...devices);
}
function rigWith(options: { installMs?: number }, ...devices: MockDevice[]) {
  const dir = mkdtempSync(path.join(root, 'rig-'));
  const adbDir = path.join(dir, 'adb');
  const files = path.join(dir, 'gizli-onbellek');
  mkdirSync(adbDir);
  mkdirSync(files);
  const adb = createAdbMock(adbDir);
  adb.setDevices(...devices);
  const installer = new AndroidInstaller(adb.path, options);
  const apk = (content: string, facts: Partial<MockApkFacts> = {}) => {
    const packageName = facts.packageName ?? PACKAGE;
    const body = mockApk({ packageName, content });
    const file = path.join(files, `${content}.apk`);
    const sha256 = sha256Of(body);
    writeFileSync(file, body);
    adb.addApk(sha256, { packageName, ...facts });
    return { path: file, sha256 };
  };
  const find = async (device = AVD): Promise<Target> => {
    const found = await installer.find(device);
    if (!('target' in found)) throw new Error(`cihaz bulunamadı: ${found.code}`);
    return found.target;
  };
  const install = async (request: Partial<InstallRequest>, signal?: AbortSignal, device?: string) =>
    installer.install(
      await find(device),
      {
        path: '/yok',
        sha256: '0'.repeat(64),
        packageName: PACKAGE,
        allowedPackages: [PACKAGE],
        clearData: false,
        ...request,
      },
      signal,
    );
  const onPhone = (request: Partial<InstallRequest>) => install(request, undefined, PHONE);
  return { adb, installer, apk, find, install, onPhone, files };
}
const installed = (sha256: string, more = {}) => ({
  sha256,
  versionCode: 1,
  signer: 'test',
  ...more,
});
const DONE = { code: 'kuruldu', reason: null };

describe.concurrent('cihazı bulma', () => {
  it.each([
    ['AVD adı', AVD],
    ['AVD adı, boşluklu ve küçük harfle', 'uydurma pixel api 31'],
    ['seri adı', 'emulator-5554'],
    ['ağ üzerinden bağlı adı', '127.0.0.1:5555'],
  ])('emülatör, %s ile; kimliği hep AVD adı', async (_name, device) => {
    const { installer } = rig(phone(), emulator({ serials: ['127.0.0.1:5555', 'emulator-5554'] }));
    expect(await installer.find(device)).toEqual({
      target: {
        kind: 'emulator',
        serial: expect.stringMatching(/^(emulator-5554|127\.0\.0\.1:5555)$/),
        label: AVD,
      },
    });
  });

  it('yalnız ağ üzerinden bağlı emülatör AVD adıyla da bulunur', async () => {
    const { installer } = rig(emulator({ serials: ['127.0.0.1:5555'] }));
    expect(await installer.find(AVD)).toEqual({
      target: { kind: 'emulator', serial: '127.0.0.1:5555', label: AVD },
    });
  });

  it.each(['ro.kernel.qemu', 'ro.boot.qemu'])(
    'emülatörü tek özellik de tanıtır: %s',
    async (only) => {
      const other = only === 'ro.boot.qemu' ? 'ro.kernel.qemu' : 'ro.boot.qemu';
      const { installer } = rig(emulator({ props: { [other]: '' } }));
      expect(await installer.find(AVD)).toHaveProperty('target.label', AVD);
    },
  );

  it('USB ile bağlı telefon seri adıyla bulunur; etikette seri adının yalnız sonu var', async () => {
    const { installer } = rig(emulator(), phone());
    expect(await installer.find(PHONE)).toEqual({
      target: { kind: 'phone', serial: PHONE, label: PHONE_LABEL },
    });
    // Only by its number: a model is not one phone.
    for (const name of ['Uydurma Telefon 8', PHONE_LABEL, PHONE.toLowerCase()])
      expect(await installer.find(name)).toEqual({ code: 'cihaz_yok', reason: 'bagli_degil' });
  });

  it.each([
    ['boş model', '', PHONE, 'Android telefon · …RMA1'],
    ['modelde beklenmeyen karakter', "x'; reboot <b>", PHONE, 'x reboot b · …RMA1'],
    ['uzun model', 'a'.repeat(200), PHONE, `${'a'.repeat(60)} · …RMA1`],
    ['kısa seri adı bütünüyle yazılmaz', 'Uydurma', 'AB12', 'Uydurma'],
  ])('telefonun etiketi: %s', async (_name, model, serial, label) => {
    const { installer } = rig(
      phone({ serials: [serial], props: { 'ro.product.model': model, 'ro.serialno': serial } }),
    );
    expect(await installer.find(serial)).toHaveProperty('target.label', label);
  });

  it.each([
    ['özelliği 0 olan', { 'ro.kernel.qemu': '0', 'ro.boot.qemu': '0' }],
    ['AVD adı olan ama emülatör olmayan', { 'ro.boot.qemu.avd_name': AVD }],
  ])('emülatör sayılmayan telefon: %s', async (_name, props) => {
    const { installer } = rig(phone({ props: { ...phone().props, ...props } }));
    expect(await installer.find(PHONE)).toEqual({
      target: { kind: 'phone', serial: PHONE, label: PHONE_LABEL },
    });
  });

  it.each<[string, MockDevice, string, string]>([
    ['ağ adresiyle', phone({ serials: ['192.168.1.20:5555'] }), '192.168.1.20:5555', 'usb_degil'],
    [
      'kablosuz hata ayıklama adıyla',
      phone({ serials: [`adb-${PHONE}-aBcDeF._adb-tls-connect._tcp`] }),
      `adb-${PHONE}-aBcDeF._adb-tls-connect._tcp`,
      'usb_degil',
    ],
    // Its own number is only what it says itself.
    ...['192.168.1.20:5555', `adb-${PHONE}-aBcDeF._adb-tls-connect._tcp`].map(
      (serial): [string, MockDevice, string, string] => [
        `ağdaki adını seri numarası diye söyleyen (${serial})`,
        phone({ serials: [serial], props: { ...phone().props, 'ro.serialno': serial } }),
        serial,
        'usb_degil',
      ],
    ),
    // The name says emulator, the device does not.
    ['adı emülatöre benzeyen', phone({ serials: ['emulator-5556'] }), 'emulator-5556', 'usb_degil'],
    ['seri adı okunamayan', phone({ props: { 'ro.serialno': '' } }), PHONE, 'ozellik_okunamadi'],
  ])('reddedilen telefon: %s', async (_name, device, named, reason) => {
    const { installer } = rig(device);
    expect(await installer.find(named)).toEqual({ code: 'cihaz_desteklenmiyor', reason });
  });

  it('iki adla listelenen telefon yalnız USB adıyla kabul edilir', async () => {
    const { installer } = rig(phone({ serials: ['192.168.1.20:5555', PHONE] }));
    expect(await installer.find(PHONE)).toHaveProperty('target.serial', PHONE);
    expect(await installer.find('192.168.1.20:5555')).toMatchObject({
      code: 'cihaz_desteklenmiyor',
    });
  });

  it.each([
    'ro.kernel.qemu',
    'ro.boot.qemu',
    'ro.boot.qemu.avd_name',
    'ro.serialno',
    'ro.product.model',
  ])('okunamayan özellik "hayır" sayılmaz, cihaz telefon olmaz: %s', async (name) => {
    const { installer, adb } = rig(phone());
    // `ro.boot.qemu` alone also matches the AVD's name.
    adb.fail({ match: `getprop ${name}`, stderr: 'error: closed' });
    expect(await installer.find(PHONE)).toEqual({
      code: 'cihaz_desteklenmiyor',
      reason: 'ozellik_okunamadi',
    });
  });

  it('bilgisayara izin vermemiş telefon: kullanıcıya söylenir, telefona hiçbir şey sorulmaz', async () => {
    const { installer, adb } = rig(phone({ state: 'unauthorized' }));
    expect(await installer.find(PHONE)).toEqual({
      code: 'telefonda_islem_gerekli',
      reason: 'unauthorized',
      phoneReason: 'izin_verilmedi',
    });
    expect(adb.calls()).toEqual([['devices']]);
  });

  it.each([
    ['emülatör', 'emulator-5554', 'unauthorized'],
    ['ağdaki telefon', '192.168.1.20:5555', 'unauthorized'],
    ['kablosuz hata ayıklama adı', `adb-${PHONE}-aBcDeF._adb-tls-connect._tcp`, 'unauthorized'],
    ['çevrimdışı telefon', PHONE, 'offline'],
  ])('izin nedeni yalnız USB telefonunda: %s', async (_name, serial, state) => {
    const { installer } = rig(phone({ serials: [serial], state }));
    expect(await installer.find(serial)).toEqual({ code: 'cihaz_yok', reason: 'bagli_degil' });
  });

  it('AVD adı okunamayan ya da beklenmeyen biçimde olan emülatör reddedilir', async () => {
    for (const avd of ['', `x; pm uninstall ${PACKAGE}`, 'a'.repeat(200)]) {
      const { installer } = rig(emulator({ avd }));
      expect(await installer.find('emulator-5554')).toEqual({
        code: 'cihaz_desteklenmiyor',
        reason: 'avd_adi_yok',
      });
    }
  });

  it('listede beklenmeyen biçimde duran seri adı `adb` komutuna verilmez', async () => {
    for (const serial of ['-e', '$(reboot)', 'a'.repeat(200)]) {
      const { installer, adb } = rig(emulator({ serials: [serial] }));
      for (const device of [serial, AVD])
        expect(await installer.find(device)).toEqual({ code: 'cihaz_yok', reason: 'bagli_degil' });
      expect(adb.calls()).toEqual([['devices'], ['devices']]);
    }
  });

  it('bağlı değil, yanıt vermiyor ya da adb yok: cihaz_yok', async () => {
    const { installer, adb } = rig(phone(), emulator({ state: 'offline' }));
    expect(await installer.find(AVD)).toEqual({ code: 'cihaz_yok', reason: 'bagli_degil' });
    expect(await installer.find('emulator-5554')).toMatchObject({ code: 'cihaz_yok' });
    adb.fail({ match: 'devices' });
    expect(await installer.find(AVD)).toEqual({ code: 'cihaz_yok', reason: 'adb_yanit_vermedi' });
    expect(await new AndroidInstaller(null).find(AVD)).toEqual({
      code: 'cihaz_yok',
      reason: 'adb_yok',
    });
    expect(await new AndroidInstaller('/yok/adb').find(AVD)).toEqual({
      code: 'cihaz_yok',
      reason: 'adb_yanit_vermedi',
    });
  });

  it('istekteki cihaz adı adb’ye hiç gitmez', async () => {
    const { installer, adb } = rig(emulator());
    for (const name of ['emulator-5554; reboot', '$(reboot)', "a' b", 'emulator-5554 shell reboot'])
      expect(await installer.find(name)).toMatchObject({ code: 'cihaz_yok' });
    expect(adb.calls().flat().join(' ')).not.toContain('reboot');
    expect(adb.shellAttempts()).toEqual([]);
  });
});

describe.concurrent('kurma', () => {
  it('ilk kurulum: kurulur ve cihazdaki dosya karşılaştırılır; uyarı yok', async () => {
    const { install, apk, adb } = rig(emulator());
    const file = apk('ilk');
    expect(await install(file)).toEqual({ ...DONE, warnings: [] });
    expect(adb.callsWith('install')).toEqual([['-s', 'emulator-5554', 'install', '-r', file.path]]);
    expect(adb.device('emulator-5554').packages).toEqual({ [PACKAGE]: installed(file.sha256) });
    expect(adb.calls().at(-1)).toEqual([
      '-s',
      'emulator-5554',
      'shell',
      'sha256sum',
      expect.stringMatching(/^'\/data\/app\/[^']+\/base\.apk'$/),
    ]);
    expect(adb.shellAttempts()).toEqual([]);
  });

  it('aynı dosya kuruluysa kurulum atlanır, veri korunur', async () => {
    const { install, apk, adb } = rig(emulator());
    const file = apk('ayni');
    await install(file);
    expect(await install(file)).toEqual({ ...DONE, warnings: ['veri_korundu'] });
    expect(adb.callsWith('install')).toHaveLength(1);
    expect(adb.callsWith('clear')).toEqual([]);
  });

  it('başka sürümün üstüne kurulur; eski veri yine durur', async () => {
    const { install, apk, adb } = rig(emulator());
    await install(apk('eski'));
    const file = apk('yeni', { versionCode: 2 });
    expect(await install(file)).toEqual({ ...DONE, warnings: ['veri_korundu'] });
    expect(adb.callsWith('uninstall')).toEqual([]);
    expect(adb.device('emulator-5554').packages![PACKAGE]!.sha256).toBe(file.sha256);
  });

  it.each([
    ['imza', { signer: 'baska' }],
    ['sürüm düşürme', { versionCode: 9 }],
  ])('%s hatası: kaldırılıp yeniden kurulur, veri silinir', async (_name, before) => {
    const { install, apk, adb } = rig(
      emulator({ packages: { [PACKAGE]: installed('a'.repeat(64), before) } }),
    );
    const file = apk('yeni');
    expect(await install(file)).toEqual({ ...DONE, warnings: ['veri_silindi'] });
    expect(adb.callsWith('uninstall')).toEqual([['-s', 'emulator-5554', 'uninstall', PACKAGE]]);
    expect(adb.device('emulator-5554').packages![PACKAGE]!.sha256).toBe(file.sha256);
  });

  it('başka bir hata kaldırmaya yol açmaz', async () => {
    const { install, apk, adb } = rig(
      emulator({ packages: { [PACKAGE]: installed('a'.repeat(64)) } }),
    );
    adb.fail({
      match: 'install -r',
      stderr:
        'adb: failed to install /gizli/yol/app.apk: Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE: /gizli/yol]',
    });
    expect(await install(apk('yeni'))).toEqual({
      code: 'kurulum_basarisiz',
      reason: 'INSTALL_FAILED_INSUFFICIENT_STORAGE',
      warnings: [],
    });
    expect(adb.callsWith('uninstall')).toEqual([]);
  });

  it('kaldırıldıktan sonra yeniden kurulamazsa verinin silindiği yine söylenir', async () => {
    const { install, apk, adb } = rig(
      emulator({ packages: { [PACKAGE]: installed('a'.repeat(64), { signer: 'baska' }) } }),
    );
    adb.fail(
      { match: 'install -r', times: 1, stderr: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: x]' },
      { match: 'install -r', times: 1, stderr: 'Failure [INSTALL_FAILED_INTERNAL_ERROR]' },
    );
    expect(await install(apk('yeni'))).toEqual({
      code: 'kurulum_basarisiz',
      reason: 'INSTALL_FAILED_INTERNAL_ERROR',
      warnings: ['veri_silindi'],
    });
  });

  it('cihazdaki dosya farklıysa doğrulama tutmaz', async () => {
    const { install, apk, adb } = rig(emulator());
    adb.fail({ match: 'install -r', corrupt: true });
    expect(await install(apk('bozuk'))).toMatchObject({ code: 'dogrulama_tutmadi' });
  });

  it.each([
    ['yol yok', ''],
    ['birden çok dosya', 'package:/data/app/a/base.apk\npackage:/data/app/a/split_tr.apk'],
    ['kabuk karakterli yol', "package:/data/app/a'; reboot; '/base.apk"],
    ['uygulama dizininin dışı', 'package:/data/app/../../sdcard/base.apk'],
  ])('beklenmeyen `pm path` yanıtı: %s', async (_name, stdout) => {
    const { install, apk, adb } = rig(emulator());
    adb.fail({ match: 'pm path', stdout, code: 0 });
    expect(await install(apk('yol'))).toMatchObject({ code: 'dogrulama_tutmadi' });
    expect(adb.callsWith('sha256sum')).toEqual([]);
    expect(adb.shellAttempts()).toEqual([]);
  });

  it('clearData: veri yalnız istenirse temizlenir', async () => {
    const { install, apk, adb } = rig(emulator());
    const file = apk('temiz');
    await install(file);
    expect(await install({ ...file, clearData: true })).toEqual({ ...DONE, warnings: [] });
    expect(adb.callsWith('install')).toHaveLength(1);
    expect(adb.callsWith('clear')).toEqual([
      ['-s', 'emulator-5554', 'shell', 'pm', 'clear', PACKAGE],
    ]);
    adb.fail({ match: 'pm clear', stdout: 'Failed', code: 0 });
    expect(await install({ ...file, clearData: true })).toMatchObject({
      code: 'kurulum_basarisiz',
      reason: 'veri_temizlenemedi',
    });
  });
});

describe.concurrent('telefona kurma', () => {
  const untouched = (adb: ReturnType<typeof rig>['adb']): void => {
    for (const command of ['uninstall', 'clear', '-d']) expect(adb.callsWith(command)).toEqual([]);
    expect(adb.shellAttempts()).toEqual([]);
  };

  it('ilk kurulum, üstüne kurulum ve aynı dosya: emülatördeki gibi, veri korunur', async () => {
    const { onPhone, apk, adb } = rig(emulator(), phone());
    const first = apk('ilk');
    expect(await onPhone(first)).toEqual({ ...DONE, warnings: [] });
    const next = apk('yeni', { versionCode: 2 });
    expect(await onPhone(next)).toEqual({ ...DONE, warnings: ['veri_korundu'] });
    expect(await onPhone(next)).toEqual({ ...DONE, warnings: ['veri_korundu'] });
    expect(adb.callsWith('install')).toEqual([
      ['-s', PHONE, 'install', '-r', first.path],
      ['-s', PHONE, 'install', '-r', next.path],
    ]);
    expect(adb.device(PHONE).packages![PACKAGE]!.sha256).toBe(next.sha256);
    expect(adb.device('emulator-5554').packages ?? {}).toEqual({});
    untouched(adb);
  });

  it.each([
    ['imza', { signer: 'baska' }, 'imza_farkli', 'INSTALL_FAILED_UPDATE_INCOMPATIBLE'],
    ['yeni sürüm', { versionCode: 9 }, 'surum_yeni', 'INSTALL_FAILED_VERSION_DOWNGRADE'],
  ])(
    '%s kaldırma isterse durur; telefondaki uygulama yerinde kalır',
    async (_n, has, phoneReason, reason) => {
      const before = installed('a'.repeat(64), has);
      const { onPhone, apk, adb } = rig(phone({ packages: { [PACKAGE]: before } }));
      for (const clearData of [false, true])
        expect(await onPhone({ ...apk('yeni'), clearData })).toEqual({
          code: 'telefonda_islem_gerekli',
          reason,
          phoneReason,
          warnings: [],
        });
      expect(adb.device(PHONE).packages).toEqual({ [PACKAGE]: before });
      untouched(adb);
    },
  );

  it('clearData telefonda uygulanmaz ve bu söylenir; silinecek veri yoksa söylenmez', async () => {
    const { onPhone, apk, adb } = rig(phone());
    const file = { ...apk('temiz'), clearData: true };
    expect(await onPhone(file)).toEqual({ ...DONE, warnings: [] });
    expect(await onPhone(file)).toEqual({
      ...DONE,
      warnings: ['veri_korundu', 'veri_temizlenmedi'],
    });
    untouched(adb);
  });

  it.each([
    // As a Xiaomi phone whose "Install via USB" is off answered (31.12.2026).
    ['INSTALL_FAILED_USER_RESTRICTED: Install canceled by user', 'kurulum_engellendi'],
    ['INSTALL_FAILED_VERIFICATION_FAILURE', 'kurulum_engellendi'],
    ['INSTALL_FAILED_VERIFICATION_TIMEOUT', 'kurulum_engellendi'],
    ['INSTALL_FAILED_ABORTED: User rejected permissions', 'kurulum_engellendi'],
    ['INSTALL_FAILED_INSUFFICIENT_STORAGE', 'yer_yok'],
    ['INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #24', 'android_eski'],
  ])('telefonun reddi kullanıcıya söylenecek nedene çevrilir: %s', async (answer, phoneReason) => {
    const { onPhone, apk, adb } = rig(phone());
    adb.fail({
      match: 'install -r',
      stderr: `adb: failed to install /gizli/yol/app.apk: Failure [${answer}]`,
    });
    const result = await onPhone(apk('ret'));
    expect(result).toEqual({
      code: 'telefonda_islem_gerekli',
      reason: answer.split(':')[0],
      phoneReason,
      warnings: [],
    });
    untouched(adb);
  });

  it('yer hatası kodsuz gelirse de tanınır; telefonun çıktısı sonuca girmez', async () => {
    const { onPhone, install, apk, adb } = rig(emulator(), phone());
    adb.fail({
      match: 'install -r',
      stderr:
        "Exception occurred while executing 'install':\nandroid.os.ParcelableException: java.io.IOException: Requested internal only, but not enough space",
    });
    const reason = 'INSTALL_FAILED_INSUFFICIENT_STORAGE';
    expect(await onPhone(apk('yer'))).toEqual({
      ...{ code: 'telefonda_islem_gerekli', reason, phoneReason: 'yer_yok', warnings: [] },
    });
    expect(await install(apk('yer'))).toEqual({ code: 'kurulum_basarisiz', reason, warnings: [] });
    untouched(adb);
  });

  it('tanınmayan hata kullanıcıdan bir şey istemez', async () => {
    const { onPhone, apk, adb } = rig(phone());
    adb.fail({ match: 'install -r', stderr: 'Failure [INSTALL_FAILED_INTERNAL_ERROR]' });
    expect(await onPhone(apk('hata'))).toEqual({
      code: 'kurulum_basarisiz',
      reason: 'INSTALL_FAILED_INTERNAL_ERROR',
      warnings: [],
    });
  });

  it('süresinde bitmeyen kurulum: telefonda soru olabilir; emülatörde olmaz', async () => {
    const { install, onPhone, apk, adb } = rigWith({ installMs: 300 }, emulator(), phone());
    adb.fail({ match: 'install -r', hang: true });
    expect(await onPhone(apk('uzun'))).toEqual({
      code: 'telefonda_islem_gerekli',
      reason: 'sure_doldu',
      phoneReason: 'sure_doldu',
      warnings: [],
    });
    expect(await install(apk('uzun'))).toEqual({
      code: 'kurulum_basarisiz',
      reason: 'sure_doldu',
      warnings: [],
    });
  });

  it('kurulumdan önce telefonun hâlâ o telefon olduğuna yeniden bakılır', async () => {
    const { installer, find, apk, adb } = rig(phone());
    const target = await find(PHONE);
    const request = {
      ...apk('yeni'),
      packageName: PACKAGE,
      allowedPackages: [PACKAGE],
      clearData: false,
    };
    // Another phone, another model, and an emulator, all answering under the same name.
    for (const other of [
      phone({ props: { 'ro.serialno': 'R58BASKASI9' } }),
      phone({ props: { 'ro.product.model': 'Baska' } }),
      phone({ avd: AVD }),
    ]) {
      adb.setDevices(other);
      expect(await installer.install(target, request)).toEqual({
        code: 'kurulum_basarisiz',
        reason: 'cihaz_degisti',
        warnings: [],
      });
    }
    expect(adb.callsWith('install')).toEqual([]);
  });

  it('ilk denetimden sonra telefon değişirse kurulum komutu gitmez', async () => {
    const { installer, find, apk, adb } = rig(phone());
    const target = await find(PHONE);
    const number = (stdout: string) => ({ match: 'getprop ro.serialno', code: 0, stdout });
    adb.fail({ ...number(PHONE), times: 1 }, number('R58BASKASI9'));
    const request = { packageName: PACKAGE, allowedPackages: [PACKAGE], clearData: false };
    expect(await installer.install(target, { ...apk('yeni'), ...request })).toEqual({
      code: 'kurulum_basarisiz',
      reason: 'cihaz_degisti',
      warnings: [],
    });
    expect(adb.callsWith('pm', 'path')).toHaveLength(1);
    expect(adb.callsWith('install')).toEqual([]);
  });

  it('üretim uygulaması telefonda ne kurulur ne değişir', async () => {
    const production = installed('a'.repeat(64), { signer: 'magaza' });
    const { onPhone, apk, adb } = rig(phone({ packages: { [PRODUCTION]: production } }));
    const file = apk('uretim', { packageName: PRODUCTION });
    await expect(onPhone({ ...file, packageName: PRODUCTION })).rejects.toThrow('izin listesinde');
    expect(adb.callsWith('install')).toEqual([]);
    await onPhone(apk('test'));
    expect(adb.device(PHONE).packages![PRODUCTION]).toEqual(production);
  });
});

describe.concurrent('koruma', () => {
  it('izin listesinde olmayan paket ne kurulur, ne kaldırılır, ne temizlenir', async () => {
    const { install, apk, adb } = rig(
      emulator({ packages: { [PRODUCTION]: installed('a'.repeat(64), { signer: 'baska' }) } }),
    );
    const file = apk('uretim', { packageName: PRODUCTION });
    await expect(install({ ...file, packageName: PRODUCTION, clearData: true })).rejects.toThrow(
      'izin listesinde',
    );
    for (const command of ['install', 'uninstall', 'clear'])
      expect(adb.callsWith(command)).toEqual([]);
  });

  it('izin listesinde olmayan ad cihaz kabuğuna hiç gitmez, okuma komutunda da', async () => {
    const { install, apk, adb } = rig(emulator());
    for (const packageName of ['com.x;reboot', '$(reboot)', PRODUCTION]) {
      const file = apk('kotu-ad', { packageName });
      await expect(install({ ...file, packageName })).rejects.toThrow('izin listesinde');
      expect(adb.calls().filter((call) => call.join(' ').includes(packageName))).toEqual([]);
    }
  });

  it('kaldırma ve temizlemeden önce cihazın hâlâ o emülatör olduğuna yeniden bakılır', async () => {
    const { installer, find, apk, adb } = rig(emulator());
    const target = await find();
    const file = apk('yeni');
    const request = {
      ...file,
      packageName: PACKAGE,
      allowedPackages: [PACKAGE],
      clearData: false,
    };
    const other = installed('a'.repeat(64), { signer: 'baska' });
    // A phone answers under the emulator's name; then another emulator does.
    for (const avd of [null, 'Baska_AVD']) {
      adb.setDevices(emulator({ avd, packages: { [PACKAGE]: other } }));
      expect(await installer.install(target, request)).toEqual({
        code: 'kurulum_basarisiz',
        reason: 'cihaz_degisti',
        warnings: [],
      });
      expect(await installer.install(target, { ...request, clearData: true })).toMatchObject({
        reason: 'cihaz_degisti',
      });
    }
    for (const command of ['install', 'uninstall', 'clear'])
      expect(adb.callsWith(command)).toEqual([]);
  });

  it.each([
    // `times`: how often the emulator is still itself; the one after that is before the command.
    ['kaldırma', 'uninstall', { signer: 'baska' }, false, 2],
    ['temizleme', 'clear', {}, true, 1],
  ])(
    'ilk denetimden sonra emülatör değişirse %s komutu gitmez',
    async (_name, command, has, clearData, times) => {
      const { installer, find, apk, adb } = rig(emulator());
      const target = await find();
      const file = apk('yeni');
      const there = installed(command === 'clear' ? file.sha256 : 'a'.repeat(64), has);
      adb.setDevices(emulator({ packages: { [PACKAGE]: there } }));
      const avd = (stdout: string) => ({
        ...{ match: 'getprop ro.boot.qemu.avd_name', code: 0, stdout },
      });
      adb.fail({ ...avd(AVD), times }, avd('Baska_AVD'));
      const request = { packageName: PACKAGE, allowedPackages: [PACKAGE], clearData };
      expect(await installer.install(target, { ...file, ...request })).toMatchObject({
        code: 'kurulum_basarisiz',
        reason: 'cihaz_degisti',
      });
      expect(adb.callsWith('install')).toHaveLength(command === 'uninstall' ? 1 : 0);
      expect(adb.callsWith(command)).toEqual([]);
      expect(adb.device('emulator-5554').packages).toEqual({ [PACKAGE]: there });
    },
  );

  it('adb çıktısı ve dosya yolu sonuca girmez', async () => {
    const { install, apk, adb, files } = rig(emulator());
    const file = apk('taninmayan');
    adb.addApk(file.sha256, { packageName: PACKAGE });
    adb.fail({
      match: 'install -r',
      stderr: `adb: failed to install ${file.path}: ${MOCK_LOGCAT}`,
    });
    const result = JSON.stringify(await install(file));
    expect(result).toContain('bilinmeyen_hata');
    for (const secret of [files, MOCK_LOGCAT]) expect(result).not.toContain(secret);
  });
});

describe('iptal', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('süren adb süreci durur; söz, süreç bittikten sonra reddedilir', async () => {
    const { install, apk, adb } = rig(emulator());
    adb.fail({ match: 'install -r', hang: true });
    const stop = new AbortController();
    const work = install(apk('iptal'), stop.signal);
    const settled = work.then(
      () => 'bitti',
      () => 'iptal',
    );
    await waitFor(() => adb.callsWith('install').length === 1);
    const pid = adb.pids().at(-1)!;
    expect(alive(pid)).toBe(true);
    stop.abort();
    expect(await settled).toBe('iptal');
    expect(alive(pid)).toBe(false);
  });

  it('önceden iptal edilmişse adb hiç başlatılmaz', async () => {
    const { installer, adb } = rig(emulator());
    await expect(installer.find(AVD, AbortSignal.abort())).rejects.toThrow();
    expect(adb.calls()).toEqual([]);
  });
});
