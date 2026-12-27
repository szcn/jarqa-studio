import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Draft, HealthResponse } from '@studio/contracts';
import { SERVER_ROOT } from '../src/paths.ts';
import { onCleanup, tempDir, waitFor } from './helpers.ts';

interface Running {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Runs the real entry point (`node src/main.ts`) with a temp data dir. */
function run(env: Record<string, string>): Running {
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: SERVER_ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      STUDIO_DATA_DIR: tempDir(),
      STUDIO_WEB_DIST: path.join(tempDir(), 'none'),
      STUDIO_PORT: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  onCleanup(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (err += chunk.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal })),
  );
  return { child, stdout: () => out, stderr: () => err, exit };
}

function logLines(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function listeningPort(server: Running): Promise<number> {
  let port: number | undefined;
  await waitFor(() => {
    const line = logLines(server.stdout()).find((l) => l.msg === 'server listening');
    if (typeof line?.port === 'number') port = line.port;
    return port !== undefined || server.child.exitCode !== null;
  }, 10_000);
  if (port === undefined) throw new Error(`server did not start: ${server.stderr()}`);
  return port;
}

describe('process lifecycle (node src/main.ts)', () => {
  it('starts under native type stripping, serves requests, and exits 0 on SIGTERM', async () => {
    const dataDir = tempDir();
    const server = run({ STUDIO_DATA_DIR: dataDir });
    const port = await listeningPort(server);
    const base = `http://127.0.0.1:${port}`;

    HealthResponse.parse(await (await fetch(`${base}/api/health`)).json());
    const put = await fetch(`${base}/api/drafts/smoke`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'persisted' }),
    });
    expect(Draft.parse(await put.json()).text).toBe('persisted');

    server.child.kill('SIGTERM');
    expect(await server.exit).toEqual({ code: 0, signal: null });
    const messages = logLines(server.stdout()).map((l) => l.msg);
    expect(messages).toContain('shutting down');
    expect(messages).toContain('shutdown complete');
    await expect(fetch(`${base}/api/health`)).rejects.toThrow();

    // Logs also went to the data dir, and the database was checkpointed and closed cleanly.
    const fileLog = readFileSync(path.join(dataDir, 'logs', 'server.log'), 'utf8');
    expect(fileLog).toContain('server listening');
    expect(fileLog).toContain('shutdown complete');
    expect(existsSync(path.join(dataDir, 'studio.db'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'studio.db-wal'))).toBe(false);

    // A second process on the same data dir sees the data.
    const again = run({ STUDIO_DATA_DIR: dataDir });
    const port2 = await listeningPort(again);
    const draft = Draft.parse(
      await (await fetch(`http://127.0.0.1:${port2}/api/drafts/smoke`)).json(),
    );
    expect(draft.text).toBe('persisted');
    again.child.kill('SIGINT');
    expect(await again.exit).toEqual({ code: 0, signal: null });
  });

  it('exits 1 with a clear message on invalid environment', async () => {
    const server = run({ STUDIO_PORT: 'not-a-port' });
    expect(await server.exit).toEqual({ code: 1, signal: null });
    expect(server.stderr()).toContain('Invalid environment configuration');
    expect(server.stderr()).toContain('STUDIO_PORT');
    expect(server.stderr()).not.toMatch(/\n\s+at /);
  });

  it('refuses to run under --preserve-symlinks with a clear message instead of a module error', async () => {
    const server = run({ NODE_OPTIONS: '--preserve-symlinks' });
    expect(await server.exit).toEqual({ code: 1, signal: null });
    expect(server.stderr()).toContain('--preserve-symlinks');
    expect(server.stderr()).not.toMatch(/\n\s+at /);
  });

  it('refuses a non-loopback host without STUDIO_ALLOW_REMOTE=1', async () => {
    const dataDir = tempDir();
    const server = run({ STUDIO_HOST: '0.0.0.0', STUDIO_DATA_DIR: dataDir });
    expect(await server.exit).toEqual({ code: 1, signal: null });
    expect(server.stderr()).toContain('STUDIO_ALLOW_REMOTE=1');
    // Refused before touching the data dir.
    expect(existsSync(path.join(dataDir, 'studio.db'))).toBe(false);
  });

  it('exits 1 with a clear message when the port is in use', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    onCleanup(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
    const port = (blocker.address() as AddressInfo).port;

    const server = run({ STUDIO_PORT: String(port) });
    expect(await server.exit).toEqual({ code: 1, signal: null });
    expect(server.stderr()).toContain(`Port ${port} on 127.0.0.1 is already in use`);
  });

  it('exits 1 with a clear message when the database is newer than the code', async () => {
    const dataDir = tempDir();
    const first = run({ STUDIO_DATA_DIR: dataDir });
    await listeningPort(first);
    first.child.kill('SIGTERM');
    await first.exit;

    const { default: BetterSqlite3 } = await import('better-sqlite3');
    const raw = new BetterSqlite3(path.join(dataDir, 'studio.db'));
    raw
      .prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (99, 'future', 'x', 'now')",
      )
      .run();
    raw.close();

    const second = run({ STUDIO_DATA_DIR: dataDir });
    expect(await second.exit).toEqual({ code: 1, signal: null });
    expect(second.stderr()).toContain('Database cannot be used');
    expect(second.stderr()).toContain('newer JARQA Studio');
  });
});
