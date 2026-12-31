import { describe, expect, it } from 'vitest';
import { DEVICE_BRIDGE_MODEL_NOTE, DEVICE_BRIDGE_TEXT, deviceBridgeText } from '../src/index.ts';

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
