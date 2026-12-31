/**
 * K-397: web tests on a shared installation (a container). The skill-mode browser starts without
 * its own sandbox where the machine does not allow one, and an environment's proxy, a tunnel on
 * somebody's own computer, is not used there.
 */
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { chromiumExecutable, playwrightMcp } from '../src/agents/skill-workspace.ts';
import { loadConfig } from '../src/config.ts';
import { BrowserSandbox, startChromium } from '../src/execution/browser/sandbox.ts';
import type { BrowserSandboxSetting, BrowserStart } from '../src/execution/browser/sandbox.ts';
import { startApp, tempDir } from './helpers.ts';

const NO_SANDBOX = 'No usable sandbox! If you are running on Ubuntu 23.10+ …';

/** A machine on which the browser starts with / without its sandbox. */
function machine(
  starts: { fenced: boolean; plain: boolean },
  options: { setting?: BrowserSandboxSetting; platform?: NodeJS.Platform; missing?: boolean } = {},
) {
  const tried: boolean[] = [];
  const start: BrowserStart = async (_executable, sandbox) => {
    tried.push(sandbox);
    const ok = sandbox ? starts.fenced : starts.plain;
    return { ok, said: ok ? '' : sandbox ? NO_SANDBOX : 'libnss3.so: cannot open' };
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sandbox = new BrowserSandbox({
    setting: options.setting ?? 'auto',
    executable: () => (options.missing ? null : '/opt/chrome'),
    logger,
    platform: options.platform ?? 'linux',
    start,
  });
  return { sandbox, tried, logger };
}

describe('K-397: the sandbox of the skill-mode browser', () => {
  it('auto: a container without user namespaces starts the browser without a sandbox', async () => {
    const pod = machine({ fenced: false, plain: true });
    expect(pod.sandbox.usable).toBeNull();
    await Promise.all([pod.sandbox.check(), pod.sandbox.check()]);
    expect(pod.sandbox.usable).toBe(false);
    expect(pod.tried).toEqual([true, false]);
    expect(pod.logger.warn).toHaveBeenCalledWith(
      { sandbox: false, reason: NO_SANDBOX },
      expect.stringContaining('without its own sandbox'),
    );
  });

  it('auto: where the sandbox works it stays; where the browser never starts nothing changes', async () => {
    const free = machine({ fenced: true, plain: true });
    await free.sandbox.check();
    expect(free.sandbox.usable).toBe(true);
    expect(free.tried).toEqual([true]);

    const broken = machine({ fenced: false, plain: false });
    await broken.sandbox.check();
    expect(broken.sandbox.usable).toBeNull();
    expect(broken.logger.error).toHaveBeenCalledWith(
      { reason: 'libnss3.so: cannot open' },
      expect.stringContaining('does not start'),
    );
  });

  it('starts nothing on macOS, without a browser, or when the setting decides', async () => {
    for (const quiet of [
      machine({ fenced: false, plain: true }, { platform: 'darwin' }),
      machine({ fenced: false, plain: true }, { missing: true }),
    ]) {
      await quiet.sandbox.check();
      expect(quiet.sandbox.usable).toBeNull();
      expect(quiet.tried).toEqual([]);
    }
    for (const setting of ['on', 'off'] as const) {
      const told = machine({ fenced: false, plain: false }, { setting });
      await told.sandbox.check();
      expect(told.sandbox.usable).toBe(setting === 'on');
      expect(told.tried).toEqual([]);
    }
    expect(loadConfig({}).browserSandbox).toBe('auto');
    expect(loadConfig({ STUDIO_BROWSER_SANDBOX: 'off' }).browserSandbox).toBe('off');
    expect(() => loadConfig({ STUDIO_BROWSER_SANDBOX: 'hayir' })).toThrow();
  });

  it('a check that fails is noted, never thrown', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sandbox = new BrowserSandbox({
      setting: 'auto',
      executable: () => '/opt/chrome',
      logger,
      platform: 'linux',
      start: () => Promise.reject(new Error('EACCES')),
    });
    await sandbox.check();
    expect(sandbox.usable).toBeNull();
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('the Playwright MCP command says --no-sandbox only when told so', () => {
    const args = (sandbox?: boolean) =>
      playwrightMcp({ workspace: '/tmp/ws', proxy: null, sandbox })?.args;
    if (args() === undefined) return; // package not installed
    expect(args(false)).toContain('--no-sandbox');
    expect(args(true)).not.toContain('--no-sandbox');
    expect(args()).not.toContain('--no-sandbox');
  });

  it('never touches the keychain of the person at the machine', async () => {
    // A stand-in that prints how it was started, as a page.
    const file = path.join(tempDir(), 'tarayici');
    writeFileSync(file, '#!/bin/sh\necho "$@" >&2\nexit 3\n', { mode: 0o755 });
    const { ok, said } = await startChromium(file, true);
    expect(ok).toBe(false);
    expect(said).toContain('--use-mock-keychain');
    expect(said).toContain('--password-store=basic');
  });

  it('asks the real Chromium; a file that is no browser says why', async () => {
    const executable = chromiumExecutable();
    if (executable !== null && existsSync(executable))
      expect(await startChromium(executable, false)).toMatchObject({ ok: true });
    const none = await startChromium('/yok/chrome', true);
    expect(none.ok).toBe(false);
    expect(none.said).toContain('ENOENT');
  }, 30_000);
});

describe('K-397: an environment’s proxy on a shared installation', () => {
  const POD = { deployment: 'pod' as const, identityHeader: 'x-forwarded-email' };
  const headers = { 'x-forwarded-email': 'ayse@example.test' };
  const body = {
    name: 'Test sitesi',
    baseUrl: 'https://test.example.com',
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  };
  const proxy = { kind: 'socks5', host: '127.0.0.1', port: 1080 };

  it('a record brought along with a tunnel is read without it; a new one is refused', async () => {
    const { app } = await startApp({ config: POD });
    const saved = await app.inject({
      method: 'POST',
      url: '/api/environments',
      headers,
      payload: { ...body, proxy: null },
    });
    expect(saved.statusCode).toBe(201);
    const { id } = saved.json();
    // What a move from a person's computer leaves in the database.
    app.studio.database.sqlite
      .prepare('UPDATE environments SET proxy_json = ? WHERE id = ?')
      .run(JSON.stringify(proxy), id);
    expect(app.studio.execution.environments.get(id).proxy).toBeNull();
    const list = await app.inject({ method: 'GET', url: '/api/environments', headers });
    expect(list.json().items[0].proxy).toBeNull();
    expect(app.studio.execution.environments.find(body.baseUrl)?.proxy).toBeNull();

    const refused = await app.inject({
      method: 'PUT',
      url: `/api/environments/${id}`,
      headers,
      payload: { ...body, proxy },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain('Ortak kurulumda ağ vekili kullanılmaz');
  });

  it('on a person’s own computer the tunnel is used as before', async () => {
    const { app } = await startApp();
    const saved = await app.inject({
      method: 'POST',
      url: '/api/environments',
      payload: { ...body, proxy },
    });
    expect(saved.statusCode).toBe(201);
    expect(app.studio.execution.environments.list()[0]?.proxy).toEqual(proxy);
  });
});
