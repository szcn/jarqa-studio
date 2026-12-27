/**
 * K-342: the pod export carries the database, the data files and every secret the database
 * refers to (re-sealed under the pod's key), changes nothing at the source and prints no value.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { KeychainJiraSecrets } from '../src/jira/credentials.ts';
import type { RawKeychainEntry } from '../src/jira/credentials.ts';
import { EncryptedFileBackend, secretStoreFile } from '../src/secrets/backend.ts';
import type { SecretBackend } from '../src/secrets/backend.ts';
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
    const before = new Map(source.values);

    const outDir = path.join(tempDir('k342-out-'), 'paket');
    const report = await exportForPod({ dataDir, outDir, source, key: KEY });

    expect(report.database.schemaVersion).toBeGreaterThanOrEqual(25);
    expect(report.copied).toContain('evidence');
    expect(report.copied).not.toContain('workspaces');
    expect(report.copied).not.toContain('logs');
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
});
