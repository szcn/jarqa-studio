/**
 * K-342: the pod export carries the database, the data files and every secret the database
 * refers to (re-sealed under the pod's key), changes nothing at the source and prints no value.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { BitriseToken } from '../src/app-builds/bitrise.ts';
import { DesignTokens } from '../src/sources/service.ts';
import { SlackSecrets } from '../src/slack/client.ts';
import { KeychainJiraSecrets } from '../src/jira/credentials.ts';
import type { RawKeychainEntry } from '../src/jira/credentials.ts';
import { EncryptedFileBackend, secretStoreFile } from '../src/secrets/backend.ts';
import type { SecretBackend } from '../src/secrets/backend.ts';
import { ClaudeAccounts } from '../src/identity/claude-accounts.ts';
import { IdentityStore } from '../src/identity/store.ts';
import { exportForPod } from '../src/secrets/export.ts';
import { startApp, tempDir } from './helpers.ts';

function memoryBackend(): SecretBackend & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    kind: 'keychain',
    available: true,
    values,
    entry: (account): RawKeychainEntry => ({
      available: true,
      get: async () => values.get(account) ?? null,
      has: async () => values.has(account),
      set: async (secret) => void values.set(account, secret),
      delete: async () => void values.delete(account),
    }),
  };
}

const KEY = Buffer.alloc(32, 3);
const PASSWORD = 'Sentetik-Parola-4471';
const LONG = `Sentetik-${'u'.repeat(900)}`;

describe('K-342: pod export', () => {
  it('carries database, files and secrets; reports names only', async () => {
    const dataDir = tempDir('k342-src-');
    const { app } = await startApp({ dataDir });
    const sqlite = app.studio.database.sqlite;
    const now = new Date().toISOString();
    /** Fills the NOT NULL columns a test does not care about with a value of the right type. */
    const insert = (table: string, values: Record<string, unknown>): void => {
      const info = sqlite.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
      }[];
      const row: Record<string, unknown> = {};
      for (const column of info) {
        if (column.notnull !== 1 || column.dflt_value !== null) continue;
        row[column.name] =
          column.type === 'INTEGER'
            ? 0
            : column.name.endsWith('_at')
              ? now
              : column.name.endsWith('_json')
                ? '[]'
                : 'x';
      }
      Object.assign(row, values);
      const names = Object.keys(row);
      sqlite
        .prepare(
          `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
        )
        .run(...names.map((n) => row[n] as string | number | null));
    };
    insert('environments', {
      id: 'e1',
      name: 'Test',
      base_url: 'https://test.example.test',
      proxy_json: JSON.stringify({ kind: 'socks5', host: '127.0.0.1', port: 1080 }),
    });
    insert('mcp_connections', {
      id: 'm1',
      name: 'sqlreader',
      origin: 'api',
      definition_json: JSON.stringify({
        transport: 'stdio',
        command: 'uv',
        args: ['run', 'server'],
        cwd: '/Users/someone/sqlreader',
        secretEnv: ['SQ_TOKEN'],
      }),
    });
    await app.close();

    const source = memoryBackend();
    const keyed = new KeychainJiraSecrets((account) => source.entry(account));
    await keyed.set('env-e1-index', JSON.stringify(['uye_user', 'uye_password', 'eksik']));
    await keyed.set('env-e1-s-uye_user', 'sentetik.uye');
    await keyed.set('env-e1-s-uye_password', PASSWORD);
    await keyed.set('mcp-m1-s-SQ_TOKEN', LONG);
    await source.entry('knowledge-api-key').set('sentetik-bilgi-anahtari-000001');
    await keyed.set('unrelated-entry', 'kalsın');
    mkdirSync(path.join(dataDir, 'evidence', 'r1'), { recursive: true });
    writeFileSync(path.join(dataDir, 'evidence', 'r1', 'a.txt'), 'kanıt');
    mkdirSync(path.join(dataDir, 'workspaces', 'w'), { recursive: true });
    writeFileSync(path.join(dataDir, 'workspaces', 'w', 'gecici.txt'), 'geçici');
    // Downloaded test builds: up to gigabytes, downloaded again where they are needed (B10).
    const cache = path.join(dataDir, 'app-builds', 'file-0001');
    mkdirSync(cache, { recursive: true });
    writeFileSync(path.join(cache, 'app.apk'), 'uydurma apk');
    const before = new Map(source.values);

    const outDir = path.join(tempDir('k342-out-'), 'paket');
    const report = await exportForPod({ dataDir, outDir, source, key: KEY });

    expect(report.database.schemaVersion).toBeGreaterThanOrEqual(25);
    expect(report.copied).toContain('evidence');
    expect(report.copied).not.toContain('workspaces');
    expect(report.copied).not.toContain('logs');
    expect(report.copied).not.toContain('app-builds');
    expect(existsSync(path.join(outDir, 'app-builds'))).toBe(false);
    // The source keeps it.
    expect(existsSync(path.join(cache, 'app.apk'))).toBe(true);
    expect(readFileSync(path.join(outDir, 'evidence', 'r1', 'a.txt'), 'utf8')).toBe('kanıt');
    expect(existsSync(path.join(outDir, 'workspaces'))).toBe(false);
    expect(readdirSync(outDir)).not.toContain('studio.lock');

    expect(report.secrets.carried).toEqual([
      'env-e1-index',
      'env-e1-s-uye_password',
      'env-e1-s-uye_user',
      'knowledge-api-key',
      'mcp-m1-s-SQ_TOKEN',
    ]);
    expect(report.secrets.missing).toEqual(['env-e1-s-eksik']);
    expect(report.review.join('\n')).toContain('ortam "Test": vekil bu makineyi gösteriyor');
    expect(report.review.join('\n')).toContain('MCP bağlantısı "sqlreader": komut bu makinede');
    // Names and counts only.
    expect(JSON.stringify(report)).not.toContain(PASSWORD);
    expect(JSON.stringify(report)).not.toContain('uuuu');

    // The copy opens with the pod's key and holds the same values (long ones too).
    const raw = readFileSync(secretStoreFile(outDir), 'utf8');
    expect(raw).not.toContain(PASSWORD);
    const backend = new EncryptedFileBackend({ file: secretStoreFile(outDir), key: KEY });
    const carried = new KeychainJiraSecrets((account) => backend.entry(account));
    expect(await carried.get('env-e1-s-uye_password')).toBe(PASSWORD);
    expect(await carried.get('mcp-m1-s-SQ_TOKEN')).toBe(LONG);
    expect(await backend.entry('knowledge-api-key').get()).toBe('sentetik-bilgi-anahtari-000001');
    expect(await carried.get('unrelated-entry')).toBe(null);

    // The copied database is whole and the source untouched.
    const copy = new BetterSqlite3(path.join(outDir, 'studio.db'), { readonly: true });
    expect(copy.prepare('SELECT name FROM environments').all()).toEqual([{ name: 'Test' }]);
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    copy.close();
    expect(source.values).toEqual(before);

    // A second run never overwrites a package.
    await expect(exportForPod({ dataDir, outDir, source, key: KEY })).rejects.toThrow(/not empty/);
  });

  it('carries the Bitrise token whole, also one longer than a keychain entry; none is not missing', async () => {
    const dataDir = tempDir('bitrise-src-');
    const { app } = await startApp({ dataDir });
    await app.close();
    const pack = async (token: string | null) => {
      const source = memoryBackend();
      const keyed = new KeychainJiraSecrets((account) => source.entry(account));
      if (token !== null) await new BitriseToken(keyed).save(token);
      const outDir = path.join(tempDir('bitrise-out-'), 'paket');
      const { secrets } = await exportForPod({ dataDir, outDir, source, key: KEY });
      const backend = new EncryptedFileBackend({ file: secretStoreFile(outDir), key: KEY });
      const carried = new BitriseToken(new KeychainJiraSecrets((name) => backend.entry(name)));
      return { secrets, token: await carried.read() };
    };
    for (const token of ['uydurma-bitrise-belirteci', LONG])
      expect(await pack(token)).toEqual({
        secrets: { carried: ['bitrise-api-token'], missing: [] },
        token,
      });
    expect(await pack(null)).toEqual({ secrets: { carried: [], missing: [] }, token: null });
  });

  it('carries the Figma and Zeplin tokens (K-444); none is not missing', async () => {
    const dataDir = tempDir('design-src-');
    const { app } = await startApp({ dataDir });
    await app.close();
    const source = memoryBackend();
    const tokens = new DesignTokens(new KeychainJiraSecrets((account) => source.entry(account)));
    await tokens.save('figma', 'figd_uydurma-belirtec');
    await tokens.save('zeplin', LONG);
    const outDir = path.join(tempDir('design-out-'), 'paket');
    const { secrets } = await exportForPod({ dataDir, outDir, source, key: KEY });
    expect(secrets).toEqual({ carried: ['figma-api-token', 'zeplin-api-token'], missing: [] });
    const backend = new EncryptedFileBackend({ file: secretStoreFile(outDir), key: KEY });
    const carried = new DesignTokens(new KeychainJiraSecrets((name) => backend.entry(name)));
    expect(await carried.read('figma')).toBe('figd_uydurma-belirtec');
    expect(await carried.read('zeplin')).toBe(LONG);
  });

  it('K-438: carries the two Slack tokens, says that one Slack app serves one installation, and leaves the local list', async () => {
    const dataDir = tempDir('slack-src-');
    const { app } = await startApp({ dataDir });
    await app.close();
    const source = memoryBackend();
    const keyed = new KeychainJiraSecrets((account) => source.entry(account));
    const slack = new SlackSecrets(keyed);
    await slack.save({
      bot: 'xoxb-uydurma-bot-0123456789',
      app: 'xapp-uydurma-uygulama-0123456789',
    });
    await slack.saveAllowed(['ayse@example.test']);
    const outDir = path.join(tempDir('slack-out-'), 'paket');
    const report = await exportForPod({ dataDir, outDir, source, key: KEY });
    expect(report.secrets).toEqual({
      carried: ['slack-app-token', 'slack-bot-token'],
      missing: [],
    });
    expect(report.review.join('\n')).toContain('Slack bağlantısı taşındı');
    const backend = new EncryptedFileBackend({ file: secretStoreFile(outDir), key: KEY });
    const carried = new SlackSecrets(new KeychainJiraSecrets((name) => backend.entry(name)));
    expect(await carried.read('bot')).toBe('xoxb-uydurma-bot-0123456789');
    expect(await carried.read('app')).toBe('xapp-uydurma-uygulama-0123456789');
    // The pod knows people by their sign-in: the local "who may use" list is not carried.
    expect(await carried.allowed()).toEqual([]);
  });

  /** A source with two people: one with a Claude token (and an identity), one without. */
  async function people(identity: string, account: Partial<Record<string, string | null>> = {}) {
    const dataDir = tempDir('k370-src-');
    const { app } = await startApp({ dataDir });
    const sqlite = app.studio.database.sqlite;
    const store = new IdentityStore(sqlite);
    const owner = store.resolve(identity)!;
    const other = store.resolve('diger@example.test')!;
    const year = 365 * 24 * 60 * 60_000;
    store.saveAccount(
      owner.id,
      new Date().toISOString(),
      account.expires_at ?? new Date(Date.now() + year).toISOString(),
    );
    await app.close();
    const source = memoryBackend();
    const keyed = new KeychainJiraSecrets((name) => source.entry(name));
    await keyed.set(`claude-token-${owner.id}`, TOKEN);
    return { dataDir, source, owner, other };
  }
  /** The package as the pod opens it: the file vault under the pod's key and the copied database. */
  function pod(outDir: string) {
    const backend = new EncryptedFileBackend({ file: secretStoreFile(outDir), key: KEY });
    const sqlite = new BetterSqlite3(path.join(outDir, 'studio.db'));
    const identity = new IdentityStore(sqlite);
    const accounts = new ClaudeAccounts({
      store: identity,
      secrets: new KeychainJiraSecrets((name) => backend.entry(name)),
    });
    return { sqlite, identity, accounts };
  }
  // Synthetic, and put together here so no scanner reads the file as holding a token.
  const TOKEN = ['sk', 'ant', 'oat01', 'S'.repeat(60)].join('-');

  it('K-370: Claude tokens are not carried unless asked; the report says how many were left', async () => {
    const { dataDir, source, owner } = await people('ayse@example.test');
    const outDir = path.join(tempDir('k370-out-'), 'paket');
    const report = await exportForPod({ dataDir, outDir, source, key: KEY });
    expect(report.secrets.carried).toEqual([]);
    expect(report.claude).toEqual({
      asked: false,
      accounts: 1,
      carried: [],
      missing: [],
      expired: [],
    });
    const opened = pod(outDir);
    expect(await opened.accounts.tokenOf(owner.id)).toHaveProperty('missing');
    opened.sqlite.close();
  });

  it('K-370: asked for, the token is sealed under the pod key and the person who signs in there gets it', async () => {
    const { dataDir, source, owner, other } = await people('ayse@example.test');
    const before = new Map(source.values);
    const outDir = path.join(tempDir('k370-out-'), 'paket');
    const report = await exportForPod({ dataDir, outDir, source, key: KEY, claudeTokens: true });
    expect(report.claude).toEqual({
      asked: true,
      accounts: 1,
      carried: ['ayse'],
      missing: [],
      expired: [],
    });
    expect(report.secrets.carried).toEqual([`claude-token-${owner.id}`]);
    // No value anywhere: not in the report, not in the store file.
    expect(JSON.stringify(report)).not.toContain(TOKEN);
    expect(readFileSync(secretStoreFile(outDir), 'utf8')).not.toContain(TOKEN);
    expect(source.values).toEqual(before);
    // In the pod: the sign-in's identity (any case) is the same person, and their token is read
    // from the file vault; the other person has none.
    const opened = pod(outDir);
    const signedIn = opened.identity.resolve('Ayse@Example.test')!;
    expect(signedIn.id).toBe(owner.id);
    expect(await opened.accounts.tokenOf(signedIn.id)).toEqual({ token: TOKEN });
    expect(await opened.accounts.tokenOf(other.id)).toHaveProperty('missing');
    opened.sqlite.close();
  });

  it('K-370: a local identity the pod sign-in would not send is reported, and mapped on request', async () => {
    const { dataDir, source, owner } = await people('yerel-kullanici');
    const first = path.join(tempDir('k370-out-'), 'paket');
    const plain = await exportForPod({
      dataDir,
      outDir: first,
      source,
      key: KEY,
      claudeTokens: true,
    });
    expect(plain.review.join('\n')).toContain(
      'kullanıcı "yerel-kullanici": kimliği e-posta biçiminde değil',
    );
    // Unmapped: the pod's sign-in makes a NEW person, who has no token.
    const orphaned = pod(first);
    const stranger = orphaned.identity.resolve('ayse@example.test')!;
    expect(stranger.id).not.toBe(owner.id);
    expect(await orphaned.accounts.tokenOf(stranger.id)).toHaveProperty('missing');
    orphaned.sqlite.close();

    const second = path.join(tempDir('k370-out-'), 'paket');
    const mapped = await exportForPod({
      dataDir,
      outDir: second,
      source,
      key: KEY,
      claudeTokens: true,
      identityMap: { 'Yerel-Kullanici': 'Ayse@example.test' },
    });
    expect(mapped.mapped).toBe(1);
    expect(mapped.review.join('\n')).not.toContain('e-posta biçiminde değil');
    const opened = pod(second);
    const signedIn = opened.identity.resolve('ayse@example.test')!;
    expect(signedIn.id).toBe(owner.id);
    expect(await opened.accounts.tokenOf(signedIn.id)).toEqual({ token: TOKEN });
    opened.sqlite.close();
    // The source database still has the local identity.
    const src = new BetterSqlite3(path.join(dataDir, 'studio.db'), { readonly: true });
    expect(src.prepare('SELECT identity FROM users WHERE id = ?').get(owner.id)).toEqual({
      identity: 'yerel-kullanici',
    });
    src.close();
    // A map that names nobody, or an identity someone else has, is refused before anything is written.
    const refusedMaps: Record<string, string>[] = [
      { 'kimse-yok': 'x@example.test' },
      { 'yerel-kullanici': 'diger@example.test' },
    ];
    for (const identityMap of refusedMaps) {
      const refused = path.join(tempDir('k370-out-'), 'paket');
      await expect(
        exportForPod({ dataDir, outDir: refused, source, key: KEY, identityMap }),
      ).rejects.toThrow(/--map/);
      expect(existsSync(path.join(refused, 'studio.db'))).toBe(false);
    }
  });

  it('K-370: a token that is missing from the keychain, or past its date, is named (never a value)', async () => {
    const gone = await people('ayse@example.test');
    gone.source.values.clear();
    const a = await exportForPod({
      dataDir: gone.dataDir,
      outDir: path.join(tempDir('k370-out-'), 'paket'),
      source: gone.source,
      key: KEY,
      claudeTokens: true,
    });
    expect(a.claude).toMatchObject({ carried: [], missing: ['ayse'] });
    const old = await people('ayse@example.test', { expires_at: '2020-01-01T00:00:00.000Z' });
    const b = await exportForPod({
      dataDir: old.dataDir,
      outDir: path.join(tempDir('k370-out-'), 'paket'),
      source: old.source,
      key: KEY,
      claudeTokens: true,
    });
    expect(b.claude).toMatchObject({ carried: ['ayse'], expired: ['ayse'] });
    expect(b.review.join('\n')).toContain('"ayse": Claude jetonunun süresi geçmiş');
  });
});
