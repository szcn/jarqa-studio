import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { databaseFilePath, openDatabase } from '../src/db/connection.ts';
import { loadMigrations, MigrationError } from '../src/db/migrator.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';
import { onCleanup, tempDir } from './helpers.ts';

function open(dataDir: string, migrationsDir?: string) {
  const handle = openDatabase(dataDir, migrationsDir);
  onCleanup(() => handle.close());
  return handle;
}

function tableNames(sqlite: BetterSqlite3.Database): string[] {
  const rows = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{
    name: string;
  }>;
  return rows.map((r) => r.name);
}

function copyMigrations(): string {
  const dir = path.join(tempDir(), 'migrations');
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  return dir;
}

describe('migrations', () => {
  const known = loadMigrations(MIGRATIONS_DIR);
  // File-name prefix of the migration `offset` after the last real one (1 = the next).
  const next = (offset = 1): string => String(known.length + offset).padStart(4, '0');

  it('applies all migrations to a fresh database and creates exactly the known tables', () => {
    const handle = open(tempDir());
    expect(handle.migration.applied.map((m) => m.version)).toEqual(known.map((m) => m.version));
    expect(handle.migration.schemaVersion).toBe(known.length);
    expect(tableNames(handle.sqlite)).toEqual([
      'account_acquisitions',
      'agent_questions',
      'agent_runs',
      'app_builds',
      'app_metadata',
      'assertions',
      'case_result_history',
      'claude_accounts',
      'client_requests',
      'composer_drafts',
      'conversations',
      'definition_blobs',
      'environments',
      'events',
      'evidence',
      'fix_requests',
      'graph_tasks',
      'jira_connections',
      'jira_conversation_focus',
      'jira_defect_drafts',
      'jira_issue_reads',
      'jira_proposals',
      'jira_question_answers',
      'jira_run_links',
      'jira_write_approvals',
      'knowledge_activity',
      'knowledge_conversation_settings',
      'knowledge_documents',
      'knowledge_labels',
      'knowledge_scenario_links',
      'knowledge_settings',
      'knowledge_skill_settings',
      'knowledge_sources',
      'knowledge_sync_items',
      'knowledge_sync_runs',
      'knowledge_usage',
      'mcp_connections',
      'messages',
      'preferences',
      'provider_state',
      'question_answers',
      'review_reports',
      'run_definitions',
      'run_instructions',
      'run_narratives',
      'run_search',
      'run_snapshots',
      'run_steps',
      'schema_migrations',
      'skill_compositions',
      'skill_pins',
      'slack_events',
      'slack_posts',
      'slack_threads',
      'task_graphs',
      'test_apps',
      'test_cases',
      'test_runs',
      'users',
      'workspace_draft_proposals',
      'workspace_draft_revisions',
      'workspace_drafts',
    ]);

    const rows = handle.sqlite
      .prepare('SELECT version, name, checksum, applied_at FROM schema_migrations')
      .all() as Array<{
      version: number;
      name: string;
      checksum: string;
      applied_at: string;
    }>;
    expect(rows).toHaveLength(known.length);
    expect(rows[0]).toMatchObject({ version: 1, name: 'init', checksum: known[0]?.checksum });
    expect(rows[0]?.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(Number.isNaN(Date.parse(rows[0]?.applied_at ?? ''))).toBe(false);
  });

  it('configures WAL, foreign keys and busy timeout', () => {
    const { sqlite } = open(tempDir());
    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
  });

  it('is idempotent: a second start applies nothing and keeps data', async () => {
    const dataDir = tempDir();
    const first = open(dataDir);
    first.sqlite
      .prepare("INSERT INTO composer_drafts (id, text, updated_at) VALUES ('a', 'hello', 'now')")
      .run();
    const appliedAt = first.sqlite.prepare('SELECT applied_at FROM schema_migrations').all();
    await first.close();

    const second = open(dataDir);
    expect(second.migration.applied).toEqual([]);
    expect(second.migration.schemaVersion).toBe(known.length);
    expect(second.sqlite.prepare('SELECT applied_at FROM schema_migrations').all()).toEqual(
      appliedAt,
    );
    expect(second.sqlite.prepare('SELECT text FROM composer_drafts').get()).toEqual({
      text: 'hello',
    });
  });

  it('applies a newly added migration on top of an existing database', async () => {
    const dataDir = tempDir();
    const migrations = copyMigrations();
    await open(dataDir, migrations).close();

    writeFileSync(
      path.join(migrations, `${next()}_extra.sql`),
      'CREATE TABLE extra (id INTEGER PRIMARY KEY);',
    );
    const handle = open(dataDir, migrations);
    expect(handle.migration.applied.map((m) => m.name)).toEqual(['extra']);
    expect(handle.probe()).toBe(known.length + 1);
    expect(tableNames(handle.sqlite)).toContain('extra');
  });

  it('0013 (K-180): keeps Jira answers, marks those of replaced messages, allows one current answer', async () => {
    const dataDir = tempDir();
    const migrations = copyMigrations();
    const file = readdirSync(migrations).find((name) => name.startsWith('0013_'))!;
    const sql = readFileSync(path.join(migrations, file), 'utf8');
    rmSync(path.join(migrations, file));
    // Later migrations are not part of this upgrade step.
    for (const later of readdirSync(migrations).filter((name) => Number(name.slice(0, 4)) > 13))
      rmSync(path.join(migrations, later));
    const before = open(dataDir, migrations);
    expect(before.migration.schemaVersion).toBe(12);
    const db = before.sqlite;
    db.prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES ('c1', 't', 'auto', 'claude-local', 'now', 'now')`,
    ).run();
    const message = db.prepare(
      `INSERT INTO messages (id, conversation_id, ordinal, role, status, parts_json, superseded_at, created_at)
       VALUES (?, 'c1', ?, 'user', 'completed', '[]', ?, 'now')`,
    );
    message.run('m1', 1, '2026-12-20T09:00:00.000Z');
    message.run('m2', 2, null);
    const answer = db.prepare(
      `INSERT INTO jira_question_answers (conversation_id, connection_id, issue_key, question_id,
         answer, client_request_id, user_message_id, answered_at)
       VALUES ('c1', 'jc', 'DEMO-1', ?, ?, ?, ?, 'now')`,
    );
    answer.run('Q-1', 'eski', 'r1', 'm1');
    answer.run('Q-2', 'güncel', 'r2', 'm2');
    await before.close();

    writeFileSync(path.join(migrations, file), sql);
    const after = open(dataDir, migrations);
    expect(after.migration.applied.map((m) => m.version)).toEqual([13]);
    const rows = after.sqlite
      .prepare(
        'SELECT question_id, user_message_id, superseded_at FROM jira_question_answers ORDER BY question_id',
      )
      .all();
    expect(rows).toEqual([
      { question_id: 'Q-1', user_message_id: 'm1', superseded_at: '2026-12-20T09:00:00.000Z' },
      { question_id: 'Q-2', user_message_id: 'm2', superseded_at: null },
    ]);
    // Q-1's answer is superseded: a new current answer fits; a second current one does not.
    const insert = after.sqlite.prepare(
      `INSERT OR IGNORE INTO jira_question_answers (conversation_id, connection_id, issue_key,
         question_id, answer, client_request_id, user_message_id, answered_at)
       VALUES ('c1', 'jc', 'DEMO-1', ?, 'yeni', ?, ?, 'now')`,
    );
    expect(insert.run('Q-1', 'r3', 'm3').changes).toBe(1);
    expect(insert.run('Q-1', 'r4', 'm4').changes).toBe(0);
    expect(insert.run('Q-2', 'r5', 'm5').changes).toBe(0);
  });

  it('backs up an existing database before upgrading it and keeps the latest three copies', async () => {
    const dataDir = tempDir();
    const migrations = copyMigrations();
    const backups = () =>
      readdirSync(dataDir)
        .filter((name) => name.includes('.bak-'))
        .sort();

    const fresh = open(dataDir, migrations);
    fresh.sqlite
      .prepare("INSERT INTO composer_drafts (id, text, updated_at) VALUES ('a', 'before', 'now')")
      .run();
    // A fresh database has nothing to back up; neither has a start with nothing pending.
    expect(fresh.migration.backupFile).toBeUndefined();
    await fresh.close();
    await open(dataDir, migrations).close();
    expect(backups()).toEqual([]);

    writeFileSync(
      path.join(migrations, `${next()}_extra.sql`),
      "CREATE TABLE extra (id INTEGER PRIMARY KEY); UPDATE composer_drafts SET text = 'after';",
    );
    const upgraded = open(dataDir, migrations);
    const backupFile = path.join(dataDir, `studio.db.bak-${known.length}`);
    expect(upgraded.migration.backupFile).toBe(backupFile);
    expect(backups()).toEqual([`studio.db.bak-${known.length}`]);
    expect(upgraded.sqlite.prepare('SELECT text FROM composer_drafts').get()).toEqual({
      text: 'after',
    });
    await upgraded.close();

    // The copy is a complete, valid database in the pre-upgrade state.
    const copy = new BetterSqlite3(backupFile, { readonly: true });
    onCleanup(() => {
      copy.close();
    });
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(copy.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({
      v: known.length,
    });
    expect(copy.prepare('SELECT text FROM composer_drafts').get()).toEqual({ text: 'before' });
    expect(tableNames(copy)).not.toContain('extra');
    if (process.platform !== 'win32') expect(statSync(backupFile).mode & 0o777).toBe(0o600);

    // One upgrade per start for three more versions: only the newest three copies survive.
    for (let version = known.length + 2; version <= known.length + 4; version++) {
      writeFileSync(
        path.join(migrations, `${String(version).padStart(4, '0')}_t${version}.sql`),
        `CREATE TABLE t${version} (id INTEGER PRIMARY KEY);`,
      );
      await open(dataDir, migrations).close();
    }
    // Compared as sorted text on both sides ("10" sorts before "9").
    expect(backups()).toEqual(
      [1, 2, 3].map((offset) => `studio.db.bak-${known.length + offset}`).sort(),
    );
  });

  it('still takes the backup when the upgrade then fails, and leaves the database unchanged', async () => {
    const dataDir = tempDir();
    const migrations = copyMigrations();
    await open(dataDir, migrations).close();
    writeFileSync(path.join(migrations, `${next()}_broken.sql`), 'CREATE TABLE broken (;');
    const failed = new RegExp(`${next()}_broken failed`);
    // Twice: a leftover copy from the first attempt must not block the second.
    expect(() => openDatabase(dataDir, migrations)).toThrow(failed);
    expect(() => openDatabase(dataDir, migrations)).toThrow(failed);
    expect(readdirSync(dataDir)).toContain(`studio.db.bak-${known.length}`);
    expect(open(dataDir).probe()).toBe(known.length);
  });

  it('refuses to start when an applied migration file was changed', async () => {
    const dataDir = tempDir();
    const migrations = copyMigrations();
    await open(dataDir, migrations).close();

    writeFileSync(
      path.join(migrations, '0001_init.sql'),
      'CREATE TABLE tampered (id INTEGER PRIMARY KEY);',
    );
    expect(() => openDatabase(dataDir, migrations)).toThrow(MigrationError);
    expect(() => openDatabase(dataDir, migrations)).toThrow(/Checksum mismatch.*0001_init/);
  });

  it('refuses to start when the database is newer than the code', async () => {
    const dataDir = tempDir();
    const migrations = copyMigrations();
    writeFileSync(
      path.join(migrations, `${next()}_future.sql`),
      'CREATE TABLE future (id INTEGER PRIMARY KEY);',
    );
    await open(dataDir, migrations).close();

    expect(() => openDatabase(dataDir)).toThrow(MigrationError);
    expect(() => openDatabase(dataDir)).toThrow(/newer JARQA Studio/);
    // The refused start must not have altered the database.
    const raw = new BetterSqlite3(databaseFilePath(dataDir), { readonly: true });
    onCleanup(() => {
      raw.close();
    });
    expect(raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({
      v: known.length + 1,
    });
  });

  it('rolls back everything when a migration fails', () => {
    const dataDir = tempDir();
    const migrations = copyMigrations();
    writeFileSync(
      path.join(migrations, `${next()}_ok.sql`),
      'CREATE TABLE ok_table (id INTEGER PRIMARY KEY);',
    );
    writeFileSync(path.join(migrations, `${next(2)}_broken.sql`), 'CREATE TABLE broken (;');
    expect(() => openDatabase(dataDir, migrations)).toThrow(new RegExp(`${next(2)}_broken failed`));

    const raw = new BetterSqlite3(databaseFilePath(dataDir));
    onCleanup(() => {
      raw.close();
    });
    expect(tableNames(raw)).toEqual([]);
  });

  it('rejects malformed or non-contiguous migration file names', () => {
    const bad = path.join(tempDir(), 'm');
    mkdirSync(bad);
    writeFileSync(path.join(bad, 'init.sql'), 'SELECT 1;');
    expect(() => loadMigrations(bad)).toThrow(/0001_name\.sql/);

    const gap = path.join(tempDir(), 'm');
    mkdirSync(gap);
    writeFileSync(path.join(gap, '0001_a.sql'), 'SELECT 1;');
    writeFileSync(path.join(gap, '0003_c.sql'), 'SELECT 1;');
    expect(() => loadMigrations(gap)).toThrow(/contiguous/);
  });
});
