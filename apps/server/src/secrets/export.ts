/**
 * K-342 (FAZ 10): packs a local Studio's data for the pod. Everything is carried: a consistent
 * copy of the database, the files of the data directory (evidence, user skills and agents,
 * knowledge cache), and every secret value the database refers to, re-sealed from the local
 * secret backend (the keychain) into an encrypted store file under the pod's key.
 *
 * Nothing is removed or changed at the source. No value is printed or returned: the report
 * carries names and counts only.
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { KNOWLEDGE_KEYCHAIN_ACCOUNT } from '../config.ts';
import { KeychainJiraSecrets } from '../jira/credentials.ts';
import { EncryptedFileBackend, secretStoreFile } from './backend.ts';
import type { SecretBackend } from './backend.ts';

/** Data-directory entries that are not carried: per-process, rebuilt, or replaced by the export. */
const SKIPPED = [/^studio\.db/, /^studio\.lock$/, /^logs$/, /^workspaces$/, /^secrets$/];

export interface PodExportReport {
  database: { file: string; schemaVersion: number };
  /** Top-level entries of the data directory that were copied. */
  copied: string[];
  secrets: {
    /** Account names sealed into the new store (names are not secret). */
    carried: string[];
    /** Accounts the database refers to that the local store has no value for. */
    missing: string[];
  };
  /** Things that point at this machine and must be looked at in the pod (no secret values). */
  review: string[];
}

interface Row {
  [column: string]: unknown;
}

const safeJson = (raw: unknown): unknown => {
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const LOCAL = /127\.0\.0\.1|localhost|\[::1\]|^\/|^~|^[A-Za-z]:\\/;

export async function exportForPod(options: {
  dataDir: string;
  outDir: string;
  /** Where the secrets are now (the keychain). */
  source: SecretBackend;
  /** The pod's `STUDIO_SECRET_KEY` (32 bytes). */
  key: Buffer;
}): Promise<PodExportReport> {
  const { dataDir, outDir } = options;
  const dbFile = path.join(dataDir, 'studio.db');
  if (!existsSync(dbFile)) throw new Error(`no database at ${dbFile}`);
  if (existsSync(outDir) && readdirSync(outDir).length > 0)
    throw new Error(`output directory is not empty: ${outDir}`);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });

  // 1. A consistent copy, also while a server has the database open.
  const sqlite = new BetterSqlite3(dbFile, { readonly: true, fileMustExist: true });
  const tables = new Set(
    (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map(
      (r) => String(r.name),
    ),
  );
  const all = (sql: string, table: string): Row[] =>
    tables.has(table) ? (sqlite.prepare(sql).all() as Row[]) : [];
  let report: PodExportReport;
  try {
    await sqlite.backup(path.join(outDir, 'studio.db'));
    const schemaVersion = Number(
      (sqlite.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as Row)
        .v,
    );

    // 2. The files.
    const copied: string[] = [];
    for (const entry of readdirSync(dataDir).sort()) {
      if (SKIPPED.some((pattern) => pattern.test(entry))) continue;
      cpSync(path.join(dataDir, entry), path.join(outDir, entry), {
        recursive: true,
        preserveTimestamps: true,
      });
      copied.push(entry);
    }

    // 3. The secrets the database refers to.
    const source = new KeychainJiraSecrets((account) => options.source.entry(account));
    const targetBackend = new EncryptedFileBackend({
      file: secretStoreFile(outDir),
      key: options.key,
    });
    const target = new KeychainJiraSecrets((account) => targetBackend.entry(account));
    const carried: string[] = [];
    const missing: string[] = [];
    const carry = async (account: string, optional = false): Promise<string | null> => {
      const value = await source.get(account);
      if (value === null) {
        if (!optional) missing.push(account);
        return null;
      }
      await target.set(account, value);
      carried.push(account);
      return value;
    };
    const review: string[] = [];

    for (const env of all(
      'SELECT id, name, base_url, proxy_json FROM environments',
      'environments',
    )) {
      const index = await carry(`env-${String(env.id)}-index`, true);
      const names = safeJson(index);
      if (Array.isArray(names))
        for (const name of names)
          if (typeof name === 'string') await carry(`env-${String(env.id)}-s-${name}`);
      if (typeof env.proxy_json === 'string' && LOCAL.test(env.proxy_json))
        review.push(`ortam "${String(env.name)}": vekil bu makineyi gösteriyor (pod'da küme ağı)`);
      if (typeof env.base_url === 'string' && LOCAL.test(new URL(env.base_url).hostname))
        review.push(`ortam "${String(env.name)}": adres bu makinede (${env.base_url})`);
    }
    for (const row of all(
      'SELECT id, name, definition_json FROM mcp_connections',
      'mcp_connections',
    )) {
      const definition = safeJson(row.definition_json) as {
        secretEnv?: unknown;
        command?: unknown;
        cwd?: unknown;
        url?: unknown;
      } | null;
      if (Array.isArray(definition?.secretEnv))
        for (const name of definition.secretEnv)
          if (typeof name === 'string') await carry(`mcp-${String(row.id)}-s-${name}`);
      if (typeof definition?.command === 'string')
        review.push(
          `MCP bağlantısı "${String(row.name)}": komut bu makinede çalışıyor (${definition.command}${
            typeof definition.cwd === 'string' ? `, dizin ${definition.cwd}` : ''
          }); imajda bulunmalı ya da uzak adrese çevrilmeli`,
        );
      else if (typeof definition?.url === 'string' && LOCAL.test(new URL(definition.url).hostname))
        review.push(`MCP bağlantısı "${String(row.name)}": adres bu makinede (${definition.url})`);
    }
    for (const row of all(
      'SELECT id, base_url, auth_method FROM jira_connections WHERE credential_stored = 1',
      'jira_connections',
    )) {
      await carry(`jira-${String(row.id)}-token`);
      // Cloud (API token) also keeps the account e-mail; a PAT has none.
      await carry(`jira-${String(row.id)}-email`, row.auth_method !== 'api_token');
    }
    for (const row of all(
      'SELECT name, kind, location_json FROM knowledge_sources',
      'knowledge_sources',
    )) {
      if (
        typeof row.location_json === 'string' &&
        /"(path|root|dir|file)"\s*:\s*"[/~]/.test(row.location_json)
      )
        review.push(
          `bilgi kaynağı "${String(row.name)}" (${String(row.kind)}): yerel yoldan okuyor`,
        );
    }
    // Entries outside the keyed store: stored as they are.
    for (const account of [KNOWLEDGE_KEYCHAIN_ACCOUNT, 'anthropic-api-key']) {
      const value = await options.source.entry(account).get();
      if (value === null) continue;
      await targetBackend.entry(account).set(value);
      carried.push(account);
    }

    report = {
      database: { file: 'studio.db', schemaVersion },
      copied,
      secrets: { carried: carried.sort(), missing: missing.sort() },
      review,
    };
  } finally {
    sqlite.close();
  }
  return report;
}
