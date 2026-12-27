import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserSession } from '../src/execution/ports.ts';
import { callOptions, css, role, startHarness } from './browser-helpers.ts';
import type { Harness } from './browser-helpers.ts';

let h: Harness;
let s: BrowserSession;
const o = callOptions();
/** Başarısızlık beklenen doğrulamalarda bekleme kısa tutulur. */
const brief = callOptions({}, { timeoutMs: 300 });

beforeAll(async () => {
  h = await startHarness();
  s = await h.session();
  await s.open('/list', o);
}, 30_000);
afterAll(async () => {
  await h.stop();
});

describe('doğrulama türleri: geçen ve kalan', () => {
  it('visible / hidden: yokluk meşru bir gözlemdir', async () => {
    const seen = await s.assert({ type: 'visible', target: role('heading', 'Ürünler') }, o);
    expect(seen).toMatchObject({
      status: 'passed',
      actual: 'visible',
      expected: 'visible',
      reason: null,
    });
    expect(seen.screenshot?.mediaType).toBe('image/png');
    expect(seen.screenshot?.data.subarray(1, 4).toString('latin1')).toBe('PNG');

    const ghost = await s.assert({ type: 'visible', target: css('#ghost') }, brief);
    expect(ghost).toMatchObject({ status: 'failed', actual: 'hidden' });
    expect(ghost.reason).toContain('"hidden"');
    expect(ghost.screenshot).not.toBeNull();

    const absent = await s.assert({ type: 'visible', target: role('button', 'Yok') }, brief);
    expect(absent).toMatchObject({ status: 'failed', actual: 'absent' });

    expect(await s.assert({ type: 'hidden', target: css('#ghost') }, o)).toMatchObject({
      status: 'passed',
      actual: 'hidden',
    });
    expect(await s.assert({ type: 'hidden', target: role('button', 'Yok') }, o)).toMatchObject({
      status: 'passed',
      actual: 'absent',
    });
    expect(
      await s.assert({ type: 'hidden', target: role('heading', 'Ürünler') }, brief),
    ).toMatchObject({ status: 'failed', actual: 'visible', expected: 'hidden' });
    // Birden çok eşleşme görünürlük için sorun değildir.
    expect(await s.assert({ type: 'visible', target: role('button', 'Sil') }, o)).toMatchObject({
      status: 'passed',
    });
  });

  it('enabled / disabled', async () => {
    expect(await s.assert({ type: 'enabled', target: role('button', 'Ekle') }, o)).toMatchObject({
      status: 'passed',
      actual: 'enabled',
    });
    expect(
      await s.assert({ type: 'enabled', target: role('button', 'Kaydet') }, brief),
    ).toMatchObject({ status: 'failed', actual: 'disabled', expected: 'enabled' });
    expect(await s.assert({ type: 'disabled', target: role('button', 'Kaydet') }, o)).toMatchObject(
      { status: 'passed', actual: 'disabled' },
    );
    expect(
      await s.assert({ type: 'disabled', target: role('button', 'Ekle') }, brief),
    ).toMatchObject({ status: 'failed', actual: 'enabled' });
  });

  it('text: equals (varsayılan), contains, regex', async () => {
    const target = role('heading', 'Ürünler');
    expect(await s.assert({ type: 'text', target, expected: 'Ürünler' }, o)).toMatchObject({
      status: 'passed',
      actual: 'Ürünler',
      expected: 'Ürünler',
    });
    const wrong = await s.assert({ type: 'text', target, expected: 'Ürün' }, brief);
    expect(wrong).toMatchObject({ status: 'failed', actual: 'Ürünler', expected: 'Ürün' });
    expect(wrong.reason).toBe('Beklenen "Ürün", sayfada okunan "Ürünler" (300 ms beklendi).');
    expect(
      await s.assert({ type: 'text', target, expected: 'Ürün', match: 'contains' }, o),
    ).toMatchObject({ status: 'passed' });
    expect(
      await s.assert({ type: 'text', target, expected: 'Sipariş', match: 'contains' }, brief),
    ).toMatchObject({ status: 'failed', actual: 'Ürünler' });
    expect(
      await s.assert({ type: 'text', target, expected: '^Ürün(ler)?$', match: 'regex' }, o),
    ).toMatchObject({ status: 'passed' });
    expect(
      await s.assert({ type: 'text', target, expected: '^\\d+$', match: 'regex' }, brief),
    ).toMatchObject({ status: 'failed', actual: 'Ürünler' });
    // Boşluklar sadeleştirilir.
    expect(
      await s.assert(
        { type: 'text', target: { ...role('listitem'), nth: 0 }, expected: 'Kalem Sil' },
        o,
      ),
    ).toMatchObject({ status: 'passed' });
  });

  it('value', async () => {
    const search = { locator: { placeholder: 'Ara' } };
    await s.act({ action: 'fill', target: search, value: 'kalem' }, o);
    expect(await s.assert({ type: 'value', target: search, expected: 'kalem' }, o)).toMatchObject({
      status: 'passed',
      actual: 'kalem',
    });
    expect(
      await s.assert({ type: 'value', target: search, expected: 'defter' }, brief),
    ).toMatchObject({ status: 'failed', actual: 'kalem', expected: 'defter' });
    expect(
      await s.assert(
        { type: 'value', target: { locator: { label: 'Sıralama' } }, expected: 'name' },
        o,
      ),
    ).toMatchObject({ status: 'passed' });
  });

  it('url ve title', async () => {
    const url = `${h.sites.app.origin}/list`;
    expect(await s.assert({ type: 'url', expected: url }, o)).toMatchObject({
      status: 'passed',
      actual: url,
    });
    // Göreli beklenti ortam adresine göre çözülür.
    expect(await s.assert({ type: 'url', expected: '/list' }, o)).toMatchObject({
      status: 'passed',
    });
    expect(await s.assert({ type: 'url', expected: '/login' }, brief)).toMatchObject({
      status: 'failed',
      actual: url,
      expected: '/login',
    });
    expect(await s.assert({ type: 'url', expected: '/lis', match: 'contains' }, o)).toMatchObject({
      status: 'passed',
    });
    expect(await s.assert({ type: 'url', expected: '/list$', match: 'regex' }, o)).toMatchObject({
      status: 'passed',
    });
    expect(
      await s.assert({ type: 'url', expected: '/login$', match: 'regex' }, brief),
    ).toMatchObject({ status: 'failed', actual: url });

    expect(await s.assert({ type: 'title', expected: 'Ürünler' }, o)).toMatchObject({
      status: 'passed',
      actual: 'Ürünler',
    });
    expect(await s.assert({ type: 'title', expected: 'Giriş' }, brief)).toMatchObject({
      status: 'failed',
      actual: 'Ürünler',
      expected: 'Giriş',
    });
  });

  it('count: eq, gte, lte; sıfır da sayılır', async () => {
    const target = role('button', 'Sil');
    expect(await s.assert({ type: 'count', target, expected: 3 }, o)).toMatchObject({
      status: 'passed',
      actual: 3,
      expected: 3,
    });
    expect(await s.assert({ type: 'count', target, expected: 2 }, brief)).toMatchObject({
      status: 'failed',
      actual: 3,
      expected: 2,
    });
    expect(await s.assert({ type: 'count', target, expected: 2, compare: 'gte' }, o)).toMatchObject(
      { status: 'passed' },
    );
    expect(
      await s.assert({ type: 'count', target, expected: 4, compare: 'gte' }, brief),
    ).toMatchObject({ status: 'failed', actual: 3 });
    expect(await s.assert({ type: 'count', target, expected: 3, compare: 'lte' }, o)).toMatchObject(
      { status: 'passed' },
    );
    expect(
      await s.assert({ type: 'count', target, expected: 2, compare: 'lte' }, brief),
    ).toMatchObject({ status: 'failed', actual: 3 });
    expect(
      await s.assert({ type: 'count', target: role('button', 'Yok'), expected: 0 }, o),
    ).toMatchObject({ status: 'passed', actual: 0 });
  });

  it('state: checked, pressed, disabled, focused, öznitelik', async () => {
    const fav = role('button', 'Favori');
    expect(
      await s.assert({ type: 'state', target: fav, name: 'pressed', expected: 'false' }, o),
    ).toMatchObject({ status: 'passed', actual: 'false' });
    expect(
      await s.assert({ type: 'state', target: fav, name: 'pressed', expected: 'true' }, brief),
    ).toMatchObject({ status: 'failed', actual: 'false', expected: 'true' });
    await s.act({ action: 'click', target: fav }, o);
    expect(
      await s.assert({ type: 'state', target: fav, name: 'pressed', expected: 'true' }, o),
    ).toMatchObject({ status: 'passed', actual: 'true' });
    expect(
      await s.assert({ type: 'state', target: fav, name: 'focused', expected: 'true' }, o),
    ).toMatchObject({ status: 'passed' });

    const stock = { locator: { label: 'Stokta' } };
    expect(
      await s.assert({ type: 'state', target: stock, name: 'checked', expected: 'true' }, brief),
    ).toMatchObject({ status: 'failed', actual: 'false' });
    expect(
      await s.assert(
        { type: 'state', target: role('button', 'Kaydet'), name: 'disabled', expected: 'true' },
        o,
      ),
    ).toMatchObject({ status: 'passed' });
    expect(
      await s.assert(
        { type: 'state', target: { locator: { testId: 'add' } }, name: 'id', expected: 'add' },
        o,
      ),
    ).toMatchObject({ status: 'passed', actual: 'add' });
    // Olmayan öznitelik null okunur ve doğrulama kalır.
    expect(
      await s.assert(
        { type: 'state', target: fav, name: 'aria-expanded', expected: 'true' },
        brief,
      ),
    ).toMatchObject({ status: 'failed', actual: null });
    expect(await s.read(fav, 'state', 'pressed', o)).toBe('true');
  });
});

describe('doğrulama davranışı', () => {
  it('koşul sonradan sağlanırsa bekler ve geçer', async () => {
    await s.open('/slow', o);
    await s.act({ action: 'click', target: role('button', 'Başlat') }, o);
    const started = Date.now();
    const outcome = await s.assert({ type: 'text', target: css('#state'), expected: 'hazır' }, o);
    expect(outcome).toMatchObject({ status: 'passed', actual: 'hazır' });
    expect(Date.now() - started).toBeLessThan(3000);
    await s.open('/list', o);
  });

  it('okumayı engelleyen bulucu sorunu error verir, failed değil', async () => {
    const missing = await s.assert(
      { type: 'text', target: role('heading', 'Siparişler'), expected: 'Siparişler' },
      brief,
    );
    expect(missing.status).toBe('error');
    expect(missing.actual).toBeNull();
    expect(missing.reason).toContain('Öğe bulunamadı');
    expect(missing.reason).toContain('«Ürünler»');
    expect(missing.screenshot).not.toBeNull();

    const started = Date.now();
    const ambiguous = await s.assert({ type: 'enabled', target: role('button', 'Sil') }, o);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(ambiguous.status).toBe('error');
    expect(ambiguous.reason).toContain('3 öğeyle eşleşti');

    for (const spec of [
      { type: 'value', target: role('heading', 'Ürünler'), expected: 'x' },
      { type: 'state', target: role('button', 'Yok'), name: 'pressed', expected: 'true' },
      { type: 'disabled', target: role('button', 'Yok') },
    ] as const) {
      const outcome = await s.assert(spec, brief);
      expect(outcome.status, spec.type).toBe('error');
      expect(outcome.reason, spec.type).toBeTruthy();
    }

    const badRegex = await s.assert(
      { type: 'text', target: role('heading', 'Ürünler'), expected: '(', match: 'regex' },
      brief,
    );
    expect(badRegex.status).toBe('error');
    expect(badRegex.reason).toContain('Doğrulama tanımı geçersiz');
  });

  it('sayfayı değiştirmez', async () => {
    const before = await s.observe(o);
    await s.assert({ type: 'text', target: role('heading', 'Ürünler'), expected: 'x' }, brief);
    await s.assert({ type: 'count', target: role('button', 'Sil'), expected: 3 }, o);
    await s.assert(
      {
        type: 'state',
        target: { locator: { label: 'Stokta' } },
        name: 'checked',
        expected: 'false',
      },
      o,
    );
    const after = await s.observe(o);
    expect(after.snapshot).toBe(before.snapshot);
    expect(after.forms).toEqual(before.forms);
    expect(after.url).toBe(before.url);
  });

  it('read: metin, değer, sayı, durum', async () => {
    expect(await s.read(role('heading', 'Ürünler'), 'text', undefined, o)).toBe('Ürünler');
    expect(await s.read({ locator: { label: 'Sıralama' } }, 'value', undefined, o)).toBe('name');
    expect(await s.read(role('button', 'Sil'), 'count', undefined, o)).toBe(3);
    expect(await s.read(role('button', 'Yok'), 'count', undefined, o)).toBe(0);
    expect(await s.read({ locator: { label: 'Stokta' } }, 'state', 'checked', o)).toBe('false');
    await expect(
      s.read({ locator: { label: 'Stokta' } }, 'state', undefined, o),
    ).rejects.toMatchObject({ kind: 'invalid' });
    await expect(s.read(role('button', 'Sil'), 'text', undefined, o)).rejects.toMatchObject({
      name: 'LocatorError',
    });
  });
});
