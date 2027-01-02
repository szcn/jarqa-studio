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
import { BITRISE_TOKEN_ACCOUNT } from '../app-builds/bitrise.ts';
import { SLACK_APP_TOKEN_ACCOUNT, SLACK_BOT_TOKEN_ACCOUNT } from '../slack/client.ts';
import { KNOWLEDGE_KEYCHAIN_ACCOUNT } from '../config.ts';
import { displayNameOf, IDENTITY_PATTERN } from '../identity/store.ts';
import { KeychainJiraSecrets } from '../jira/credentials.ts';
import { FIGMA_TOKEN_ACCOUNT } from '../sources/figma.ts';
import { ZEPLIN_TOKEN_ACCOUNT } from '../sources/zeplin.ts';
import { EncryptedFileBackend, secretStoreFile } from './backend.ts';
import type { SecretBackend } from './backend.ts';

/** Data-directory entries that are not carried: per-process, rebuilt, or replaced by the export. */
const SKIPPED = [
  /^studio\.db/,
  /^studio\.lock$/,
  /^logs$/,
  /^workspaces$/,
  /^secrets$/,
  // The APK cache (`appBuildsOf`): gigabytes, downloaded again when needed.
  /^app-builds$/,
];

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
  /**
   * K-370: people's Claude subscription tokens. Carried only when asked (`claudeTokens`, the
   * owner's decision). People are named by their display name; never an identity or a value.
   */
  claude: {
    asked: boolean;
    /** Accounts the database knows. */
    accounts: number;
    carried: string[];
    /** Asked for, but the local store has no token for this person. */
    missing: string[];
    /** Carried or not, the token's date has passed: the person enters a new one in the pod. */
    expired: string[];
  };
  /** K-370: identities rewritten in the COPY (`identityMap`). */
  mapped: number;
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
  /** K-370: also carry each person's Claude token (`claude-token-<userId>`). Default: no. */
  claudeTokens?: boolean;
  /**
   * K-370: local identity → the identity the pod's sign-in sends (an e-mail address), for a
   * person whose local identity is something else. Rewritten in the copy only.
   */
  identityMap?: Record<string, string>;
}): Promise<PodExportReport> {
  const { dataDir, outDir } = options;
  const dbFile = path.join(dataDir, 'studio.db');
  if (!existsSync(dbFile)) throw new Error(`no database at ${dbFile}`);
  if (existsSync(outDir) && readdirSync(outDir).length > 0)
    throw new Error(`output directory is not empty: ${outDir}`);
  // K-370: a map is checked against the source before anything is written.
  const renames = Object.entries(options.identityMap ?? {}).map(
    ([from, to]) => [from.trim().toLowerCase(), to.trim().toLowerCase()] as const,
  );
  if (renames.length > 0) {
    const check = new BetterSqlite3(dbFile, { readonly: true, fileMustExist: true });
    try {
      const known = new Set(
        (check.prepare('SELECT identity FROM users').all() as Row[]).map((r) => String(r.identity)),
      );
      const after = new Set(known);
      for (const [from, to] of renames) {
        if (!IDENTITY_PATTERN.test(to)) throw new Error('--map: hedef kimlik geçersiz');
        if (!known.has(from)) throw new Error('--map: kaynakta böyle bir kimlik yok');
        after.delete(from);
        if (after.has(to)) throw new Error('--map: hedef kimlik başka bir kullanıcıda var');
        after.add(to);
      }
    } finally {
      check.close();
    }
  }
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
    // The installation's Bitrise token. In the keyed store: a long one is split over entries.
    await carry(BITRISE_TOKEN_ACCOUNT, true);
    // K-444: the design tokens of the installation, kept the same way.
    await carry(FIGMA_TOKEN_ACCOUNT, true);
    await carry(ZEPLIN_TOKEN_ACCOUNT, true);
    // K-438: the Slack tokens. The local "who may use" list stays: the pod knows people by sign-in.
    const slackBot = await carry(SLACK_BOT_TOKEN_ACCOUNT, true);
    const slackApp = await carry(SLACK_APP_TOKEN_ACCOUNT, true);
    if (slackBot !== null && slackApp !== null)
      review.push(
        'Slack bağlantısı taşındı: aynı Slack uygulamasına iki kurulum bağlanırsa olaylar ikisi arasında bölünür; bu makinedeki bağlantıyı kaldırın ya da pod için ayrı bir Slack uygulaması kurun',
      );
    // Entries outside the keyed store: stored as they are.
    for (const account of [KNOWLEDGE_KEYCHAIN_ACCOUNT, 'anthropic-api-key']) {
      const value = await options.source.entry(account).get();
      if (value === null) continue;
      await targetBackend.entry(account).set(value);
      carried.push(account);
    }

    // K-370: people's Claude tokens, only when asked. The pod finds a token by the user's id,
    // and the user by the identity the sign-in sends (lower case): an identity that is not an
    // e-mail address would leave the token with nobody, so it is reported.
    const mappedFrom = new Set(renames.map(([from]) => from));
    const claude: PodExportReport['claude'] = {
      asked: options.claudeTokens === true,
      accounts: 0,
      carried: [],
      missing: [],
      expired: [],
    };
    for (const row of all(
      `SELECT u.id, u.identity, u.display_name, a.expires_at FROM claude_accounts a
       JOIN users u ON u.id = a.user_id ORDER BY u.display_name`,
      'claude_accounts',
    )) {
      claude.accounts += 1;
      const who = String(row.display_name);
      if (Date.parse(String(row.expires_at)) <= Date.now()) {
        claude.expired.push(who);
        review.push(`kullanıcı "${who}": Claude jetonunun süresi geçmiş; pod'da yenisini girmeli`);
      }
      if (!claude.asked) continue;
      const account = `claude-token-${String(row.id)}`;
      if ((await source.get(account)) === null) {
        claude.missing.push(who);
        continue;
      }
      await carry(account);
      claude.carried.push(who);
      if (
        !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(row.identity)) &&
        !mappedFrom.has(String(row.identity))
      )
        review.push(
          `kullanıcı "${who}": kimliği e-posta biçiminde değil; pod girişi e-posta gönderir ve jeton sahipsiz kalır (--map <yerel kimlik>=<e-posta> ile eşle)`,
        );
    }

    report = {
      database: { file: 'studio.db', schemaVersion },
      copied,
      secrets: { carried: carried.sort(), missing: missing.sort() },
      review,
      claude,
      mapped: 0,
    };
  } finally {
    sqlite.close();
  }
  // K-370: the identities, in the copy only.
  if (renames.length > 0) {
    const copy = new BetterSqlite3(path.join(outDir, 'studio.db'), { fileMustExist: true });
    try {
      const rename = copy.prepare(
        'UPDATE users SET identity = ?, display_name = ? WHERE identity = ?',
      );
      copy.transaction(() => {
        for (const [from, to] of renames)
          report.mapped += rename.run(to, displayNameOf(to), from).changes;
      })();
    } finally {
      copy.close();
    }
  }
  return report;
}
