import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { buildApp as BuildApp, BuildAppOptions } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { InstanceLockError } from './db/instance-lock.ts';
import { MigrationError } from './db/migrator.ts';
import { createLogger } from './logger.ts';
import { REPO_ROOT, SERVER_VERSION } from './paths.ts';
import { SHUTDOWN_HARD_EXIT_MS } from './shutdown.ts';

/** K-397: how long the start waits for the browser check at most. */
const BROWSER_CHECK_WAIT_MS = 5000;

function fail(message: string): never {
  process.stderr.write(`\n[jarqa-studio] ${message}\n\n`);
  process.exit(1);
}

function failListen(err: unknown, config: Config): never {
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  if (code === 'EADDRINUSE')
    fail(
      `Port ${config.port} on ${config.host} is already in use. Another JARQA Studio instance may be running; ` +
        `stop it or set STUDIO_PORT to a free port.`,
    );
  if (code === 'EACCES' || code === 'EADDRNOTAVAIL')
    fail(`Cannot bind ${config.host}:${config.port} (${String(code)}).`);
  fail(`Could not start listening: ${err instanceof Error ? err.message : String(err)}`);
}

/** Binds and releases the address once; the error when it cannot be bound, else null. */
export function probePort(host: string, port: number): Promise<unknown> {
  // Port 0 asks the system for a free one: nothing to check.
  if (port === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', (err) => resolve(err));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(null)));
  });
}

/**
 * What a non-default entry point may replace. The shipped entry (main.ts) passes nothing; the
 * E2E entry passes scripted providers, Jira test mode and an in-process fake Hindsight
 * (`knowledge`, used only when `STUDIO_KNOWLEDGE_ENABLED=1`).
 */
export type RunOverrides = Pick<
  BuildAppOptions,
  | 'providers'
  | 'credentials'
  | 'engineTimeouts'
  | 'jira'
  | 'knowledge'
  | 'environmentSecrets'
  // K-448: the E2E entry shortens the wait between two looks at a retest.
  | 'fixTickMs'
>;

/**
 * Loads the configuration, builds the app, listens, and wires signals. Shared by the real
 * entry point and by the E2E test entry (which injects a scripted provider), so both start
 * the server the same way.
 */
export async function runServer(overrides: RunOverrides = {}): Promise<void> {
  // Optional repo-root .env; variables already present in the environment win.
  const envFile = path.join(REPO_ROOT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }

  const logger = await createLogger({
    level: config.logLevel,
    dataDir: config.dataDir,
    pretty: process.stdout.isTTY && process.env.NODE_ENV !== 'production',
  });

  // Loaded lazily so that a broken workspace link fails with an actionable message (see
  // preflight.ts for why the packages must resolve to their real directories).
  let buildApp: typeof BuildApp;
  try {
    ({ buildApp } = await import('./app.ts'));
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    if (code === 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING') {
      fail(
        'Cannot load workspace packages as TypeScript. Install dependencies with `./pnpm install` ' +
          'so that node_modules/@studio/* are symlinks into packages/.',
      );
    }
    throw err;
  }

  // K-129: a port that is already taken stops the start before the database is opened, so a
  // process that cannot serve never runs startup recovery. (The data directory lock in
  // buildApp is what protects a running instance; this only spares a pointless start.)
  const portError = await probePort(config.host, config.port);
  if (portError !== null) failListen(portError, config);

  let app: Awaited<ReturnType<typeof buildApp>>;
  try {
    app = await buildApp({ config, logger, ...overrides });
  } catch (err) {
    if (err instanceof InstanceLockError) {
      logger.fatal({ lockFile: err.file, ownerPid: err.pid }, 'data directory is in use');
      fail(err.message);
    }
    logger.fatal({ err }, 'startup failed');
    if (err instanceof MigrationError) fail(`Database cannot be used: ${err.message}`);
    fail(`Startup failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  let shuttingDown = false;
  const shutdown = (signal: string, exitCode = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const hardExit = setTimeout(() => {
      logger.error(
        { timeoutMs: SHUTDOWN_HARD_EXIT_MS },
        'graceful shutdown timed out; forcing exit',
      );
      process.exit(1);
    }, SHUTDOWN_HARD_EXIT_MS);
    hardExit.unref();
    app.close().then(
      () => {
        logger.info('shutdown complete');
        process.exit(exitCode);
      },
      (err: unknown) => {
        logger.error({ err }, 'error during shutdown');
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // A-07: an unhandled rejection still ends the process (state may be inconsistent), but through
  // the graceful shutdown (runs closed with their reason, browser temp files removed), bounded
  // by the same hard exit; exit code 1.
  fatalShutdown = (reason) => {
    logger.fatal({ err: reason }, 'unhandled rejection; shutting down');
    shutdown('unhandledRejection', 1);
  };

  // K-397: known before the first request can start a run (well under a second; Linux only). A
  // browser that hangs does not hold the start back.
  await Promise.race([
    app.studio.browserSandbox.check(),
    delay(BROWSER_CHECK_WAIT_MS, undefined, { ref: false }),
  ]);

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    await app.close().catch(() => {});
    logger.fatal({ err }, 'listen failed');
    failListen(err, config);
  }

  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : config.port;
  logger.info(
    {
      host: config.host,
      port,
      version: SERVER_VERSION,
      dataDir: config.dataDir,
      bootId: app.studio.bootId,
    },
    'server listening',
  );

  // K-394: one throw-away knowledge search, so that the first person's search is not the slow
  // one. After the port is open and awaited by nobody; the shipped entry point only (an entry
  // that brings its own knowledge service, the E2E one, does not warm it up).
  const knowledge = app.studio.knowledge;
  if (knowledge && config.knowledge?.warmUp === true && overrides.knowledge === undefined)
    void knowledge.warmUp();
}

/** Set once the app is built: the graceful shutdown for a fatal error. */
let fatalShutdown: ((reason: unknown) => void) | null = null;

process.on('unhandledRejection', (reason) => {
  process.stderr.write(
    `[jarqa-studio] unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}\n`,
  );
  if (fatalShutdown) fatalShutdown(reason);
  else process.exit(1);
});
