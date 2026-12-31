/**
 * B13: `security` cannot be started at all (no process left, not executable). Nothing was removed
 * then, so nothing may be reported as removed. Everybody who deletes a secret goes through the
 * real keychain classes here, over a stand-in `security` with its entries in memory: the real
 * keychain is never read, written or removed from.
 */
import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { EnvironmentSecrets } from '../src/execution/environment-secrets.ts';
import { ClaudeAccounts } from '../src/identity/claude-accounts.ts';
import { IdentityStore } from '../src/identity/store.ts';
import { JiraCredentials, KeychainJiraSecrets } from '../src/jira/credentials.ts';
import { AnthropicApiProvider } from '../src/providers/anthropic-api.ts';
import { MacKeychainStore } from '../src/providers/keychain.ts';
import type { SecretBackend } from '../src/secrets/backend.ts';
import { startApp } from './helpers.ts';

const keychain = vi.hoisted(() => ({
  entries: new Map<string, string>(),
  startable: true,
  /** False: only the delete command does not start (the fault came between two calls). */
  deletable: true,
}));

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof ChildProcess>();
  /** The four calls Studio makes, with the exit codes of the real command (44: no such entry). */
  const security = (args: string[]) => {
    const input: Buffer[] = [];
    const child = Object.assign(new EventEmitter(), {
      pid: 1,
      stdout: new PassThrough(),
      stdin: new Writable({
        write(chunk: Buffer, _encoding, done) {
          input.push(chunk);
          done();
        },
        final(done) {
          done();
          const stdin = Buffer.concat(input).toString();
          const words = args[0] === '-i' ? stdin.trim().split(' ') : args;
          const after = (flag: string): string => words[words.indexOf(flag) + 1] ?? '';
          const account = after('-a');
          let code = 0;
          if (words[0] === 'add-generic-password') keychain.entries.set(account, after('-w'));
          else if (!keychain.entries.has(account)) code = 44;
          else if (words[0] === 'delete-generic-password') keychain.entries.delete(account);
          else if (words.includes('-w')) child.stdout.write(`${keychain.entries.get(account)}\n`);
          setImmediate(() => child.emit('close', code));
        },
      }),
    });
    return child;
  };
  return {
    ...real,
    spawn: (command: string, args: string[], options: ChildProcess.SpawnOptions) => {
      if (command !== '/usr/bin/security') return real.spawn(command, args, options);
      // Node's own order of events for a command that does not start.
      if (!keychain.startable || (!keychain.deletable && args[0] === 'delete-generic-password'))
        return real.spawn('/usr/bin/security-yok', args, options);
      return security(args);
    },
  };
});

/** The keychain backend as shipped, but also where there is no macOS. */
const backend: SecretBackend = {
  kind: 'keychain',
  available: true,
  entry: (account) => {
    const store = new MacKeychainStore('jarqa-studio-test', account);
    Object.defineProperty(store, 'available', { value: true });
    return store;
  },
};
const secrets = new KeychainJiraSecrets((account) => backend.entry(account));
const VALUE = 'Sentetik-Deger-000000001';

afterEach(() => {
  keychain.entries.clear();
  keychain.startable = true;
  keychain.deletable = true;
});

async function start(): Promise<FastifyInstance> {
  const credentials = backend.entry('anthropic-api-key');
  const { app } = await startApp({
    secretBackend: backend,
    environmentSecrets: secrets,
    credentials,
    providers: [new AnthropicApiProvider({ credentials })],
    jira: { secrets },
  });
  return app;
}

const accounts = (): string[] => [...keychain.entries.keys()].sort();

describe('B13: security başlatılamıyor', () => {
  it('tek girdi: silme hata verir; "yok" diyen okumalar değişmedi', async () => {
    const entry = backend.entry('deneme');
    await entry.set(VALUE);
    keychain.startable = false;
    await expect(entry.delete()).rejects.toThrow('keychain delete failed');
    // Callers that show a state (a Claude account, a Jira connection) rely on these not failing.
    expect(await entry.has()).toBe(false);
    expect(await entry.get()).toBeNull();
    await expect(entry.set(VALUE)).rejects.toThrow('keychain write failed');
    keychain.startable = true;
    expect(await entry.has()).toBe(true);
    await entry.delete();
    expect(await entry.has()).toBe(false);
    // An entry that is not there is not a failure.
    await entry.delete();
  });

  interface Caller {
    name: string;
    /** Stores a secret; gives the entries it made and how to remove it over HTTP. */
    store(app: FastifyInstance): Promise<{ url: string; removed: number }>;
    /** What must still be there after the failed removal. */
    kept?(app: FastifyInstance): void;
  }
  const put = async (app: FastifyInstance, url: string, payload: object): Promise<void> => {
    const response = await app.inject({ method: 'PUT', url, payload });
    expect(response.statusCode, response.body).toBeLessThan(300);
  };
  const connectMcp = async (app: FastifyInstance): Promise<string> => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/mcp-connections',
      payload: {
        transport: 'stdio',
        name: 'deneme',
        title: 'Deneme',
        description: 'Sentetik',
        command: process.execPath,
        args: [],
        env: {},
        secretEnv: ['DENEME_TOKEN'],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const url = `/api/mcp-connections/${created.json<{ id: string }>().id}`;
    await put(app, `${url}/secrets/DENEME_TOKEN`, { value: VALUE });
    return url;
  };
  const callers: Caller[] = [
    {
      name: 'Bitrise belirteci',
      store: async (app) => {
        await put(app, '/api/app-builds/token', { token: VALUE });
        return { url: '/api/app-builds/token', removed: 200 };
      },
    },
    {
      name: 'Anthropic API anahtarı',
      store: async () => {
        // Not through the route: that would ask the provider about the key.
        await backend.entry('anthropic-api-key').set(VALUE);
        return { url: '/api/providers/anthropic-api/credential', removed: 200 };
      },
    },
    {
      name: 'Jira bağlantısı',
      store: async (app) => {
        const at = '2026-12-29T00:00:00.000Z';
        app.studio.jira.store.insertConnection({
          id: 'ornek',
          baseUrl: 'https://ornek.atlassian.net',
          origin: 'https://ornek.atlassian.net',
          deployment: 'cloud',
          authMethod: 'api_token',
          cloudId: null,
          accountLabel: 'uydurma',
          credentialStored: true,
          writesEnabled: false,
          criteriaFields: [],
          contentPolicy: 'local_only',
          extraFields: [],
          state: 'not_checked',
          stateDetail: null,
          httpStatus: null,
          retryAfterSec: null,
          checkedAt: null,
          lastConnectedAt: null,
          remoteDisplayName: null,
          createdAt: at,
          updatedAt: at,
        });
        await secrets.set('jira-ornek-token', VALUE);
        await secrets.set('jira-ornek-email', 'uydurma@example.test');
        return { url: '/api/jira/connections/ornek', removed: 204 };
      },
      kept: (app) => expect(app.studio.jira.store.getConnection('ornek')).toBeTruthy(),
    },
    {
      name: 'MCP gizli girdisi',
      store: async (app) => ({
        url: `${await connectMcp(app)}/secrets/DENEME_TOKEN`,
        removed: 204,
      }),
    },
    {
      name: 'MCP bağlantısı',
      store: async (app) => ({ url: await connectMcp(app), removed: 204 }),
    },
  ];

  it.each(callers)('$name: silinmedi denir, kayıt durur; sonra silinebilir', async (caller) => {
    const app = await start();
    const { url, removed } = await caller.store(app);
    const before = accounts();
    expect(before.length).toBeGreaterThan(0);

    keychain.startable = false;
    const failed = await app.inject({ method: 'DELETE', url });
    expect(failed.statusCode, failed.body).toBe(500);
    expect(failed.body).not.toContain(VALUE);
    expect(accounts()).toEqual(before);
    caller.kept?.(app);

    keychain.startable = true;
    const again = await app.inject({ method: 'DELETE', url });
    expect(again.statusCode, again.body).toBe(removed);
    expect(accounts()).toEqual([]);
  });

  it('ortam kasası: girdi ve ortamın tamamı; adı listede kalır, sonra silinebilir', async () => {
    const vault = new EnvironmentSecrets(secrets);
    await vault.set('e1', 'uye_password', VALUE);
    const before = accounts();
    keychain.startable = false;
    await expect(vault.delete('e1', 'uye_password')).rejects.toThrow('keychain delete failed');
    await expect(vault.removeAll('e1')).rejects.toThrow('keychain delete failed');
    expect(await vault.names('e1')).toEqual(['uye_password']);
    expect(accounts()).toEqual(before);
    keychain.startable = true;
    expect(await vault.delete('e1', 'uye_password')).toBe(true);
    expect(accounts()).toEqual([]);
  });

  it('kaydederken eski girdi silinemezse "yazılamadı" denir; yeniden kaydetmek yeter', async () => {
    const jira = new JiraCredentials(secrets);
    await jira.save('c1', { kind: 'basic', email: 'uydurma@example.test', token: VALUE });
    const long = VALUE.repeat(20);
    await secrets.set('uzun', long);
    const parts = accounts().filter((name) => name.startsWith('uzun.p'));
    expect(parts.length).toBeGreaterThan(0);

    keychain.deletable = false;
    // The new value is in place already; what could not be removed is the old e-mail or part.
    await expect(jira.save('c1', { kind: 'bearer', token: VALUE })).rejects.toThrow(
      'keychain delete failed',
    );
    await expect(secrets.set('uzun', VALUE)).rejects.toThrow('keychain delete failed');
    expect(await secrets.get('uzun')).toBe(VALUE);
    expect(accounts()).toEqual(expect.arrayContaining(['jira-c1-email', ...parts]));

    keychain.deletable = true;
    await jira.save('c1', { kind: 'bearer', token: VALUE });
    await secrets.set('uzun', VALUE);
    expect(accounts()).toEqual(['jira-c1-token', 'uzun']);
  });

  it('Claude hesabı: durum hata vermez ("unreadable"); silme hata verir, hesap durur', async () => {
    const app = await start();
    const store = new IdentityStore(app.studio.database.sqlite);
    const claude = new ClaudeAccounts({ store, secrets });
    const { id } = store.resolve('uydurma@example.test')!;
    await claude.save(id, { token: `sk-ant-oat01-${'SenteticJeton_'.repeat(4)}abc` });
    expect((await claude.status(id)).state).toBe('connected');
    const before = accounts();

    keychain.startable = false;
    expect((await claude.status(id)).state).toBe('unreadable');
    await expect(claude.remove(id)).rejects.toThrow('keychain delete failed');
    expect(accounts()).toEqual(before);

    keychain.startable = true;
    expect((await claude.status(id)).state).toBe('connected');
    await claude.remove(id);
    expect((await claude.status(id)).state).toBe('absent');
    expect(accounts()).toEqual([]);
  });
});
