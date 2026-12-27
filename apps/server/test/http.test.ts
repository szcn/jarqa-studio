import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@studio/contracts';
import { createLogger, logFilePath, redactSensitive } from '../src/logger.ts';
import { captureLogger, listen, startApp, tempDir } from './helpers.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('request id', () => {
  it('generates an id, echoes it and logs it', async () => {
    const { logger, lines } = await captureLogger();
    const { app } = await startApp({ logger });
    const res = await app.inject({ method: 'GET', url: '/api/meta' });
    const id = res.headers['x-request-id'];
    expect(id).toMatch(UUID);
    const completed = lines.find((l) => l.msg === 'request completed');
    expect(completed?.requestId).toBe(id);
  });

  it('accepts a safe inbound id', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-request-id': 'web-1234.abc_DEF' },
    });
    expect(res.headers['x-request-id']).toBe('web-1234.abc_DEF');
    const missing = await app.inject({
      method: 'GET',
      url: '/api/nope',
      headers: { 'x-request-id': 'trace-42' },
    });
    expect(ApiError.parse(missing.json()).error.requestId).toBe('trace-42');
  });

  it('replaces unsafe inbound ids', async () => {
    const { app } = await startApp();
    for (const bad of [
      'has space',
      'a'.repeat(65),
      '<script>',
      'line\tbreak',
      '',
      '{"json":1}',
      '-leading',
    ]) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'x-request-id': bad },
      });
      expect(res.headers['x-request-id']).not.toBe(bad);
      expect(res.headers['x-request-id']).toMatch(UUID);
    }
  });
});

describe('logging', () => {
  it('redacts sensitive keys at any depth', () => {
    expect(
      redactSensitive({
        user: 'a',
        password: 'p',
        apiToken: 't',
        nested: { clientSecret: 's', list: [{ Authorization: 'Bearer x', ok: 1 }], cookie: 'c' },
      }),
    ).toEqual({
      user: 'a',
      password: '[Redacted]',
      apiToken: '[Redacted]',
      nested: {
        clientSecret: '[Redacted]',
        list: [{ Authorization: '[Redacted]', ok: 1 }],
        cookie: '[Redacted]',
      },
    });
  });

  it('never writes credential headers, secret fields or query strings to the log', async () => {
    const { logger, lines } = await captureLogger('trace');
    const { app } = await startApp({ logger });
    await app.inject({
      method: 'GET',
      url: '/api/health?token=QUERYSECRET',
      headers: { authorization: 'Bearer HEADERSECRET', cookie: 'sid=COOKIESECRET' },
    });
    logger.info(
      {
        headers: { authorization: 'Bearer OBJSECRET' },
        jiraToken: 'FIELDSECRET',
        deep: { dbPassword: 'PW' },
      },
      'x',
    );
    const text = JSON.stringify(lines);
    for (const leaked of [
      'QUERYSECRET',
      'HEADERSECRET',
      'COOKIESECRET',
      'OBJSECRET',
      'FIELDSECRET',
      '"PW"',
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(text).toContain('[Redacted]');
    expect(lines.some((l) => (l.req as { url?: string } | undefined)?.url === '/api/health')).toBe(
      true,
    );
  });

  it('writes JSON lines to <dataDir>/logs/server.log as well', async () => {
    const dataDir = tempDir();
    const { lines } = await captureLogger();
    const sink = {
      write: (s: string) => void lines.push(JSON.parse(s) as Record<string, unknown>),
    };
    const logger = await createLogger({ level: 'info', dataDir, stream: sink });
    logger.info({ password: 'nope' }, 'to both');
    const file = readFileSync(logFilePath(dataDir), 'utf8').trim().split('\n');
    expect(file).toHaveLength(1);
    expect(JSON.parse(file[0] ?? '')).toMatchObject({
      msg: 'to both',
      password: '[Redacted]',
      level: 30,
    });
    expect(lines).toHaveLength(1);
  });

  it('logs liveness polling at debug, everything else at info', async () => {
    const { logger, lines } = await captureLogger('debug');
    const { app } = await startApp({ logger });
    await app.inject({ method: 'GET', url: '/api/health' });
    await app.inject({ method: 'GET', url: '/api/meta' });
    const levelsFor = (url: string, msg: string) =>
      lines
        .filter((l) => l.msg === msg)
        .filter((l) =>
          msg === 'incoming request' ? (l.req as { url?: string }).url === url : true,
        )
        .map((l) => l.level);
    expect(levelsFor('/api/health', 'incoming request')).toEqual([20]);
    expect(levelsFor('/api/meta', 'incoming request')).toEqual([30]);
    expect(lines.filter((l) => l.msg === 'request completed').map((l) => l.level)).toEqual([
      20, 30,
    ]);

    const quiet = await captureLogger('info');
    const second = await startApp({ logger: quiet.logger });
    await second.app.inject({ method: 'GET', url: '/api/health' });
    expect(quiet.lines.some((l) => l.msg === 'request completed')).toBe(false);
  });

  it('rotates the log file by size and keeps three files', async () => {
    const dataDir = tempDir();
    const logger = await createLogger({
      level: 'info',
      dataDir,
      stream: { write: () => {} },
      logMaxBytes: 2000,
    });
    for (let i = 0; i < 200; i++) logger.info({ i }, 'x'.repeat(100));

    const dir = path.dirname(logFilePath(dataDir));
    expect(readdirSync(dir).sort()).toEqual(['server.log', 'server.log.1', 'server.log.2']);
    const read = (name: string) =>
      readFileSync(path.join(dir, name), 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { i: number }).i);
    for (const name of readdirSync(dir)) {
      expect(statSync(path.join(dir, name)).size).toBeLessThanOrEqual(2000);
    }
    // Whole lines only, newest in server.log, contiguous across the kept files.
    const kept = [...read('server.log.2'), ...read('server.log.1'), ...read('server.log')];
    expect(kept.at(-1)).toBe(199);
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, k) => 200 - kept.length + k));

    // A restart appends to the current file instead of truncating it.
    const before = read('server.log');
    const again = await createLogger({ level: 'info', dataDir, stream: { write: () => {} } });
    again.info({ i: 200 }, 'after restart');
    expect(read('server.log')).toEqual([...before, 200]);
  });

  it('silent level creates no log file', async () => {
    const dataDir = tempDir();
    const logger = await createLogger({ level: 'silent', dataDir });
    logger.error('nothing');
    expect(existsSync(logFilePath(dataDir))).toBe(false);
  });
});

describe('security headers', () => {
  it('are present on API, error and 404 responses, with no CORS headers', async () => {
    const { app } = await startApp();
    for (const url of ['/api/health', '/api/nope', '/', '/api/drafts/BAD!']) {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { origin: 'http://evil.example' },
      });
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-frame-options']).toBe('DENY');
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toMatch(/script-src[^;]*unsafe/);
      // Same-origin only: no wildcard hosts or ports, and no blanket inline styles.
      expect(csp).toContain("connect-src 'self';");
      expect(csp).toContain("style-src 'self';");
      expect(csp).not.toContain('*');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('does not answer CORS preflight with permission', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/api/drafts/a',
      headers: { origin: 'http://evil.example', 'access-control-request-method': 'PUT' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-methods']).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('data at rest permissions', () => {
  const mode = (file: string) => statSync(file).mode & 0o777;

  it('creates the data dir, database and logs readable by the owner only', async () => {
    const dataDir = path.join(tempDir(), 'data');
    const logger = await createLogger({ level: 'info', dataDir, stream: { write: () => {} } });
    const { app } = await startApp({ dataDir, logger });
    await app.inject({ method: 'PUT', url: '/api/drafts/a', payload: { text: 'x' } });

    expect(mode(dataDir)).toBe(0o700);
    expect(mode(path.join(dataDir, 'logs'))).toBe(0o700);
    expect(mode(logFilePath(dataDir))).toBe(0o600);
    for (const name of ['studio.db', 'studio.db-wal', 'studio.db-shm']) {
      expect(mode(path.join(dataDir, name)), name).toBe(0o600);
    }
  });

  it('tightens modes that were left open by an earlier run', async () => {
    const dataDir = tempDir();
    const first = await startApp({ dataDir });
    await first.app.inject({ method: 'PUT', url: '/api/drafts/a', payload: { text: 'x' } });
    await first.app.close();
    mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    writeFileSync(logFilePath(dataDir), '');
    chmodSync(dataDir, 0o755);
    chmodSync(path.join(dataDir, 'logs'), 0o755);
    chmodSync(logFilePath(dataDir), 0o644);
    chmodSync(path.join(dataDir, 'studio.db'), 0o644);

    const logger = await createLogger({ level: 'info', dataDir, stream: { write: () => {} } });
    const second = await startApp({ dataDir, logger });
    await second.app.inject({ method: 'PUT', url: '/api/drafts/b', payload: { text: 'y' } });
    expect(mode(dataDir)).toBe(0o700);
    expect(mode(path.join(dataDir, 'logs'))).toBe(0o700);
    expect(mode(logFilePath(dataDir))).toBe(0o600);
    for (const name of ['studio.db', 'studio.db-wal', 'studio.db-shm']) {
      expect(mode(path.join(dataDir, name)), name).toBe(0o600);
    }
  });
});

describe('REST snapshot watermark', () => {
  it('stamps every /api response with the boot id and the sequence seen on arrival', async () => {
    const { app } = await startApp();
    const get = await app.inject({ method: 'GET', url: '/api/drafts/a' });
    expect(get.headers['x-studio-boot-id']).toBe(app.studio.bootId);
    expect(get.headers['x-studio-sequence']).toBe('1'); // system.server.started

    // A write reports the sequence BEFORE its own event: a lower bound, never ahead.
    const put = await app.inject({ method: 'PUT', url: '/api/drafts/a', payload: { text: 'x' } });
    expect(put.headers['x-studio-sequence']).toBe('1');
    expect(app.studio.bus.lastSequence).toBe(2);
    const after = await app.inject({ method: 'GET', url: '/api/preferences/app' });
    expect(after.headers['x-studio-sequence']).toBe('2');

    const missing = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(missing.headers['x-studio-sequence']).toBe('2');
    const page = await app.inject({ method: 'GET', url: '/' });
    expect(page.headers['x-studio-sequence']).toBeUndefined();
    expect(page.headers['x-studio-boot-id']).toBeUndefined();
  });
});

describe('framework errors use the ApiError shape', () => {
  it('covers bad URLs and requests the HTTP parser rejects', async () => {
    const { app } = await startApp();
    const port = await listen(app);

    const badUrl = await fetch(`http://127.0.0.1:${port}/api/drafts/%E0%A4%A`);
    expect(badUrl.status).toBe(400);
    expect(ApiError.parse(await badUrl.json()).error.code).toBe('bad_request');

    const raw = async (request: string): Promise<string> => {
      const { connect } = await import('node:net');
      return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => socket.write(request));
        let data = '';
        socket.on('data', (chunk: Buffer) => (data += chunk.toString()));
        socket.on('close', () => resolve(data));
        socket.on('error', reject);
      });
    };
    const garbage = await raw('NOT HTTP AT ALL\r\n\r\n');
    expect(garbage).toMatch(/^HTTP\/1\.1 400 /);
    expect(ApiError.parse(JSON.parse(garbage.slice(garbage.indexOf('{')))).error.code).toBe(
      'bad_request',
    );
    const hugeHeader = await raw(
      `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: ${'a'.repeat(40_000)}\r\n\r\n`,
    );
    expect(hugeHeader).toMatch(/^HTTP\/1\.1 431 /);
    ApiError.parse(JSON.parse(hugeHeader.slice(hugeHeader.indexOf('{'))));
    // The server is still healthy afterwards.
    expect((await fetch(`http://127.0.0.1:${port}/api/health`)).status).toBe(200);
  });
});

describe('origin and host checks', () => {
  const put = (app: Awaited<ReturnType<typeof startApp>>['app'], headers: Record<string, string>) =>
    app.inject({ method: 'PUT', url: '/api/drafts/a', headers, payload: { text: 'pwned' } });

  it('rejects state-changing requests from foreign origins and leaves state untouched', async () => {
    const { app } = await startApp({ config: { allowedOrigins: ['http://127.0.0.1:8900'] } });
    const port = await listen(app);
    for (const origin of [
      'http://evil.example',
      'https://localhost:8900',
      'http://localhost.evil.example',
      'null',
      'file://',
      // Other local ports are other applications (for example the app under test).
      'http://localhost:3000',
      `http://127.0.0.1:${port + 1}`,
      `https://127.0.0.1:${port}`,
      'http://localhost:8900',
      'http://127.0.0.1:8900/',
      'http://localhost',
    ]) {
      const res = await put(app, { origin });
      expect(res.statusCode, origin).toBe(403);
      expect(ApiError.parse(res.json()).error).toMatchObject({
        code: 'forbidden',
        message: 'Origin not allowed',
      });
      for (const method of ['DELETE', 'POST', 'PATCH'] as const) {
        const other = await app.inject({ method, url: '/api/drafts/a', headers: { origin } });
        expect(other.statusCode, `${method} ${origin}`).toBe(403);
      }
    }
    // A browser always sends Origin on these requests; Sec-Fetch-Site without it is refused.
    for (const site of ['cross-site', 'same-site', 'same-origin', 'none']) {
      expect((await put(app, { 'sec-fetch-site': site })).statusCode, site).toBe(403);
    }
    expect((await app.inject({ method: 'GET', url: '/api/drafts/a' })).json()).toMatchObject({
      text: '',
      updatedAt: null,
    });
  });

  it('allows its own origin, configured origins and non-browser clients', async () => {
    const { app } = await startApp({ config: { allowedOrigins: ['http://127.0.0.1:8900'] } });
    const port = await listen(app);
    const accepted: Array<Record<string, string>> = [
      { origin: `http://127.0.0.1:${port}` },
      { origin: `http://localhost:${port}` },
      { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' },
      { origin: 'http://127.0.0.1:8900', 'sec-fetch-site': 'same-site' },
      {},
    ];
    for (const headers of accepted) {
      expect((await put(app, headers)).statusCode, JSON.stringify(headers)).toBe(200);
    }
    // Over a real socket as well, where Host carries the real port.
    const res = await fetch(`http://127.0.0.1:${port}/api/drafts/a`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` },
      body: JSON.stringify({ text: 'ok' }),
    });
    expect(res.status).toBe(200);
  });

  it('trusts no browser origin at all before the port is known', async () => {
    const { app } = await startApp();
    expect((await put(app, { origin: 'http://127.0.0.1:8901' })).statusCode).toBe(403);
    expect((await put(app, { origin: 'http://127.0.0.1:0' })).statusCode).toBe(403);
    expect((await put(app, {})).statusCode).toBe(200);
  });

  it('does not block cross-origin safe requests (they get no CORS grant either)', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { origin: 'http://evil.example' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects non-loopback Host headers (DNS rebinding) unless remote access is enabled', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'evil.example:8901' },
    });
    expect(res.statusCode).toBe(403);
    expect(ApiError.parse(res.json()).error.message).toBe('Host not allowed');
    for (const host of ['localhost:8901', '127.0.0.1:8901', '[::1]:8901', 'localhost']) {
      expect(
        (await app.inject({ method: 'GET', url: '/api/health', headers: { host } })).statusCode,
      ).toBe(200);
    }

    const remote = await startApp({
      config: { allowRemote: true, host: '0.0.0.0', allowedHosts: ['192.168.1.5'] },
    });
    const lan = { host: '192.168.1.5:8901' };
    expect(
      (await remote.app.inject({ method: 'GET', url: '/api/health', headers: lan })).statusCode,
    ).toBe(200);
    // G-05: remote mode keeps the DNS-rebinding defence; a foreign name with a matching Origin
    // (evil.example rebound to Studio's address) is refused, reads and writes alike.
    const rebound = { host: 'evil.example:8901', origin: 'http://evil.example:8901' };
    expect(
      (await remote.app.inject({ method: 'GET', url: '/api/health', headers: rebound })).statusCode,
    ).toBe(403);
    const reboundWrite = await remote.app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      headers: rebound,
      payload: { text: 'no' },
    });
    expect(reboundWrite.statusCode).toBe(403);
    expect(ApiError.parse(reboundWrite.json()).error.message).toBe('Host not allowed');
    expect(
      (
        await remote.app.inject({
          method: 'GET',
          url: '/api/health',
          headers: { host: '127.0.0.1:8901' },
        })
      ).statusCode,
    ).toBe(200);
    const sameOrigin = await remote.app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      headers: { ...lan, origin: 'http://192.168.1.5:8901' },
      payload: { text: 'ok' },
    });
    expect(sameOrigin.statusCode).toBe(200);
    const cross = await remote.app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      headers: { ...lan, origin: 'http://evil.example' },
      payload: { text: 'no' },
    });
    expect(cross.statusCode).toBe(403);
  });
});

describe('static web app', () => {
  it('returns a JSON 404 at / when there is no web build', async () => {
    const { app } = await startApp();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(404);
    expect(ApiError.parse(res.json()).error.code).toBe('not_found');
    expect((await app.inject({ method: 'GET', url: '/some/route' })).statusCode).toBe(404);
  });

  it('serves the build with SPA fallback, without shadowing /api', async () => {
    const webDist = path.join(tempDir(), 'dist');
    mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    writeFileSync(
      path.join(webDist, 'index.html'),
      '<!doctype html><title>studio</title><style>body{margin:0}</style>',
    );
    writeFileSync(path.join(webDist, 'assets', 'app-abc123.js'), 'console.log(1)');
    writeFileSync(path.join(webDist, '.secret'), 'hidden');
    const { app } = await startApp({ config: { webDist } });

    const index = await app.inject({ method: 'GET', url: '/' });
    expect(index.statusCode).toBe(200);
    expect(index.headers['content-type']).toMatch(/text\/html/);
    expect(index.body).toContain('<title>studio</title>');
    expect(index.headers['cache-control']).toBe('no-cache');
    // The inline first-paint style of the built page is allowed by hash, nothing else inline.
    expect(index.headers['content-security-policy']).toContain(
      `style-src 'self' 'sha256-${createHash('sha256').update('body{margin:0}').digest('base64')}';`,
    );
    expect(index.headers['x-request-id']).toBeDefined();

    const asset = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-type']).toMatch(/javascript/);
    expect(asset.headers['cache-control']).toContain('immutable');
    expect(asset.headers['x-content-type-options']).toBe('nosniff');

    const deep = await app.inject({ method: 'GET', url: '/conversations/123?tab=x' });
    expect(deep.statusCode).toBe(200);
    expect(deep.body).toContain('<title>studio</title>');
    expect(deep.headers['cache-control']).toBe('no-cache');

    const missingAsset = await app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(missingAsset.statusCode).toBe(404);
    expect(ApiError.parse(missingAsset.json()).error.code).toBe('not_found');

    const api = await app.inject({ method: 'GET', url: '/api/unknown' });
    expect(api.statusCode).toBe(404);
    expect(ApiError.parse(api.json()).error.code).toBe('not_found');
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);

    expect((await app.inject({ method: 'POST', url: '/conversations' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/.secret' })).body).not.toContain('hidden');
    expect((await app.inject({ method: 'GET', url: '/../../etc/passwd' })).body).not.toContain(
      'root:',
    );
    expect(
      (await app.inject({ method: 'GET', url: '/%2e%2e/%2e%2e/etc/passwd' })).body,
    ).not.toContain('root:');
    // Paths the file server refuses outright are a contract-shaped 403.
    const refused = await app.inject({ method: 'GET', url: '/a%00b.js' });
    expect(refused.statusCode).toBe(403);
    expect(ApiError.parse(refused.json()).error.code).toBe('forbidden');
  });
});
