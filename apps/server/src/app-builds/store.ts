/**
 * The records of `app.acquire` in SQLite (migration 0034), and the questions asked of them: what a
 * test run tests, whether an emulator is taken, which cached files are in use. No address, token
 * or local path ever enters a row.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { AppAcquireCode, AppBuildInfo, AppBuildSource, AppBuildState } from '@studio/contracts';
import type { AppBuildRecord, AppBuildWarning, RunAppBuild } from '@studio/contracts';

interface Row {
  id: string;
  issue_key: string;
  state: string;
  code: string | null;
  build_json: string | null;
  source: string | null;
  warnings_json: string;
  device: string | null;
  agent_run_id: string;
  conversation_id: string | null;
  started_at: string;
  finished_at: string | null;
}

const toRecord = (row: Row): AppBuildRecord => ({
  id: row.id,
  issueKey: row.issue_key,
  state: AppBuildState.parse(row.state),
  code: AppAcquireCode.nullable().parse(row.code),
  build: row.build_json === null ? null : AppBuildInfo.parse(JSON.parse(row.build_json)),
  source: AppBuildSource.nullable().parse(row.source),
  device: row.device,
  agentRunId: row.agent_run_id,
  conversationId: row.conversation_id,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

/**
 * Whoever called for row `b` is still at it: their agent run goes on, or a test run that tests the
 * build does (it can outlive the agent run while it waits for the user's answer).
 */
const AGENT_RUNNING = `EXISTS (
  SELECT 1 FROM agent_runs r WHERE r.id = b.agent_run_id AND r.status = 'running')`;
const testRunning = (more = ''): string => `EXISTS (
  SELECT 1 FROM test_runs t, json_each(t.app_builds_json) j
  WHERE t.finished_at IS NULL AND j.value ->> '$.appBuildId' = b.id ${more})`;

export interface NewAppBuild {
  id: string;
  issueKey: string;
  agentRunId: string;
  conversationId: string | null;
  startedAt: string;
}

export interface FinishedAppBuild {
  code: AppAcquireCode;
  build: AppBuildInfo | null;
  source: AppBuildSource | null;
  warnings: readonly AppBuildWarning[];
  device: string | null;
  finishedAt: string;
}

export class AppBuildStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  insert(row: NewAppBuild): void {
    this.#db
      .prepare(
        `INSERT INTO app_builds (id, issue_key, state, agent_run_id, conversation_id, started_at)
         VALUES (@id, @issueKey, 'running', @agentRunId, @conversationId, @startedAt)`,
      )
      .run(row);
  }

  /** The call is about to use this file of the cache. */
  setArtifact(id: string, artifactSlug: string): void {
    this.#db.prepare('UPDATE app_builds SET artifact_slug = ? WHERE id = ?').run(artifactSlug, id);
  }

  finish(id: string, { build, warnings, ...result }: FinishedAppBuild): void {
    this.#db
      .prepare(
        `UPDATE app_builds SET state = 'finished', code = @code, build_json = @build,
           source = @source, warnings_json = @warnings, device = @device,
           finished_at = @finishedAt WHERE id = @id`,
      )
      .run({
        ...result,
        id,
        build: build && JSON.stringify(build),
        warnings: JSON.stringify(warnings),
      });
  }

  /** The call ended without a result. */
  interrupt(id: string, finishedAt: string): void {
    this.#db
      .prepare(`UPDATE app_builds SET state = 'interrupted', finished_at = ? WHERE id = ?`)
      .run(finishedAt, id);
  }

  /** What an earlier process left `running` becomes `interrupted`; returns those records. */
  interruptLeftovers(finishedAt: string): AppBuildRecord[] {
    const rows = this.#db
      .prepare(
        `UPDATE app_builds SET state = 'interrupted', finished_at = ? WHERE state = 'running'
         RETURNING *`,
      )
      .all(finishedAt) as Row[];
    return rows.map(toRecord);
  }

  /** Newest first. */
  list(limit: number): AppBuildRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM app_builds ORDER BY started_at DESC, rowid DESC LIMIT ?')
      .all(limit) as Row[];
    return rows.map(toRecord);
  }

  /**
   * The builds on devices that an agent run put there, oldest first: for each device and package
   * its last installation, and only if that one was verified. A phone that refused one counts too:
   * what is on it is not the build that was asked for.
   */
  installedBy(agentRunId: string): RunAppBuild[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM app_builds WHERE agent_run_id = ? AND state = 'finished'
           AND code IN ('kuruldu', 'kurulum_basarisiz', 'dogrulama_tutmadi',
                        'telefonda_islem_gerekli')
         ORDER BY finished_at, rowid`,
      )
      .all(agentRunId) as Row[];
    const last = new Map<string, Row>();
    for (const row of rows) {
      const { build } = toRecord(row);
      const place = `${row.device} ${build?.packageName}`;
      // Deleted first, so that the order is the one of the last installation.
      last.delete(place);
      last.set(place, row);
    }
    return [...last.values()].flatMap((row) => {
      const { id, code, issueKey, build, source, device, finishedAt } = toRecord(row);
      if (code !== 'kuruldu' || !build || !source || finishedAt === null) return [];
      const warnings = JSON.parse(row.warnings_json) as AppBuildWarning[];
      return [
        { appBuildId: id, issueKey, build, source, warnings, device, installedAt: finishedAt },
      ];
    });
  }

  /**
   * Does somebody else still test what they installed on this device? The caller's own agent run
   * and the test run it works in (`testRunId`) do not count.
   */
  isTaken(device: string, caller: { agentRunId: string; testRunId: string | null }): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM app_builds b WHERE b.device = @device AND b.code = 'kuruldu' AND (
             (b.agent_run_id <> @agentRunId AND ${AGENT_RUNNING})
             OR ${testRunning('AND t.id IS NOT @testRunId AND t.agent_run_id IS NOT @agentRunId')}
           ) LIMIT 1`,
        )
        .get({ device, ...caller }) !== undefined
    );
  }

  /** The files of calls that are running and of builds that are still being tested. */
  artifactsInUse(): Set<string> {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT b.artifact_slug AS slug FROM app_builds b
         WHERE b.artifact_slug IS NOT NULL
           AND (b.state = 'running' OR ${AGENT_RUNNING} OR ${testRunning()})`,
      )
      .all() as Array<{ slug: string }>;
    return new Set(rows.map(({ slug }) => slug));
  }
}
