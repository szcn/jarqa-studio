import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterEach } from 'vitest';
import { buildApp } from '../src/app.ts';
import type { BuildAppOptions } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createLogger } from '../src/logger.ts';
import { MemoryCredentialStore } from './fake-provider.ts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';

const cleanups: Array<() => Promise<void> | void> = [];

/** Registers cleanup that runs (LIFO) after the current test. */
export function onCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // best effort
    }
  }
});

export function tempDir(prefix = 'studio-test-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function testConfig(dataDir: string, overrides: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    logLevel: 'silent',
    webDist: path.join(dataDir, 'no-web-dist'),
    // Tests never read the repository's library; they bring their own builtins.
    libraryDir: path.join(dataDir, 'no-library'),
    allowRemote: false,
    allowedOrigins: [],
    ...overrides,
  };
}

export interface TestApp {
  app: FastifyInstance;
  dataDir: string;
  config: Config;
}

export async function startApp(
  options: { dataDir?: string; config?: Partial<Config> } & Omit<
    Partial<BuildAppOptions>,
    'config'
  > = {},
): Promise<TestApp> {
  const { dataDir: givenDir, config: overrides, ...rest } = options;
  const dataDir = givenDir ?? tempDir();
  const config = testConfig(dataDir, overrides);
  // Tests never reach the real Claude Code or the real keychain unless they ask for it.
  const app = await buildApp({
    config,
    providers: [],
    credentials: new MemoryCredentialStore(),
    environmentSecrets: new MemoryJiraSecrets(),
    ...rest,
  });
  onCleanup(() => app.close());
  return { app, dataDir, config };
}

/** Starts listening on an ephemeral loopback port and returns it. */
export async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  return address.port;
}

/** A logger whose JSON lines are captured in memory. */
export async function captureLogger(level: Config['logLevel'] = 'info') {
  const lines: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });
  const logger = await createLogger({ level, stream });
  return { logger, lines };
}

export async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
