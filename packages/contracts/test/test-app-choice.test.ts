import { describe, expect, it } from 'vitest';
import { foldText, newestPerPackage, pickApp, resolveAppRef } from '../src/index.ts';
import { deviceWaitCode, parseDeviceWaitCode } from '../src/index.ts';

const app = (
  id: string,
  name: string,
  pkg: string,
  version: string,
  platform: 'android' | 'ios' = 'android',
) => ({ id, platform, name, package: pkg, version, build: '1' });

// Newest first, as the server lists them.
const NOTES_NEW = app('n2', 'Notes', 'com.example.notes', '1.1');
const NOTES_OLD = app('n1', 'Notes', 'com.example.notes', '1.0');
const TAKVIM = app('t1', 'Takvim.com', 'com.example.takvim', '2.0');
const ISIK = app('i1', 'Işık Ölçer', 'com.example.isik', '3.0');
const ANDROID = [ISIK, TAKVIM, NOTES_NEW, NOTES_OLD];

describe('which test app a run gets (Düzeltme 8)', () => {
  it('folds case, accents and the Turkish i', () => {
    expect(foldText('IŞIK Ölçer')).toBe('isik olcer');
    expect(foldText('İstanbul')).toBe('istanbul');
  });

  it('keeps the newest record of each package', () => {
    expect(newestPerPackage(ANDROID).map((item) => item.id)).toEqual(['i1', 't1', 'n2']);
  });

  it('rule 1: the app chosen by hand, even an old version', () => {
    expect(pickApp(ANDROID, { chosenIds: ['n1'], text: 'Takvim uygulamasını test et' })).toEqual({
      kind: 'app',
      app: NOTES_OLD,
      why: 'chosen',
    });
  });

  it('rule 2: the app the request names, as a whole word, whatever the case or the letters', () => {
    const named = (text: string) => pickApp(ANDROID, { chosenIds: [], text });
    expect(named("NOTES'u aç ve not ekle")).toEqual({ kind: 'app', app: NOTES_NEW, why: 'named' });
    expect(named('isik olcer ile ölçüm yap')).toMatchObject({ app: ISIK, why: 'named' });
    // ".com" in the name is not needed; the package works too.
    expect(named('takvim uygulamasında etkinlik ekle')).toMatchObject({ app: TAKVIM });
    expect(named('com.example.takvim paketini aç')).toMatchObject({ app: TAKVIM });
    // Part of another word is not a name.
    expect(named('keynotes sunumunu aç').kind).toBe('open');
    // Two apps named side by side: nobody is named.
    expect(named('Notes ve Takvim birlikte').kind).toBe('open');
    // A longer name that holds a shorter one is the one meant.
    const PRO = app('p1', 'Notes Pro', 'com.example.notespro', '5.0');
    expect(pickApp([PRO, ...ANDROID], { chosenIds: [], text: 'notes pro aç' })).toMatchObject({
      app: PRO,
    });
    expect(pickApp([PRO, ...ANDROID], { chosenIds: [], text: 'notes aç' })).toMatchObject({
      app: NOTES_NEW,
    });
  });

  it('rule 3 and 4: the only package; otherwise none, with the list', () => {
    expect(pickApp([NOTES_NEW, NOTES_OLD], { chosenIds: [], text: 'ayarları test et' })).toEqual({
      kind: 'app',
      app: NOTES_NEW,
      why: 'only',
    });
    expect(pickApp([], { chosenIds: [], text: 'Notes' })).toEqual({ kind: 'none' });
    const open = pickApp(ANDROID, { chosenIds: [], text: 'ayarları test et' });
    expect(open).toEqual({ kind: 'open', listed: [ISIK, TAKVIM, NOTES_NEW] });
  });

  it('a reference by id, name, name and version, or package', () => {
    const IOS = app('n3', 'Notes', 'com.example.notes.ios', '1.0', 'ios');
    const all = [IOS, ...ANDROID];
    expect(resolveAppRef(all, 'n1')).toEqual({ ok: true, apps: [NOTES_OLD] });
    // One app on two platforms is not a doubt: the newest of each.
    expect(resolveAppRef(all, 'notes')).toEqual({ ok: true, apps: [IOS, NOTES_NEW] });
    expect(resolveAppRef(ANDROID, 'Notes 1.0')).toEqual({ ok: true, apps: [NOTES_OLD] });
    expect(resolveAppRef(all, 'com.example.takvim')).toEqual({ ok: true, apps: [TAKVIM] });
    expect(resolveAppRef(all, 'Yok')).toMatchObject({ ok: false });
    expect(resolveAppRef(all, '  ')).toEqual({ ok: false, candidates: [] });
    // Two different apps under one name: the candidates, no guess.
    const twin = app('x1', 'Notes', 'com.other.notes', '9.0');
    const doubt = resolveAppRef([twin, ...ANDROID], 'Notes');
    expect(doubt.ok).toBe(false);
    if (!doubt.ok) expect(doubt.candidates.map((item) => item.id).sort()).toEqual(['n2', 'x1']);
  });
});

describe('the code of a mobile test that waits for its device (Düzeltme 8)', () => {
  it('goes there and back; anything else is not one', () => {
    const code = deviceWaitCode({ code: 'not_connected', platform: 'ios', kind: 'virtual' });
    expect(code).toBe('device_wait_ios_virtual_not_connected');
    expect(parseDeviceWaitCode(code)).toEqual({
      code: 'not_connected',
      platform: 'ios',
      kind: 'virtual',
    });
    expect(parseDeviceWaitCode('device_wait_ios_virtual_uydurma')).toBeNull();
    expect(parseDeviceWaitCode('tool_failed')).toBeNull();
    expect(parseDeviceWaitCode(undefined)).toBeNull();
  });
});
