/**
 * K-325: tarayıcı oturumu → HTTP kimlik aktarımı. `useBrowserSession: true` isteği, koşunun
 * tarayıcısında giriş yapmış kullanıcının çerezleriyle ve sayfanın o kökene son gönderdiği
 * `Authorization: Bearer …` başlığıyla gider. Değer modele, olaya, kayda ve kanıta girmez;
 * yalnız izinli kökenlere, üretim dışı ortamda, aynı koşuda (ya da aynı grafiğin canlı
 * oturumundan); 401'de tarayıcıdaki en yeni başlık bir kez okunur.
 *
 * Sahte uygulama (yalnız bu test, rastgele yerel portlar): giriş sayfası çerez kurar; uygulama
 * sayfası ayrı bir API kökenine `fetch` ile belirteç gönderir; API yalnız o belirteci kabul eder.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import type { Environment } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_EXECUTION_CONFIG } from '../src/config.ts';
import { createBrowserEngine } from '../src/execution/browser/index.ts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import type { RunGraphBinding } from '../src/execution/engine-api.ts';
import { createHttpEngine } from '../src/execution/http/index.ts';
import { SecretVault, vaultSessionBearer, vaultSessionCookies } from '../src/execution/secrets.ts';
import type { BrowserEngine } from '../src/execution/ports.ts';
import { agentChat, agentMd, byAgent, fixtureAgents } from './agent-helpers.ts';
import { createDone } from './chat-helpers.ts';
import { rig } from './execution-fakes.ts';
import type { AgentStep } from './fake-provider.ts';
import { callOptions, policyFor, sessionFor } from './http-helpers.ts';

/* ------------------------------------------------------------ sunucular */

interface Site {
  server: Server;
  origin: string;
  hits: string[];
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}`, hits } satisfies Site;
}

async function close(site: Site): Promise<void> {
  site.server.closeAllConnections();
  await new Promise<void>((resolve) => site.server.close(() => resolve()));
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

/** Every file under a directory (the SQLite file and its WAL, evidence, logs). */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

/** Files (relative) whose bytes contain the value; also its base64 form. */
function leaks(dir: string, value: string): string[] {
  const forms = [value, Buffer.from(value).toString('base64').replace(/=+$/, '')];
  return filesUnder(dir)
    .filter((file) => {
      const bytes = readFileSync(file);
      return forms.some((form) => bytes.includes(form));
    })
    .map((file) => path.relative(dir, file));
}

/* ------------------------------------------- HTTP motoru (tarayıcısız) */

describe('K-325 HTTP motoru: Authorization kaynağı', () => {
  let api: Site;
  let accepted = 'Bearer yeni-belirtec-2222';

  beforeAll(async () => {
    api = await listen((req, res) => {
      const ok = req.headers.authorization === accepted;
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { user: 'ayse' } : { error: 'unauthorized' }));
    });
  });
  afterAll(() => close(api));

  it('belirteç kendi kökenine eklenir; kayıtta maskeli; kullanım bildirilir', async () => {
    accepted = 'Bearer eski-belirtec-1111';
    const asked: string[] = [];
    const exchange = await sessionFor(policyFor(api.origin)).request(
      { method: 'GET', url: '/api/me', useBrowserSession: true },
      {
        ...callOptions(),
        authorizationHeader: (url) => {
          asked.push(url);
          return Promise.resolve('Bearer eski-belirtec-1111');
        },
      },
    );
    expect(exchange.response?.status).toBe(200);
    expect(asked).toEqual([`${api.origin}/api/me`]);
    expect(exchange.request.headers['Authorization']).toBe('••••••');
    expect(JSON.stringify(exchange)).not.toContain('eski-belirtec-1111');
    expect(exchange.browserSession).toEqual({
      origin: api.origin,
      authorization: true,
      cookies: false,
      refresh: 'not_needed',
    });
  });

  it('401: tarayıcıdaki daha yeni belirteçle bir kez yeniden gönderir', async () => {
    accepted = 'Bearer yeni-belirtec-2222';
    const given = ['Bearer eski-belirtec-1111', 'Bearer yeni-belirtec-2222'];
    let calls = 0;
    const before = api.hits.length;
    const exchange = await sessionFor(policyFor(api.origin)).request(
      { method: 'GET', url: '/api/me', useBrowserSession: true },
      {
        ...callOptions(),
        authorizationHeader: () => Promise.resolve(given[Math.min(calls++, 1)] ?? null),
      },
    );
    expect(exchange.response?.status).toBe(200);
    expect(exchange.browserSession?.refresh).toBe('refreshed');
    expect(api.hits.length - before).toBe(2);
  });

  it('401 ve daha yeni belirteç yok: yeniden göndermez, dürüstçe 401 kalır', async () => {
    accepted = 'Bearer baska-belirtec-3333';
    let calls = 0;
    const before = api.hits.length;
    const exchange = await sessionFor(policyFor(api.origin)).request(
      { method: 'GET', url: '/api/me', useBrowserSession: true },
      {
        ...callOptions(),
        authorizationHeader: () => {
          calls += 1;
          return Promise.resolve('Bearer eski-belirtec-1111');
        },
      },
    );
    expect(exchange.response?.status).toBe(401);
    expect(exchange.browserSession?.refresh).toBe('no_newer');
    // Asked for the request, then exactly once more after the 401.
    expect(calls).toBe(2);
    expect(api.hits.length - before).toBe(1);
  });

  it('isteğin kendi Authorization başlığı önceliklidir; useBrowserSession yoksa hiç sorulmaz', async () => {
    accepted = 'Bearer kendi-belirtec-4444';
    let calls = 0;
    const source = () => {
      calls += 1;
      return Promise.resolve('Bearer tarayici-5555');
    };
    const own = await sessionFor(policyFor(api.origin)).request(
      {
        method: 'GET',
        url: '/api/me',
        headers: { Authorization: 'Bearer kendi-belirtec-4444' },
        useBrowserSession: true,
      },
      { ...callOptions(), authorizationHeader: source },
    );
    expect(own.response?.status).toBe(200);
    expect(own.browserSession?.authorization).toBe(false);
    const plain = await sessionFor(policyFor(api.origin)).request(
      { method: 'GET', url: '/api/me' },
      { ...callOptions(), authorizationHeader: source },
    );
    expect(plain.response?.status).toBe(401);
    expect(plain.browserSession).toBeNull();
    expect(calls).toBe(0);
  });

  it('kaynak hata verirse ileti değeri taşımaz', async () => {
    const exchange = await sessionFor(policyFor(api.origin)).request(
      { method: 'GET', url: '/api/me', useBrowserSession: true },
      {
        ...callOptions(),
        authorizationHeader: () => Promise.reject(new Error('Bearer sizan-deger-6666')),
      },
    );
    expect(exchange.failure?.kind).toBe('network');
    expect(JSON.stringify(exchange)).not.toContain('sizan-deger-6666');
  });
});

describe('K-325 kasa', () => {
  it('yenilenen belirteç sonraki adla girer; eskisi de maskeli kalır', () => {
    const vault = new SecretVault();
    const origin = 'https://api.shop.test';
    vaultSessionBearer(vault, origin, 'Bearer ilk-belirtec-aaaa1111');
    vaultSessionBearer(vault, origin, 'Bearer ilk-belirtec-aaaa1111');
    vaultSessionBearer(vault, origin, 'bearer ikinci-belirtec-bbbb2222');
    expect(vault.size).toBe(2);
    expect(vault.mask('ilk-belirtec-aaaa1111 / ikinci-belirtec-bbbb2222')).toBe(
      `{{secret:browser_session:${origin}}} / {{secret:browser_session:${origin}:2}}`,
    );
    // Short cookie values are not vaulted (masking them would rewrite ordinary text).
    vaultSessionCookies(vault, origin, 'lang=tr; SESSION=oturum-degeri-0123456789');
    expect(vault.size).toBe(3);
    expect(vault.mask('tr oturum-degeri-0123456789')).toBe(
      `tr {{secret:browser_session:${origin}:cookie:SESSION}}`,
    );
  });
});

/* ------------------------------------------------ yürütme motoru (sahte) */

function conversation(app: FastifyInstance): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'Konuşma', 'auto', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

/** A reading task (a writing one would wait for the scope's writer lock). */
const task = (graphId: string, graphTaskId: string, environmentId: string): RunGraphBinding => ({
  graphId,
  graphTaskId,
  dataScope: { environmentId, account: null, access: 'read' },
});

const GET_ME = {
  description: 'kim',
  spec: { method: 'GET' as const, url: '/api/me', useBrowserSession: true },
  assertions: [],
};

describe('K-325 yürütme motoru: sınırlar', () => {
  it('üretim ortamında reddedilir; istek gönderilmez', async () => {
    const r = await rig();
    await r.execution.environments.create({
      name: 'Canlı',
      baseUrl: 'https://prod.shop.test',
      extraOrigins: [],
      kind: 'production',
      allowWrites: false,
    });
    const caller = r.caller();
    const runId = await r.startRun({}, 'https://prod.shop.test');
    r.browser.bearer = 'Bearer canli-belirtec-7777';
    await r.tools.open(runId, '/', caller);
    const refused = await r.tools.request(runId, GET_ME, caller).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ExecutionRefusal);
    expect((refused as ExecutionRefusal).code).toBe('browser_session_forbidden');
    expect(r.http.requests).toEqual([]);
  });

  it('aynı grafiğin canlı tarayıcısı kullanılır; başka grafik ve kapanmış oturum kullanılamaz', async () => {
    const r = await rig({
      config: {
        execution: {
          ...DEFAULT_EXECUTION_CONFIG,
          maxTestRuns: 4,
          maxConcurrentExecutors: 4,
          maxLiveRunsPerConversation: 4,
        },
      },
    });
    const conversationId = conversation(r.app);
    const env = r.execution.environments.list()[0]!.id;
    const ui = r.caller({ conversationId, graph: task('g1', 'ui', env) });
    const apiTask = r.caller({ conversationId, graph: task('g1', 'api', env) });
    const stranger = r.caller({ conversationId, graph: task('g2', 'api', env) });
    const uiRun = await r.startRun(ui);
    const apiRun = await r.startRun(apiTask);
    const strangerRun = await r.startRun(stranger);
    r.browser.bearer = 'Bearer grafik-belirteci-8888';
    await r.tools.open(uiRun, '/login', ui);

    const shared = await r.tools.request(apiRun, GET_ME, apiTask);
    expect(r.http.requests.at(-1)?.authorization).toBe('Bearer grafik-belirteci-8888');
    expect(shared.exchange.browserSession?.authorization).toBe(true);

    await r.tools.request(strangerRun, GET_ME, stranger);
    expect(r.http.requests.at(-1)?.authorization).toBeNull();

    // Only while the session is live: once the UI task's browser closed, nothing is handed on.
    await r.tools.closeBrowser(uiRun, ui);
    await r.tools.request(apiRun, GET_ME, apiTask);
    expect(r.http.requests.at(-1)?.authorization).toBeNull();
  });

  it('kaydedilen ve gösterilen her şeyde değer başvuruya dönüşür', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const token = `jwt-${hex(24)}`;
    r.browser.bearer = `Bearer ${token}`;
    // The response echoes the token (as a careless API might).
    r.http.onRequest = () => ({ json: { user: 'ayse', echo: token } });
    await r.tools.open(runId, '/login', caller);
    const result = await r.tools.request(runId, GET_ME, caller);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result.exchange.response?.body)).toContain('{{secret:browser_session:');
    expect(JSON.stringify(r.events)).not.toContain(token);
    expect(JSON.stringify(r.execution.runs.steps(runId, { limit: 50 }))).not.toContain(token);
    expect(leaks(r.dataDir, token)).toEqual([]);
  });
});

/* ------------------------------- gerçek tarayıcı + gerçek HTTP + ajan */

describe('K-325 uçtan uca: gerçek tarayıcıyla giriş, belirteç API isteğine aktarılır', () => {
  let engine: BrowserEngine;
  let app: Site;
  let api: Site;
  let elsewhere: Site;
  const sid = `sid-${hex(20)}`;
  let token = `tok-${hex(24)}`;
  const issued: string[] = [token];

  beforeAll(async () => {
    engine = createBrowserEngine({ idleCloseMs: 1000 });
    elsewhere = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    api = await listen((req, res) => {
      const cors = {
        'access-control-allow-origin': app.origin,
        'access-control-allow-headers': 'authorization, x-test-rotate',
        'access-control-allow-methods': 'GET',
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      const ok = req.headers.authorization === `Bearer ${token}`;
      res.writeHead(ok ? 200 : 401, { ...cors, 'content-type': 'application/json' });
      // A careless API echoes the caller's token: the engine must mask it.
      res.end(JSON.stringify(ok ? { user: 'ayse', echo: token } : { error: 'unauthorized' }));
      // Test hook: after answering, the identity provider "rotates" the token.
      if (ok && req.headers['x-test-rotate'] === '1') {
        token = `tok-${hex(24)}`;
        issued.push(token);
      }
    });
    app = await listen((req, res) => {
      const loggedIn = (req.headers.cookie ?? '').includes(`sid=${sid}`);
      if (req.url === '/login' && req.method === 'POST') {
        res.writeHead(303, { 'set-cookie': `sid=${sid}; Path=/; HttpOnly`, location: '/app' });
        res.end();
        return;
      }
      if (req.url === '/api/session') {
        res.writeHead(loggedIn ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(loggedIn ? { user: 'ayse' } : { error: 'no session' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (req.url === '/app' && loggedIn) {
        res.end(
          `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Uygulama</title></head><body>` +
            `<h1>Yönetim</h1><p id="me">yükleniyor</p><script>` +
            `const h = { Authorization: 'Bearer ${token}' };` +
            `fetch('${api.origin}/api/me', { headers: h }).then(r => r.json()).then(j => { document.getElementById('me').textContent = j.user; });` +
            // To an origin the environment does not allow: blocked, never captured.
            `fetch('${elsewhere.origin}/collect', { headers: h }).catch(() => {});` +
            `</script></body></html>`,
        );
        return;
      }
      res.end(
        `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Giriş</title></head><body>` +
          `<form method="post" action="/login"><label>Kullanıcı <input name="user"></label>` +
          `<label>Parola <input name="password" type="password"></label>` +
          `<button type="submit">Giriş yap</button></form></body></html>`,
      );
    });
  }, 30_000);

  afterAll(async () => {
    await engine.shutdown();
    await Promise.all([close(app), close(api), close(elsewhere)]);
  });

  it('ajan tarayıcıyla girer, API isteği oturum kimliğiyle 200 alır; değer hiçbir yerde yok', async () => {
    const built = await agentChat({
      agents: {
        ...fixtureAgents(),
        'session-expert': agentMd('session-expert', {
          title: 'Oturum uzmanı',
          tools: [
            'run.start',
            'run.case',
            'run.finish',
            'browser.open',
            'browser.observe',
            'browser.act',
            'http.request',
          ],
          capabilities: ['api_testing'],
          tasks: ['api_test'],
        }),
      },
      execution: {
        browser: engine,
        http: createHttpEngine(),
        probe: () => Promise.resolve(true),
      },
    });
    const environment: Environment = await built.app.studio.execution.environments.create({
      name: 'Oturumlu uygulama',
      baseUrl: app.origin,
      extraOrigins: [api.origin],
      kind: 'test',
      allowWrites: true,
    });
    expect(environment.extraOrigins).toEqual([api.origin]);

    const http = (description: string, request: Record<string, unknown>): AgentStep => ({
      tool: 'http.request',
      args: { description, request: { method: 'GET', useBrowserSession: true, ...request } },
    });
    const steps: AgentStep[] = [
      { tool: 'run.start', args: { title: 'Oturum aktarımı', baseUrl: app.origin } },
      { tool: 'browser.open', args: { url: '/login' } },
      {
        tool: 'browser.act',
        args: {
          action: { action: 'fill', target: { locator: { label: 'Kullanıcı' } }, value: 'ayse' },
        },
      },
      {
        tool: 'browser.act',
        args: {
          action: { action: 'fill', target: { locator: { label: 'Parola' } }, value: 'Parola-1' },
        },
      },
      {
        tool: 'browser.act',
        args: {
          action: {
            action: 'click',
            target: { locator: { role: 'button', name: 'Giriş yap' } },
          },
        },
      },
      // 1: the bearer the page sent to the API origin; the token rotates after this answer.
      http('API: ben', { url: `${api.origin}/api/me`, headers: { 'X-Test-Rotate': '1' } }),
      // 2: the page still holds the old token: 401, re-read once, nothing newer, not resent.
      http('API: ben (eski belirteç)', { url: `${api.origin}/api/me` }),
      // The page reloads and sends the new token; 3: accepted.
      { tool: 'browser.act', args: { action: { action: 'reload' } } },
      http('API: ben (yeni belirteç)', { url: `${api.origin}/api/me` }),
      // 4: the app origin's cookie session.
      http('Uygulama: oturum', { url: '/api/session' }),
      { tool: 'run.finish', args: { summary: 'bitti' } },
    ];
    built.provider.script = byAgent(built.provider, { 'session-expert': steps });
    const started = performance.now();
    await createDone(built.app, 'Oturumla API isteği', { agentId: 'session-expert' });
    const elapsed = Math.round(performance.now() - started);

    const results = built.provider.toolResults.filter((entry) => entry.tool === 'http.request');
    const texts = results.map((entry) => entry.result?.text ?? '');
    expect(texts).toHaveLength(4);
    expect(texts[0]).toMatch(/→ 200 /);
    // Cookies are not separated by port: the API origin on the same host gets them too.
    expect(texts[0]).toContain(`Oturum kimliği kullanıldı (${api.origin}; belirteç`);
    expect(texts[1]).toMatch(/→ 401 /);
    expect(texts[1]).toContain('tarayıcıda daha yeni belirteç yok');
    expect(texts[2]).toMatch(/→ 200 /);
    expect(texts[2]).not.toContain('yeniden gönderildi');
    expect(texts[3]).toMatch(/→ 200 /);
    expect(texts[3]).toContain(`Oturum kimliği kullanıldı (${app.origin}; çerez)`);
    // The API got 1 + 1 (no resend after the 401) + 1 Studio requests, besides the page's own.
    expect(api.hits.filter((hit) => hit === 'GET /api/me').length).toBe(2 + 3);
    // The origin the environment does not allow got nothing (not even the page's fetch).
    expect(elsewhere.hits).toEqual([]);

    // The values are nowhere: model input, tool results, events, DB, evidence files.
    const secrets = [...issued, sid];
    const modelSide = JSON.stringify([built.provider.calls, built.provider.toolResults]);
    const eventSide = JSON.stringify(built.events);
    for (const value of secrets) {
      expect(modelSide).not.toContain(value);
      expect(eventSide).not.toContain(value);
      expect(leaks(built.dataDir, value)).toEqual([]);
    }
    // Control: the scan does find what was stored in clear (the user name typed and answered).
    expect(leaks(built.dataDir, 'ayse').length).toBeGreaterThan(0);
    // The echoed token shows as the vault reference, never as the value.
    expect(texts[0]).toContain('{{secret:browser_session:');
    expect(elapsed).toBeLessThan(60_000);
  }, 120_000);
});
