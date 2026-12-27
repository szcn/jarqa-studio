import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserSession, LiveFrameData } from '../src/execution/ports.ts';
import { callOptions, role, startHarness, waitFor } from './browser-helpers.ts';
import type { Harness } from './browser-helpers.ts';

let h: Harness;
let s: BrowserSession;
const o = callOptions();

beforeAll(async () => {
  h = await startHarness({ frameIntervalMs: 200 });
}, 30_000);
afterAll(async () => {
  await h.stop();
});
afterEach(async () => {
  await s.close();
});

describe('observe', () => {
  it('anlık görüntü rolleri ve adları, form alanlarını ve uyarıları içerir', async () => {
    s = await h.session();
    await s.open('/login', o);
    await s.act({ action: 'fill', target: { locator: { label: 'E-posta' } }, value: 'a@b.co' }, o);
    await s.act({ action: 'fill', target: { locator: { label: 'Parola' } }, value: 'yanlış' }, o);
    await s.act({ action: 'click', target: role('button', 'Giriş yap') }, o);

    const seen = await s.observe(o);
    expect(seen.url).toBe(`${h.sites.app.origin}/login`);
    expect(seen.title).toBe('Giriş');
    expect(seen.truncated).toBe(false);
    expect(seen.pageCount).toBe(1);
    expect(seen.snapshot).toContain('- heading "Giriş" [level=1]');
    expect(seen.snapshot).toContain('- textbox "E-posta"');
    // Anlık görüntü metin kutularının değerini taşır; parola alanınınki silinir.
    expect(seen.snapshot).toContain('- textbox "E-posta" [required]: a@b.co');
    expect(seen.snapshot).toContain('- textbox "Parola" [required]: ••••••');
    expect(seen.snapshot).toContain('- button "Giriş yap"');
    expect(seen.snapshot).toContain('E-posta ya da parola hatalı');
    expect(seen.alerts).toEqual(['E-posta ya da parola hatalı']);
    expect(seen.forms).toEqual([
      {
        label: 'E-posta',
        name: 'email',
        type: 'email',
        required: true,
        disabled: false,
        constraints: { maxlength: '50' },
        value: 'a@b.co',
      },
      {
        label: 'Parola',
        name: 'password',
        type: 'password',
        required: true,
        disabled: false,
        constraints: { minlength: '4' },
        // Parola değeri hiçbir zaman okunmaz.
        value: null,
      },
    ]);
    // Yanlış parola 401 döndü: başarısız istek gözlemde görünür.
    expect(seen.network).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: `${h.sites.app.origin}/api/login`,
        status: 401,
        outcome: 'http_error',
        resourceType: 'fetch',
      }),
    ]);
    expect(seen.network[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(seen)).not.toContain('yanlış');
  });

  it('form alanı türleri: onay kutusu, seçim, devre dışı, yer tutucu etiketi', async () => {
    s = await h.session();
    await s.open('/list', o);
    await s.act({ action: 'check', target: { locator: { label: 'Stokta' } } }, o);
    const seen = await s.observe(o);
    expect(seen.forms).toEqual([
      expect.objectContaining({ label: 'Ara', type: 'text', value: '' }),
      expect.objectContaining({ label: 'Stokta', type: 'checkbox', value: 'checked' }),
      expect.objectContaining({ label: 'Sıralama', type: 'select', value: 'name' }),
    ]);
    expect(seen.snapshot).toContain('- button "Kaydet" [disabled]');
    expect(seen.snapshot).toContain('- checkbox "Stokta" [checked]');
    expect(seen.snapshot).not.toContain('Görünmez metin');
  });

  it('konsol hata/uyarıları ve başarısız istekler yalnız son gözlemden bu yana döner', async () => {
    s = await h.session();
    await s.open('/net', o);
    await s.observe(o);
    await s.act({ action: 'click', target: role('button', 'Kır') }, o);
    await s.act({ action: 'click', target: role('button', 'Kopar') }, o);
    const seen = await s.observe(o);
    const texts = seen.console.map((entry) => `${entry.level}: ${entry.text}`);
    expect(texts).toContain('error: patladı: sepet boş');
    expect(texts).toContain('warning: dikkat');
    expect(texts.some((text) => text.includes('bilgi satırı'))).toBe(false);
    expect(seen.console.every((entry) => !Number.isNaN(Date.parse(entry.at)))).toBe(true);
    expect(seen.network).toEqual([
      expect.objectContaining({
        url: `${h.sites.app.origin}/api/missing`,
        status: 404,
        outcome: 'http_error',
      }),
      expect.objectContaining({
        url: `${h.sites.app.origin}/drop`,
        status: null,
        outcome: 'failed',
      }),
    ]);

    const again = await s.observe(o);
    expect(again.console).toEqual([]);
    expect(again.network).toEqual([]);

    // Tam kayıt (kapanışta kanıt için) bilgi satırlarını ve başarılı istekleri de tutar.
    const logs = s.logs();
    expect(logs.console.map((entry) => entry.level)).toEqual(
      expect.arrayContaining(['error', 'warning', 'info']),
    );
    expect(logs.network).toContainEqual(
      expect.objectContaining({ url: `${h.sites.app.origin}/net`, status: 200, outcome: 'ok' }),
    );
  });

  it('kapsam ve uzunluk sınırı', async () => {
    s = await h.session();
    await s.open('/list', o);
    const scoped = await s.observe({ ...o, scope: role('list', 'Ürün listesi') });
    expect(scoped.snapshot).toContain('Kalem');
    expect(scoped.snapshot).not.toContain('heading');
    expect(scoped.snapshot).not.toContain('Eski kalem');
    expect(scoped.forms).toEqual([]);

    const full = await s.observe(o);
    const cut = await s.observe({ ...o, maxChars: 200 });
    expect(full.truncated).toBe(false);
    expect(cut.truncated).toBe(true);
    expect(cut.snapshot.length).toBeLessThanOrEqual(200);
    expect(full.snapshot.startsWith(cut.snapshot)).toBe(true);

    await expect(
      s.observe({ ...o, timeoutMs: 300, scope: role('list', 'Yok') }),
    ).rejects.toMatchObject({ name: 'LocatorError' });
  });
});

describe('canlı kareler', () => {
  const isJpeg = (frame: LiveFrameData | null): boolean =>
    frame !== null && frame.jpeg[0] === 0xff && frame.jpeg[1] === 0xd8;

  it('her eylemden sonra kare üretilir ve güncellenir', async () => {
    s = await h.session();
    const seen: number[] = [];
    s.onFrame((frame) => seen.push(frame.sequence));
    await s.open('/list', o);
    const first = s.frame();
    expect(isJpeg(first)).toBe(true);
    expect(first).toMatchObject({
      url: `${h.sites.app.origin}/list`,
      title: 'Ürünler',
      viewport: { width: 1280, height: 800 },
    });
    expect(seen).toContain(first?.sequence);

    await s.act({ action: 'click', target: { locator: { testId: 'add' } } }, o);
    const second = s.frame();
    expect(isJpeg(second)).toBe(true);
    expect(second?.sequence).toBeGreaterThan(first?.sequence ?? 0);
    expect(second?.jpeg.equals(first?.jpeg ?? Buffer.alloc(0))).toBe(false);
    expect(Date.parse(second?.capturedAt ?? '')).toBeGreaterThanOrEqual(
      Date.parse(first?.capturedAt ?? ''),
    );
    // Sıra kesintisiz artar.
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('eylem yokken yalnız görüntü değiştikçe ve aralığı aşmadan kare gelir', async () => {
    s = await h.session();
    await s.open('/list', o);
    // Durağan sayfa: yükleme sonrası son boyama da geldikten sonra yeni kare gelmez.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const still = s.frame()?.sequence ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(s.frame()?.sequence).toBe(still);

    await s.open('/ticker', o);
    const times: number[] = [];
    s.onFrame(() => times.push(Date.now()));
    const start = s.frame()?.sequence ?? 0;
    expect(await waitFor(() => times.length >= 4, 5000)).toBe(true);
    expect(s.frame()?.sequence).toBeGreaterThanOrEqual(start + 4);
    expect(isJpeg(s.frame())).toBe(true);
    // Sayfa 100 ms'de bir değişir; kareler 200 ms aralığından sık gelmez.
    const gaps = times.slice(1).map((time, index) => time - (times[index] ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(150);
  });

  it('sayfa değişince yayın yeni sayfaya geçer; kapanınca son kare kalır', async () => {
    s = await h.session();
    await s.open('/popup', o);
    await s.act({ action: 'click', target: role('link', 'Yeni sekme') }, o);
    await s.act({ action: 'switch_page', index: 1 }, o);
    expect(s.frame()).toMatchObject({ title: 'Ürünler', url: `${h.sites.app.origin}/list` });
    await s.close();
    expect(isJpeg(s.frame())).toBe(true);
  });
});

describe('mobil', () => {
  it('dokunmatik, mobil kullanıcı ajanı, piksel oranı ve görünüm alanı', async () => {
    s = await h.session({ config: { mobile: true, viewport: { width: 390, height: 844 } } });
    await s.open('/device', o);
    const read = (text: string) =>
      s.read({ locator: { css: text } }, 'text', undefined, o) as Promise<string>;
    expect(await read('#ua')).toMatch(/Android.*Mobile/);
    expect(await read('#w')).toBe('genişlik=390');
    expect(await read('#touch')).toBe('dokunmatik=true');
    expect(await read('#dpr')).toBe('oran=yüksek');
    const shot = await s.screenshot('Mobil', false, o);
    // Ekran görüntüsü cihaz pikselindedir.
    expect(shot.data.readUInt32BE(16)).toBeGreaterThan(390);
    expect(shot.metadata).toMatchObject({ viewport: { width: 390, height: 844 } });
    expect(s.frame()).toMatchObject({ viewport: { width: 390, height: 844 } });

    const desktop = await h.session();
    try {
      await desktop.open('/device', o);
      const ua = await desktop.read({ locator: { css: '#ua' } }, 'text', undefined, o);
      expect(ua).not.toMatch(/Mobile/);
      expect(await desktop.read({ locator: { css: '#touch' } }, 'text', undefined, o)).toBe(
        'dokunmatik=false',
      );
    } finally {
      await desktop.close();
    }
  });
});
