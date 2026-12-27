import { existsSync } from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { ensurePrivateDir, MIGRATIONS_DIR, restrictFile } from '../paths.ts';
import { currentSchemaVersion, runMigrations } from './migrator.ts';
import type { MigrationResult } from './migrator.ts';
import type { Database } from './schema.ts';

export const BUSY_TIMEOUT_MS = 5000;

export interface DatabaseHandle {
  /**
   * Raw driver handle: pragmas, migrations, health probes, and the synchronous stores (event
   * log, conversations) whose multi-statement writes must be atomic.
   */
  readonly sqlite: BetterSqlite3.Database;
  readonly db: Kysely<Database>;
  readonly file: string;
  readonly migration: MigrationResult;
  /** Cheap liveness probe; throws when the database is closed or unusable. */
  probe(): number;
  close(): Promise<void>;
}

export function databaseFilePath(dataDir: string): string {
  return path.join(dataDir, 'studio.db');
}

export function openDatabase(
  dataDir: string,
  migrationsDir: string = MIGRATIONS_DIR,
): DatabaseHandle {
  ensurePrivateDir(dataDir);
  const file = databaseFilePath(dataDir);
  const sqlite = new BetterSqlite3(file, { timeout: BUSY_TIMEOUT_MS });

  let migration: MigrationResult;
  try {
    // SQLite gives -wal/-shm the mode of the main file, so restrict it before they appear.
    restrictFile(file);
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('synchronous = NORMAL');
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    migration = runMigrations(sqlite, migrationsDir);
    for (const sidecar of [`${file}-wal`, `${file}-shm`]) {
      if (existsSync(sidecar)) restrictFile(sidecar);
    }
  } catch (err) {
    sqlite.close();
    throw err;
  }

  const db = new Kysely<Database>({ dialect: new SqliteDialect({ database: sqlite }) });
  let closed = false;

  return {
    sqlite,
    db,
    file,
    migration,
    probe: () => currentSchemaVersion(sqlite),
    close: async () => {
      if (closed) return;
      closed = true;
      await db.destroy();
      if (sqlite.open) sqlite.close();
    },
  };
}
