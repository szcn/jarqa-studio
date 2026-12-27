import { afterEach, describe, expect, it } from 'vitest';

import {
  callOptions,
  css,
  isProcessAlive,
  role,
  startHarness,
  waitFor,
} from './browser-helpers.ts';
import type { Harness } from './browser-helpers.ts';

let h: Harness | null = null;
const o = callOptions();

afterEach(async () => {
  await h?.stop();
  h = null;
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('hata bekleniyordu');
}

describe('oturum yalıtımı', () => {
  it('eşzamanlı iki oturum çerez ve yerel depoyu paylaşmaz; tek tarayıcı süreci', async () => {
    h = await startHarness();
    const [a, b, c] = await Promise.all([h.session(), h.session(), h.session()]);
    expect(h.engine.stats().sessions).toBe(3);
    const pid = h.engine.stats().browserPid;
    expect(pid).toBeGreaterThan(0);
    expect(isProcessAlive(pid ?? -1)).toBe(true);

    await Promise.all([a.open('/store?set=bir', o), b.open('/store?set=iki', o)]);
    await Promise.all([a.open('/store', o), b.open('/store', o), c.open('/store', o)]);
    const who = { locator: { css: '#who' } };
    expect(await a.read(who, 'text', undefined, o)).toBe('çerez=sid=bir depo=bir');
    expect(await b.read(who, 'text', undefined, o)).toBe('çerez=sid=iki depo=iki');
    expect(await c.read(who, 'text', undefined, o)).toBe('çerez=yok depo=yok');

    expect(await a.cookieHeader('/store')).toBe('sid=bir');
    expect(await b.cookieHeader(`${h.sites.app.origin}/x`)).toBe('sid=iki');
    expect(await c.cookieHeader('/store')).toBeNull();
    expect(await a.cookieHeader(`${h.sites.other.origin}/`)).toBeNull();

    await a.close();
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(false);
    expect(h.engine.stats()).toEqual({ sessions: 2, browserPid: pid });
    expect(await a.cookieHeader('/store')).toBeNull();
    // Kapanan oturum ötekini etkilemez.
    expect(await b.read(who, 'text', undefined, o)).toBe('çerez=sid=iki depo=iki');
  });
});

describe('iptal', () => {
  it('süren gezinme iptal edilince hemen AbortError; oturum kullanılabilir kalır', async () => {
    h = await startHarness();
    const s = await h.session();
    await s.open('/list', o);
    const controller = new AbortController();
    const started = Date.now();
    const pending = rejection(s.open('/hang', { ...o, signal: controller.signal }));
    setTimeout(() => controller.abort(), 200);
    const error = await pending;
    expect(error.name).toBe('AbortError');
    expect(Date.now() - started).toBeLessThan(1500);
    expect(s.closed).toBe(false);

    const next = await s.open('/dialog', o);
    expect(next.title).toBe('İletişim');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('öğe beklerken, doğrularken ve gözlerken iptal; önceden iptal edilmiş sinyal', async () => {
    h = await startHarness();
    const s = await h.session();
    await s.open('/slow', o);
    const abortAfter = (ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return { ...o, signal: controller.signal };
    };

    let started = Date.now();
    const click = await rejection(
      s.act({ action: 'click', target: role('button', 'Hiç etkin değil') }, abortAfter(150)),
    );
    expect(click.name).toBe('AbortError');
    expect(Date.now() - started).toBeLessThan(1000);

    started = Date.now();
    const assertion = await rejection(
      s.assert({ type: 'text', target: css('#state'), expected: 'olmayacak' }, abortAfter(150)),
    );
    expect(assertion.name).toBe('AbortError');
    expect(Date.now() - started).toBeLessThan(1000);

    const missing = await rejection(
      s.read(role('button', 'Yok'), 'text', undefined, abortAfter(100)),
    );
    expect(missing.name).toBe('AbortError');

    const aborted = { ...o, signal: AbortSignal.abort() };
    for (const call of [
      () => s.open('/list', aborted),
      () => s.observe(aborted),
      () => s.act({ action: 'reload' }, aborted),
      () => s.assert({ type: 'title', expected: 'Yavaş' }, aborted),
      () => s.read(css('#state'), 'text', undefined, aborted),
      () => s.screenshot('x', false, aborted),
    ]) {
      expect((await rejection(call())).name).toBe('AbortError');
    }

    // İptaller sayfayı bozmadı: sıradaki çağrılar beklemeden çalışır.
    started = Date.now();
    expect(await s.read(css('#state'), 'text', undefined, o)).toBe('bekliyor');
    expect((await s.observe(o)).title).toBe('Yavaş');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('kapanış', () => {
  it('süren eylem varken close() takılmaz; sonraki çağrılar kapalı hatası verir', async () => {
    h = await startHarness();
    const s = await h.session({ config: { trace: true } });
    await s.open('/list', o);
    const pending = rejection(s.open('/hang', o));
    const waiting = rejection(s.act({ action: 'click', target: role('button', 'Kaydet') }, o));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const started = Date.now();
    const { trace } = await s.close();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(trace?.data.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(s.closed).toBe(true);
    expect(await pending).toMatchObject({ name: 'BrowserEngineError', kind: 'closed' });
    expect(await waiting).toMatchObject({ name: 'BrowserEngineError', kind: 'closed' });
    expect(Date.now() - started).toBeLessThan(5000);

    expect(await rejection(s.observe(o))).toMatchObject({ kind: 'closed' });
    expect(await rejection(s.open('/list', o))).toMatchObject({
      message: 'Tarayıcı oturumu kapalı.',
    });
    expect((await s.close()).trace).toBe(trace);
    expect(s.logs().network.length).toBeGreaterThan(0);
    expect(h.engine.stats().sessions).toBe(0);
  });

  it('shutdown bütün oturumları ve tarayıcı sürecini kapatır', async () => {
    h = await startHarness();
    const a = await h.session();
    const b = await h.session();
    await a.open('/list', o);
    const pid = h.engine.stats().browserPid ?? -1;
    expect(isProcessAlive(pid)).toBe(true);

    await h.engine.shutdown();
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(true);
    expect(h.engine.stats()).toEqual({ sessions: 0, browserPid: null });
    expect(await waitFor(() => !isProcessAlive(pid), 5000)).toBe(true);
    // İkinci çağrı zararsızdır.
    await h.engine.shutdown();

    // Motor yeniden kullanılabilir: yeni süreç başlar.
    const again = await h.session();
    expect((await again.open('/list', o)).title).toBe('Ürünler');
    const nextPid = h.engine.stats().browserPid ?? -1;
    expect(nextPid).not.toBe(pid);
    await h.engine.shutdown();
    expect(await waitFor(() => !isProcessAlive(nextPid), 5000)).toBe(true);
  });

  it('son oturum kapanınca tarayıcı boşta kalma süresi sonunda kapanır; yeni oturum süreyi iptal eder', async () => {
    h = await startHarness({ idleCloseMs: 400 });
    const first = await h.session();
    const pid = h.engine.stats().browserPid ?? -1;
    await first.close();
    expect(h.engine.stats()).toEqual({ sessions: 0, browserPid: pid });

    // Süre dolmadan açılan oturum aynı süreci kullanır ve kapanmayı iptal eder.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await h.session();
    expect(h.engine.stats().browserPid).toBe(pid);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(isProcessAlive(pid)).toBe(true);
    expect((await second.open('/list', o)).title).toBe('Ürünler');

    await second.close();
    expect(await waitFor(() => !isProcessAlive(pid), 5000)).toBe(true);
    expect(h.engine.stats().browserPid).toBeNull();

    const third = await h.session();
    expect(h.engine.stats().browserPid).not.toBe(pid);
    expect((await third.open('/list', o)).title).toBe('Ürünler');
  });
});
