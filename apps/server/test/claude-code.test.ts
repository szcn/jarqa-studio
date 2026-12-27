import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  claudeEnvironment,
  ClaudeCodeProvider,
  findExecutable,
} from '../src/providers/claude-code.ts';
import type { RuntimeEvent } from '../src/providers/types.ts';
import { tempDir } from './helpers.ts';

/**
 * These tests never start the real Claude Code. `discover()` is only driven down the paths
 * that return before the model-listing step (which would spawn the Agent SDK): a fake `claude`
 * shell script answers `--version` and `auth status`, and records anything else it is asked.
 */
function fakeClaude(options: { version?: string; versionExit?: number; auth?: string }): {
  executable: string;
  invocations: () => string[];
  dir: string;
} {
  const dir = tempDir('studio-fake-claude-');
  const log = path.join(dir, 'invocations.log');
  const executable = path.join(dir, 'claude');
  writeFileSync(
    executable,
    [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      'if [ "$1" = "--version" ]; then',
      `  echo '${options.version ?? '2.5.9 (Claude Code)'}'`,
      `  exit ${options.versionExit ?? 0}`,
      'fi',
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
      `  echo '${options.auth ?? '{"loggedIn":false}'}'`,
      '  exit 0',
      'fi',
      'exit 64',
      '',
    ].join('\n'),
  );
  chmodSync(executable, 0o755);
  return {
    executable,
    dir,
    invocations: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

function provider(executablePath: string | undefined, env: NodeJS.ProcessEnv = {}) {
  const workDir = path.join(tempDir('studio-claude-work-'), 'chat');
  return new ClaudeCodeProvider({
    workDir,
    appVersion: '0.0.0-test',
    env: { PATH: '/usr/bin:/bin', ...env },
    ...(executablePath !== undefined ? { executablePath } : {}),
  });
}

describe('claudeEnvironment', () => {
  it('removes API credentials so subscription use never silently becomes paid use', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/home/x',
      ANTHROPIC_API_KEY: 'sk-ant-should-not-pass',
      ANTHROPIC_AUTH_TOKEN: 'token-should-not-pass',
      ANTHROPIC_BASE_URL: 'https://example.invalid',
      OTHER: 'kept',
    };
    const out = claudeEnvironment(env, '1.2.3');
    expect(out.ANTHROPIC_API_KEY).toBeUndefined();
    expect(out.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect('ANTHROPIC_API_KEY' in out).toBe(false);
    expect('ANTHROPIC_AUTH_TOKEN' in out).toBe(false);
    expect(out).toMatchObject({ PATH: '/usr/bin', HOME: '/home/x', OTHER: 'kept' });
    expect(out.CLAUDE_AGENT_SDK_CLIENT_APP).toBe('jarqa-studio/1.2.3');
    expect(JSON.stringify(out)).not.toContain('should-not-pass');
    // The caller's environment is left as it was.
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-should-not-pass');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('token-should-not-pass');
  });
});

describe('findExecutable', () => {
  // A name nobody has in the fallback directories (~/.local/bin, /opt/homebrew/bin, …).
  const name = 'studio-test-tool-7f3a9c';

  it('finds an executable on PATH and returns null otherwise', () => {
    const dir = tempDir();
    const file = path.join(dir, name);
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
    expect(findExecutable(name, { PATH: dir })).toBe(file);
    expect(findExecutable(name, { PATH: `/nonexistent-a:${dir}:/nonexistent-b` })).toBe(file);
    expect(findExecutable(name, { PATH: `::${dir}` })).toBe(file);
    expect(findExecutable(name, { PATH: tempDir() })).toBeNull();
    expect(findExecutable(name, { PATH: '' })).toBeNull();
    expect(findExecutable(name, {})).toBeNull();
  });

  it('ignores a file that is not executable and prefers the first PATH entry', () => {
    const [a, b] = [tempDir(), tempDir()];
    writeFileSync(path.join(a, name), 'not runnable');
    chmodSync(path.join(a, name), 0o644);
    expect(findExecutable(name, { PATH: a })).toBeNull();
    writeFileSync(path.join(b, name), '#!/bin/sh\n');
    chmodSync(path.join(b, name), 0o755);
    expect(findExecutable(name, { PATH: `${a}:${b}` })).toBe(path.join(b, name));
    chmodSync(path.join(a, name), 0o755);
    expect(findExecutable(name, { PATH: `${a}:${b}` })).toBe(path.join(a, name));
  });
});

describe('ClaudeCodeProvider.discover (without reaching the runtime)', () => {
  it('declares what it can do', () => {
    expect(provider(undefined).capabilities()).toEqual({
      streaming: true,
      nativeResume: true,
      cancel: true,
      modelSelection: true,
      toolUse: true,
    });
    expect(provider(undefined).kind).toBe('claude-local');
  });

  it('reports not_installed when the configured executable does not exist or cannot run', async () => {
    const missing = await provider(path.join(tempDir(), 'claude')).discover();
    expect(missing).toMatchObject({
      state: 'not_installed',
      installed: false,
      remedy: 'install',
      authenticated: null,
      runtimeReachable: null,
      version: null,
      models: [],
      defaultModel: null,
    });
    expect(missing.detail).toEqual(expect.any(String));

    const dir = tempDir();
    writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(dir, 'claude'), 0o644);
    expect((await provider(path.join(dir, 'claude')).discover()).state).toBe('not_installed');
  });

  // Only meaningful on a machine where `claude` is not in one of the fixed fallback directories.
  it.skipIf(findExecutable('claude', { PATH: '/nonexistent-dir' }) !== null)(
    'reports not_installed when `claude` is nowhere on PATH',
    async () => {
      const empty = tempDir();
      const found = await provider(undefined, { PATH: empty }).discover();
      expect(found).toMatchObject({ state: 'not_installed', installed: false, remedy: 'install' });
    },
  );

  it('fails the turn with provider_not_installed instead of spawning anything', async () => {
    const p = provider(path.join(tempDir(), 'claude'));
    const events: RuntimeEvent[] = [];
    for await (const event of p.stream({
      conversationId: 'c1',
      prompt: 'merhaba',
      model: null,
      session: { id: null, resumeAt: null },
      history: [],
      ephemeral: true,
      signal: new AbortController().signal,
    }))
      events.push(event);
    expect(events).toEqual([
      {
        type: 'error',
        error: expect.objectContaining({ code: 'provider_not_installed', retryable: false }),
      },
    ]);
    await p.dispose();
  });

  it('reports authentication_required when Claude Code is installed but signed out', async () => {
    const fake = fakeClaude({ auth: '{"loggedIn":false,"authMethod":"none"}' });
    const found = await provider(fake.executable).discover();
    expect(found).toMatchObject({
      state: 'authentication_required',
      installed: true,
      authenticated: false,
      remedy: 'login',
      version: '2.5.9',
      authMethod: 'none',
      subscriptionType: null,
      models: [],
    });
    expect(found.detail).toContain('/login');
    // Nothing beyond the two read-only questions was asked: no runtime, no model.
    expect(fake.invocations()).toEqual(['--version', 'auth status']);
  });

  it('does not expose account details printed by `auth status`', async () => {
    const fake = fakeClaude({
      auth: '{"loggedIn":false,"email":"ada@example.com","orgName":"Gizli A.Ş.","subscriptionType":"max"}',
    });
    const found = await provider(fake.executable).discover();
    expect(found.state).toBe('authentication_required');
    expect(JSON.stringify(found)).not.toMatch(/ada@example|Gizli/);
  });

  it('reports an unreadable version as an error to fix by updating', async () => {
    const garbage = fakeClaude({ version: 'command not understood' });
    expect(await provider(garbage.executable).discover()).toMatchObject({
      state: 'error',
      installed: true,
      remedy: 'update',
      version: null,
    });
    expect(garbage.invocations()).toEqual(['--version']);

    const failing = fakeClaude({ version: '2.5.9', versionExit: 3 });
    const found = await provider(failing.executable).discover();
    expect(found).toMatchObject({ state: 'error', installed: true, remedy: 'update' });
    expect(failing.invocations()).toEqual(['--version']);
  });

  it('redacts what a broken executable prints', async () => {
    const leaky = fakeClaude({
      version: 'fatal: token=abcdef123456 for ada@example.com',
      versionExit: 1,
    });
    const found = await provider(leaky.executable).discover();
    expect(found.state).toBe('error');
    expect(found.detail).not.toMatch(/abcdef123456|ada@example/);
  });

  it('reports unsupported when the sign-in status is not in the expected format', async () => {
    const old = fakeClaude({ auth: 'Logged in as someone' });
    const found = await provider(old.executable).discover();
    expect(found).toMatchObject({
      state: 'unsupported',
      installed: true,
      remedy: 'update',
      version: '2.5.9',
    });
    expect(found.detail).toContain('2.5.9');
    expect(found.detail).not.toContain('someone');
    expect(old.invocations()).toEqual(['--version', 'auth status']);
  });

  it('does not hand API credentials from the server environment to Claude Code', async () => {
    const dir = tempDir();
    const dump = path.join(dir, 'env.txt');
    const executable = path.join(dir, 'claude');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      executable,
      [
        '#!/bin/sh',
        `/usr/bin/env >> '${dump}'`,
        'if [ "$1" = "--version" ]; then echo "2.5.9"; exit 0; fi',
        'echo \'{"loggedIn":false}\'',
        '',
      ].join('\n'),
    );
    chmodSync(executable, 0o755);
    await provider(executable, {
      ANTHROPIC_API_KEY: 'sk-ant-must-not-reach-claude',
      ANTHROPIC_AUTH_TOKEN: 'must-not-reach-claude',
      MARKER: 'visible',
    }).discover();
    const seen = readFileSync(dump, 'utf8');
    expect(seen).toContain('MARKER=visible');
    expect(seen).toContain('CLAUDE_AGENT_SDK_CLIENT_APP=jarqa-studio/0.0.0-test');
    expect(seen).not.toContain('must-not-reach-claude');
    expect(seen).not.toContain('ANTHROPIC_API_KEY');
  });
});

describe('cliSchema', () => {
  it('drops the $schema dialect marker that Claude Code rejects, keeps the rest', async () => {
    const { cliSchema, profileOptions } = await import('../src/providers/claude-code.ts');
    const { z } = await import('zod');
    const schema = z.toJSONSchema(z.object({ a: z.string() })) as Record<string, unknown>;
    expect(schema.$schema).toBeDefined();
    expect(cliSchema(schema)).toEqual({ ...schema, $schema: undefined });
    expect('$schema' in cliSchema(schema)).toBe(false);
    const options = profileOptions({
      systemPrompt: 'x',
      tools: [],
      maxTurns: 2,
      outputSchema: schema,
    });
    expect(JSON.stringify(options)).not.toContain('$schema');
  });
});
