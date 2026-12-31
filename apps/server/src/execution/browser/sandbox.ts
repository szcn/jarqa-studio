/**
 * K-397: can Chromium build its own sandbox on this machine? In a container it usually cannot (no
 * user namespaces, no new privileges for its helper), and then it does not start at all: "No
 * usable sandbox!", and every web test of skill mode ends before its first page. The run engine's
 * Chromium is started by Playwright without the sandbox everywhere; the Playwright MCP server of
 * skill mode asks for it.
 *
 * `auto` finds out on Linux by starting the installed Chromium for an empty page: it starts, the
 * sandbox stays on; it starts only without one, the browser gets `--no-sandbox` (there the
 * container is the fence). Where neither starts nothing is changed, so that the browser's own
 * words reach the person. macOS and Windows always have a sandbox: nothing is started there.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type BrowserSandboxSetting = 'auto' | 'on' | 'off';

/** Does the browser start? `said`: its reason when it does not (one line). */
export type BrowserStart = (
  executable: string,
  sandbox: boolean,
) => Promise<{ ok: boolean; said: string }>;

const START_TIMEOUT_MS = 15_000;

/** The line of the browser's output that says why, without its process id and time. */
function reasonOf(stderr: string, fallback: string): string {
  const lines = stderr.split('\n').map((line) => line.replace(/^\[[^\]]*\]\s*/, '').trim());
  const said = lines.find((line) => /sandbox|namespace/i.test(line)) ?? lines.find(Boolean);
  return (said ?? fallback).slice(0, 200);
}

export const startChromium: BrowserStart = async (executable, sandbox) => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'studio-chromium-'));
  const args = [
    '--headless',
    ...(sandbox ? [] : ['--no-sandbox']),
    '--no-first-run',
    // As Playwright starts it: without these the browser asks the person at a Mac for the password
    // of their keychain (on a Linux desktop: of the key ring), in a window that outlives it.
    '--use-mock-keychain',
    '--password-store=basic',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--user-data-dir=${profile}`,
    '--dump-dom',
    'about:blank',
  ];
  try {
    return await new Promise((resolve) => {
      const browser = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let page = '';
      let said = '';
      let answer: { ok: boolean; said: string } | null = null;
      // The answer is known with the page; the browser is ended then, and awaited: its profile
      // directory is removed below.
      const end = (ok: boolean, fallback: string): void => {
        answer ??= { ok, said: reasonOf(said, fallback) };
        browser.kill('SIGKILL');
      };
      const timer = setTimeout(() => end(false, 'no answer'), START_TIMEOUT_MS);
      browser.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        page = `${page}${chunk}`.slice(-4000);
        if (page.includes('</html>')) end(true, '');
      });
      browser.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        said = `${said}${chunk}`.slice(0, 8000);
      });
      browser.once('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, said: reasonOf('', err.message) });
      });
      browser.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve(answer ?? { ok: false, said: reasonOf(said, `exit ${code ?? signal}`) });
      });
    });
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
};

interface Log {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

export interface BrowserSandboxOptions {
  setting: BrowserSandboxSetting;
  /** The installed Chromium; null = none. */
  executable: () => string | null;
  logger: Log;
  platform?: NodeJS.Platform;
  start?: BrowserStart;
}

export class BrowserSandbox {
  readonly #o: BrowserSandboxOptions;
  #usable: boolean | null;
  #checking: Promise<void> | null = null;

  constructor(options: BrowserSandboxOptions) {
    this.#o = options;
    this.#usable = options.setting === 'auto' ? null : options.setting === 'on';
  }

  /** False: the browser is started with `--no-sandbox`. Null: not known, its own default. */
  get usable(): boolean | null {
    return this.#usable;
  }

  /** Once per process, before the server listens (`run.ts`); never throws. */
  check(): Promise<void> {
    this.#checking ??= this.#find().catch((err: unknown) =>
      this.#o.logger.warn({ err }, 'browser sandbox check failed'),
    );
    return this.#checking;
  }

  async #find(): Promise<void> {
    const { logger, start = startChromium, platform = process.platform } = this.#o;
    if (this.#usable !== null || platform !== 'linux') return;
    const executable = this.#o.executable();
    if (executable === null) return;
    const fenced = await start(executable, true);
    if (fenced.ok) {
      this.#usable = true;
      logger.info({ sandbox: true }, 'test browser starts with its own sandbox');
      return;
    }
    const plain = await start(executable, false);
    if (plain.ok) {
      this.#usable = false;
      logger.warn(
        { sandbox: false, reason: fenced.said },
        'test browser starts without its own sandbox (not available on this machine)',
      );
      return;
    }
    logger.error({ reason: plain.said }, 'the test browser does not start on this machine');
  }
}
