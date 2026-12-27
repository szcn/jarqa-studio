import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHARED_SESSION_KEY,
  SESSION_FILE_ENV,
  SkillSessions,
  sessionCounts,
  sessionKey,
} from '../src/agents/skill-session.ts';
import { playwrightMcp } from '../src/agents/skill-workspace.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { credentialDenial } from '../src/providers/credential-guard.ts';

const mode = (file: string): number => statSync(file).mode & 0o777;
const store = (): { sessions: SkillSessions; dir: string } => {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'k351-')), 'skill-sessions');
  return { sessions: new SkillSessions(dir), dir };
};
const STATE = JSON.stringify({
  cookies: [{ name: 'sid', value: 'Synth-Cookie-1', domain: 'shop.test', path: '/' }],
  origins: [{ origin: 'http://shop.test', localStorage: [{ name: 't', value: 'Synth-Local-2' }] }],
});

describe('K-351: the stored browser session of skill mode', () => {
  afterEach(() => vi.useRealTimers());

  it('the switch: off by default, refused on the shared pod', () => {
    expect(loadConfig({}).skillStorageState).toBeUndefined();
    expect(loadConfig({ STUDIO_SKILL_STORAGE_STATE: '1' }).skillStorageState).toBe(true);
    expect(loadConfig({ STUDIO_SKILL_STORAGE_STATE: '0' }).skillStorageState).toBeUndefined();
    expect(() =>
      loadConfig({
        STUDIO_SKILL_STORAGE_STATE: '1',
        STUDIO_DEPLOYMENT: 'pod',
        STUDIO_IDENTITY_HEADER: 'x-user',
        STUDIO_SECRET_STORE: 'file',
      }),
    ).toThrow(ConfigError);
  });

  it('one key per origin, saying nothing about the site', () => {
    const key = sessionKey('https://Shop.Test/admin?x=1');
    expect(key).toMatch(/^s[0-9a-f]{16}$/);
    expect(sessionKey('https://shop.test')).toBe(key);
    expect(sessionKey('https://shop.test:8443')).not.toBe(key);
    expect(sessionKey('http://shop.test')).not.toBe(key);
    expect(sessionKey('file:///etc/passwd')).toBeNull();
    expect(sessionKey('shop')).toBeNull();
  });

  it('counts, never values', () => {
    expect(sessionCounts(STATE)).toEqual({ cookies: 1, origins: 1 });
    expect(sessionCounts('{"cookies":[]}')).toEqual({ cookies: 0, origins: 0 });
    for (const bad of ['', '{', '[]', 'null', '{"cookies":{}}', '{"cookies":[],"origins":1}'])
      expect(sessionCounts(bad)).toBeNull();
  });

  it('a plan: private directory, no load without a valid file, a broken file is removed', () => {
    const { sessions, dir } = store();
    const plan = sessions.forEnvironment('http://shop.test')!;
    expect(plan).toEqual({
      file: path.join(dir, `${sessionKey('http://shop.test')}.json`),
      load: false,
      initPage: path.join(dir, 'save-session.cjs'),
    });
    expect(mode(dir)).toBe(0o700);
    expect(mode(plan.initPage)).toBe(0o600);
    expect(sessions.forEnvironment('not a url')).toBeNull();

    writeFileSync(plan.file, STATE, { mode: 0o644 });
    chmodSync(plan.file, 0o644);
    expect(sessions.forEnvironment('http://shop.test')!.load).toBe(true);
    expect(mode(plan.file)).toBe(0o600); // tightened before use

    writeFileSync(plan.file, '{"cookies":[{"na');
    expect(sessions.forEnvironment('http://shop.test')!.load).toBe(false);
    // Replaced by an empty state: the browser starts logged out, nothing is listed.
    expect(readdirSync(dir).sort()).toEqual([path.basename(plan.file), 'save-session.cjs'].sort());
    expect(sessionCounts(readFileSync(plan.file, 'utf8'))).toEqual({ cookies: 0, origins: 0 });
    expect(mode(plan.file)).toBe(0o600);
    expect(sessions.list()).toEqual([]);
    expect(sessions.remove()).toBe(0);
    // An empty state is nothing to start with.
    expect(sessions.forEnvironment('http://shop.test')!.load).toBe(false);
  });

  it('the shared session: for a run whose environment is not known; an environment with none starts from it', () => {
    const { sessions, dir } = store();
    const shared = sessions.shared();
    expect(shared.file).toBe(path.join(dir, SHARED_SESSION_KEY + '.json'));
    expect(shared.load).toBe(false);
    expect(SHARED_SESSION_KEY).toMatch(/^s[0-9a-f]{16}$/);
    // An empty shared session seeds nothing.
    expect(sessions.forEnvironment('http://shop.test')!.load).toBe(false);
    writeFileSync(
      shared.file,
      JSON.stringify({ cookies: [{ name: 'sso', value: 'v' }], origins: [] }),
      { mode: 0o600 },
    );
    expect(sessions.shared().load).toBe(true);
    const seeded = sessions.forEnvironment('http://shop.test')!;
    expect(seeded.load).toBe(true);
    expect(statSync(seeded.file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(seeded.file, 'utf8')).cookies).toHaveLength(1);
    // Its own session, once it has one, is not replaced by the shared one.
    writeFileSync(
      seeded.file,
      JSON.stringify({
        cookies: [
          { name: 'a', value: '1' },
          { name: 'b', value: '2' },
        ],
        origins: [],
      }),
      { mode: 0o600 },
    );
    expect(
      JSON.parse(readFileSync(sessions.forEnvironment('http://shop.test')!.file, 'utf8')).cookies,
    ).toHaveLength(2);
    expect(sessions.list().map((item) => item.key)).toContain(SHARED_SESSION_KEY);
  });

  it('list and remove: counts only; one or all; temporary files go too', () => {
    const { sessions, dir } = store();
    expect(sessions.list()).toEqual([]);
    expect(sessions.remove()).toBe(0);
    const a = sessions.forEnvironment('http://shop.test')!;
    const b = sessions.forEnvironment('http://other.test')!;
    writeFileSync(a.file, STATE, { mode: 0o600 });
    writeFileSync(b.file, STATE, { mode: 0o600 });
    writeFileSync(`${a.file}.123.tmp`, 'x');
    writeFileSync(path.join(dir, 'notes.json'), STATE);
    const listed = sessions.list();
    expect(listed.map((item) => item.key).sort()).toEqual(
      [sessionKey('http://shop.test')!, sessionKey('http://other.test')!].sort(),
    );
    expect(JSON.stringify(listed)).not.toMatch(/Synth-|shop\.test/);
    expect(listed[0]).toMatchObject({ cookies: 1, origins: 1 });
    expect(sessions.remove(sessionKey('http://shop.test')!)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(
      [path.basename(b.file), 'notes.json', 'save-session.cjs'].sort(),
    );
    expect(sessions.remove()).toBe(1);
    expect(sessions.list()).toEqual([]);
  });

  it('the Playwright MCP command: unchanged without a session; file, script and env with one', () => {
    const plain = playwrightMcp({ workspace: '/tmp/ws', proxy: null });
    if (plain === null) return; // package not installed: nothing to start
    expect(plain.args).not.toContain('--storage-state');
    expect(plain.args).not.toContain('--init-page');
    expect(plain.env).toBeUndefined();
    const session = { file: '/d/s1.json', load: false, initPage: '/d/save-session.cjs' };
    const empty = playwrightMcp({ workspace: '/tmp/ws', proxy: null, session })!;
    expect(empty.args).toContain('--isolated');
    expect(empty.args[empty.args.indexOf('--storage-state') + 1]).toBe('/d/s1.json');
    expect(empty.args[empty.args.indexOf('--init-page') + 1]).toBe('/d/save-session.cjs');
    expect(empty.env).toEqual({ [SESSION_FILE_ENV]: '/d/s1.json' });
    const stored = playwrightMcp({
      workspace: '/tmp/ws',
      proxy: null,
      session: { ...session, load: true },
    })!;
    expect(stored.args[stored.args.indexOf('--storage-state') + 1]).toBe('/d/s1.json');
    // The model gets no cookie or storage tools: the capability stays off.
    expect(stored.args.join(' ')).not.toMatch(/storage(?!-state)/);
  });

  it('the save script: writes the state 0600 after activity; an empty state keeps the stored one', async () => {
    const { sessions } = store();
    const plan = sessions.forEnvironment('http://shop.test')!;
    const handlers = new Map<string, () => void>();
    let state: unknown = JSON.parse(STATE);
    const context = {
      on: (event: string, handler: () => void) => void handlers.set(event, handler),
      storageState: () => Promise.resolve(state),
    };
    const page = { context: () => context, on: () => undefined };
    const logged = vi.spyOn(console, 'log');
    vi.stubEnv(SESSION_FILE_ENV, plan.file);
    vi.useFakeTimers();
    try {
      const script = createRequire(import.meta.url)(plan.initPage) as {
        default: (input: { page: unknown }) => Promise<void>;
      };
      await script.default({ page });
      await script.default({ page }); // a second tab of the same context: one listener set
      handlers.get('response')!();
      await vi.advanceTimersByTimeAsync(1100);
      expect(sessionCounts(readFileSync(plan.file, 'utf8'))).toEqual({ cookies: 1, origins: 1 });
      expect(mode(plan.file)).toBe(0o600);
      // Logged out (nothing in the browser): the stored session is not replaced.
      state = { cookies: [], origins: [] };
      handlers.get('response')!();
      await vi.advanceTimersByTimeAsync(1100);
      expect(sessionCounts(readFileSync(plan.file, 'utf8'))).toEqual({ cookies: 1, origins: 1 });
      // A failing browser never throws into the server.
      context.storageState = () => Promise.reject(new Error('closed'));
      handlers.get('response')!();
      await vi.advanceTimersByTimeAsync(1100);
      expect(logged).not.toHaveBeenCalled();
      expect(sessions.forEnvironment('http://shop.test')!.load).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      logged.mockRestore();
    }
  });

  it('K-331: a run may not read the session directory', () => {
    const { sessions } = store();
    const plan = sessions.forEnvironment('http://shop.test')!;
    const guard = { workspace: '/tmp/ws', paths: [sessions.dir], pipes: [] };
    expect(credentialDenial(guard, 'Read', { file_path: plan.file })).not.toBeNull();
    expect(credentialDenial(guard, 'Bash', { command: `cat ${plan.file}` })).not.toBeNull();
    expect(credentialDenial(guard, 'Read', { file_path: '/tmp/ws/a.md' })).toBeNull();
  });
});
