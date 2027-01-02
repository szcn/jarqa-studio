/**
 * K-456: which of the tests a fix was asked for passed in the retest. Names only: the message asks
 * for the same ones, so nothing but the same name counts. A name that is only alike may be the
 * opposite test.
 */
import { describe, expect, it } from 'vitest';
import type { TestPlatform } from '@studio/contracts';
import { mostOfEach, nameOf, notRetested, platformOf } from '../src/fixes/coverage.ts';

const PRICE = 'Fiyat boş bırakılınca uyarı çıkar';
const TITLE = 'Başlık boş bırakılınca uyarı çıkar';

describe('K-456: the same test again', () => {
  it.each([
    PRICE,
    'fiyat  boş bırakılınca uyarı çıkar.',
    `"${PRICE}"`,
    `1. ${PRICE}`,
    `2) ${PRICE}`,
    `TC-3: ${PRICE}`,
    `Test 4 - ${PRICE}`,
    `${PRICE} (yeniden test)`,
    `${PRICE} (Tekrar test edildi)`,
    `${PRICE} - yeniden test`,
    `3. ${PRICE} [yeniden koşuldu]`,
  ])('is found as "%s"', (passed) => {
    expect(notRetested([PRICE], [passed])).toEqual([]);
  });

  it.each([
    ['nothing passed', []],
    ['another test', ['İlan yayına alınır']],
    ['one word is another', ['Fiyat boş bırakılınca uyarı gösterilir']],
    ['more is said', [`${PRICE} ve ilan kaydedilmez`]],
    ['less is said', ['Fiyat boş bırakılınca uyarı']],
    ['the words in another order', ['Uyarı çıkar fiyat boş bırakılınca']],
    ['again, but not said of the test', [`${PRICE} - tekrar`]],
  ] as [string, string[]][])('stays open: %s', (_why, passed) => {
    expect(notRetested([PRICE], passed)).toEqual([PRICE]);
  });

  it.each([
    ['Geçerli parolayla giriş yapılır', 'Geçersiz parolayla giriş yapılır'],
    ['En çok 10 fotoğraf yüklenir ve sıralanır', 'En çok 20 fotoğraf yüklenir ve sıralanır'],
    ['3.5 tondan ağır araç listelenir', '4.5 tondan ağır araç listelenir'],
    ['10 - 15 yaş arası araçlar listelenir', '12 - 15 yaş arası araçlar listelenir'],
    ['15 yaş arası araçlar listelenir', '10 - 15 yaş arası araçlar listelenir'],
    ['Fiyat > 100 süzülür', 'Fiyat < 100 süzülür'],
    ['TC-3: Giriş yapılır', 'TC-4: Giriş yapılır'],
    ['Doğrulama kodu (tekrar gönder)', 'Doğrulama kodu'],
    ['Şifre (tekrar)', 'Şifre'],
    ['İlan verme - yeniden', 'İlan verme'],
    ['3. fotoğraf silinir', 'Fotoğraf silinir'],
    ['3. fotoğraf silinir', '1. fotoğraf silinir'],
  ])('"%s" is not "%s"', (asked, passed) => {
    expect(notRetested([asked], [passed])).toEqual([asked]);
    expect(notRetested([passed], [asked])).toEqual([passed]);
    expect(notRetested([asked], [asked])).toEqual([]);
  });

  it('a number in front of the asked name may be left out', () => {
    expect(notRetested([`TC-3: ${PRICE}`], [PRICE])).toEqual([]);
    expect(notRetested([`TC-3: ${PRICE}`, `TC-4: ${PRICE}`], [PRICE])).toEqual([`TC-4: ${PRICE}`]);
  });

  it('the mark of a second time is the retest’s: an asked name that has it is a name', () => {
    expect(notRetested([PRICE], [`${PRICE} (yeniden test)`])).toEqual([]);
    const marked = `${PRICE} (yeniden test)`;
    expect(notRetested([marked], [PRICE])).toEqual([marked]);
    expect(notRetested([marked], [marked])).toEqual([]);
  });

  it('a passed test answers for one name only, its own first', () => {
    expect(notRetested([PRICE, TITLE], [PRICE])).toEqual([TITLE]);
    expect(notRetested([PRICE, PRICE], [PRICE])).toEqual([PRICE]);
    expect(notRetested([PRICE, PRICE], [PRICE, PRICE])).toEqual([]);
    // The one under the exact name is not used up by the numbered one before it.
    expect(notRetested([`1. ${PRICE}`, PRICE], [PRICE, `1. ${PRICE}`])).toEqual([]);
    expect(notRetested([`1. ${PRICE}`, PRICE], [PRICE])).toEqual([`1. ${PRICE}`]);
  });

  it('a name without a word is never found', () => {
    expect(notRetested(['???'], ['!!!'])).toEqual(['???']);
    expect(notRetested(['???'], ['???'])).toEqual(['???']);
  });
});

describe('K-456: where it ran is part of the name', () => {
  const name = 'Fiyat süzgeci çalışır';

  it('every platform but the web is written in front, once', () => {
    expect(nameOf(name, 'android')).toBe(`[Android] ${name}`);
    expect(nameOf(`[Android] ${name}`, 'android')).toBe(`[Android] ${name}`);
    expect(nameOf(name, 'mobile_web')).toBe(`[Mobil web] ${name}`);
    expect(nameOf(name, 'web')).toBe(name);
    expect(nameOf(name, undefined)).toBe(name);
    // Beside another platform's tests the web is named as well.
    expect(nameOf(name, 'web', true)).toBe(`[Web] ${name}`);
  });

  it.each([
    ['android', 'ios'],
    ['android', 'web'],
    ['mobile_web', 'web'],
    ['android', undefined],
    ['web', 'android'],
  ] as [TestPlatform, TestPlatform | undefined][])(
    'what failed on %s is not passed on %s',
    (failed, passed) => {
      const asked = nameOf(name, failed);
      expect(notRetested([asked], [nameOf(name, passed)])).toEqual([asked]);
      expect(notRetested([asked], [nameOf(name, failed)])).toEqual([]);
    },
  );

  it('the web with its label is the web; a bracket that is no platform is a word', () => {
    expect(notRetested([nameOf(name, 'web', true)], [name])).toEqual([]);
    expect(notRetested([`[Taslak] ${name}`], [name])).toEqual([`[Taslak] ${name}`]);
  });

  it('a test that does not say so ran on the only device of its run', () => {
    const run = (devices: TestPlatform[], versions: TestPlatform[] = []) =>
      ({
        devices: devices.map((platform) => ({ platform })),
        appVersions: versions.map((platform) => ({ platform, version: '1' })),
      }) as never;
    expect(platformOf({ platform: undefined }, run(['android']))).toBe('android');
    expect(platformOf({ platform: undefined }, run(['android'], ['android']))).toBe('android');
    expect(platformOf({ platform: 'ios' }, run(['android']))).toBe('ios');
    expect(platformOf({ platform: undefined }, run(['android', 'ios']))).toBeUndefined();
    expect(platformOf({ platform: undefined }, run([]))).toBeUndefined();
  });
});

describe('K-456: the names of several runs', () => {
  it('a test of two runs is one; a name twice in one run is two', () => {
    expect(mostOfEach([[PRICE], [PRICE, TITLE]])).toEqual([PRICE, TITLE]);
    expect(mostOfEach([[PRICE], [PRICE, PRICE]])).toEqual([PRICE, PRICE]);
    expect(mostOfEach([[PRICE, PRICE], [PRICE]])).toEqual([PRICE, PRICE]);
    expect(mostOfEach([[PRICE], [`${PRICE.toUpperCase()}.`]])).toEqual([PRICE]);
    expect(mostOfEach([[`[Android] ${PRICE}`], [`[iOS] ${PRICE}`]])).toHaveLength(2);
    expect(mostOfEach([])).toEqual([]);
  });
});
