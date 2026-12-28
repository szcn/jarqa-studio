/**
 * K-358: kişisel MCP anahtarı → Studio kullanıcısı, "Claude hesabını bağla" kartı ve yedek sayfa.
 * Sahte bir Studio'ya karşı HTTP; kartın görünümü gerçek tarayıcıda, ana pencereyi taklit eden
 * bir sayfayla sınanır. Bütün değerler sentetiktir.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ACCOUNT_CARD_HTML,
  ACCOUNT_CARD_URI,
  AccountTickets,
  accountView,
} from '../src/account-card.js';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';
import { keyDigest, keysFromFile, newKey, parseKeys, userOfKey } from '../src/personal-keys.js';
import { MCP_APP_MIME } from '../src/question-card.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const SECRET = 'test-ortak-sir-0123456789abcdef';
const ALICE_KEY = newKey();
const BOB_KEY = newKey();
const ALICE = 'ayse.yilmaz@example.test';
const BOB = 'bora@example.test';
const JETON = `sk-ant-oat01-${'SenteticJeton_'.repeat(4)}abc`;
const DAY = 86_400_000;

interface Seen {
  method: string;
  path: string;
  user: string | null;
  secret: string | null;
  body: Json | null;
}
let seen: Seen[] = [];
/** Sahte Studio'nun bildiği hesaplar: kullanıcı → bitiş. */
let accounts = new Map<string, string>();
/** Sahte Studio ortak sırrı tanıyor mu. */
let studioKnowsSecret = true;
let studio: Server;
let mcp: Server;
let base = '';
let browser: Browser | null = null;

const one = (h: IncomingHttpHeaders, name: string): string | null =>
  typeof h[name] === 'string' ? (h[name] as string) : null;

beforeAll(async () => {
  studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const named = one(req.headers, 'x-studio-delegate-user');
      const secret = one(req.headers, 'x-studio-delegate-secret');
      const body = raw ? (JSON.parse(raw) as Json) : null;
      seen.push({ method: req.method ?? '', path: p, user: named, secret, body });
      const user = studioKnowsSecret && secret === SECRET ? named : null;
      const status = (u: string) =>
        accounts.has(u)
          ? { state: 'connected', savedAt: null, expiresAt: accounts.get(u), lastUsedAt: null }
          : { state: 'absent', savedAt: null, expiresAt: null, lastUsedAt: null };
      if (p === '/api/me')
        return json({
          mode: 'local',
          identity: { required: false, present: user !== null, user: user ? { id: user } : null },
          provider: {
            tokenRequired: user !== null,
            tokenPresent: user !== null && accounts.has(user),
            account: user ? status(user) : null,
          },
        });
      if (p === '/api/me/claude-account') {
        if (user === null) return json({ error: { message: 'yok' } }, 404);
        if (req.method === 'DELETE') {
          accounts.delete(user);
          res.writeHead(204);
          return res.end();
        }
        const token = String(body?.token ?? '');
        const refuse = (message: string) =>
          json(
            { error: { code: 'validation_failed', details: [{ path: 'body.token', message }] } },
            400,
          );
        if (token.startsWith('sk-ant-api')) return refuse('api_key');
        if (!token.startsWith('sk-ant-oat')) return refuse('malformed');
        if (token.includes('REDDEDILEN')) return refuse('rejected');
        accounts.set(user, new Date(Date.now() + 365 * DAY).toISOString());
        return json(status(user));
      }
      if (p === '/api/conversations' && req.method === 'POST')
        return json({ conversation: { id: 'c1' } }, 202);
      if (p === '/api/conversations/c1/messages') return json({ userMessage: { id: 'm1' } }, 202);
      if (p === '/api/test-runs') return json({ items: [{ id: 'r1', conversationId: 'c1' }] });
      json({ error: { message: 'yok' } }, 404);
    });
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  mcp = createServer(
    createApp({
      studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
      token: TOKEN,
      timeoutMs: 5000,
      publicBase: 'https://rapor.ornek.invalid',
      linkTtlSec: 3600,
      mediaTtlSec: 3600,
      identitySecret: SECRET,
      personalKeys: () => [
        { user: ALICE, sha256: keyDigest(ALICE_KEY), role: 'admin' },
        { user: BOB, sha256: keyDigest(BOB_KEY), role: 'admin' },
      ],
    }),
  );
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
  try {
    browser = await chromium.launch();
  } catch {
    browser = null; // tarayıcı kurulu değilse görünüm sınaması atlanır
  }
});

afterAll(async () => {
  await browser?.close();
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
});

beforeEach(() => {
  seen = [];
  accounts = new Map();
  studioKnowsSecret = true;
});

async function post(key: string, method: string, params: object) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const raw = await res.text();
  return { status: res.status, raw };
}
async function rpc(key: string, method: string, params: object): Promise<Json> {
  const { raw } = await post(key, method, params);
  const line = /^data: (.*)$/m.exec(raw);
  return JSON.parse(line ? line[1]! : raw).result;
}
const call = (key: string, name: string, args: object = {}) =>
  rpc(key, 'tools/call', { name, arguments: args });
const textOf = (result: Json): string =>
  (result.content as Json[]).map((c) => String(c.text ?? '')).join('\n');
const RUN = { criterion: 'Giriş sayfası açılır', environment: 'test' };

describe('kişisel anahtar dosyası', () => {
  it('yalnız özet tutar; bozuk girdiyi reddeder; anahtarı sahibine eşler', () => {
    const keys = parseKeys(
      JSON.stringify([{ user: ' Ayse@Example.Test ', sha256: keyDigest('a') }]),
    );
    expect(keys).toEqual([{ user: 'ayse@example.test', sha256: keyDigest('a'), role: 'admin' }]);
    expect(userOfKey(keys, 'a')).toBe('ayse@example.test');
    expect(userOfKey(keys, 'b')).toBeNull();
    expect(userOfKey([], 'a')).toBeNull();
    expect(() => parseKeys('{}')).toThrow();
    expect(() => parseKeys(JSON.stringify([{ user: 'a b', sha256: keyDigest('a') }]))).toThrow();
    expect(() => parseKeys(JSON.stringify([{ user: 'a', sha256: 'a' }]))).toThrow();
    expect(() =>
      parseKeys(
        JSON.stringify([
          { user: 'a', sha256: keyDigest('a') },
          { user: 'b', sha256: keyDigest('a') },
        ]),
      ),
    ).toThrow();
    expect(newKey()).toMatch(/^jsk_[A-Za-z0-9_-]{43}$/);
  });

  it('dosya değişince yeniden okunur; dosya yoksa liste boştur; bozulursa son geçerli liste kalır', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'studio-mcp-keys-')), 'keys.json');
    const errors: string[] = [];
    const keys = keysFromFile(file, (m) => errors.push(m));
    expect(keys()).toEqual([]);
    writeFileSync(file, JSON.stringify([{ user: 'a', sha256: keyDigest('k1') }]));
    expect(userOfKey(keys(), 'k1')).toBe('a');
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(file, 'bozuk');
    expect(userOfKey(keys(), 'k1')).toBe('a');
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain(keyDigest('k1'));
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(file, JSON.stringify([{ user: 'b', sha256: keyDigest('k2') }]));
    expect(userOfKey(keys(), 'k1')).toBeNull();
    expect(userOfKey(keys(), 'k2')).toBe('b');
  });
});

describe('hesap durumu metni', () => {
  it('bağlıyken bitişi, 30 gün kala uyarıyı verir; jeton içermez', () => {
    const now = Date.parse('2026-12-27T12:00:00.000Z');
    const far = accountView({ state: 'connected', expiresAt: '2027-12-27T12:00:00.000Z' }, now);
    expect(far.statusText).toBe('bağlandı · 27.12.2027 tarihine kadar');
    expect(far.warning).toBeNull();
    const near = accountView({ state: 'connected', expiresAt: '2027-01-26T12:00:00.000Z' }, now);
    expect(near.daysLeft).toBe(30);
    expect(near.warning).toContain('30 gün');
    expect(
      accountView({ state: 'connected', expiresAt: '2027-01-27T12:00:00.000Z' }, now).warning,
    ).toBeNull();
    expect(accountView(null).statusText).toBe('bağlı değil');
    expect(accountView({ state: 'rejected', expiresAt: null }).statusText).toContain('reddetti');
  });
});

describe('kişisel anahtarla bağlanan kişi', () => {
  it('bilinmeyen anahtar reddedilir; ortak anahtar eskisi gibi çalışır ve kimseyi adlandırmaz', async () => {
    expect((await post(newKey(), 'tools/list', {})).status).toBe(401);
    const started = JSON.parse(textOf(await call(TOKEN, 'run_test', RUN)));
    expect(started.conversationId).toBe('c1');
    expect(seen.every((s) => s.user === null && s.secret === null)).toBe(true);
    expect(seen.some((s) => s.path === '/api/me')).toBe(false);
    const info = await call(TOKEN, 'connect_claude_account');
    expect(info.structuredContent.personal).toBe(false);
    expect((await call(TOKEN, 'save_claude_account', { token: JETON })).isError).toBe(true);
    expect(seen.some((s) => s.path === '/api/me/claude-account')).toBe(false);
  });

  it('hesabı yoksa koşu BAŞLAMAZ; model bağlama kartına yönlendirilir', async () => {
    for (const [name, args] of [
      ['run_test', RUN],
      ['run_jira_test', { jira_key: 'ABC-1', environment: 'test' }],
      ['send_message', { conversationId: 'c1', text: 'devam' }],
    ] as const) {
      const result = JSON.parse(textOf(await call(ALICE_KEY, name, args)));
      expect(result.started, name).toBe(false);
      expect(result.reason).toBe('claude_account_required');
      expect(result.next).toContain('connect_claude_account');
    }
    expect(seen.some((s) => s.method === 'POST')).toBe(false);
    expect(seen.filter((s) => s.path === '/api/me').every((s) => s.user === ALICE)).toBe(true);
  });

  it('kart aracı durumu ve yedek bağlantıyı verir; kaydetme aracı yalnız görünümlere açıktır', async () => {
    const tools: Json[] = (await rpc(ALICE_KEY, 'tools/list', {})).tools;
    const by = (name: string) => tools.find((t) => t.name === name)!;
    expect(by('connect_claude_account')._meta.ui).toEqual({ resourceUri: ACCOUNT_CARD_URI });
    for (const name of ['save_claude_account', 'remove_claude_account'])
      expect(by(name)._meta.ui).toEqual({ resourceUri: ACCOUNT_CARD_URI, visibility: ['app'] });
    const read = await rpc(ALICE_KEY, 'resources/read', { uri: ACCOUNT_CARD_URI });
    expect(read.contents[0].mimeType).toBe(MCP_APP_MIME);
    expect(read.contents[0].text).toBe(ACCOUNT_CARD_HTML);

    const shown = await call(ALICE_KEY, 'connect_claude_account');
    expect(shown.structuredContent).toMatchObject({ personal: true, state: 'absent' });
    expect(textOf(shown)).toMatch(/https:\/\/rapor\.ornek\.invalid\/hesap\/[A-Za-z0-9_-]{32}/);
  });

  it('jeton kişinin adına kaydedilir; yanıtta jeton yoktur; sonra koşu o kişinin adına başlar', async () => {
    const saved = await call(ALICE_KEY, 'save_claude_account', { token: JETON });
    expect(saved.isError).toBeUndefined();
    expect(saved.structuredContent.state).toBe('connected');
    expect(textOf(saved)).toMatch(/^Claude hesabı: bağlandı · \d\d\.\d\d\.\d{4} tarihine kadar\.$/);
    expect(JSON.stringify(saved)).not.toContain(JETON);
    const put = seen.find((s) => s.method === 'PUT')!;
    expect(put).toMatchObject({ path: '/api/me/claude-account', user: ALICE, secret: SECRET });
    expect(put.body).toEqual({ token: JETON });

    const started = JSON.parse(textOf(await call(ALICE_KEY, 'run_test', RUN)));
    expect(started.conversationId).toBe('c1');
    expect(started.claudeAccountWarning).toBeUndefined();
    const create = seen.find((s) => s.method === 'POST' && s.path === '/api/conversations')!;
    expect(create.user).toBe(ALICE);
    // Başkasının hesabı onun değildir.
    expect(JSON.parse(textOf(await call(BOB_KEY, 'run_test', RUN))).started).toBe(false);

    const removed = await call(ALICE_KEY, 'remove_claude_account');
    expect(removed.structuredContent.state).toBe('absent');
    expect(JSON.parse(textOf(await call(ALICE_KEY, 'run_test', RUN))).started).toBe(false);
  });

  it('bitişe 30 gün kala koşu başlar ve uyarı döner', async () => {
    accounts.set(ALICE, new Date(Date.now() + 10 * DAY + 60_000).toISOString());
    const started = JSON.parse(textOf(await call(ALICE_KEY, 'run_test', RUN)));
    expect(started.conversationId).toBe('c1');
    expect(started.claudeAccountWarning).toContain('10 gün');
  });

  it('reddedilen jetonun nedeni söylenir; değer yanıtta yer almaz', async () => {
    for (const [token, word] of [
      [`sk-ant-api03-${'x'.repeat(40)}`, 'API anahtarı'],
      ['merhaba', 'biçiminde değil'],
      [`sk-ant-oat01-REDDEDILEN${'x'.repeat(40)}`, 'kabul etmedi'],
    ] as const) {
      const result = await call(ALICE_KEY, 'save_claude_account', { token });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(word);
      expect(JSON.stringify(result)).not.toContain(token);
    }
    expect(accounts.size).toBe(0);
  });

  it('Studio ortak sırrı tanımıyorsa koşu makinenin girişiyle başlamaz', async () => {
    studioKnowsSecret = false;
    const result = await call(ALICE_KEY, 'run_test', RUN);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('STUDIO_MCP_IDENTITY_SECRET');
    expect(textOf(result)).not.toContain(SECRET);
    expect(seen.some((s) => s.method === 'POST')).toBe(false);
  });

  it('ortak sır verilmemişse kişisel anahtar kabul edilmez', async () => {
    const bare = createServer(
      createApp({
        studioBase: 'http://127.0.0.1:9',
        token: TOKEN,
        timeoutMs: 1000,
        publicBase: 'https://rapor.ornek.invalid',
        linkTtlSec: 3600,
        mediaTtlSec: 3600,
        personalKeys: () => [{ user: ALICE, sha256: keyDigest(ALICE_KEY) }],
      }),
    );
    await new Promise<void>((r) => bare.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${(bare.address() as AddressInfo).port}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ALICE_KEY}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    await new Promise((r) => bare.close(r));
  });
});

describe('yedek sayfa: /hesap/:bilet', () => {
  const linkOf = async (key: string): Promise<string> => {
    const text = textOf(await call(key, 'connect_claude_account'));
    return /\/hesap\/[A-Za-z0-9_-]+/.exec(text)![0];
  };
  const submit = (pathname: string, jeton: string) =>
    fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ jeton }).toString(),
    });

  it('bilet kişiye bağlıdır, Bearer istemez, tek kullanımlıktır; jeton sayfaya geri yazılmaz', async () => {
    const link = await linkOf(ALICE_KEY);
    expect(await linkOf(ALICE_KEY)).toBe(link);
    expect(await linkOf(BOB_KEY)).not.toBe(link);
    const form = await fetch(`${base}${link}`);
    expect(form.status).toBe(200);
    expect(form.headers.get('cache-control')).toBe('no-store');
    expect(await form.text()).toContain('type="password"');

    const bad = await submit(link, 'merhaba');
    expect(bad.status).toBe(400);
    const badText = await bad.text();
    expect(badText).toContain('biçiminde değil');
    expect(badText).not.toContain('merhaba');

    const ok = await submit(link, JETON);
    expect(ok.status).toBe(200);
    const okText = await ok.text();
    expect(okText).toContain('bağlandı');
    expect(okText).not.toContain(JETON);
    expect(seen.find((s) => s.method === 'PUT' && s.body?.token === JETON)!.user).toBe(ALICE);
    expect(accounts.has(ALICE)).toBe(true);
    expect(accounts.has(BOB)).toBe(false);
    expect((await fetch(`${base}${link}`)).status).toBe(410);
    expect((await submit(link, JETON)).status).toBe(410);
    expect((await fetch(`${base}/hesap/olmayan-bilet`)).status).toBe(410);
  });

  it('bilet süreyle ve beş başarısız denemeyle biter', () => {
    let now = 1_000;
    const tickets = new AccountTickets(500, () => now);
    const first = tickets.issue('a');
    expect(tickets.issue('a')).toBe(first);
    for (let i = 0; i < 5; i++) tickets.failed(first);
    expect(tickets.get(first.token)).toBeNull();
    const second = tickets.issue('a');
    expect(second.token).not.toBe(first.token);
    now += 501;
    expect(tickets.get(second.token)).toBeNull();
  });
});

describe('kart: görünüm (gerçek tarayıcı, sahte ana pencere)', () => {
  it('jeton yalnız save_claude_account çağrısına gider; modele yalnız durum iletilir', async (ctx) => {
    if (!browser) return ctx.skip();
    const host = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (req.url === '/kart') return res.end(ACCOUNT_CARD_HTML);
      res.end(`<!doctype html><iframe id="f" src="/kart" sandbox="allow-scripts allow-forms"></iframe><script>
        window.log = [];
        const f = document.getElementById('f');
        const send = (m) => f.contentWindow.postMessage(m, '*');
        window.send = send;
        window.addEventListener('message', (ev) => {
          const m = ev.data; if (!m || m.jsonrpc !== '2.0') return;
          window.log.push(m);
          if (m.method === 'ui/initialize') send({ jsonrpc: '2.0', id: m.id, result: { hostContext: { theme: 'light' } } });
          else if (m.method === 'ui/notifications/initialized') send({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { personal: true, state: 'absent', statusText: 'bağlı değil', warning: null } } });
          else if (m.method === 'tools/call' && m.params.name === 'save_claude_account') send({ jsonrpc: '2.0', id: m.id, result: window.fail ? { isError: true, content: [{ type: 'text', text: 'Claude bu jetonu kabul etmedi.' }] } : { content: [{ type: 'text', text: 'ok' }], structuredContent: { personal: true, state: 'connected', statusText: 'bağlandı · 27.12.2027 tarihine kadar', warning: null } } });
          else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} });
        });
      </script>`);
    });
    await new Promise<void>((r) => host.listen(0, '127.0.0.1', r));
    const page = await browser.newPage();
    try {
      await page.goto(`http://127.0.0.1:${(host.address() as AddressInfo).port}/`);
      const card = page.frameLocator('#f');
      await expect.poll(() => card.locator('#state').textContent()).toContain('bağlı değil');
      expect(await card.locator('#value').getAttribute('type')).toBe('password');

      // Reddedilen jeton: neden gösterilir, alan boşalır, modele bir şey gitmez.
      await page.evaluate(() => ((window as unknown as { fail: boolean }).fail = true));
      await card.locator('#value').fill(JETON);
      await card.locator('button[type=submit]').click();
      await expect.poll(() => card.locator('#note').textContent()).toContain('kabul etmedi');
      expect(await card.locator('#value').inputValue()).toBe('');

      await page.evaluate(() => ((window as unknown as { fail: boolean }).fail = false));
      await card.locator('#value').fill(JETON);
      await card.locator('button[type=submit]').click();
      await expect.poll(() => card.locator('#state').textContent()).toContain('27.12.2027');
      expect(await card.locator('#value').inputValue()).toBe('');
      await expect
        .poll(() =>
          page.evaluate(() =>
            (window as unknown as { log: Json[] }).log.some(
              (m) => m.method === 'ui/update-model-context',
            ),
          ),
        )
        .toBe(true);
      const log: Json[] = await page.evaluate(() => (window as unknown as { log: Json[] }).log);
      const carrying = log.filter((m) => JSON.stringify(m).includes(JETON));
      // Jetonu taşıyan iletiler yalnız kaydetme aracının çağrılarıdır.
      expect(carrying).toHaveLength(2);
      for (const m of carrying) {
        expect(m.method).toBe('tools/call');
        expect(m.params.name).toBe('save_claude_account');
      }
      const told = log.filter((m) => m.method === 'ui/update-model-context');
      expect(told).toHaveLength(1);
      expect(JSON.stringify(told[0])).toContain('bağlandı · 27.12.2027 tarihine kadar');
      expect(JSON.stringify(told[0])).not.toContain('sk-ant');
    } finally {
      await page.close();
      await new Promise((r) => host.close(r));
    }
  });
});
