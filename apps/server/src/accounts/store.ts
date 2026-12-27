/**
 * K-333: acquisition records in SQLite (migration 0024). The per-use counter is the number of
 * rows of a use whose reset was STARTED. No value (password, token) ever enters a row.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { AccountAcquireCode } from '@studio/contracts';
import type { AccountAcquisitionRecord } from '@studio/contracts';

type Row = {
  id: string;
  use_key: string;
  environment_id: string;
  definition_id: string | null;
  role: string;
  agent_run_id: string | null;
  conversation_id: string | null;
  state: string;
  code: string | null;
  account_key: string | null;
  reset_started: number;
  username: string | null;
  vault_entry: string | null;
  started_at: string;
  finished_at: string | null;
};

function toRecord(row: Row): AccountAcquisitionRecord {
  const code = AccountAcquireCode.safeParse(row.code);
  return {
    id: row.id,
    environmentId: row.environment_id,
    definitionId: row.definition_id,
    role: row.role,
    useKey: row.use_key,
    agentRunId: row.agent_run_id,
    conversationId: row.conversation_id,
    state:
      row.state === 'running'
        ? 'running'
        : row.state === 'interrupted'
          ? 'interrupted'
          : 'finished',
    code: code.success ? code.data : null,
    resetStarted: row.reset_started === 1,
    username: row.username,
    vaultEntry: row.vault_entry,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export interface NewAcquisition {
  id: string;
  useKey: string;
  environmentId: string;
  definitionId: string | null;
  role: string;
  agentRunId: string | null;
  conversationId: string | null;
  startedAt: string;
}

export class AccountAcquisitionStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  insert(row: NewAcquisition): void {
    this.#db
      .prepare(
        `INSERT INTO account_acquisitions
           (id, use_key, environment_id, definition_id, role, agent_run_id, conversation_id,
            state, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(
        row.id,
        row.useKey,
        row.environmentId,
        row.definitionId,
        row.role,
        row.agentRunId,
        row.conversationId,
        row.startedAt,
      );
  }

  /** The reset of this row was asked for: it counts toward the use's limit from now on. */
  markResetStarted(id: string, accountKey: string): void {
    this.#db
      .prepare('UPDATE account_acquisitions SET reset_started = 1, account_key = ? WHERE id = ?')
      .run(accountKey, id);
  }

  finish(
    id: string,
    result: { code: AccountAcquireCode; username: string | null; vaultEntry: string | null },
    finishedAt: string,
  ): void {
    this.#db
      .prepare(
        `UPDATE account_acquisitions SET state = 'finished', code = ?, username = ?,
           vault_entry = ?, finished_at = ? WHERE id = ?`,
      )
      .run(result.code, result.username, result.vaultEntry, finishedAt, id);
  }

  /** Started resets of a use (a reset that was asked for counts, whether it worked or not). */
  resetsOf(useKey: string): number {
    const row = this.#db
      .prepare(
        'SELECT COUNT(1) AS n FROM account_acquisitions WHERE use_key = ? AND reset_started = 1',
      )
      .get(useKey) as { n: number };
    return row.n;
  }

  /** Rows a previous process left running (it stopped mid-way): interrupted; returns them. */
  interruptLeftovers(now: string): AccountAcquisitionRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM account_acquisitions WHERE state = 'running'")
      .all() as Row[];
    if (rows.length > 0)
      this.#db
        .prepare(
          "UPDATE account_acquisitions SET state = 'interrupted', finished_at = ? WHERE state = 'running'",
        )
        .run(now);
    return rows.map((row) => ({ ...toRecord(row), state: 'interrupted', finishedAt: now }));
  }

  get(id: string): AccountAcquisitionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM account_acquisitions WHERE id = ?').get(id) as
      Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  list(filter: {
    environmentId?: string | undefined;
    conversationId?: string | undefined;
    agentRunId?: string | undefined;
    limit?: number | undefined;
  }): AccountAcquisitionRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.environmentId !== undefined) {
      where.push('environment_id = ?');
      params.push(filter.environmentId);
    }
    if (filter.conversationId !== undefined) {
      where.push('conversation_id = ?');
      params.push(filter.conversationId);
    }
    if (filter.agentRunId !== undefined) {
      where.push('agent_run_id = ?');
      params.push(filter.agentRunId);
    }
    const sql = `SELECT * FROM account_acquisitions ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY started_at DESC, rowid DESC LIMIT ${Math.min(Math.max(filter.limit ?? 100, 1), 500)}`;
    return (this.#db.prepare(sql).all(...params) as Row[]).map(toRecord);
  }
}
