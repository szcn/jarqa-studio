/**
 * K-371: in a pod, Studio's own MCP server (a second container of the same pod) may say who a
 * request is for, as it does locally (K-358), under three conditions together: the shared secret
 * is configured, the request's SOCKET is the loopback, and the secret matches. A request that
 * carries the delegate headers and fails one of them is refused; it never falls back to the
 * sign-in. Without the headers everything is as before. Synthetic data only.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { startApp, tempDir } from './helpers.ts';

const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const delegate = (user: string, role?: string, secret = SECRET) => ({
  'x-studio-delegate-secret': secret,
  'x-studio-delegate-user': user,
  ...(role ? { 'x-studio-delegate-role': role } : {}),
});
const INGRESS = '10.42.0.17';

async function pod(withSecret = true) {
  const { app } = await startApp({
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      ...(withSecret ? { delegateSecret: SECRET } : {}),
    },
  });
  const me = (headers: Record<string, string>, remoteAddress?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/me',
      headers,
      ...(remoteAddress !== undefined ? { remoteAddress } : {}),
    });
  return { app, me };
}

describe('K-371: the shared secret is read in a pod too', () => {
  it('config', () => {
    expect(
      loadConfig({ STUDIO_DEPLOYMENT: 'pod', STUDIO_MCP_IDENTITY_SECRET: SECRET }).delegateSecret,
    ).toBe(SECRET);
    expect(loadConfig({ STUDIO_DEPLOYMENT: 'pod' }).delegateSecret).toBeUndefined();
  });
});

describe('K-371: the MCP server beside Studio names the person', () => {
  it('loopback + the secret: the request is that person, the same user the sign-in resolves', async () => {
    const { me } = await pod();
    const viaMcp = await me(delegate('Ayse@Example.test'));
    expect(viaMcp.statusCode, viaMcp.body).toBe(200);
    expect(viaMcp.json().identity).toMatchObject({ present: true, user: { name: 'ayse' } });
    // The web sign-in of the same e-mail (through the ingress) is the same user row.
    const viaWeb = await me({ 'x-forwarded-email': 'ayse@example.test' }, INGRESS);
    expect(viaWeb.json().identity.user.id).toBe(viaMcp.json().identity.user.id);
  });

  it('an ordinary user (role user) reaches only the test routes, in a pod as locally', async () => {
    const { app, me } = await pod();
    expect((await me(delegate('bora@example.test', 'user'))).statusCode).toBe(200);
    const skills = await app.inject({
      method: 'GET',
      url: '/api/skills',
      headers: delegate('bora@example.test', 'user'),
    });
    expect(skills.statusCode).toBe(403);
    const list = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: delegate('bora@example.test', 'user'),
    });
    expect(list.statusCode).toBe(403);
  });

  it('the headers from anywhere but the loopback are refused, with the right secret too', async () => {
    const { me } = await pod();
    for (const address of [INGRESS, '192.168.1.5', '::ffff:10.0.0.1', '2001:db8::1']) {
      const forged = await me(delegate('ayse@example.test'), address);
      expect(forged.statusCode, address).toBe(401);
      // Not even with a valid sign-in next to them: a request that claims to be the MCP server
      // and is not, is not served as somebody else.
      const mixed = await me(
        { ...delegate('ayse@example.test'), 'x-forwarded-email': 'bora@example.test' },
        address,
      );
      expect(mixed.statusCode, address).toBe(401);
    }
    // A forwarded-for header does not make a request local.
    const spoofed = await me(
      { ...delegate('ayse@example.test'), 'x-forwarded-for': '127.0.0.1' },
      INGRESS,
    );
    expect(spoofed.statusCode).toBe(401);
  });

  it('a wrong secret, a missing half, an unusable name: refused on the loopback too', async () => {
    const { me } = await pod();
    for (const headers of [
      delegate('ayse@example.test', undefined, 'yanlis-bir-sir-0123456789abcdef'),
      { 'x-studio-delegate-user': 'ayse@example.test' },
      { 'x-studio-delegate-secret': SECRET },
      delegate('iki kelime'),
    ] as Record<string, string>[])
      expect((await me(headers)).statusCode, JSON.stringify(Object.keys(headers))).toBe(401);
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1'])
      expect((await me(delegate('ayse@example.test'), address)).statusCode, address).toBe(200);
  });

  it('without the headers, and in a pod with no shared secret, everything is as before', async () => {
    const { me } = await pod();
    expect((await me({})).statusCode).toBe(401);
    expect((await me({ 'x-forwarded-email': 'bora@example.test' })).json().identity.user.name).toBe(
      'bora',
    );
    // No secret configured: the headers mean nothing (the sign-in decides, as before K-371).
    const plain = await pod(false);
    expect((await plain.me(delegate('ayse@example.test'))).statusCode).toBe(401);
    expect(
      (
        await plain.me({
          ...delegate('ayse@example.test'),
          'x-forwarded-email': 'bora@example.test',
        })
      ).json().identity.user.name,
    ).toBe('bora');
  });
});

describe('K-371: a person issues their own MCP key while signed in', () => {
  const URL = 'https://studio.example.test/mcp/mcp';
  const web = (user: string) => ({ 'x-forwarded-email': user });
  async function world(options: { file?: boolean; seed?: unknown } = {}) {
    const file = path.join(tempDir('k371-keys-'), 'mcp', 'keys.json');
    if (options.seed !== undefined) {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        typeof options.seed === 'string' ? options.seed : JSON.stringify(options.seed),
      );
    }
    const { app } = await startApp({
      config: {
        deployment: 'pod',
        identityHeader: 'x-forwarded-email',
        delegateSecret: SECRET,
        ...(options.file === false ? {} : { mcpKeysFile: file, mcpPublicUrl: URL }),
      },
    });
    const call = (method: string, headers: Record<string, string>) =>
      app.inject({
        method: method as 'GET',
        url: '/api/me/mcp-key',
        headers,
        remoteAddress: INGRESS,
      });
    const entries = (): Array<Record<string, string>> =>
      existsSync(file)
        ? (JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, string>>)
        : [];
    return { app, file, call, entries };
  }
  const digest = (key: string): string => createHash('sha256').update(key).digest('hex');

  it('issue, rotate, remove: the key is shown once and only its digest is stored', async () => {
    const { file, call, entries } = await world();
    const ayse = web('Ayse@Example.test');
    expect((await call('GET', ayse)).json()).toEqual({
      available: true,
      present: false,
      createdAt: null,
      url: URL,
    });
    const issued = await call('POST', ayse);
    expect(issued.statusCode, issued.body).toBe(201);
    const first = issued.json().key as string;
    expect(first).toMatch(/^jsk_[A-Za-z0-9_-]{43}$/);
    expect(issued.json()).toMatchObject({ available: true, present: true, url: URL });
    // The file the MCP server reads: the person's sign-in identity (lower case), the digest, the
    // ordinary-user role. Never the key.
    expect(entries()).toEqual([
      {
        user: 'ayse@example.test',
        sha256: digest(first),
        role: 'user',
        source: 'web',
        createdAt: issued.json().createdAt,
      },
    ]);
    expect(readFileSync(file, 'utf8')).not.toContain(first);
    expect(statSync(file).mode & 0o077).toBe(0);
    // Reading the status never shows a key again.
    const status = (await call('GET', ayse)).json();
    expect(status).toMatchObject({ present: true });
    expect(status).not.toHaveProperty('key');
    // A second issue replaces the first: the old key stops working.
    const second = (await call('POST', ayse)).json().key as string;
    expect(second).not.toBe(first);
    expect(entries().map((entry) => entry.sha256)).toEqual([digest(second)]);
    // Someone else's key is theirs.
    const bora = (await call('POST', web('bora@example.test'))).json().key as string;
    expect(
      entries()
        .map((entry) => entry.user)
        .sort(),
    ).toEqual(['ayse@example.test', 'bora@example.test']);
    expect((await call('DELETE', ayse)).statusCode).toBe(204);
    expect(entries().map((entry) => entry.sha256)).toEqual([digest(bora)]);
    expect((await call('GET', ayse)).json()).toMatchObject({ present: false, createdAt: null });
    expect((await call('DELETE', ayse)).statusCode).toBe(204);
  });

  it('keys made by hand (the installation owner) are never touched', async () => {
    const admin = { user: 'ayse@example.test', sha256: 'a'.repeat(64) };
    const invited = { user: 'cem@example.test', sha256: 'b'.repeat(64), role: 'user' };
    const { call, entries } = await world({ seed: [admin, invited] });
    expect((await call('GET', web('ayse@example.test'))).json()).toMatchObject({ present: false });
    await call('POST', web('ayse@example.test'));
    await call('POST', web('ayse@example.test'));
    expect(entries()).toHaveLength(3);
    expect(entries().slice(0, 2)).toEqual([admin, invited]);
    await call('DELETE', web('ayse@example.test'));
    expect(entries()).toEqual([admin, invited]);
  });

  it('refused: an ordinary MCP user, nobody, a broken file; absent when no file is configured', async () => {
    const { app, call, file } = await world({ seed: '{ bozuk' });
    // The MCP server's ordinary user cannot mint keys through it.
    const viaMcp = await app.inject({
      method: 'POST',
      url: '/api/me/mcp-key',
      headers: delegate('bora@example.test', 'user'),
    });
    expect(viaMcp.statusCode).toBe(403);
    expect((await call('POST', {})).statusCode).toBe(401);
    // A file that cannot be read is not overwritten.
    const broken = await call('POST', web('ayse@example.test'));
    expect(broken.statusCode).toBe(409);
    expect(broken.body).not.toContain('jsk_');
    expect(readFileSync(file, 'utf8')).toBe('{ bozuk');

    const off = await world({ file: false });
    expect((await off.call('GET', web('ayse@example.test'))).json()).toEqual({
      available: false,
      present: false,
      createdAt: null,
      url: null,
    });
    expect((await off.call('POST', web('ayse@example.test'))).statusCode).toBe(404);
    // Locally there is no person: no personal key from the web.
    const local = await startApp({ config: { mcpKeysFile: file } });
    expect((await local.app.inject({ method: 'POST', url: '/api/me/mcp-key' })).statusCode).toBe(
      404,
    );
  });

  it('config: the keys file and the address shown', () => {
    const c = loadConfig({
      STUDIO_DEPLOYMENT: 'pod',
      STUDIO_MCP_KEYS_FILE: '/data/mcp/keys.json',
      STUDIO_MCP_PUBLIC_URL: 'https://studio.example.test/mcp/mcp/',
    });
    expect(c.mcpKeysFile).toBe('/data/mcp/keys.json');
    expect(c.mcpPublicUrl).toBe('https://studio.example.test/mcp/mcp');
    expect(loadConfig({}).mcpKeysFile).toBeUndefined();
    expect(() => loadConfig({ STUDIO_MCP_PUBLIC_URL: 'ftp://x' })).toThrow();
  });
});

describe('K-371: the MCP server itself (a page behind a link it signed), with no person', () => {
  const service = (secret = SECRET) => ({ 'x-studio-delegate-service': secret });
  it('reads a run and its evidence, answers a question; nothing else', async () => {
    const { app } = await pod();
    const call = (method: string, url: string, headers: Record<string, string>, remote?: string) =>
      app.inject({
        method: method as 'GET',
        url,
        headers,
        ...(remote !== undefined ? { remoteAddress: remote } : {}),
      });
    // What the report and watch pages read: reachable (the run does not exist here → 404, not 401/403).
    for (const url of [
      '/api/test-runs/yok',
      '/api/test-runs/yok/steps',
      '/api/test-runs/yok/evidence',
      '/api/test-runs/yok/assertions',
      '/api/test-runs/yok/summary',
      '/api/test-runs/yok/report.json',
      '/api/test-runs/yok/report.html',
      '/api/test-runs/yok/frame',
      '/api/evidence/yok/content',
      '/api/questions/yok',
      '/api/conversations/yok/workspace',
    ])
      expect((await call('GET', url, service())).statusCode, url).toBe(404);
    expect((await call('GET', '/api/test-runs?conversationId=yok', service())).statusCode).toBe(
      200,
    );
    expect((await call('GET', '/api/health', service())).statusCode).toBe(200);
    const answer = await call('POST', '/api/questions/yok/answer', service());
    expect([400, 404]).toContain(answer.statusCode);
    // Everything else is closed to it: it is nobody, it starts nothing and changes no setting.
    for (const [method, url] of [
      ['GET', '/api/me'],
      ['POST', '/api/me/mcp-key'],
      ['PUT', '/api/me/claude-account'],
      ['POST', '/api/conversations'],
      ['GET', '/api/conversations'],
      ['GET', '/api/environments'],
      ['GET', '/api/test-runs/yok/report'],
      ['POST', '/api/test-runs/yok/report/narrative'],
      ['POST', '/api/questions/yok/dismiss'],
      ['GET', '/api/agents'],
    ] as const)
      expect((await call(method, url, service())).statusCode, method + ' ' + url).toBe(403);
    // Wrong secret, or the right one from outside the pod: refused, sign-in header or not.
    expect((await call('GET', '/api/test-runs/yok', service('x'.repeat(31)))).statusCode).toBe(401);
    expect((await call('GET', '/api/test-runs/yok', service(), INGRESS)).statusCode).toBe(401);
    expect(
      (
        await call(
          'GET',
          '/api/test-runs/yok',
          { ...service(), 'x-forwarded-email': 'ayse@example.test' },
          INGRESS,
        )
      ).statusCode,
    ).toBe(401);
  });

  it('pod without the shared secret, and the local install: the header means nothing', async () => {
    const closed = await pod(false);
    expect(
      (await closed.app.inject({ method: 'GET', url: '/api/test-runs/yok', headers: service() }))
        .statusCode,
    ).toBe(401);
    const local = await startApp({ config: { delegateSecret: SECRET } });
    // Locally a request without a person is the owner, as before; the header changes nothing.
    expect(
      (await local.app.inject({ method: 'GET', url: '/api/me', headers: service('yanlis') }))
        .statusCode,
    ).toBe(200);
  });
});
