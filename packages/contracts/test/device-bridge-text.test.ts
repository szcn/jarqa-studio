import { describe, expect, it } from 'vitest';
import {
  DEVICE_BRIDGE_IPHONE_NOTE,
  DEVICE_BRIDGE_MODEL_NOTE,
  DEVICE_BRIDGE_PARALLEL_NOTE,
  DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE,
  DEVICE_BRIDGE_REAL_IPHONE_NOTE,
  DEVICE_BRIDGE_TEXT,
  deviceBridgeNoReturnText,
  deviceBridgeSilentText,
  deviceBridgeText,
  deviceQueueText,
  RunQueueState,
  runQueueText,
} from '../src/index.ts';

/**
 * K-394: "no device" names the computer the device was looked for on. "Bu bilgisayarda" was read
 * by the model as the machine Studio runs on.
 */
describe('device bridge sentences name the person’s computer (K-394)', () => {
  const ANDROID =
    " Android telefon ya da emülatör yok. USB hata ayıklaması açık bir telefon tak ya da Android Studio'yu kurup bir sanal cihaz oluştur.";
  const IOS =
    " iPhone simülatörü yok. App Store'dan Xcode'u kur ve bir kez aç. Büyük indirme: toplam yaklaşık 12 GB.";

  it('one connected computer: its name', () => {
    expect(deviceBridgeText('no_android', { computer: 'Ayse MacBook' })).toBe(
      'Ayse MacBook üzerinde' + ANDROID,
    );
    expect(deviceBridgeText('no_ios', { computer: 'Ayse MacBook', computers: 1 })).toBe(
      'Ayse MacBook üzerinde' + IOS,
    );
  });

  it('several connected computers, a device on none: all of them, no name', () => {
    expect(deviceBridgeText('no_android', { computer: 'Ayse MacBook', computers: 2 })).toBe(
      'Bağlı bilgisayarlarında' + ANDROID,
    );
    expect(deviceBridgeText('no_ios', { computer: 'Ayse MacBook', computers: 3 })).toBe(
      'Bağlı bilgisayarlarında' + IOS,
    );
  });

  it('name not known: "Bilgisayarında"', () => {
    expect(deviceBridgeText('no_android')).toBe('Bilgisayarında' + ANDROID);
    expect(deviceBridgeText('no_ios', { computer: '  ' })).toBe('Bilgisayarında' + IOS);
    expect(deviceBridgeText('no_emulator')).toMatch(/^Bilgisayarında Android emülatörü yok\./);
  });

  it('no sentence says "Bu bilgisayarda", none leaves a placeholder, a name with "$" stays as it is', () => {
    for (const code of Object.keys(DEVICE_BRIDGE_TEXT) as (keyof typeof DEVICE_BRIDGE_TEXT)[]) {
      const text = deviceBridgeText(code, { computer: 'PC-$&-1', device: 'Pixel $1' });
      expect(text).not.toContain('Bu bilgisayarda');
      expect(text).not.toMatch(/[{}]/);
    }
    expect(deviceBridgeText('no_android', { computer: 'PC-$&-1' })).toMatch(/^PC-\$&-1 üzerinde /);
    expect(deviceBridgeText('connection_lost', { computer: 'Ayse MacBook' })).toMatch(
      /^Ayse MacBook ile bağlantı koptu\./,
    );
  });

  it('the note for the model says whose computer it is', () => {
    expect(DEVICE_BRIDGE_MODEL_NOTE).toContain('kişinin kendi bilgisayarıdır');
    expect(DEVICE_BRIDGE_MODEL_NOTE).toContain("Studio'nun çalıştığı makine değildir");
  });
});

/** K-431: a real iPhone cannot be driven yet; the test runs on the simulator and says so. */
describe('a real iPhone was asked for (K-431)', () => {
  it('the sentence for the person', () => {
    expect(DEVICE_BRIDGE_REAL_IPHONE_NOTE).toBe(
      "Gerçek iPhone'da test henüz yapılamıyor; bunun yerine iPhone simülatörü kullanıldı.",
    );
    expect(DEVICE_BRIDGE_REAL_IPHONE_NOTE).not.toBe(DEVICE_BRIDGE_IPHONE_NOTE);
  });

  it('the note for the model: the sentence first, on the simulator, not on Android', () => {
    expect(DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE).toContain(
      'İLK cümlesi aynen şu olsun: "' + DEVICE_BRIDGE_REAL_IPHONE_NOTE + '"',
    );
    expect(DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE).toContain('Testi simülatörde sürdür');
    expect(DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE).toContain('Android cihaza geçme');
    expect(DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE).not.toMatch(/[{}\n]/);
  });

  it('the iPhone sentences do not offer an Android phone as the way out of "no phone"', () => {
    expect(DEVICE_BRIDGE_TEXT.no_ios).not.toContain('Android');
    expect(DEVICE_BRIDGE_TEXT.no_phone).toContain('Android telefon');
  });
});

/** K-466: a test that waits says what it waits for; every screen and Claude show the same words. */
describe('the sentence of a test in line (K-466)', () => {
  const base = { platform: 'android', ahead: 0 } as const;

  it('what it waits for and the place; no name, because a channel and a shared page show it too', () => {
    expect(deviceQueueText(base)).toBe(
      "Test sırada: bilgisayarında Android'de başka bir testin sürüyor. O bitince kendiliğinden başlar.",
    );
    expect(deviceQueueText({ ...base, platform: 'ios', ahead: 2 })).toBe(
      "Test sırada: bilgisayarında iPhone'da başka bir testin sürüyor. Önünde 2 test daha var; sırası gelince kendiliğinden başlar.",
    );
  });

  it('a test that has begun and goes on with the other platform says so', () => {
    expect(deviceQueueText({ ...base, platform: 'ios', moving: true })).toBe(
      "Testin iPhone bölümü sırada: bilgisayarında iPhone'da başka bir testin sürüyor. O bitince kendiliğinden sürer.",
    );
    expect(deviceQueueText({ ...base, ahead: 1, moving: true })).toBe(
      "Testin Android bölümü sırada: bilgisayarında Android'de başka bir testin sürüyor. Önünde 1 test daha var; sırası gelince kendiliğinden sürer.",
    );
  });

  it('the test before it was stopped while its device was being made ready', () => {
    const stopped = { ...base, stopped: true };
    expect(deviceQueueText(stopped)).toBe(
      'Test sırada: bilgisayarındaki Android cihazı hâlâ durdurulan test için hazırlanıyor. Hazır olunca kendiliğinden başlar.',
    );
    expect(deviceQueueText({ ...stopped, platform: 'ios', ahead: 1, moving: true })).toBe(
      'Testin iPhone bölümü sırada: bilgisayarındaki iPhone hâlâ durdurulan test için hazırlanıyor. Önünde 1 test daha var; sırası gelince kendiliğinden sürer.',
    );
    expect(deviceQueueText({ ...stopped, platform: null })).toBe(
      'Test sırada: bilgisayarındaki cihaz hâlâ durdurulan test için hazırlanıyor. Hazır olunca kendiliğinden başlar.',
    );
  });

  it('leaves out the platform when it is not known, and never a placeholder', () => {
    expect(deviceQueueText({ platform: null, ahead: 0 })).toBe(
      'Test sırada: bilgisayarında başka bir testin sürüyor. O bitince kendiliğinden başlar.',
    );
  });

  it('an old bridge: how both platforms can run at once is said at the end', () => {
    const text = deviceQueueText({ ...base, afterUpdate: true });
    expect(text.endsWith(' ' + DEVICE_BRIDGE_PARALLEL_NOTE)).toBe(true);
    expect(deviceQueueText(base)).not.toContain(DEVICE_BRIDGE_PARALLEL_NOTE);
  });

  it('K-469: the computer is connected and has not said what it has: no other test is named', () => {
    expect(deviceQueueText({ ...base, silent: true })).toBe(
      'Test sırada: bilgisayarın bağlı ama cihazlarını henüz bildirmedi. Bildirince kendiliğinden başlar.',
    );
    expect(deviceQueueText({ ...base, ahead: 2, moving: true, silent: true })).toBe(
      'Testin Android bölümü sırada: bilgisayarın bağlı ama cihazlarını henüz bildirmedi. Önünde 2 test daha var. Bildirince kendiliğinden sürer.',
    );
  });

  it('K-469: the computer or its device is away: how long it waits, and what happens then', () => {
    expect(deviceQueueText({ ...base, away: { seconds: 90 } })).toBe(
      'Test sırada: bilgisayarın şu an bağlı değil ya da Android cihazı görünmüyor. En çok 90 saniye beklenir: dönerse test kendiliğinden başlar, dönmezse bekleme biter ve nedeni söylenir.',
    );
    expect(
      deviceQueueText({ platform: 'ios', ahead: 0, moving: true, away: { seconds: 90 } }),
    ).toBe(
      'Testin iPhone bölümü sırada: bilgisayarın şu an bağlı değil ya da iPhone görünmüyor. En çok 90 saniye beklenir: dönerse test kendiliğinden sürer, dönmezse bekleme biter ve nedeni söylenir.',
    );
    expect(deviceQueueText({ platform: null, ahead: 0, away: { seconds: 90 } })).toContain(
      'bağlı değil ya da cihazı görünmüyor',
    );
  });

  it('K-469: the refusal after a computer never said what it has, and a move with no way back', () => {
    expect(deviceBridgeSilentText('Ayse MacBook')).toBe(
      'Ayse MacBook Studio\'ya bağlı ama cihazlarını bildirmedi. "MCP anahtarım" ekranındaki komutu yeniden yapıştır, sonra testi yeniden iste.',
    );
    expect(deviceBridgeSilentText('  ')).toMatch(/^Bilgisayarın Studio'ya bağlı ama /);
    expect(deviceBridgeNoReturnText('Yer kalmamış.', 'Cihaz açılamadı.')).toBe(
      'Yer kalmamış. Önceki cihaza da dönülemedi: Cihaz açılamadı.',
    );
  });

  it('a run slot and the memory (K-415, K-419) keep their words', () => {
    expect(runQueueText({ ahead: 0, running: 3, limit: 3, reason: 'slots' })).toBe(
      'Test sırada: aynı anda en çok 3 koşu yürür ve hepsi dolu. Sıradaki ilk test bu. Süren koşulardan biri bitince kendiliğinden başlar.',
    );
    expect(runQueueText({ ahead: 1, running: 2, limit: 6, reason: 'memory' })).toBe(
      'Test sırada: sunucunun belleği şu an yeni bir koşuya yetmiyor (2 koşu sürüyor). Önünde 1 test var. Süren koşulardan biri bitince kendiliğinden başlar.',
    );
  });

  it('a state written before K-466 is still read', () => {
    const old = {
      ahead: 1,
      running: 3,
      limit: 3,
      since: '2026-12-31T11:19:00.000Z',
      reason: 'slots',
    };
    expect(RunQueueState.parse(old)).toEqual(old);
  });
});
