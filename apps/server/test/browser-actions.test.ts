import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserSession } from '../src/execution/ports.ts';
import { callOptions, css, role, startHarness } from './browser-helpers.ts';
import type { Harness } from './browser-helpers.ts';

let h: Harness;
let s: BrowserSession;
const o = callOptions();
const text = (selector: string) => s.read(css(selector), 'text', undefined, o);

beforeAll(async () => {
  h = await startHarness();
}, 30_000);
afterAll(async () => {
  await h.stop();
});
afterEach(async () => {
  await s.close();
});

describe('eylemler', () => {
  it('goto, click, fill, press, select, check/uncheck, hover', async () => {
    s = await h.session();
    const opened = await s.open('/list', o);
    expect(opened).toMatchObject({
      url: `${h.sites.app.origin}/list`,
      title: 'Ürünler',
      wroteData: false,
      dialog: null,
      download: null,
      brittle: false,
    });

    await s.act({ action: 'click', target: { locator: { testId: 'add' } } }, o);
    expect(await s.read(role('listitem'), 'count', undefined, o)).toBe(5);

    await s.act({ action: 'click', target: { ...role('button', 'Sil'), nth: 0 } }, o);
    expect(await text('#items li:first-child')).toBe('Defter Sil');

    await s.act(
      { action: 'fill', target: { locator: { placeholder: 'Ara' } }, value: 'defter' },
      o,
    );
    await s.act({ action: 'press', key: 'Enter', target: { locator: { placeholder: 'Ara' } } }, o);
    expect(await text('#result')).toBe('Aranan: defter');
    await s.act({ action: 'press', key: 'Escape' }, o);
    expect(await text('#result')).toBe('Kapatıldı');

    await s.act(
      { action: 'select', target: { locator: { label: 'Sıralama' } }, value: 'price' },
      o,
    );
    expect(await text('#sorted')).toBe('price');
    await s.act(
      { action: 'select', target: { locator: { label: 'Sıralama' } }, value: 'Ada göre' },
      o,
    );
    expect(await text('#sorted')).toBe('name');

    const stock = { locator: { label: 'Stokta' } };
    await s.act({ action: 'check', target: stock }, o);
    expect(await s.read(stock, 'state', 'checked', o)).toBe('true');
    await s.act({ action: 'uncheck', target: stock }, o);
    expect(await s.read(stock, 'state', 'checked', o)).toBe('false');

    await s.act({ action: 'hover', target: { locator: { text: 'İpucu alanı' } } }, o);
    expect(await text('#tip-out')).toBe('İpucu açık');
  });

  it('eylemin başlattığı gezinmeyi ve isteği bekler; wroteData gerçek isteği yansıtır', async () => {
    s = await h.session();
    await s.open('/login', o);
    await s.act({ action: 'fill', target: { locator: { label: 'E-posta' } }, value: 'a@b.co' }, o);
    await s.act({ action: 'fill', target: { locator: { label: 'Parola' } }, value: 'yanlış' }, o);
    const failed = await s.act({ action: 'click', target: role('button', 'Giriş yap') }, o);
    // fetch bitmeden dönülmez: hata iletisi sonuçta hazırdır.
    expect(failed.alerts).toEqual(['E-posta ya da parola hatalı']);
    expect(failed.wroteData).toBe(true);
    expect(failed.url).toBe(`${h.sites.app.origin}/login`);

    await s.act(
      { action: 'fill', target: { locator: { label: 'Parola' } }, value: 'dogru-parola' },
      o,
    );
    const ok = await s.act({ action: 'click', target: role('button', 'Giriş yap') }, o);
    // fetch + ardından gelen gezinme: sonuç yeni sayfayı gösterir.
    expect(ok.url).toBe(`${h.sites.app.origin}/list`);
    expect(ok.title).toBe('Ürünler');
    expect(ok.wroteData).toBe(true);

    const link = await s.act({ action: 'click', target: role('link', 'Çıkış') }, o);
    expect(link.title).toBe('Giriş');
    expect(link.wroteData).toBe(false);
  });

  it('alerts: yalnız yeni beliren ya da değişen iletiler; aria-invalid açıklaması dahil', async () => {
    s = await h.session();
    await s.open('/login', o);
    await s.act(
      { action: 'fill', target: { locator: { label: 'E-posta' } }, value: 'gecersiz' },
      o,
    );
    const invalid = await s.act({ action: 'click', target: role('button', 'Giriş yap') }, o);
    expect(invalid.alerts).toEqual(['Geçerli bir e-posta yaz']);
    // Aynı ileti duruyor, yeni bir şey belirmedi.
    const idle = await s.act({ action: 'hover', target: role('heading', 'Giriş') }, o);
    expect(idle.alerts).toEqual([]);

    await s.open('/slow', o);
    const started = await s.act({ action: 'click', target: role('button', 'Başlat') }, o);
    expect(started.alerts).toEqual(['İşlem tamamlandı']);
  });

  it('wait: visible, hidden, url, load, network_idle ve zaman aşımı', async () => {
    s = await h.session();
    await s.open('/slow', o);
    await s.act({ action: 'click', target: role('button', 'Başlat') }, o);
    await s.act({ action: 'wait', until: 'visible', target: { locator: { text: 'hazır' } } }, o);
    expect(await text('#state')).toBe('hazır');
    await s.act({ action: 'wait', until: 'hidden', target: { locator: { text: 'bekliyor' } } }, o);
    await s.act({ action: 'wait', until: 'url', value: '/slow' }, o);
    await s.act({ action: 'wait', until: 'load' }, o);
    await s.act({ action: 'wait', until: 'network_idle' }, o);

    const started = Date.now();
    await expect(
      s.act(
        { action: 'wait', until: 'visible', target: { locator: { text: 'asla' } }, timeoutMs: 300 },
        o,
      ),
    ).rejects.toMatchObject({ name: 'BrowserEngineError', kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
    await expect(
      s.act({ action: 'wait', until: 'url', value: '/baska', timeoutMs: 200 }, o),
    ).rejects.toThrow(/Bekleme koşulu 200 ms içinde sağlanmadı/);
    await expect(s.act({ action: 'wait', until: 'visible' }, o)).rejects.toMatchObject({
      kind: 'invalid',
    });
  });

  it('scroll: sayfa, öğe ve görünüme getirme', async () => {
    s = await h.session();
    await s.open('/long', o);
    await s.act({ action: 'scroll', to: 'bottom' }, o);
    expect(await text('#pos')).toBe('y=aşağı');
    await s.act({ action: 'scroll', to: 'top' }, o);
    expect(await text('#pos')).toBe('y=0');
    await s.act({ action: 'scroll', to: 'bottom', target: role('region', 'Kutu') }, o);
    expect(await text('#boxpos')).toBe('kutu=aşağı');
    await s.act({ action: 'scroll', to: 'into_view', target: role('button', 'Dipteki düğme') }, o);
    expect(await text('#pos')).toBe('y=aşağı');
    await expect(s.act({ action: 'scroll', to: 'into_view' }, o)).rejects.toMatchObject({
      kind: 'invalid',
    });
  });

  it('reload ve back', async () => {
    s = await h.session();
    await s.open('/list', o);
    await s.act({ action: 'click', target: { locator: { testId: 'add' } } }, o);
    expect(await s.read(role('listitem'), 'count', undefined, o)).toBe(5);
    const reloaded = await s.act({ action: 'reload' }, o);
    expect(reloaded.title).toBe('Ürünler');
    expect(await s.read(role('listitem'), 'count', undefined, o)).toBe(4);

    await s.open('/dialog', o);
    const back = await s.act({ action: 'back' }, o);
    expect(back.url).toBe(`${h.sites.app.origin}/list`);
  });

  it('dialog: kurulan karar sıradaki kutuya uygulanır; beklenmeyen kutu kapatılır ve bildirilir', async () => {
    s = await h.session();
    await s.open('/dialog', o);

    const unexpected = await s.act({ action: 'click', target: role('button', 'Onayla') }, o);
    expect(unexpected.dialog).toBe('Emin misin?');
    expect(await text('#out')).toBe('hayır');

    const armed = await s.act({ action: 'dialog', accept: true }, o);
    expect(armed.dialog).toBeNull();
    const accepted = await s.act({ action: 'click', target: role('button', 'Onayla') }, o);
    expect(accepted.dialog).toBe('Emin misin?');
    expect(await text('#out')).toBe('evet');

    // Karar tek kullanımlıktır.
    await s.act({ action: 'click', target: role('button', 'Onayla') }, o);
    expect(await text('#out')).toBe('hayır');

    await s.act({ action: 'dialog', accept: true, promptText: 'Ayşe' }, o);
    const prompted = await s.act({ action: 'click', target: role('button', 'Sor') }, o);
    expect(prompted.dialog).toBe('Adın ne?');
    expect(await text('#out')).toBe('yanıt: Ayşe');

    const alert = await s.act({ action: 'click', target: role('button', 'Uyar') }, o);
    expect(alert.dialog).toBe('Merhaba');
    expect(await text('#out')).toBe('uyarı kapandı');
  });

  it('upload: içerik çalışma dizinine yazılır, ad temizlenir, dizinden çıkamaz', async () => {
    s = await h.session();
    await s.open('/files', o);
    await s.act(
      {
        action: 'upload',
        target: { locator: { label: 'Dosya' } },
        fileName: '../../etc/kötü ad?.txt',
        content: 'merhaba dünya',
      },
      o,
    );
    expect(await text('#info')).toBe('kötü ad_.txt | merhaba dünya');
    const runDirs = readdirSync(h.workDir);
    const written = runDirs
      .map((dir) => path.join(h.workDir, dir, 'kötü ad_.txt'))
      .filter((file) => existsSync(file));
    expect(written).toHaveLength(1);
    expect(readFileSync(written[0] ?? '', 'utf8')).toBe('merhaba dünya');
    expect(existsSync(path.join(h.workDir, '..', 'etc'))).toBe(false);
  });

  it('download: dosya bellekte yakalanır ve kanıt olarak döner', async () => {
    s = await h.session();
    await s.open('/files', o);
    const result = await s.act({ action: 'click', target: role('link', 'Rapor indir') }, o);
    expect(result.url).toBe(`${h.sites.app.origin}/files`);
    expect(result.download).toMatchObject({
      type: 'download',
      title: 'rapor.csv',
      mediaType: 'text/csv',
      extension: 'csv',
      metadata: { fileName: 'rapor.csv', sizeBytes: 16, truncated: false },
    });
    expect(result.download?.data.toString('utf8')).toBe('ad,adet\nkalem,3\n');

    // Doğrudan indirme adresine gitmek de hata değildir.
    const direct = await s.open('/report.csv', o);
    expect(direct.download?.title).toBe('rapor.csv');
  });

  it('viewport: boyut değişir ve ekran görüntüsüne yansır', async () => {
    s = await h.session();
    await s.open('/device', o);
    expect(await text('#w')).toBe('genişlik=1280');
    await s.act({ action: 'viewport', viewport: { width: 600, height: 500 } }, o);
    await s.act({ action: 'reload' }, o);
    expect(await text('#w')).toBe('genişlik=600');
    const shot = await s.screenshot('Dar görünüm', false, o);
    expect(shot.data.readUInt32BE(16)).toBe(600);
    expect(shot.data.readUInt32BE(20)).toBe(500);
    expect(shot.metadata).toMatchObject({ viewport: { width: 600, height: 500 } });
  });

  it('switch_page: yeni sekme izlenir, seçilir; en çok 5 sayfa', async () => {
    s = await h.session();
    await s.open('/popup', o);
    await s.act({ action: 'click', target: role('link', 'Yeni sekme') }, o);
    const first = await s.observe(o);
    expect(first.pageCount).toBe(2);
    expect(first.title).toBe('Sekmeler');

    const switched = await s.act({ action: 'switch_page', index: 1 }, o);
    expect(switched.title).toBe('Ürünler');
    expect(await s.read(role('button', 'Sil'), 'count', undefined, o)).toBe(3);

    await expect(s.act({ action: 'switch_page', index: 4 }, o)).rejects.toThrow(
      /Sayfa 4 yok: 2 açık sayfa var/,
    );

    await s.act({ action: 'switch_page', index: 0 }, o);
    await s.act({ action: 'click', target: role('button', 'Çok sekme') }, o);
    const after = await s.observe(o);
    expect(after.pageCount).toBe(5);
    expect(s.logs().console.some((entry) => entry.text.includes('Sayfa sınırı (5)'))).toBe(true);
  });

  it('screenshot: PNG, tam sayfa görünüm alanından uzundur', async () => {
    s = await h.session();
    await s.open('/long', o);
    const view = await s.screenshot('Görünüm', false, o);
    const full = await s.screenshot('Tam sayfa', true, o);
    expect(view).toMatchObject({
      type: 'screenshot',
      title: 'Görünüm',
      mediaType: 'image/png',
      extension: 'png',
    });
    expect(view.data.subarray(1, 4).toString('latin1')).toBe('PNG');
    expect(view.data.readUInt32BE(20)).toBe(800);
    expect(full.data.readUInt32BE(20)).toBeGreaterThan(3000);
  });

  it('erişilemeyen adres ve uygulanamayan eylem anlaşılır hata verir', async () => {
    s = await h.session();
    await s.open('/list', o);
    await expect(
      s.act(
        { action: 'fill', target: role('button', 'Ekle'), value: 'x' },
        callOptions({}, { timeoutMs: 500 }),
      ),
    ).rejects.toThrow(/Eylem bu öğeye uygulanamaz \(Element is not an <input>/);
    await expect(s.act({ action: 'press', key: 'Olmayan' }, o)).rejects.toMatchObject({
      kind: 'invalid',
    });
    const dead = await h.session();
    const policy = h.sites.app.origin;
    await h.sites.app.close();
    try {
      await expect(dead.open('/list', o)).rejects.toThrow(
        new RegExp(`Sayfa açılamadı \\(net::ERR_CONNECTION_REFUSED\\): ${policy}/list`),
      );
    } finally {
      await dead.close();
    }
  });
});
