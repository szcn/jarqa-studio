/**
 * K-433: cihazın rapordaki yazılışı bu pakette de aynı kuraldır. Paket Studio'nun sözleşme paketini
 * içe aktarmadığı için kural burada yinelenir; bu test ikisini aynı girdilerle karşılaştırır.
 */
import { describe, expect, it } from 'vitest';
import { reportDeviceText as contractText } from '../../../packages/contracts/src/report-view.ts';
import { reportDeviceText, runDevicesText } from '../src/device-text.js';

const KINDS = ['phone', 'emulator', 'simulator'] as const;
const NAMES = [
  'iPhone 17',
  'Pixel 8',
  'Galaxy S24',
  'iPhone 17 Simülatör',
  'iPhone 17 SİMÜLATÖR',
  'IPHONE 17 SIMULATOR',
  'Pixel 8 emülatörü',
  'Android Emulator',
  'emulator-5554',
];

describe('K-433: koşunun cihaz metni', () => {
  it('sözleşmedeki reportDeviceText ile her girdide aynı metni verir', () => {
    for (const kind of KINDS)
      for (const name of NAMES)
        for (const osVersion of ['26.1', null])
          for (const label of ['iOS', 'Android'])
            expect(reportDeviceText({ name, osVersion, kind }, label), `${kind} ${name}`).toBe(
              contractText({ name, osVersion, kind }, label),
            );
  });

  it('simülatör ve emülatör söylenir, gerçek cihaz olduğu gibi kalır', () => {
    expect(
      reportDeviceText({ name: 'iPhone 17', osVersion: '26.1', kind: 'simulator' }, 'iOS'),
    ).toBe('iPhone 17 (simülatör), iOS 26.1');
    expect(
      reportDeviceText({ name: 'Pixel 8', osVersion: '15', kind: 'emulator' }, 'Android'),
    ).toBe('Pixel 8 (emülatör), Android 15');
    expect(
      reportDeviceText({ name: 'Galaxy S24', osVersion: '15', kind: 'phone' }, 'Android'),
    ).toBe('Galaxy S24, Android 15');
    expect(reportDeviceText({ name: 'iPhone 17', osVersion: null, kind: 'simulator' }, 'iOS')).toBe(
      'iPhone 17 (simülatör)',
    );
  });

  it('koşunun kayıtlı cihazları: platform başına sonuncusu; kayıt yoksa null', () => {
    expect(
      runDevicesText([
        { platform: 'android', name: 'Pixel 6', osVersion: '13', kind: 'phone' },
        { platform: 'android', name: 'Pixel 8', osVersion: '15', kind: 'emulator' },
        { platform: 'ios', name: 'iPhone 17', osVersion: '26.1', kind: 'simulator' },
      ]),
    ).toBe('iPhone 17 (simülatör), iOS 26.1 · Pixel 8 (emülatör), Android 15');
    expect(runDevicesText([{ platform: 'ios', name: 'iPhone 17', kind: 'simulator' }])).toBe(
      'iPhone 17 (simülatör)',
    );
    for (const none of [undefined, null, [], 'x', [{ platform: 'web', name: 'x' }], [null]])
      expect(runDevicesText(none)).toBeNull();
  });
});
