import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LocatorError } from '../src/execution/ports.ts';
import type { BrowserSession, LocatorProblem } from '../src/execution/ports.ts';
import { callOptions, css, role, startHarness } from './browser-helpers.ts';
import type { Harness } from './browser-helpers.ts';

let h: Harness;
let s: BrowserSession;
const quick = callOptions({}, { timeoutMs: 400 });

beforeAll(async () => {
  h = await startHarness();
  s = await h.session();
  await s.open('/list', callOptions());
}, 30_000);
afterAll(async () => {
  await h.stop();
});

async function problemOf(run: () => Promise<unknown>): Promise<LocatorProblem> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof LocatorError)) throw error;
    return (error as LocatorError).problem;
  }
  throw new Error('LocatorError bekleniyordu');
}

describe('bulucu türleri', () => {
  it('rol + ad, etiket, test kimliği, yer tutucu, metin ve css ile okur', async () => {
    const o = callOptions();
    expect(await s.read(role('heading', 'Ürünler'), 'text', undefined, o)).toBe('Ürünler');
    expect(await s.read({ locator: { label: 'Sıralama' } }, 'value', undefined, o)).toBe('name');
    expect(await s.read({ locator: { testId: 'add' } }, 'text', undefined, o)).toBe('Ekle');
    expect(await s.read({ locator: { placeholder: 'Ara' } }, 'value', undefined, o)).toBe('');
    expect(await s.read({ locator: { text: 'İpucu alanı' } }, 'text', undefined, o)).toBe(
      'İpucu alanı',
    );
    expect(await s.read(css('#sorted'), 'text', undefined, o)).toBe('name');
  });

  it('exact: kısmi ad eşleşmesini ayırır', async () => {
    const o = callOptions();
    const count = (text: string, exact?: boolean) =>
      s.read(
        { locator: { text, ...(exact !== undefined ? { exact } : {}) } },
        'count',
        undefined,
        o,
      );
    expect(await count('pucu alan')).toBe(1);
    expect(await count('pucu alan', true)).toBe(0);
    expect(await count('İpucu alanı', true)).toBe(1);
    expect(await s.read(role('button', 'Geri'), 'count', undefined, o)).toBe(1);
    expect(await s.read(role('button', 'Geri', true), 'count', undefined, o)).toBe(0);
  });

  it('within kapsar, nth seçer', async () => {
    const o = callOptions();
    const inArchive = { ...role('button'), within: { role: 'region', name: 'Arşiv' } };
    expect(await s.read(inArchive, 'text', undefined, o)).toBe('Geri al');
    const second = { ...role('listitem'), within: { role: 'list', name: 'Ürün listesi' }, nth: 1 };
    expect(await s.read(second, 'text', undefined, o)).toBe('Defter Sil');
    expect(
      await s.read({ ...role('button', 'Sil'), within: { css: '#items' } }, 'count', undefined, o),
    ).toBe(3);
  });

  it('css bulucu eylemi kırılgan olarak işaretler', async () => {
    const brittle = await s.act({ action: 'hover', target: css('#tip') }, callOptions());
    expect(brittle.brittle).toBe(true);
    const solid = await s.act(
      { action: 'hover', target: role('heading', 'Ürünler') },
      callOptions(),
    );
    expect(solid.brittle).toBe(false);
    const scoped = await s.act(
      { action: 'hover', target: { ...role('button', 'Geri al'), within: { css: 'section' } } },
      callOptions(),
    );
    expect(scoped.brittle).toBe(true);
  });
});

describe('katılık', () => {
  it('not_found: aynı roldeki adları aday olarak döner', async () => {
    const problem = await problemOf(() =>
      s.act({ action: 'click', target: role('button', 'Kaydett') }, quick),
    );
    expect(problem.kind).toBe('not_found');
    expect(problem.matches).toBe(0);
    expect(problem.candidates[0]).toBe('Kaydet');
    expect(problem.candidates).toEqual(expect.arrayContaining(['Ekle', 'Favori', 'Sil']));
    expect(problem.candidates.length).toBeLessThanOrEqual(8);
    expect(problem.message).toContain('Öğe bulunamadı');
    expect(problem.message).toContain('«Kaydet»');
  });

  it('not_found: metin, etiket, test kimliği ve yer tutucu için benzer adaylar', async () => {
    const text = await problemOf(() =>
      s.read({ locator: { text: 'Ürünler listesi' } }, 'text', undefined, quick),
    );
    expect(text.kind).toBe('not_found');
    expect(text.candidates).toContain('heading "Ürünler"');

    const label = await problemOf(() =>
      s.act({ action: 'fill', target: { locator: { label: 'Sıra no' } }, value: 'x' }, quick),
    );
    expect(label.candidates[0]).toBe('Sıralama');

    const testId = await problemOf(() =>
      s.act({ action: 'click', target: { locator: { testId: 'add-item' } } }, quick),
    );
    expect(testId.candidates).toEqual(['add']);

    const placeholder = await problemOf(() =>
      s.act({ action: 'click', target: { locator: { placeholder: 'Arama' } } }, quick),
    );
    expect(placeholder.candidates).toEqual(['Ara']);
  });

  it('not_found: kapsayan öğe yoksa bunu söyler; nth sınır dışıysa eşleşme sayısını verir', async () => {
    const scope = await problemOf(() =>
      s.read(
        { ...role('button'), within: { role: 'region', name: 'Yok' } },
        'text',
        undefined,
        quick,
      ),
    );
    expect(scope.message).toContain('Kapsayan öğe bulunamadı');

    const nth = await problemOf(() =>
      s.act({ action: 'click', target: { ...role('button', 'Sil'), nth: 7 } }, quick),
    );
    expect(nth.kind).toBe('not_found');
    expect(nth.matches).toBe(3);
    expect(nth.message).toContain('3 eşleşme');
  });

  it('ambiguous: eşleşme sayısı ve eşleşenlerle hemen döner', async () => {
    const started = Date.now();
    const problem = await problemOf(() =>
      s.act({ action: 'click', target: role('button', 'Sil') }, callOptions()),
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(problem.kind).toBe('ambiguous');
    expect(problem.matches).toBe(3);
    expect(problem.candidates).toEqual(['0: button "Sil"', '1: button "Sil"', '2: button "Sil"']);
    expect(problem.message).toContain('3 öğeyle eşleşti');
    // Hiçbir öğe tıklanmadı.
    expect(await s.read(role('button', 'Sil'), 'count', undefined, callOptions())).toBe(3);
  });

  it('not_actionable: görünmeyen, devre dışı ve örtülü öğe', async () => {
    const hidden = await problemOf(() =>
      s.act({ action: 'click', target: css('#ghost-button') }, quick),
    );
    expect(hidden.kind).toBe('not_actionable');
    expect(hidden.matches).toBe(1);
    expect(hidden.message).toContain('görünür değil');

    const disabled = await problemOf(() =>
      s.act({ action: 'click', target: role('button', 'Kaydet') }, quick),
    );
    expect(disabled.kind).toBe('not_actionable');
    expect(disabled.message).toContain('devre dışı');

    await s.open('/slow', callOptions());
    const covered = await problemOf(() =>
      s.act(
        { action: 'click', target: role('button', 'Örtülü') },
        callOptions({}, { timeoutMs: 1500 }),
      ),
    );
    expect(covered.kind).toBe('not_actionable');
    expect(covered.message).toContain('başka bir öğe tıklamayı engelliyor');
  });

  it('geç etkinleşen öğeyi bekler', async () => {
    await s.open('/slow', callOptions());
    await s.act({ action: 'click', target: role('button', 'Başlat') }, callOptions());
    await s.act({ action: 'click', target: role('button', 'Geç etkin') }, callOptions());
    expect(await s.read(css('#state'), 'text', undefined, callOptions())).toBe('geç tıklandı');
  });

  it('geçersiz css seçicisi anlaşılır hata verir', async () => {
    await expect(s.act({ action: 'click', target: css('div[[') }, quick)).rejects.toMatchObject({
      name: 'BrowserEngineError',
      kind: 'invalid',
    });
  });
});
