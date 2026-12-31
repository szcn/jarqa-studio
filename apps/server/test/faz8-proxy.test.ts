/**
 * K-316: ortamın ağ vekili (SOCKS5, yalnız bu makine). Testin kendi küçük SOCKS5 sunucusu
 * (rastgele yerel port) hedef ADINI kaydeder ve yalnız tanıdığı ada (`*.proxy.invalid`) tünel
 * açar: `.invalid` bu makinede çözülemez, istek ancak vekil üzerinden (uzak DNS) ulaşır.
 * Tarayıcı ve HTTP motoru vekilden geçer; vekilsiz ortam eskisi gibi doğrudan gider; ortam
 * politikası vekilde de aynen uygulanır; bu makine dışı vekil adresi reddedilir.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DEFAULT_BROWSER_CONFIG,
  EnvironmentProxy,
  SaveEnvironmentRequest,
} from '@studio/contracts';
import type { Environment } from '@studio/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBrowserEngine } from '../src/execution/browser/index.ts';
import { httpProbe } from '../src/execution/environments.ts';
import type { BrowserEngine, OriginPolicy } from '../src/execution/ports.ts';
import { createOriginPolicy, narrowablePolicy, StudioOrigins } from '../src/execution/policy.ts';
import { createSocksFetch } from '../src/execution/socks.ts';
import { BASE_URL, CASE, rig } from './execution-fakes.ts';
import { callOptions, sessionFor, startTarget } from './http-helpers.ts';
import type { TargetServer } from './http-helpers.ts';

/* ----------------------------------------------------------- test vekili */

interface SeenTunnel {
  /** 3: ad (uzak DNS), 1: IPv4, 4: IPv6. */
  atyp: number;
  host: string;
  port: number;
}

interface TestSocks {
  port: number;
  seen: SeenTunnel[];
  close(): Promise<void>;
}

/** `<ad>.proxy.invalid:<port>` → `127.0.0.1:<port>`; başka her hedef: 4 (ulaşılamıyor). */
async function startSocks(): Promise<TestSocks> {
  const seen: SeenTunnel[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    let buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'request' | 'piped' = 'greeting';
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2 || buffer.length < 2 + (buffer[1] ?? 0)) return;
        const methods = buffer.subarray(2, 2 + (buffer[1] ?? 0));
        buffer = buffer.subarray(2 + (buffer[1] ?? 0));
        if (buffer.length === 0 && !methods.includes(0)) {
          client.end(Buffer.from([5, 0xff]));
          return;
        }
        client.write(Buffer.from([5, 0]));
        stage = 'request';
      }
      if (stage !== 'request' || buffer.length < 5) return;
      const atyp = buffer[3] ?? 0;
      const addressLength = atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + (buffer[4] ?? 0);
      if (buffer.length < 4 + addressLength + 2) return;
      const host =
        atyp === 3
          ? buffer.subarray(5, 5 + (buffer[4] ?? 0)).toString('utf8')
          : atyp === 1
            ? [...buffer.subarray(4, 8)].join('.')
            : buffer.subarray(4, 20).toString('hex');
      const port = buffer.readUInt16BE(4 + addressLength);
      const rest = buffer.subarray(4 + addressLength + 2);
      seen.push({ atyp, host, port });
      client.off('data', onData);
      stage = 'piped';
      const reply = (code: number): Buffer => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
      if (atyp !== 3 || !host.endsWith('.proxy.invalid')) {
        client.end(reply(4));
        return;
      }
      const upstream = netConnect({ host: '127.0.0.1', port });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.once('connect', () => {
        client.write(reply(0));
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.end(reply(5)));
    };
    client.on('data', onData);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A port nothing listens on (bound, read, released). */
async function closedPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function policy(
  baseUrl: string,
  proxy: EnvironmentProxy | null,
  allowWrites = false,
): OriginPolicy {
  const origin = new URL(baseUrl).origin;
  return {
    baseUrl,
    proxy,
    allowWrites,
    allows: (url) => new URL(url).origin === origin,
    allowsStatic: (url) => new URL(url).origin === origin,
  };
}

let socks: TestSocks;
let target: TargetServer;
let proxy: EnvironmentProxy;
/** The target's address as only the proxy knows it. */
let proxied: string;
let targetPort: number;

beforeAll(async () => {
  socks = await startSocks();
  target = await startTarget();
  targetPort = Number(new URL(target.origin).port);
  proxy = { kind: 'socks5', host: '127.0.0.1', port: socks.port };
  proxied = `http://portal.proxy.invalid:${targetPort}`;
});
afterAll(async () => {
  await socks.close();
  await target.close();
});

const reset = (): void => {
  socks.seen.length = 0;
  target.seen.length = 0;
};

/* ------------------------------------------------------------- sözleşme */

describe('K-316 sözleşme: vekil yalnız bu makinede', () => {
  it('loopback SOCKS5 kabul, başka adres ya da tür red', () => {
    for (const host of ['127.0.0.1', '::1', 'localhost'])
      expect(EnvironmentProxy.safeParse({ kind: 'socks5', host, port: 1080 }).success).toBe(true);
    for (const host of ['10.0.0.5', '192.168.1.10', 'proxy.example.com', '0.0.0.0', '127.0.0.2'])
      expect(EnvironmentProxy.safeParse({ kind: 'socks5', host, port: 1080 }).success).toBe(false);
    expect(
      EnvironmentProxy.safeParse({ kind: 'http', host: '127.0.0.1', port: 8080 }).success,
    ).toBe(false);
    expect(EnvironmentProxy.safeParse({ kind: 'socks5', host: '127.0.0.1', port: 0 }).success).toBe(
      false,
    );
    // Kimlik doğrulama alanı yoktur (katı nesne).
    expect(
      EnvironmentProxy.safeParse({ kind: 'socks5', host: '127.0.0.1', port: 1080, user: 'u' })
        .success,
    ).toBe(false);
    // Eski istemci alanı göndermez: vekilsiz.
    expect(
      SaveEnvironmentRequest.parse({
        name: 'x',
        baseUrl: 'http://a.test',
        kind: 'test',
        allowWrites: false,
      }).proxy,
    ).toBeNull();
  });
});

/* ------------------------------------------------------------ HTTP motoru */

describe('K-316 HTTP motoru vekilden geçer', () => {
  it('vekilli ortamın isteği tünelden, ad vekilde çözülerek gider', async () => {
    reset();
    const session = sessionFor(policy(proxied, proxy));
    const exchange = await session.request({ method: 'GET', url: '/status/200' }, callOptions());
    expect(exchange.failure).toBeNull();
    expect(exchange.response?.status).toBe(200);
    expect(socks.seen).toEqual([{ atyp: 3, host: 'portal.proxy.invalid', port: targetPort }]);
    expect(target.seen.map((r) => `${r.method} ${r.url}`)).toEqual(['GET /status/200']);
    // Host başlığı hedefin adıdır (vekilin değil).
    expect(target.seen[0]?.headers.host).toBe(`portal.proxy.invalid:${targetPort}`);
  });

  it('OpenAPI belgesi de vekilden yüklenir', async () => {
    reset();
    const session = sessionFor(policy(proxied, proxy));
    const loaded = await session.loadOpenApi({ url: '/openapi.json' }, callOptions());
    expect(loaded.operations.length).toBeGreaterThan(0);
    expect(socks.seen.map((t) => t.host)).toEqual(['portal.proxy.invalid']);
  });

  it('vekil ortam politikasını genişletmez: izinsiz köken gönderilmez, vekile de gitmez', async () => {
    reset();
    const session = sessionFor(policy(proxied, proxy, false));
    const other = await session.request(
      { method: 'GET', url: 'http://other.proxy.invalid:1/' },
      callOptions(),
    );
    expect(other.failure).toMatchObject({ kind: 'blocked' });
    const write = await session.request(
      { method: 'POST', url: '/api/users', json: { name: 'x' } },
      callOptions(),
    );
    expect(write.failure).toMatchObject({ kind: 'blocked' });
    expect(socks.seen).toEqual([]);
    expect(target.seen).toEqual([]);
  });

  it('vekilsiz ortam eskisi gibi doğrudan gider', async () => {
    reset();
    const exchange = await sessionFor(policy(target.origin, null)).request(
      { method: 'GET', url: '/status/200' },
      callOptions(),
    );
    expect(exchange.response?.status).toBe(200);
    expect(socks.seen).toEqual([]);
    expect(target.seen).toHaveLength(1);
  });

  it('kapalı vekil: ağ hatası, vekil adresiyle açıklanır; vekilin reddi de', async () => {
    const dead: EnvironmentProxy = { kind: 'socks5', host: '127.0.0.1', port: await closedPort() };
    const down = await sessionFor(policy(proxied, dead)).request(
      { method: 'GET', url: '/status/200' },
      callOptions(),
    );
    expect(down.failure?.kind).toBe('network');
    expect(down.failure?.message).toContain(`Ağ vekiline (socks5://127.0.0.1:${dead.port})`);
    // The test proxy refuses names it does not know (as a real one does for a name it cannot resolve).
    reset();
    const unknown = await sessionFor(policy(`http://elsewhere.test:${targetPort}`, proxy)).request(
      { method: 'GET', url: '/status/200' },
      callOptions(),
    );
    expect(unknown.failure?.kind).toBe('network');
    expect(unknown.failure?.message).toContain('sunucuya ulaşılamıyor');
    expect(socks.seen.map((t) => t.host)).toEqual(['elsewhere.test']);
  });

  it('gövde, başlık ve yönlendirme vekilde de fetch gibi', async () => {
    reset();
    const send = createSocksFetch(proxy);
    const posted = await send(`${proxied}/echo`, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ a: 'ğ' }),
      redirect: 'manual',
    });
    expect(posted.status).toBe(200);
    await posted.arrayBuffer();
    const seen = target.seen.at(-1);
    expect(seen?.method).toBe('POST');
    expect(seen?.body).toBe(JSON.stringify({ a: 'ğ' }));
    const head = await send(`${proxied}/status/204`, { method: 'GET', redirect: 'manual' });
    expect(head.status).toBe(204);
    expect(head.body).toBeNull();
  });
});

/* ------------------------------------------------------- erişim yoklaması */

describe('K-316 erişilebilirlik yoklaması', () => {
  it('vekilli ortam vekilden yoklanır; vekilsiz doğrudan', async () => {
    reset();
    const signal = new AbortController().signal;
    await expect(httpProbe(proxied, signal, proxy)).resolves.toBe(true);
    expect(socks.seen.map((t) => t.host)).toEqual(['portal.proxy.invalid']);
    // `.invalid` cannot be reached directly.
    await expect(httpProbe(proxied, signal, null)).resolves.toMatchObject({ reachable: false });
    await expect(httpProbe(target.origin, signal)).resolves.toBe(true);
  });
});

/* ---------------------------------------------------------- tarayıcı motoru */

describe('K-316 tarayıcı motoru vekilden geçer', () => {
  let engine: BrowserEngine;
  let site: Server;
  let sitePort: number;
  let workDir: string;
  const hits: string[] = [];

  beforeAll(async () => {
    engine = createBrowserEngine({ idleCloseMs: 1000 });
    workDir = mkdtempSync(path.join(tmpdir(), 'studio-proxy-'));
    site = createServer((req, res) => {
      hits.push(`${req.headers.host} ${req.url}`);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Vekil</title></head>' +
          '<body style="background:#204060;color:#fff"><h1>Vekil üzerinden</h1></body></html>',
      );
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    sitePort = (site.address() as AddressInfo).port;
  }, 30_000);
  afterAll(async () => {
    await engine.shutdown();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    rmSync(workDir, { recursive: true, force: true });
  });

  const session = (baseUrl: string, withProxy: EnvironmentProxy | null, run: string) =>
    engine.createSession({
      runId: run,
      config: { ...DEFAULT_BROWSER_CONFIG, trace: false },
      policy: narrowablePolicy(policy(baseUrl, withProxy)),
      workDir: path.join(workDir, run),
    });

  it('vekilli oturum sayfayı tünelden açar ve ekran görüntüsü alır', async () => {
    reset();
    hits.length = 0;
    const base = `http://app.proxy.invalid:${sitePort}`;
    const s = await session(base, proxy, 'run-proxy');
    try {
      const o = callOptions();
      await s.open(`${base}/`, o);
      const shot = await s.screenshot('vekil', false, o);
      expect(shot.data.length).toBeGreaterThan(1000);
      expect(socks.seen.some((t) => t.atyp === 3 && t.host === 'app.proxy.invalid')).toBe(true);
      expect(hits).toContain(`app.proxy.invalid:${sitePort} /`);
      // The policy still holds through the proxy: another origin is refused before any traffic.
      const before = socks.seen.length;
      await expect(s.open(`http://other.proxy.invalid:${sitePort}/`, o)).rejects.toMatchObject({
        kind: 'policy',
      });
      expect(socks.seen.filter((t) => t.host === 'other.proxy.invalid')).toEqual([]);
      expect(socks.seen.length).toBe(before);
    } finally {
      await s.close();
    }
  }, 30_000);

  it('vekilsiz oturum eskisi gibi doğrudan açar', async () => {
    reset();
    hits.length = 0;
    const base = `http://127.0.0.1:${sitePort}`;
    const s = await session(base, null, 'run-direct');
    try {
      await s.open(`${base}/`, callOptions());
      expect(hits).toContain(`127.0.0.1:${sitePort} /`);
      expect(socks.seen).toEqual([]);
    } finally {
      await s.close();
    }
  }, 30_000);
});

/* ------------------------------------------------- ortam kaydı ve koşu */

describe('K-316 ortam kaydı ve koşu', () => {
  const body = (extra: Record<string, unknown> = {}) => ({
    name: 'Portal deneme',
    baseUrl: 'https://portal.proxy.invalid',
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
    ...extra,
  });

  it('bu makine dışı vekil adresi 400; loopback kaydedilir, okunur, verilmezse kalkar', async () => {
    const r = await rig({ environment: false });
    for (const host of ['10.1.2.3', 'socks.example.com', '127.0.0.2']) {
      const refused = await r.app.inject({
        method: 'POST',
        url: '/api/environments',
        payload: body({ proxy: { kind: 'socks5', host, port: 1080 } }),
      });
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json()).toMatchObject({
        error: { code: 'validation_failed', details: [{ path: 'body.proxy.host' }] },
      });
    }
    // Inside the server too (no schema in between).
    await expect(
      r.execution.environments.create({
        ...body(),
        kind: 'test',
        proxy: { kind: 'socks5', host: '10.0.0.1' as '127.0.0.1', port: 1080 },
      }),
    ).rejects.toMatchObject({ name: 'ValidationError' });

    const created = await r.app.inject({
      method: 'POST',
      url: '/api/environments',
      payload: body({ proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 } }),
    });
    expect(created.statusCode, created.body).toBe(201);
    const saved = created.json<Environment>();
    expect(saved.proxy).toEqual({ kind: 'socks5', host: '127.0.0.1', port: 1080 });
    const listed = await r.app.inject({ method: 'GET', url: '/api/environments' });
    expect(listed.json<{ items: Environment[] }>().items[0]?.proxy).toEqual(saved.proxy);

    const cleared = await r.app.inject({
      method: 'PUT',
      url: `/api/environments/${saved.id}`,
      payload: body(),
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json<Environment>().proxy).toBeNull();
  });

  it('koşu vekili kaydına yazar, yoklama vekilden yapılır; vekil değişince koşu durur', async () => {
    const probed: (EnvironmentProxy | null | undefined)[] = [];
    const r = await rig({
      execution: {
        probe: (_url, _signal, withProxy) => {
          probed.push(withProxy);
          return Promise.resolve(true);
        },
      },
    });
    const environment = r.execution.environments.list()[0]!;
    const save = (extra: Record<string, unknown>) =>
      r.app.inject({
        method: 'PUT',
        url: `/api/environments/${environment.id}`,
        payload: {
          name: environment.name,
          baseUrl: environment.baseUrl,
          extraOrigins: environment.extraOrigins,
          kind: environment.kind,
          allowWrites: environment.allowWrites,
          ...extra,
        },
      });
    const tunnel = { kind: 'socks5', host: '127.0.0.1', port: 1080 } as const;
    expect((await save({ proxy: tunnel })).statusCode).toBe(200);

    const caller = r.caller();
    const runId = await r.startRun(caller);
    expect(probed).toEqual([tunnel]);
    expect(r.execution.runs.get(runId).environment.proxy).toEqual(tunnel);
    await r.tools.beginCase(runId, CASE, caller);

    // A save that keeps the proxy as it is does not touch the run.
    expect((await save({ proxy: tunnel, name: 'Mağaza 2' })).statusCode).toBe(200);
    expect(r.execution.runs.get(runId).state).toBe('running');

    expect((await save({ proxy: null })).statusCode).toBe(200);
    await expect.poll(() => r.execution.runs.get(runId).state, { timeout: 5000 }).toBe('cancelled');
    expect(r.execution.runs.get(runId).stateReason).toBe(
      'Ortam "Mağaza" ağ vekili değişti; koşu durduruldu.',
    );
  });

  it('ortam politikası vekili taşır; daraltma onu değiştirmez', () => {
    const studio = new StudioOrigins({ ports: [], origins: [] });
    const base = createOriginPolicy(
      {
        baseUrl: BASE_URL,
        extraOrigins: [],
        kind: 'test',
        allowWrites: true,
        proxy: { kind: 'socks5', host: '::1', port: 1080 },
      },
      studio,
    );
    const live = narrowablePolicy(base);
    live.narrow({ ...base, proxy: null, allowWrites: false });
    expect(live.proxy).toEqual({ kind: 'socks5', host: '::1', port: 1080 });
    expect(live.allows(BASE_URL)).toBe(true);
    expect(
      createOriginPolicy(
        { baseUrl: BASE_URL, extraOrigins: [], kind: 'test', allowWrites: true },
        studio,
      ).proxy,
    ).toBeNull();
  });
});
