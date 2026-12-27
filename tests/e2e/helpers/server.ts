import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startJiraMock, type JiraMock } from '../../fixtures/jira-mock/server.ts';
import { HOST } from './ports.ts';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
export const WEB_DIST = path.join(REPO_ROOT, 'apps/web/dist');

/** Every process/server this worker started and has not yet stopped; swept on worker exit. */
const liveChildren = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of liveChildren) child.kill('SIGKILL');
});

export function isListening(port: number, host: string = HOST): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.setTimeout(500);
    const done = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function waitUntilFree(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (await isListening(port)) {
    if (Date.now() > deadline) throw new Error(`Port ${port} is still in use after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A fresh, empty data dir outside the repo; the real `storage/` is never used. */
export function makeDataDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'jarqa-studio-e2e-'));
}

export function removeDataDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

export interface Backend {
  url: string;
  port: number;
  dataDir: string;
  /** Captured stdout+stderr, for diagnostics. */
  output(): string;
  /**
   * SIGTERM, then SIGKILL after 6s. Resolves once the process is gone and the port is free.
   * A mock Jira started with the backend is closed with it.
   */
  stop(): Promise<void>;
  /** The mock Jira of `startBackend({ jira })`; undefined when none was asked for. */
  jira?: JiraMock;
}

/**
 * Port of the mock Jira the interface E2E talks to (FAZ 7). STUDIO_E2E_JIRA_PORT, default 8891
 * (the main session's fake-target slice 8890–8894; #445): 8895–8899 is the second session's, which
 * sets STUDIO_E2E_JIRA_PORT=8897 itself. Never 8904 (the server session's) and never a fixed number
 * in a spec.
 */
export function jiraMockPort(): number {
  const raw = process.env.STUDIO_E2E_JIRA_PORT;
  if (raw === undefined || raw === '') return 8891;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 8904) {
    throw new Error(`STUDIO_E2E_JIRA_PORT must be a free port other than 8904, got "${raw}"`);
  }
  return port;
}
export const JIRA_MOCK_PORT = jiraMockPort();
export const JIRA_MOCK_URL = `http://${HOST}:${JIRA_MOCK_PORT}`;
/**
 * A second mock site, for the "which site?" question (STUDIO_E2E_JIRA_PORT_2, default the port
 * below the first: 8890 by default). A spec starts and closes it itself with `startJiraMock`.
 */
export const JIRA_MOCK_PORT_2 = Number(process.env.STUDIO_E2E_JIRA_PORT_2 ?? JIRA_MOCK_PORT - 1);

/** The shipped entry point: real providers (the installed Claude Code). */
export const REAL_ENTRY = 'apps/server/src/main.ts';
/** Same server, scripted model runtime; see test-server.ts. The default for interface tests. */
export const SCRIPTED_ENTRY = 'tests/e2e/helpers/test-server.ts';

/**
 * Spawns the real server process and waits for /api/health. By default the model runtime is
 * the scripted one (deterministic, no Claude usage); pass `entry: REAL_ENTRY` for the real one.
 */
export async function startBackend(options: {
  port: number;
  dataDir: string;
  /** Extra environment, e.g. STUDIO_ALLOWED_ORIGINS for a page served from another port. */
  env?: Record<string, string>;
  entry?: string;
  /**
   * FAZ 7: also start the mock Jira (tests/fixtures/jira-mock) and start Studio in Jira test
   * mode with an in-memory secret store (never the OS keychain) and the mock as the Atlassian
   * gateway of scoped tokens. `true`: on `JIRA_MOCK_PORT`. Only the scripted entry honours it.
   */
  jira?: boolean | { port?: number };
}): Promise<Backend> {
  const { port, dataDir } = options;
  if (await isListening(port)) throw new Error(`Port ${port} is already in use; refusing to start`);

  let jira: JiraMock | undefined;
  if (options.jira !== undefined && options.jira !== false) {
    const jiraPort = (options.jira === true ? undefined : options.jira.port) ?? JIRA_MOCK_PORT;
    if (await isListening(jiraPort))
      throw new Error(`Port ${jiraPort} is already in use; refusing to start the mock Jira`);
    jira = await startJiraMock({ port: jiraPort, host: HOST });
  }
  const jiraEnv: Record<string, string> =
    jira === undefined
      ? {}
      : {
          STUDIO_E2E_JIRA: '1',
          STUDIO_JIRA_TEST_MODE: '1',
          STUDIO_JIRA_GATEWAY_BASE: jira.url,
        };

  let log = '';
  const child = spawn(process.execPath, [options.entry ?? SCRIPTED_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      STUDIO_HOST: HOST,
      STUDIO_PORT: String(port),
      STUDIO_DATA_DIR: dataDir,
      STUDIO_WEB_DIST: WEB_DIST,
      STUDIO_LOG_LEVEL: 'warn',
      // K-330: the suite asserts the FAZ 8 guards (server verdict, budgets, gates); skill mode
      // (the default, `off`) is covered by the server's unit tests and the real smoke.
      STUDIO_GUARDS: 'on',
      ...jiraEnv,
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  liveChildren.add(child);
  child.stdout.on('data', (chunk) => (log += String(chunk)));
  child.stderr.on('data', (chunk) => (log += String(chunk)));
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      liveChildren.delete(child);
      resolve();
    }),
  );

  const url = `http://${HOST}:${port}`;
  async function stop(): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const forced = setTimeout(() => child.kill('SIGKILL'), 6000);
      await exited;
      clearTimeout(forced);
    }
    await waitUntilFree(port);
    if (jira !== undefined) {
      const mock = jira;
      jira = undefined;
      await mock.close();
      await waitUntilFree(mock.port);
    }
  }

  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) {
      await jira?.close();
      throw new Error(`Server exited during startup:\n${log}`);
    }
    try {
      const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`Server did not answer /api/health within 15s:\n${log}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  return { url, port, dataDir, output: () => log, stop, ...(jira ? { jira } : {}) };
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export interface StaticProxy {
  url: string;
  stop(): Promise<void>;
}

/**
 * Serves the built web app (with SPA fallback) and proxies `/api` (HTTP and WebSocket upgrade)
 * to `backendPort`. It stays up while the backend is down, which answers 502 to the page --
 * the same thing a reverse proxy or the Vite dev proxy does. No app behaviour is mocked.
 */
export async function startStaticProxy(options: {
  port: number;
  backendPort: number;
}): Promise<StaticProxy> {
  const { port, backendPort } = options;
  const sockets = new Set<net.Socket>();
  const isApi = (url: string) =>
    url === '/api' || url.startsWith('/api/') || url.startsWith('/api?');

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (isApi(url)) {
      const upstream = http.request(
        { host: HOST, port: backendPort, method: req.method, path: url, headers: req.headers },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('backend unreachable');
      });
      req.pipe(upstream);
      return;
    }
    const pathname = decodeURIComponent(url.split('?', 1)[0] ?? '/');
    const candidate = path.join(WEB_DIST, path.normalize(pathname));
    const inside = candidate === WEB_DIST || candidate.startsWith(WEB_DIST + path.sep);
    const isFile = inside && existsSync(candidate) && statSync(candidate).isFile();
    if (!isFile && path.extname(pathname) !== '') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    const file = isFile ? candidate : path.join(WEB_DIST, 'index.html');
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    createReadStream(file).pipe(res);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    if (!isApi(req.url ?? '')) return clientSocket.destroy();
    const upstream = net.connect({ host: HOST, port: backendPort }, () => {
      const headers = Object.entries(req.headers)
        .flatMap(([name, value]) =>
          (Array.isArray(value) ? value : [value]).map((v) => `${name}: ${v}`),
        )
        .join('\r\n');
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    upstream.on('close', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    clientSocket.on('close', () => upstream.destroy());
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, resolve);
  });

  return {
    url: `http://${HOST}:${port}`,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await waitUntilFree(port);
    },
  };
}

/** A tiny blank page on its own port: a foreign origin from which a browser attacks the API. */
export async function startBlankPage(port: number): Promise<StaticProxy> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html lang="en"><head><title>foreign</title></head><body></body></html>',
    );
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, resolve);
  });
  return {
    url: `http://${HOST}:${port}`,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await waitUntilFree(port);
    },
  };
}

export interface DevServer {
  url: string;
  output(): string;
  stop(): Promise<void>;
}

/**
 * Starts the REAL Vite dev server the way a developer does
 * (`./pnpm --filter @studio/web dev`), with the ports taken from the environment exactly as
 * apps/web/vite.config.ts reads them. The whole process group is killed on stop.
 */
export async function startViteDev(options: {
  webPort: number;
  apiPort: number;
}): Promise<DevServer> {
  const { webPort, apiPort } = options;
  if (await isListening(webPort)) throw new Error(`Port ${webPort} is already in use`);
  let log = '';
  // --bypass-lock: Vite refuses a second dev server for the same project; the developer's own
  // `./pnpm dev` (8900) may be running while the suite starts its instance on the E2E ports.
  const args = ['--filter', '@studio/web', 'dev', '--bypass-lock'];
  const child = spawn(path.join(REPO_ROOT, 'pnpm'), args, {
    cwd: REPO_ROOT,
    env: { ...process.env, STUDIO_PORT: String(apiPort), STUDIO_WEB_PORT: String(webPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // own process group: pnpm -> vite are killed together
  });
  liveChildren.add(child);
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      /* already gone */
    }
  };
  process.on('exit', () => killGroup('SIGKILL'));
  child.stdout.on('data', (chunk) => (log += String(chunk)));
  child.stderr.on('data', (chunk) => (log += String(chunk)));
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      liveChildren.delete(child);
      resolve();
    }),
  );
  const url = `http://${HOST}:${webPort}`;
  async function stop(): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      killGroup('SIGTERM');
      const forced = setTimeout(() => killGroup('SIGKILL'), 5000);
      await exited;
      clearTimeout(forced);
    }
    killGroup('SIGKILL'); // any straggler of the group
    await waitUntilFree(webPort);
  }
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Vite dev server exited during startup:\n${log}`);
    try {
      const response = await fetch(url + '/', { signal: AbortSignal.timeout(2000) });
      if (response.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`Vite dev server did not answer within 60s:\n${log}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { url, output: () => log, stop };
}
