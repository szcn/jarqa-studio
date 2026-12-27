import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { BrowserSession } from '../src/execution/ports.ts';
import { callOptions, css, role, startHarness } from './browser-helpers.ts';
import type { Harness } from './browser-helpers.ts';

let h: Harness;
let s: BrowserSession;
const o = callOptions();
const out = () => s.read(css('#out'), 'text', undefined, o);
const blocked = () => s.logs().network.filter((entry) => entry.outcome === 'blocked');

beforeAll(async () => {
  h = await startHarness();
}, 30_000);
afterAll(async () => {
  await h.stop();
});
afterEach(async () => {
  await s.close();
});

describe('köken politikası', () => {
  it('izinsiz adrese open/goto gezinmeden reddedilir', async () => {
    s = await h.session();
    h.sites.other.hits.length = 0;
    await expect(s.open(`${h.sites.other.origin}/`, o)).rejects.toMatchObject({
      name: 'BrowserEngineError',
      kind: 'policy',
      message: expect.stringContaining('Adres ortam politikasında izinli değil') as string,
    });
    await expect(s.act({ action: 'goto', url: 'https://example.com/a' }, o)).rejects.toThrow(
      /izinli değil: https:\/\/example\.com/,
    );
    for (const url of [
      'file:///etc/passwd',
      'chrome://version',
      'about:config',
      'data:text/html,<h1>x</h1>',
      'javascript:alert(1)',
      'view-source:http://127.0.0.1/',
    ]) {
      await expect(s.open(url, o), url).rejects.toMatchObject({ kind: 'policy' });
    }
    expect(h.sites.other.hits).toEqual([]);
    expect((await s.open('about:blank', o)).url).toBe('about:blank');
    // Göreli adres ortam adresine göre çözülür.
    expect((await s.open('/list', o)).title).toBe('Ürünler');
  });

  it('sayfanın başlattığı izinsiz gezinme engellenir, sayfa yerinde kalır', async () => {
    s = await h.session();
    await s.open('/net', o);
    h.sites.other.hits.length = 0;
    await expect(
      s.act({ action: 'click', target: role('link', 'Dış bağlantı') }, o),
    ).rejects.toMatchObject({
      kind: 'policy',
      message: `Gezinme engellendi: ${h.sites.other.origin} ortam politikasında izinli değil.`,
    });
    expect(h.sites.other.hits).toEqual([]);
    const seen = await s.observe(o);
    expect(seen.url).toBe(`${h.sites.app.origin}/net`);
    expect(seen.title).toBe('Ağ');
    expect(seen.network).toContainEqual(
      expect.objectContaining({
        url: `${h.sites.other.origin}/`,
        outcome: 'blocked',
        status: null,
        resourceType: 'document',
      }),
    );
  });

  it('izinli adresten izinsiz kökene yönlendirme belgeyi açmaz', async () => {
    s = await h.session();
    await s.open('/net', o);
    h.sites.other.hits.length = 0;
    await expect(
      s.act({ action: 'click', target: role('link', 'Yönlendiren bağlantı') }, o),
    ).rejects.toMatchObject({ kind: 'policy' });
    const seen = await s.observe(o);
    expect(seen.title).not.toBe('Dış site');
    expect(seen.snapshot).not.toContain('Dış site');
    expect(blocked().some((entry) => entry.url === `${h.sites.other.origin}/`)).toBe(true);
    await expect(s.open('/redirect-out', o)).rejects.toMatchObject({ kind: 'policy' });
    expect((await s.observe(o)).snapshot).not.toContain('Dış site');
    expect(h.sites.other.hits).toEqual([]);
  });

  it('izinsiz kökene fetch ve websocket engellenir; bu makinenin ortam dışı portundaki durağan alt kaynak da (G-04)', async () => {
    s = await h.session();
    h.sites.other.hits.length = 0;
    await s.open('/net', o);
    const result = await s.act({ action: 'click', target: role('button', 'Dış istek') }, o);
    expect(await out()).toBe('dış istek başarısız');
    expect(result.wroteData).toBe(false);
    await s.act({ action: 'click', target: role('button', 'Soket aç') }, o);
    await s.act({ action: 'wait', until: 'visible', target: { locator: { text: 'soket' } } }, o);
    expect(await out()).not.toBe('soket açıldı');

    // `other` is a loopback port outside the environment: a blind GET to it (Studio's own
    // ports, another local service) is refused like a document; nothing reached it.
    expect(h.sites.other.hits).toEqual([]);
    expect(blocked()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: 'GET',
          url: `${h.sites.other.origin}/pixel.png`,
          resourceType: 'image',
          outcome: 'blocked',
        }),
        expect.objectContaining({
          method: 'GET',
          url: `${h.sites.other.origin}/api/data`,
          resourceType: 'fetch',
          status: null,
        }),
        expect.objectContaining({ resourceType: 'websocket', outcome: 'blocked' }),
      ]),
    );
    expect(blocked()).toHaveLength(3);
  });

  it('yazma izni yokken sayfanın yazma isteği ve form gönderimi engellenir', async () => {
    s = await h.session({ allowWrites: false });
    await s.open('/net', o);
    h.sites.app.hits.length = 0;
    const result = await s.act({ action: 'click', target: role('button', 'Gönder', true) }, o);
    expect(await out()).toBe('gönderilemedi');
    expect(result.wroteData).toBe(false);
    await expect(
      s.act({ action: 'click', target: role('button', 'Formu gönder') }, o),
    ).rejects.toThrow(/Gezinme engellendi: ortam salt okunur/);
    expect(h.sites.app.hits.filter((hit) => hit.startsWith('POST'))).toEqual([]);
    expect(blocked().map((entry) => `${entry.method} ${new URL(entry.url).pathname}`)).toEqual([
      'GET /pixel.png', // G-04: the page's image on a local port outside the environment
      'POST /api/items',
      'POST /api/form',
    ]);
    // Okuma serbesttir.
    expect((await s.open('/list', o)).title).toBe('Ürünler');
  });

  it('yazma izni varken istek gider ve wroteData işaretlenir', async () => {
    s = await h.session();
    await s.open('/net', o);
    const posted = await s.act({ action: 'click', target: role('button', 'Gönder', true) }, o);
    expect(await out()).toBe('durum 201');
    expect(posted.wroteData).toBe(true);
    const form = await s.act({ action: 'click', target: role('button', 'Formu gönder') }, o);
    expect(form.title).toBe('Gönderildi');
    expect(form.wroteData).toBe(true);
    // Only the page's image on a local port outside the environment (G-04).
    expect(blocked().map((entry) => entry.resourceType)).toEqual(['image']);
  });
});

describe('sırlar', () => {
  const SECRET = 'S3cret-Değer 42';
  const vault = callOptions({ token: SECRET, pw: 'dogru-parola' });

  function expectClean(value: unknown): void {
    const text = JSON.stringify(value, (_key, item: unknown) =>
      Buffer.isBuffer(item) || (item as { type?: string } | null)?.type === 'Buffer' ? '' : item,
    );
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(encodeURIComponent(SECRET));
    expect(text).not.toContain('S3cret');
  }

  it('fill değeri çözülür, sayfaya gerçek değer yazılır, hiçbir çıktıya sızmaz', async () => {
    s = await h.session();
    await s.open('/echo', vault);
    const filled = await s.act(
      { action: 'fill', target: { locator: { label: 'Not' } }, value: 'x {{secret:token}} y' },
      vault,
    );
    expectClean(filled);
    // Sayfa gerçek değeri aldı: doğrulama sır başvurusuyla geçer, okunan değer maskelidir.
    const check = await s.assert(
      { type: 'value', target: { locator: { label: 'Not' } }, expected: 'x {{secret:token}} y' },
      vault,
    );
    expect(check).toMatchObject({ status: 'passed', actual: 'x •••••• y' });
    const echoed = await s.assert(
      { type: 'text', target: css('#typed'), expected: 'yazılan: x {{secret:token}} y' },
      vault,
    );
    expect(echoed).toMatchObject({ status: 'passed', actual: 'yazılan: x •••••• y' });
    const wrong = await s.assert(
      { type: 'text', target: css('#typed'), expected: 'başka' },
      callOptions({}, { timeoutMs: 200 }),
    );
    expectClean({ ...wrong, screenshot: null });

    const seen = await s.observe(vault);
    expect(seen.snapshot).toContain('yazılan: x •••••• y');
    expect(seen.forms[0]?.value).toBe('x •••••• y');
    expect(seen.console.map((entry) => entry.text)).toEqual(['yazıldı x •••••• y']);
    expectClean(seen);
    expectClean(await s.read(css('#typed'), 'text', undefined, vault));
    expectClean(await s.read({ locator: { label: 'Not' } }, 'value', undefined, vault));
    expectClean(s.logs());
  });

  it('goto adresindeki sır çözülür; adres her yerde maskelidir', async () => {
    s = await h.session();
    const frames: string[] = [];
    s.onFrame((frame) => frames.push(frame.url));
    const opened = await s.open('/echo?t={{secret:token}}', vault);
    expect(opened.url).toBe(`${h.sites.app.origin}/echo?t=••••••`);
    const text = await s.read(css('#q'), 'text', undefined, vault);
    expect(text).toBe('sorgu: ?t=••••••');
    expectClean(opened);
    expectClean(await s.observe(vault));
    expectClean(s.logs());
    expectClean(frames);
    expectClean(s.frame()?.url);
    expectClean((await s.screenshot('x', false, vault)).metadata);
    expectClean(
      await s.assert({ type: 'url', expected: '/yok' }, callOptions({}, { timeoutMs: 200 })),
    );

    const error = await s
      .act(
        { action: 'click', target: { locator: { text: SECRET } } },
        callOptions({}, { timeoutMs: 200 }),
      )
      .catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('••••••');
    expectClean((error as Error).message);
    expectClean((error as { problem?: unknown }).problem);

    const denied = await s
      .open(`https://{{secret:token}}.example.com/`.replace(SECRET, 'x'), vault)
      .catch((caught: unknown) => caught as Error);
    expectClean((denied as Error).message);
  });

  it('bilinmeyen sır: çözücünün hatası olduğu gibi döner, eylem yapılmaz', async () => {
    s = await h.session();
    await s.open('/echo', vault);
    await expect(
      s.act(
        { action: 'fill', target: { locator: { label: 'Not' } }, value: '{{secret:yok}}' },
        vault,
      ),
    ).rejects.toThrow('Bilinmeyen sır: yok');
    expect(await s.read({ locator: { label: 'Not' } }, 'value', undefined, vault)).toBe('');
  });

  it('parola alanı doldurulursa iz kaydı hassas işaretlenir', async () => {
    s = await h.session({ config: { trace: true } });
    await s.open('/login', vault);
    await s.act(
      { action: 'fill', target: { locator: { label: 'E-posta' } }, value: 'a@b.co' },
      vault,
    );
    await s.act(
      { action: 'fill', target: { locator: { label: 'Parola' } }, value: '{{secret:pw}}' },
      vault,
    );
    const result = await s.act({ action: 'click', target: role('button', 'Giriş yap') }, vault);
    expect(result.title).toBe('Ürünler');
    const seen = await s.observe(vault);
    expect(JSON.stringify(seen)).not.toContain('dogru-parola');

    const { trace } = await s.close();
    expect(trace).toMatchObject({
      type: 'trace',
      mediaType: 'application/zip',
      extension: 'zip',
      sensitive: true,
    });
    expect(trace?.data.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(trace?.data.length).toBeGreaterThan(1000);
    // İkinci çağrı zararsızdır.
    expect((await s.close()).trace).toBe(trace);
  });

  it('düz metin parola da hassastır; parola yoksa iz hassas değildir; iz kapalıysa null', async () => {
    s = await h.session({ config: { trace: true } });
    await s.open('/login', o);
    await s.act(
      { action: 'fill', target: { locator: { label: 'Parola' } }, value: 'elle-yazılan' },
      o,
    );
    expect(await s.read({ locator: { label: 'Parola' } }, 'value', undefined, o)).toBe('••••••');
    expect(
      await s.assert(
        { type: 'value', target: { locator: { label: 'Parola' } }, expected: 'elle-yazılan' },
        o,
      ),
    ).toMatchObject({ status: 'passed', actual: '••••••' });
    expect((await s.close()).trace?.sensitive).toBe(true);

    const plain = await h.session({ config: { trace: true } });
    await plain.open('/list', o);
    await plain.act(
      { action: 'fill', target: { locator: { placeholder: 'Ara' } }, value: 'kalem' },
      o,
    );
    const closed = await plain.close();
    expect(closed.trace?.sensitive).toBe(false);
    expect(closed.trace?.data.subarray(0, 2).toString('latin1')).toBe('PK');

    const off = await h.session();
    await off.open('/list', o);
    expect((await off.close()).trace).toBeNull();
  });
});
