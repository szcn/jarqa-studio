import { describe, expect, it } from 'vitest';
import {
  DEVICE_BRIDGE_IPHONE_NOTE,
  DEVICE_BRIDGE_MODEL_NOTE,
  DEVICE_BRIDGE_REAL_IPHONE_MODEL_NOTE,
  DEVICE_BRIDGE_REAL_IPHONE_NOTE,
  DEVICE_BRIDGE_TEXT,
  deviceBridgeText,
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
