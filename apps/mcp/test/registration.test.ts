/**
 * K-360: davet kodlu kayıt (`/kayit`) ve kayıtlı kullanıcı rolü. Sahte bir Studio'ya karşı HTTP;
 * bütün değerler sentetiktir.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Json } from '../src/findings.js';
import {
  inviteFromFile,
  keyDigest,
  keysFromFile,
  newKey,
  parseKeys,
  registerKey,
} from '../src/personal-keys.js';
import { AttemptLimiter, desktopConfig, normalEmail } from '../src/registration.js';

const TOKEN = 'test-ana-belirtec-0123456789abcdef';
const SECRET = 'test-ortak-sir-0123456789abcdef';
const CODE = 'ABCDE-FGHJK-MNPQR-STUVW';
const OWNER = 'sahip@example.test';
const OWNER_KEY = newKey();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const dir = mkdtempSync(path.join(tmpdir(), 'kayit-'));
const keysFile = path.join(dir, 'anahtarlar.json');
const inviteFile = path.join(dir, 'davet.sha256');

interface Seen {
  method: string;
  path: string;
  user: string | null;
  role: string | null;
}
let seen: Seen[] = [];
let studio: Server;
let mcp: Server;
let base = '';
let limiter: AttemptLimiter;
let clock = 0;

beforeAll(async () => {
  studio = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    const h = (name: string) =>
      typeof req.headers[name] === 'string' ? (req.headers[name] as string) : null;
    req.resume();
    req.on('end', () => {
      const user = h('x-studio-delegate-secret') === SECRET ? h('x-studio-delegate-user') : null;
      seen.push({ method: req.method ?? '', path: p, user, role: h('x-studio-delegate-role') });
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const account = {
        state: 'connected',
        savedAt: null,
        expiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString(),
        lastUsedAt: null,
      };
      if (p === '/api/me')
        return json({
          mode: 'local',
          identity: { required: false, present: user !== null, user: user ? { id: user } : null },
          provider: { tokenRequired: user !== null, tokenPresent: user !== null, account },
        });
      if (p === '/api/conversations' && req.method === 'POST')
        return json({ conversation: { id: 'c1' } }, 202);
      if (p === '/api/test-runs')
        return json({ items: [{ id: 'r1', conversationId: 'c1', jiraKey: 'ABC-1' }] });
      json({ error: { message: 'yok' } }, 404);
    });
  });
  await new Promise<void>((r) => studio.listen(0, '127.0.0.1', r));
  limiter = new AttemptLimiter({ maxPerKey: 3, windowMs: 60_000, now: () => clock });
  mcp = createServer(
    createApp({
      studioBase: `http://127.0.0.1:${(studio.address() as AddressInfo).port}`,
      token: TOKEN,
      timeoutMs: 5000,
      publicBase: 'https://mcp.ornek.invalid',
      linkTtlSec: 3600,
      mediaTtlSec: 3600,
      identitySecret: SECRET,
      personalKeys: keysFromFile(keysFile, () => undefined),
      registration: { keysFile, invite: inviteFromFile(inviteFile), limiter },
    }),
  );
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => mcp.close(r));
  await new Promise((r) => studio.close(r));
});

beforeEach(() => {
  seen = [];
  clock += 10 * 60_000; // önceki testin denemeleri pencereden çıkar
  writeFileSync(keysFile, JSON.stringify([{ user: OWNER, sha256: keyDigest(OWNER_KEY) }]) + '\n');
  writeFileSync(inviteFile, sha(CODE) + '\n');
});

const register = (eposta: string, kod: string) =>
  fetch(`${base}/kayit`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ eposta, kod }).toString(),
  });
const keyIn = (html: string): string => /jsk_[A-Za-z0-9_-]+/.exec(html)?.[0] ?? '';
async function call(key: string, name: string, args: object = {}): Promise<Json> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  if (res.status !== 200) return { status: res.status };
  const raw = await res.text();
  const line = /^data: (.*)$/m.exec(raw);
  const result = JSON.parse(line ? line[1]! : raw).result as Json;
  return JSON.parse((result.content as Json[]).map((c) => String(c.text ?? '')).join('\n'));
}
const RUN = { criterion: 'Giriş sayfası açılır', environment: 'test' };

describe('kayıt yardımcıları', () => {
  it('e-posta biçimi denetlenir, alan adı sınırı yoktur', () => {
    expect(normalEmail('  Ayse.Yilmaz@Example.TEST ')).toBe('ayse.yilmaz@example.test');
    for (const bad of [
      '',
      'ayse',
      'a@b',
      'a b@c.de',
      '@c.de',
      'a@',
      5,
      null,
      `${'a'.repeat(250)}@c.de`,
    ])
      expect(normalEmail(bad), String(bad)).toBeNull();
  });

  it('kişinin anahtarı yoksa user rolüyle ekler (yalnız özet, 0600); varsa vermez; bozuk dosyaya yazmaz', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'kayit-')), 'k.json');
    const key = registerKey(file, ' Yeni@Example.Test ')!;
    expect(key).toMatch(/^jsk_/);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(key);
    expect(parseKeys(text)).toEqual([
      { user: 'yeni@example.test', sha256: keyDigest(key), role: 'user' },
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(registerKey(file, 'yeni@example.test')).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe(text);
    writeFileSync(file, '{ bozuk');
    expect(() => registerKey(file, 'baska@example.test')).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{ bozuk');
  });

  it('rol alanı: verilmezse admin; geçersiz rol reddedilir', () => {
    const d = keyDigest(newKey());
    expect(parseKeys(JSON.stringify([{ user: 'a@b.cd', sha256: d }]))[0]!.role).toBe('admin');
    expect(parseKeys(JSON.stringify([{ user: 'a@b.cd', sha256: d, role: 'user' }]))[0]!.role).toBe(
      'user',
    );
    expect(() =>
      parseKeys(JSON.stringify([{ user: 'a@b.cd', sha256: d, role: 'root' }])),
    ).toThrow();
  });

  it('hazır yapılandırma: mcp-remote, anahtar yalnız ortam değişkeninde', () => {
    const config = JSON.parse(desktopConfig('https://mcp.ornek.invalid/mcp', 'jsk_ornek'));
    const entry = config.mcpServers['jarqa-studio'];
    expect(entry.command).toBe('npx');
    expect(entry.args).toEqual([
      '-y',
      'mcp-remote',
      'https://mcp.ornek.invalid/mcp',
      '--header',
      'Authorization:${JARQA_AUTH}',
    ]);
    expect(entry.env).toEqual({ JARQA_AUTH: 'Bearer jsk_ornek' });
  });

  it('deneme sınırı: adres başına ve toplamda; süre geçince açılır', () => {
    let now = 0;
    const l = new AttemptLimiter({ maxPerKey: 2, maxAll: 3, windowMs: 1000, now: () => now });
    l.failed('a');
    expect(l.blocked('a')).toBe(false);
    l.failed('a');
    expect(l.blocked('a')).toBe(true);
    expect(l.blocked('b')).toBe(false);
    l.failed('b');
    expect(l.blocked('c')).toBe(true); // toplam sınır
    now = 1001;
    expect(l.blocked('a')).toBe(false);
    expect(l.blocked('c')).toBe(false);
  });
});

describe('/kayit', () => {
  it('form Bearer istemez; doğru kodla anahtar bir kez gösterilir, dosyaya özeti girer', async () => {
    const form = await fetch(`${base}/kayit`);
    expect(form.status).toBe(200);
    expect(form.headers.get('cache-control')).toBe('no-store');
    expect(form.headers.get('content-security-policy')).toContain("script-src 'none'");
    const html = await form.text();
    expect(html).toContain('name="eposta"');
    expect(html).toContain('name="kod"');

    const done = await register('Yeni.Kisi@Example.Test', CODE.toLowerCase());
    expect(done.status).toBe(201);
    expect(done.headers.get('cache-control')).toBe('no-store');
    const page = await done.text();
    const key = keyIn(page);
    expect(key).toMatch(/^jsk_/);
    expect(page).toContain('mcp-remote');
    expect(page).toContain('https://mcp.ornek.invalid/mcp');
    expect(page).toContain('claude_desktop_config.json');
    expect(page).toContain('Node.js 18');
    expect(page).not.toContain(CODE);
    const stored = readFileSync(keysFile, 'utf8');
    expect(stored).not.toContain(key);
    expect(parseKeys(stored)).toEqual([
      { user: OWNER, sha256: keyDigest(OWNER_KEY), role: 'admin' },
      { user: 'yeni.kisi@example.test', sha256: keyDigest(key), role: 'user' },
    ]);
  });

  it('yanlış kod, bozuk e-posta ve anahtarı olan e-posta anahtar almaz; kod sayfaya geri yazılmaz', async () => {
    const wrong = await register('yeni@example.test', 'YANLIS-KOD');
    expect(wrong.status).toBe(403);
    const wrongPage = await wrong.text();
    expect(wrongPage).not.toContain('YANLIS-KOD');
    expect(keyIn(wrongPage)).toBe('');
    expect((await register('bozuk-eposta', CODE)).status).toBe(400);
    // Anahtarı olan kişi (sahibi de olsa) sayfadan ikinci anahtar alamaz.
    const taken = await register(OWNER.toUpperCase(), CODE);
    expect(taken.status).toBe(409);
    expect(keyIn(await taken.text())).toBe('');
    // Kodu bilmeyen, e-postanın kayıtlı olduğunu öğrenemez.
    expect((await register(OWNER, 'YANLIS-KOD')).status).toBe(403);
    expect(parseKeys(readFileSync(keysFile, 'utf8'))).toHaveLength(1);
  });

  it('yanlış kod denemeleri sınırlanır; sınırdayken doğru kod da geçmez', async () => {
    for (let i = 0; i < 3; i += 1)
      expect((await register('x@example.test', 'YANLIS')).status).toBe(403);
    const blocked = await register('x@example.test', CODE);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('900');
    expect(parseKeys(readFileSync(keysFile, 'utf8'))).toHaveLength(1);
    clock += 61_000;
    expect((await register('x@example.test', CODE)).status).toBe(201);
  });

  it('kod yenilenince eskisi geçmez, verilmiş anahtar çalışmaya devam eder; dosya yoksa kayıt kapalıdır', async () => {
    const key = keyIn(await (await register('once@example.test', CODE)).text());
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(inviteFile, sha('YENI-KOD-12345') + '\n');
    expect((await register('sonra@example.test', CODE)).status).toBe(403);
    expect((await register('sonra@example.test', 'yeni-kod-12345')).status).toBe(201);
    expect((await call(key, 'run_test', RUN)).conversationId).toBe('c1');
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(inviteFile, 'özet değil\n');
    expect((await fetch(`${base}/kayit`)).status).toBe(404);
    expect((await register('ucuncu@example.test', 'yeni-kod-12345')).status).toBe(404);
  });
});

describe('kayıtlı kullanıcı rolü', () => {
  it('kayıtla gelen anahtar Studio’ya user rolüyle gider; sahibinin anahtarı ve ortak anahtar rolsüz', async () => {
    const key = keyIn(await (await register('yeni@example.test', CODE)).text());
    seen = [];
    const mine = await call(key, 'run_test', RUN);
    expect(mine.conversationId).toBe('c1');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.user === 'yeni@example.test' && s.role === 'user')).toBe(true);
    // Jira'nın birleşik raporu (herkesin koşuları) kayıtlı kullanıcıya verilmez.
    expect(JSON.stringify(mine)).not.toContain('/j/');

    seen = [];
    const owners = await call(OWNER_KEY, 'run_test', RUN);
    expect(owners.conversationId).toBe('c1');
    expect(seen.every((s) => s.user === OWNER && s.role === null)).toBe(true);
    seen = [];
    await call(TOKEN, 'run_test', RUN);
    expect(seen.every((s) => s.user === null && s.role === null)).toBe(true);
  });

  it('kayıtlı kullanıcının anahtarı rapor sayfası açmaz; sahibinin anahtarı ve ortak anahtar açar', async () => {
    const key = keyIn(await (await register('yeni@example.test', CODE)).text());
    const page = (k: string) =>
      fetch(`${base}/r/herhangi-bir-kosu`, { headers: { authorization: `Bearer ${k}` } });
    expect((await page(key)).status).toBe(401);
    expect((await page(OWNER_KEY)).status).not.toBe(401);
    expect((await page(TOKEN)).status).not.toBe(401);
  });
});
