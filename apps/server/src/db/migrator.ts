import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { restrictFile } from '../paths.ts';

export interface MigrationFile {
  version: number;
  name: string;
  checksum: string;
  sql: string;
}

export interface MigrationResult {
  applied: MigrationFile[];
  schemaVersion: number;
  /** Copy of the database taken before upgrading an existing one; absent otherwise. */
  backupFile?: string;
}

export const BACKUPS_KEPT = 3;

/** Startup must stop: the database and the code disagree about the schema. */
export class MigrationError extends Error {
  override name = 'MigrationError';
}

const FILE_PATTERN = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.sql$/;

function checksumOf(sql: string): string {
  // Line endings are normalised so a CRLF checkout does not look like tampering.
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** Reads `NNNN_name.sql` files; versions must be contiguous starting at 1. */
export function loadMigrations(dir: string): MigrationFile[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    throw new MigrationError(`Migrations directory not readable: ${dir}`);
  }
  const files: MigrationFile[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.sql')) continue;
    const match = FILE_PATTERN.exec(entry);
    if (!match)
      throw new MigrationError(`Migration file name must look like 0001_name.sql: ${entry}`);
    const sql = readFileSync(path.join(dir, entry), 'utf8');
    files.push({ version: Number(match[1]), name: match[2] ?? '', checksum: checksumOf(sql), sql });
  }
  files.forEach((file, index) => {
    if (file.version !== index + 1) {
      throw new MigrationError(
        `Migration versions must be contiguous from 0001; expected ${index + 1}, found ${file.version} (${file.name})`,
      );
    }
  });
  return files;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

export function currentSchemaVersion(sqlite: BetterSqlite3.Database): number {
  const row = sqlite
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number } | undefined;
  return row?.version ?? 0;
}

/**
 * Before pending migrations touch an EXISTING database, writes a consistent copy to
 * `<db>.bak-<fromVersion>` and keeps only the newest BACKUPS_KEPT. A fresh database has
 * nothing to lose and gets no backup.
 */
function backupBeforeUpgrade(sqlite: BetterSqlite3.Database, known: number): string | undefined {
  if (sqlite.memory) return undefined;
  const hasHistory = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (!hasHistory) return undefined;
  const from = currentSchemaVersion(sqlite);
  if (from === 0 || from >= known) return undefined;

  const prefix = `${path.basename(sqlite.name)}.bak-`;
  const dir = path.dirname(sqlite.name);
  const target = path.join(dir, `${prefix}${from}`);
  try {
    rmSync(target, { force: true }); // left over from an earlier, failed upgrade attempt
    sqlite.prepare('VACUUM INTO ?').run(target);
    restrictFile(target);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new MigrationError(`Could not back up the database before upgrading it: ${reason}`);
  }

  const versions = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .map((name) => Number(name.slice(prefix.length)))
    .sort((a, b) => b - a);
  for (const old of versions.slice(BACKUPS_KEPT)) {
    rmSync(path.join(dir, `${prefix}${old}`), { force: true });
  }
  return target;
}

/**
 * Verifies applied migrations against the files, then applies the pending ones in order
 * inside a single transaction (all or nothing). Safe to call on every startup.
 */
export function runMigrations(sqlite: BetterSqlite3.Database, dir: string): MigrationResult {
  const files = loadMigrations(dir);
  const known = files.length;
  // VACUUM cannot run inside the migration transaction, so the copy is taken first.
  const backupFile = backupBeforeUpgrade(sqlite, known);

  const migrate = sqlite.transaction((): MigrationResult => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY NOT NULL,
        name       TEXT NOT NULL,
        checksum   TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT
    `);
    const applied = sqlite
      .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
      .all() as AppliedRow[];

    const dbVersion = applied.at(-1)?.version ?? 0;
    if (dbVersion > known) {
      throw new MigrationError(
        `Database schema is at version ${dbVersion} but this build only knows up to ${known}. ` +
          `It was created by a newer JARQA Studio; upgrade the application instead of downgrading the data.`,
      );
    }
    applied.forEach((row, index) => {
      const file = files[index];
      if (!file || file.version !== row.version) {
        throw new MigrationError(
          `Applied migration history is inconsistent at version ${row.version} (${row.name}).`,
        );
      }
      if (file.checksum !== row.checksum) {
        throw new MigrationError(
          `Checksum mismatch for applied migration ${String(row.version).padStart(4, '0')}_${row.name}: ` +
            `the file changed after it was applied. Restore the original file and add a new migration instead.`,
        );
      }
    });

    const pending = files.slice(applied.length);
    const record = sqlite.prepare(
      'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
    );
    for (const file of pending) {
      try {
        sqlite.exec(file.sql);
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new MigrationError(
          `Migration ${String(file.version).padStart(4, '0')}_${file.name} failed: ${reason}`,
        );
      }
      record.run(file.version, file.name, file.checksum, new Date().toISOString());
    }
    return { applied: pending, schemaVersion: known };
  });

  // IMMEDIATE: take the write lock up front so two starting processes cannot interleave.
  const result = migrate.immediate();
  return backupFile ? { ...result, backupFile } : result;
}
