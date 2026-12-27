/**
 * İnceleme bulgularının düzeltmeleri: oturum durumu aktarımı, hassas oturum bayrağı, boş
 * doğrulamalar, düzenli ifade yalıtımı, indirme tavanları, yönlendirme bekçisinin kapalı kalması.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BrowserEngineError } from '../src/execution/browser/index.ts';
import { MAX_REGEX_LENGTH, RegexRunner } from '../src/execution/browser/regex-runner.ts';
import {
  readZipEntries,
  redactZip,
  writeZipEntries,
} from '../src/execution/browser/trace-redact.ts';
import type { OriginPolicy } from '../src/execution/ports.ts';
import { callOptions, css, role, startHarness, waitFor } from './browser-helpers.ts';
import type { Harness } from './browser-helpers.ts';

let h: Harness;
/** true iken yönlendirme bekçisi için CDP oturumu açılamaz. */
let failCdp = false;
const o = callOptions();
const brief = callOptions({}, { timeoutMs: 400 });
const MAX_RETAINED = 3;
const MAX_TOTAL_BYTES = 200_000;

beforeAll(async () => {
  h = await startHarness({
    downloadLimits: { maxRetained: MAX_RETAINED, maxTotalBytes: MAX_TOTAL_BYTES },
    openCdp: (context, page) =>
      failCdp ? Promise.reject(new Error('CDP açılamadı')) : context.newCDPSession(page),
  });
}, 30_000);
afterAll(async () => {
  await h.stop();
});

describe('oturum durumu aktarımı', () => {
  it('storageState çerezleri ve localStorage’ı bellekte verir; yeni oturum onunla açılır', async () => {
    const first = await h.session();
    await first.open('/store?set=ali', o);
    const state = (await first.storageState()) as {
      cookies: { name: string; value: string }[];
      origins: { origin: string; localStorage: { name: string; value: string }[] }[];
    };
    expect(state.cookies).toContainEqual(expect.objectContaining({ name: 'sid', value: 'ali' }));
    expect(state.origins).toContainEqual({
      origin: h.sites.app.origin,
      localStorage: [{ name: 'who', value: 'ali' }],
    });
    // Diske hiçbir şey yazılmadı.
    const runDir = path.join(h.workDir, 'run-1');
    expect(existsSync(runDir) ? readdirSync(runDir) : []).toEqual([]);

    const plain = await h.session();
    await plain.open('/store', o);
    expect(await plain.read(css('#who'), 'text', undefined, o)).toBe('çerez=yok depo=yok');

    const seeded = await h.session({ storageState: state, config: { trace: true } });
    await seeded.open('/store', o);
    expect(await seeded.read(css('#who'), 'text', undefined, o)).toBe('çerez=sid=ali depo=ali');
    expect(await seeded.cookieHeader('/store')).toBe('sid=ali');
    // Aktarılan durum sır kullanımı sayılmaz; ama iz kaydı oturum çerezini taşır.
    expect(seeded.sensitive).toBe(false);
    expect((await seeded.close()).trace?.sensitive).toBe(true);

    await first.close();
    await expect(first.storageState()).rejects.toMatchObject({ kind: 'closed' });
    await plain.close();
  });

  it('geçersiz oturum durumu ve dosya yolu reddedilir', async () => {
    for (const bad of ['/tmp/state.json', { cookies: 'x' }, null, 5]) {
      const failure = await h.session({ storageState: bad }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(BrowserEngineError);
      expect(failure).toMatchObject({ kind: 'invalid' });
    }
    expect(h.engine.stats().sessions).toBe(0);
  });
});

describe('hassas oturum bayrağı', () => {
  it('sır çözülünce true olur', async () => {
    const s = await h.session();
    expect(s.sensitive).toBe(false);
    await s.open('/echo', o);
    await s.act({ action: 'fill', target: role('textbox', 'Not'), value: 'düz metin' }, o);
    expect(s.sensitive).toBe(false);
    await s.act(
      { action: 'fill', target: role('textbox', 'Not'), value: '{{secret:NOT}}' },
      callOptions({ NOT: 'gizli-not-41' }),
    );
    expect(s.sensitive).toBe(true);
    await s.close();
    expect(s.sensitive).toBe(true);
  });

  it('çözülen sır iz kaydı arşivine yazılmaz (eylem girdisi, anlık görüntü, istek gövdesi)', async () => {
    const SECRET = 'gizli-Not-4177/a+b';
    const s = await h.session({ config: { trace: true } });
    await s.open('/echo', o);
    await s.act(
      { action: 'fill', target: role('textbox', 'Not'), value: '{{secret:NOT}}' },
      callOptions({ NOT: SECRET }),
    );
    await s.observe(o);
    const { trace } = await s.close();
    expect(trace?.sensitive).toBe(true);
    const entries = readZipEntries(trace!.data)!;
    expect(entries.length).toBeGreaterThan(1);
    const forms = [
      SECRET,
      encodeURIComponent(SECRET),
      JSON.stringify(SECRET).slice(1, -1),
      Buffer.from(SECRET).toString('base64'),
    ];
    for (const entry of entries)
      for (const form of forms)
        expect(entry.data.includes(form), entry.name.toString()).toBe(false);
    // Değerin yeri maskeyle duruyor: iz kaydı gerçekten o eylemi taşıyordu.
    expect(entries.some((entry) => entry.data.includes('••••••'))).toBe(true);
  });

  it('redactZip: her biçimi siler, sıkıştırmayı korur; okunamayan arşiv için null döner', () => {
    const zip = writeZipEntries([
      {
        name: Buffer.from('trace.trace'),
        method: 8,
        flags: 0x0808,
        time: 0,
        date: 0x21,
        externalAttributes: 0,
        data: Buffer.from('{"value":"abc\\"def"} abc%22def YWJjImRlZg== abc"def '.repeat(50)),
      },
      {
        name: Buffer.from('resources/x'),
        method: 0,
        flags: 0,
        time: 0,
        date: 0x21,
        externalAttributes: 0,
        data: Buffer.from('dokunulmaz'),
      },
    ])!;
    const forms = ['abc"def', 'abc\\"def', 'abc%22def', 'YWJjImRlZg==', 'YWJjImRlZg'];
    const out = redactZip(zip, forms, '***')!;
    const [first, second] = readZipEntries(out)!;
    expect(first!.data.toString()).toBe('{"value":"***"} *** *** *** '.repeat(50));
    expect(first!.method).toBe(8);
    expect(second!.data.toString()).toBe('dokunulmaz');
    expect(redactZip(zip, [], '***')).toBe(zip);
    expect(redactZip(Buffer.from('zip değil'), forms, '***')).toBeNull();
    expect(redactZip(zip.subarray(0, zip.length - 30), forms, '***')).toBeNull();
  });

  it('parola alanı doldurulunca true olur', async () => {
    const s = await h.session();
    await s.open('/login', o);
    await s.act({ action: 'fill', target: css('#email'), value: 'a@b.co' }, o);
    expect(s.sensitive).toBe(false);
    await s.act({ action: 'fill', target: css('#pw'), value: 'elle-yazilan' }, o);
    expect(s.sensitive).toBe(true);
    await s.close();
  });

  it('sır içeren doğrulama da oturumu hassas yapar', async () => {
    const s = await h.session();
    await s.open('/list', o);
    const outcome = await s.assert(
      { type: 'text', target: role('heading', 'Ürünler'), expected: '{{secret:AD}}' },
      callOptions({ AD: 'Ürünler' }),
    );
    expect(outcome.status).toBe('passed');
    expect(s.sensitive).toBe(true);
    await s.close();
  });
});

describe('boş doğrulamalar geçmez', () => {
  it('boş beklenen değerle contains/regex ve "en az 0" teknik hatadır', async () => {
    const s = await h.session();
    await s.open('/list', o);
    const heading = role('heading', 'Ürünler');
    const vacuous = [
      { type: 'text', target: heading, expected: '', match: 'contains' },
      { type: 'text', target: heading, expected: '  \n ', match: 'contains' },
      { type: 'text', target: heading, expected: '', match: 'regex' },
      { type: 'url', expected: '', match: 'contains' },
      { type: 'url', expected: ' ', match: 'regex' },
      { type: 'count', target: role('button', 'Sil'), expected: 0, compare: 'gte' },
      { type: 'count', target: role('button', 'Hiç yok'), expected: 0, compare: 'gte' },
    ] as const;
    for (const spec of vacuous) {
      const outcome = await s.assert(spec, o);
      expect(outcome, JSON.stringify(spec)).toMatchObject({ status: 'error', actual: null });
      expect(outcome.reason).toMatch(/^Doğrulama tanımı geçersiz: .*hiçbir şeyi sınamaz/);
      expect(outcome.screenshot).not.toBeNull();
    }
    // Her metinle eşleşen desenler de aynı sonucu verir.
    for (const pattern of ['.*', 'x?', '(?:)', '\\s*']) {
      const text = await s.assert(
        { type: 'text', target: heading, expected: pattern, match: 'regex' },
        o,
      );
      expect(text, pattern).toMatchObject({ status: 'error' });
      expect(text.reason).toContain('her metinle eşleşiyor');
      const url = await s.assert({ type: 'url', expected: pattern, match: 'regex' }, o);
      expect(url, pattern).toMatchObject({ status: 'error' });
    }
    await s.close();
  });

  it('anlamlı karşılıkları eskisi gibi çalışır', async () => {
    const s = await h.session();
    await s.open('/regex', o);
    // Boş metne eşitlik ve yalnız boş metni kabul eden desen gerçek bir sınamadır.
    expect(await s.assert({ type: 'text', target: css('#empty'), expected: '' }, o)).toMatchObject({
      status: 'passed',
    });
    expect(
      await s.assert({ type: 'text', target: css('#empty'), expected: '^$', match: 'regex' }, o),
    ).toMatchObject({ status: 'passed' });
    expect(
      await s.assert({ type: 'text', target: css('#long'), expected: '^$', match: 'regex' }, brief),
    ).toMatchObject({ status: 'failed' });
    expect(
      await s.assert({ type: 'count', target: css('p'), expected: 2, compare: 'gte' }, o),
    ).toMatchObject({ status: 'passed', actual: 2 });
    expect(
      await s.assert({ type: 'count', target: css('table'), expected: 0, compare: 'lte' }, o),
    ).toMatchObject({ status: 'passed', actual: 0 });
    expect(await s.assert({ type: 'count', target: css('table'), expected: 0 }, o)).toMatchObject({
      status: 'passed',
    });
    expect(await s.assert({ type: 'hidden', target: css('table') }, o)).toMatchObject({
      status: 'passed',
      actual: 'absent',
    });
    expect(await s.assert({ type: 'url', expected: '/regex$', match: 'regex' }, o)).toMatchObject({
      status: 'passed',
    });
    await s.close();
  });
});

describe('düzenli ifade yalıtımı', () => {
  it('geri izlemesi patlayan desen sunucuyu kilitlemez; doğrulama süresinde hatayla biter', async () => {
    const s = await h.session();
    await s.open(`/regex?q=${'a'.repeat(60)}!`, o);

    // Olay döngüsü yanıt veriyor mu: 10 ms'lik sayaç doğrulama boyunca işlemeli.
    let ticks = 0;
    let longestGap = 0;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
      ticks += 1;
    }, 10);
    const started = Date.now();
    let outcome;
    let urlOutcome;
    try {
      outcome = await s.assert(
        { type: 'text', target: css('#long'), expected: '(a+)+$', match: 'regex' },
        brief,
      );
      urlOutcome = await s.assert({ type: 'url', expected: '(a+)+$', match: 'regex' }, brief);
    } finally {
      clearInterval(timer);
    }
    const elapsed = Date.now() - started;

    expect(outcome).toMatchObject({ status: 'error', actual: null, expected: '(a+)+$' });
    expect(outcome.reason).toMatch(/Düzenli ifade 400 ms içinde değerlendirilemedi/);
    expect(urlOutcome).toMatchObject({ status: 'error' });
    expect(urlOutcome.reason).toContain('Düzenli ifade');
    // İki doğrulama: her biri 400 ms + ekran görüntüsü.
    expect(elapsed).toBeLessThan(4000);
    expect(ticks).toBeGreaterThan(20);
    expect(longestGap).toBeLessThan(300);

    // Sonlandırılan iş parçacığının yerine yenisi gelir; oturum kullanılmaya devam eder.
    expect(
      await s.assert(
        { type: 'text', target: css('#long'), expected: '^a{60}!$', match: 'regex' },
        o,
      ),
    ).toMatchObject({ status: 'passed' });
    await s.close();
  });

  it('500 karakterden uzun ve bozuk desen reddedilir', async () => {
    const s = await h.session();
    await s.open('/regex', o);
    const long = await s.assert(
      { type: 'text', target: css('#long'), expected: 'a'.repeat(501), match: 'regex' },
      o,
    );
    expect(long).toMatchObject({ status: 'error' });
    expect(long.reason).toContain(`en çok ${MAX_REGEX_LENGTH} karakter`);
    const longUrl = await s.assert({ type: 'url', expected: 'b'.repeat(501), match: 'regex' }, o);
    expect(longUrl).toMatchObject({ status: 'error' });
    const broken = await s.assert(
      { type: 'text', target: css('#long'), expected: '(a', match: 'regex' },
      o,
    );
    expect(broken).toMatchObject({ status: 'error' });
    expect(broken.reason).toContain('Düzenli ifade geçersiz');
    expect(
      await s.assert(
        { type: 'text', target: css('#long'), expected: `a{60}${'!'.repeat(1)}`, match: 'regex' },
        o,
      ),
    ).toMatchObject({ status: 'passed' });
    await s.close();
  });

  it('RegexRunner: süre aşımından sonra sıradaki iş etkilenmez, kapanınca reddeder', async () => {
    const runner = new RegexRunner();
    const hung = runner.test('(a+)+$', `${'a'.repeat(60)}!`, 100);
    const next = runner.test('^b+$', 'bbb', 1000);
    await expect(hung).rejects.toMatchObject({ kind: 'timeout' });
    await expect(next).resolves.toEqual({ ok: true, vacuous: false });
    await expect(runner.test('.*', 'x', 1000)).resolves.toEqual({ ok: true, vacuous: true });
    runner.dispose();
    await expect(runner.test('a', 'a', 1000)).rejects.toMatchObject({ kind: 'closed' });
  });
});

describe('indirme tavanları', () => {
  interface Internals {
    held: unknown[];
    downloadBytes: number;
  }
  const warnings = (s: { logs(): { console: { level: string; text: string }[] } }): string[] =>
    s
      .logs()
      .console.filter((entry) => entry.level === 'warning')
      .map((entry) => entry.text);

  it('tek eylemde çok indirme: ilki alınır, fazlası iptal edilip not düşülür, bellek boşalır', async () => {
    const s = await h.session();
    await s.open('/multi', o);
    const result = await s.act({ action: 'click', target: role('button', 'Hepsini indir') }, o);
    expect(result.download).toMatchObject({ type: 'download', title: 'rapor.csv' });
    expect(result.download?.data.toString('utf8')).toBe('ad,adet\nkalem,3\n');
    // Geç başlayan indirme varsa sıradaki eylem onu da bırakır.
    await s.act({ action: 'scroll', to: 'top' }, o);

    const internals = s as unknown as Internals;
    expect(internals.held).toEqual([]);
    expect(internals.downloadBytes).toBe(0);
    const notes = warnings(s);
    const cancelled = notes.filter((text) => text.includes(`İndirme sınırı (${MAX_RETAINED})`));
    const dropped = notes.filter(
      (text) => text.includes('yalnız ilki alındı') || text.includes('hiçbir eyleme bağlanmadı'),
    );
    expect(cancelled.length).toBeGreaterThanOrEqual(1);
    expect(cancelled.length + dropped.length).toBe(7);
    expect(cancelled[0]).toContain('rapor.csv');
    await s.close();
  });

  it('toplam bayt tavanını aşan indirme tutulmaz; eylem hatayla biter', async () => {
    const s = await h.session();
    await s.open('/multi', o);
    const failure = await s
      .act({ action: 'click', target: role('button', 'Büyük indir') }, o)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BrowserEngineError);
    expect(failure).toMatchObject({ kind: 'navigation' });
    expect((failure as Error).message).toContain(`indirme tavanı ${MAX_TOTAL_BYTES} bayt`);
    const internals = s as unknown as Internals;
    expect(internals.held).toEqual([]);
    expect(internals.downloadBytes).toBe(0);
    // Oturum kullanılabilir kalır; küçük indirme yine alınır.
    await s.open('/files', o);
    const ok = await s.act({ action: 'click', target: role('link', 'Rapor indir') }, o);
    expect(ok.download?.title).toBe('rapor.csv');
    expect(internals.held).toEqual([]);
    expect(internals.downloadBytes).toBe(0);
    await s.close();
  });
});

describe('yönlendirme bekçisi', () => {
  it('kurulamazsa istek gönderilmez (politika hatası); kurulabilince oturum çalışır', async () => {
    failCdp = true;
    const before = h.sites.app.hits.length;
    let s;
    try {
      s = await h.session();
      const failure = await s.open('/list', o).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(BrowserEngineError);
      expect(failure).toMatchObject({ kind: 'policy' });
      expect((failure as Error).message).toContain('yönlendirme denetimi kurulamadı');
      expect(h.sites.app.hits.slice(before)).toEqual([]);
      expect(s.logs().network).toContainEqual(
        expect.objectContaining({ outcome: 'blocked', resourceType: 'document', status: null }),
      );
    } finally {
      failCdp = false;
    }
    const opened = await s.open('/list', o);
    expect(opened.title).toBe('Ürünler');
    await s.close();
  });

  it.each([
    ['tek süreçte', false],
    ['ayrı süreçteki (OOPIF) çerçevede', true],
  ])('alt çerçevelerdeki isteklerin yönlendirmesi de denetlenir: %s', async (_name, isolated) => {
    // Site yalıtımı açıkken site dışı çerçeve ayrı CDP hedefidir: kendi bekçisi kurulmalı.
    const frameSessions: string[] = [];
    const site = isolated
      ? await startHarness({
          launchArgs: ['--site-per-process'],
          openCdp: async (context, target) => {
            const cdp = await context.newCDPSession(target);
            if ('parentFrame' in target) frameSessions.push(target.url());
            return cdp;
          },
        })
      : h;
    try {
      const frameOrigin = `http://localhost:${new URL(site.sites.app.origin).port}`;
      const policy: OriginPolicy = {
        allows: (url) => [site.sites.app.origin, frameOrigin].includes(new URL(url).origin),
        allowsStatic: (url) => [site.sites.app.origin, frameOrigin].includes(new URL(url).origin),
        allowWrites: true,
        baseUrl: site.sites.app.origin,
      };
      const s = await site.session({ policy });
      const otherBefore = site.sites.other.hits.length;
      const appBefore = site.sites.app.hits.length;
      await s.open('/frame-host', o);
      const hits = (): string[] => site.sites.app.hits.slice(appBefore);
      // Çerçevelerin kendi izinli istekleri geçer (bekçi kurulabildi), yönlendirme adımı geçmez.
      expect(
        await waitFor(() => hits().filter((hit) => hit === 'GET /redirect-api').length === 2),
      ).toBe(true);
      expect(hits().filter((hit) => hit === 'GET /frame-data')).toHaveLength(2);
      const target = `${site.sites.other.origin}/api/data`;
      const blockedCount = (): number =>
        s.logs().network.filter((e) => e.outcome === 'blocked' && e.url === target).length;
      expect(await waitFor(() => blockedCount() === 2)).toBe(true);
      expect(site.sites.other.hits.slice(otherBefore)).toEqual([]);
      // Site dışı çerçeve yeniden yüklenince (aynı hedef, yeni belge) bekçi yeniden kurulur.
      await s.act({ action: 'reload' }, o);
      expect(
        await waitFor(() => hits().filter((hit) => hit === 'GET /redirect-api').length === 4),
      ).toBe(true);
      await s.act({ action: 'wait', until: 'network_idle' }, o);
      expect(site.sites.other.hits.slice(otherBefore)).toEqual([]);
      if (isolated) {
        expect(frameSessions.length).toBeGreaterThanOrEqual(2);
        expect(new Set(frameSessions)).toEqual(new Set([`${frameOrigin}/frame-inner`]));
      }
      await s.close();
    } finally {
      if (isolated) await site.stop();
    }
  });
});
