/**
 * K-391: the test apps Studio keeps (migration 0032): one row per uploaded file and the file
 * itself, `<dataDir>/test-apps/<id>.bin`. A file on disk is named by its generated id only; the
 * name it was uploaded with is a column and never part of a path. Synchronous SQLite, like the
 * other stores.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import type { TestApp, TestAppPlatform } from '@studio/contracts';
import { ensurePrivateDir } from '../paths.ts';

/** The ids this module generates (`randomUUID`); anything else never reaches the disk. */
export const TEST_APP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const testAppsDir = (dataDir: string): string => path.join(dataDir, 'test-apps');

/** A stored app plus who uploaded it (the id is not part of the contract). */
export interface StoredTestApp extends TestApp {
  uploadedById: string | null;
}

type Row = {
  id: string;
  platform: string;
  file_name: string;
  name: string;
  package: string;
  version: string;
  build: string;
  size_bytes: number;
  sha256: string;
  uploaded_by: string | null;
  uploaded_by_name: string | null;
  uploaded_at: string;
};

const toApp = (row: Row): TestApp => ({
  id: row.id,
  platform: row.platform === 'ios' ? 'ios' : 'android',
  fileName: row.file_name,
  name: row.name,
  package: row.package,
  version: row.version,
  build: row.build,
  sizeBytes: row.size_bytes,
  sha256: row.sha256,
  uploadedBy: row.uploaded_by_name,
  uploadedAt: row.uploaded_at,
});

// Newest first; two rows of the same millisecond keep their insertion order.
const NEWEST = 'ORDER BY uploaded_at DESC, rowid DESC';

export class TestAppStore {
  readonly #db: BetterSqlite3.Database;
  readonly #dir: string;

  constructor(sqlite: BetterSqlite3.Database, dataDir: string) {
    this.#db = sqlite;
    this.#dir = testAppsDir(dataDir);
    ensurePrivateDir(this.#dir);
  }

  /** Where the files are (owner-only). */
  get dir(): string {
    return this.#dir;
  }

  /** The file of an id this module generated; never built from anything a client named. */
  fileOf(id: string): string {
    if (!TEST_APP_ID.test(id)) throw new Error('not a test app id');
    return path.join(this.#dir, id + '.bin');
  }

  list(): TestApp[] {
    return (this.#db.prepare(`SELECT * FROM test_apps ${NEWEST}`).all() as Row[]).map(toApp);
  }

  get(id: string): TestApp | null {
    if (!TEST_APP_ID.test(id)) return null;
    const row = this.#db.prepare('SELECT * FROM test_apps WHERE id = ?').get(id) as Row | undefined;
    return row === undefined ? null : toApp(row);
  }

  /** K-429: the uploader's user id (null: not recorded); undefined: no such app. */
  uploaderOf(id: string): string | null | undefined {
    if (!TEST_APP_ID.test(id)) return undefined;
    const row = this.#db.prepare('SELECT uploaded_by FROM test_apps WHERE id = ?').get(id) as
      { uploaded_by: string | null } | undefined;
    return row === undefined ? undefined : row.uploaded_by;
  }

  /** The newest app of a platform, whatever its package. */
  latestFor(platform: TestAppPlatform): TestApp | null {
    const row = this.#db
      .prepare(`SELECT * FROM test_apps WHERE platform = ? ${NEWEST} LIMIT 1`)
      .get(platform) as Row | undefined;
    return row === undefined ? null : toApp(row);
  }

  /** Every stored version of one app, newest first. */
  versionsOf(platform: TestAppPlatform, pkg: string): TestApp[] {
    return (
      this.#db
        .prepare(`SELECT * FROM test_apps WHERE platform = ? AND package = ? ${NEWEST}`)
        .all(platform, pkg) as Row[]
    ).map(toApp);
  }

  /** The same file of the same app, uploaded before. */
  findSame(platform: TestAppPlatform, pkg: string, sha256: string): TestApp | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM test_apps WHERE platform = ? AND package = ? AND sha256 = ? ${NEWEST} LIMIT 1`,
      )
      .get(platform, pkg, sha256) as Row | undefined;
    return row === undefined ? null : toApp(row);
  }

  totalBytes(): number {
    const row = this.#db
      .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM test_apps')
      .get() as { total: number };
    return row.total;
  }

  insert(app: StoredTestApp): void {
    this.#db
      .prepare(
        `INSERT INTO test_apps (id, platform, file_name, name, package, version, build, size_bytes,
           sha256, uploaded_by, uploaded_by_name, uploaded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        app.id,
        app.platform,
        app.fileName,
        app.name,
        app.package,
        app.version,
        app.build,
        app.sizeBytes,
        app.sha256,
        app.uploadedById,
        app.uploadedBy,
        app.uploadedAt,
      );
  }

  /** Row first, then the file: a list never names a file that is gone. */
  async remove(id: string): Promise<TestApp | null> {
    const app = this.get(id);
    if (app === null) return null;
    this.#db.prepare('DELETE FROM test_apps WHERE id = ?').run(id);
    await rm(this.fileOf(id), { force: true });
    return app;
  }
}
