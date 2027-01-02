/**
 * The fix requests in SQLite (migrations 0036 and 0037, K-446). A change is written only from the
 * state it was decided on, so two writers (the agent's report, the retest's follower, the person who takes
 * it back) never undo each other. One open request per Jira issue is the table's own rule.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { FixRetestVerdict, FixState, isFixFinal } from '@studio/contracts';

export interface FixRecord {
  id: string;
  state: FixState;
  jiraKey: string;
  /** The run it was sent for. */
  runId: string;
  /** Every run whose findings it carries, `runId` first (K-456). */
  runIds: string[];
  conversationId: string;
  /** The run's owner (`users.id`): in whose name the retest runs. */
  userId: string;
  openedBy: 'person' | 'agent';
  /** The external system's key that took it (its id); null: nobody yet. */
  agentKeyId: string | null;
  note: string | null;
  failed: string[];
  message: string | null;
  pullRequests: string[];
  deployedAt: string | null;
  retestAt: string | null;
  retestRunId: string | null;
  retestVerdict: FixRetestVerdict | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** What may change after a request was opened. */
export type FixChange = Partial<
  Pick<
    FixRecord,
    | 'state'
    | 'message'
    | 'pullRequests'
    | 'agentKeyId'
    | 'deployedAt'
    | 'retestAt'
    | 'retestRunId'
    | 'retestVerdict'
  >
>;

interface Row {
  id: string;
  state: string;
  jira_key: string;
  run_id: string;
  conversation_id: string;
  user_id: string;
  opened_by: 'person' | 'agent';
  agent_key_id: string | null;
  runs_json: string;
  note: string | null;
  failed_json: string;
  message: string | null;
  pull_requests_json: string;
  deployed_at: string | null;
  retest_at: string | null;
  retest_run_id: string | null;
  retest_verdict: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

const COLUMN: Record<keyof FixChange, string> = {
  state: 'state',
  message: 'message',
  pullRequests: 'pull_requests_json',
  agentKeyId: 'agent_key_id',
  deployedAt: 'deployed_at',
  retestAt: 'retest_at',
  retestRunId: 'retest_run_id',
  retestVerdict: 'retest_verdict',
};

const texts = (json: string): string[] => {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === 'string')
    : [];
};

const runsOf = (row: Row): string[] => {
  const runs = texts(row.runs_json);
  return runs.length > 0 ? runs : [row.run_id];
};

const toRecord = (row: Row): FixRecord => ({
  id: row.id,
  state: FixState.parse(row.state),
  jiraKey: row.jira_key,
  runId: row.run_id,
  runIds: runsOf(row),
  conversationId: row.conversation_id,
  userId: row.user_id,
  openedBy: row.opened_by,
  agentKeyId: row.agent_key_id,
  note: row.note,
  failed: texts(row.failed_json),
  message: row.message,
  pullRequests: texts(row.pull_requests_json),
  deployedAt: row.deployed_at,
  retestAt: row.retest_at,
  retestRunId: row.retest_run_id,
  retestVerdict: FixRetestVerdict.nullable().parse(row.retest_verdict),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  finishedAt: row.finished_at,
});

export interface NewFix {
  id: string;
  state: 'waiting' | 'taken';
  jiraKey: string;
  /** The runs whose findings it carries; the first is the one it is sent for. */
  runIds: readonly [string, ...string[]];
  conversationId: string;
  userId: string;
  openedBy: 'person' | 'agent';
  agentKeyId: string | null;
  note: string | null;
  failed: readonly string[];
  createdAt: string;
}

/** The retest's message is sent under this request id: once, and known by it afterwards. */
export const retestRequestId = (fixId: string): string => `fix-${fixId}`;

/** What the result of a conversation takes from a retest in it. */
export type RetestState = Pick<FixRecord, 'state' | 'message'>;

/** The messages of these conversations that asked for a retest, by their id. */
export function retestsOf(
  sqlite: BetterSqlite3.Database,
  conversationIds: readonly string[],
): Map<string, RetestState> {
  const rows = sqlite
    .prepare(
      `SELECT c.user_message_id AS messageId, f.state, f.message
       FROM fix_requests f
       JOIN client_requests c ON c.client_request_id = '${retestRequestId('')}' || f.id
       WHERE f.conversation_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(conversationIds)) as {
    messageId: string;
    state: string;
    message: string | null;
  }[];
  return new Map(
    rows.map(({ messageId, state, message }) => [
      messageId,
      { state: FixState.parse(state), message },
    ]),
  );
}

/** `app_metadata`: the last time an agent read the list. */
const SEEN_KEY = 'fix_agent_seen_at';
/** Most requests one answer lists; far above what is ever open at a time. */
const LIST_MAX = 200;

export class FixStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  /** Null: the issue has an open request already (`openOf`). */
  insert(fix: NewFix): FixRecord | null {
    const done = this.#db
      .prepare(
        `INSERT INTO fix_requests (id, state, jira_key, run_id, runs_json, conversation_id, user_id,
           opened_by, agent_key_id, note, failed_json, created_at, updated_at)
         VALUES (@id, @state, @jiraKey, @runId, @runs, @conversationId, @userId,
           @openedBy, @agentKeyId, @note, @failed, @createdAt, @createdAt)
         ON CONFLICT (jira_key) WHERE finished_at IS NULL DO NOTHING`,
      )
      .run({
        id: fix.id,
        state: fix.state,
        jiraKey: fix.jiraKey,
        runId: fix.runIds[0],
        runs: JSON.stringify(fix.runIds),
        conversationId: fix.conversationId,
        userId: fix.userId,
        openedBy: fix.openedBy,
        agentKeyId: fix.agentKeyId,
        note: fix.note,
        failed: JSON.stringify(fix.failed),
        createdAt: fix.createdAt,
      });
    return done.changes === 0 ? null : this.get(fix.id);
  }

  get(id: string): FixRecord | null {
    return this.#one('SELECT * FROM fix_requests WHERE id = ?', id);
  }

  /** The request of the issue that is not closed yet. */
  openOf(jiraKey: string): FixRecord | null {
    return this.#one(
      'SELECT * FROM fix_requests WHERE jira_key = ? AND finished_at IS NULL',
      jiraKey,
    );
  }

  /** The newest request that carries this run's findings. */
  latestOf(runId: string): FixRecord | null {
    return this.#one(
      `SELECT * FROM fix_requests
       WHERE run_id = @id OR EXISTS (SELECT 1 FROM json_each(runs_json) WHERE value = @id)
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      { id: runId },
    );
  }

  /** The request whose retest this run is: opened in its conversation while that was going on. */
  retestOf(run: { conversationId: string | null; createdAt: string }): FixRecord | null {
    return this.#one(
      `SELECT * FROM fix_requests
       WHERE conversation_id = @conversationId AND retest_at <= @createdAt
         AND (finished_at IS NULL OR finished_at > @createdAt)
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      { conversationId: run.conversationId ?? '', createdAt: run.createdAt },
    );
  }

  /** The ids of the keys that took a request. */
  agentKeys(): string[] {
    return this.#db
      .prepare('SELECT DISTINCT agent_key_id FROM fix_requests WHERE agent_key_id IS NOT NULL')
      .pluck()
      .all() as string[];
  }

  /**
   * Oldest first. `states` null: every request that is not closed.
   *
   * `keys` (K-469): only the requests nobody took and those these keys did, and of them the
   * newest. Closed requests are never deleted: cut at the oldest, a key that asks for them by
   * state would never see one that closed after the first `LIST_MAX` of the installation, and
   * other keys' requests would use up its answer. Without `keys` it is Studio's own look at the
   * open ones, where the oldest is the first to be dealt with.
   */
  list(states: readonly FixState[] | null, keys?: readonly string[]): FixRecord[] {
    const where =
      states === null
        ? 'finished_at IS NULL'
        : `state IN (${states.map(() => '?').join(', ') || 'NULL'})`;
    if (keys === undefined) {
      const rows = this.#db
        .prepare(`SELECT * FROM fix_requests WHERE ${where} ORDER BY created_at, rowid LIMIT ?`)
        .all(...(states ?? []), LIST_MAX) as Row[];
      return rows.map(toRecord);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM fix_requests
         WHERE ${where}
           AND (agent_key_id IS NULL OR agent_key_id IN (SELECT value FROM json_each(?)))
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...(states ?? []), JSON.stringify(keys), LIST_MAX) as Row[];
    return rows.reverse().map(toRecord);
  }

  /**
   * Changes the request if it is still in one of `from`; null when it is not (or is gone).
   * A closing state sets the moment it closed.
   */
  change(id: string, from: readonly FixState[], change: FixChange, at: string): FixRecord | null {
    const sets = ['updated_at = @at'];
    const values: Record<string, string | null> = { id, at };
    for (const [name, value] of Object.entries(change) as [keyof FixChange, unknown][]) {
      if (value === undefined) continue;
      sets.push(`${COLUMN[name]} = @${name}`);
      values[name] = Array.isArray(value) ? JSON.stringify(value) : (value as string | null);
    }
    if (change.state !== undefined && isFixFinal(change.state)) sets.push('finished_at = @at');
    const done = this.#db
      .prepare(
        `UPDATE fix_requests SET ${sets.join(', ')}
         WHERE id = @id AND state IN (${from.map((state) => `'${state}'`).join(', ')})`,
      )
      .run(values);
    return done.changes === 0 ? null : this.get(id);
  }

  /** A question put in the conversation since then waits for its person. */
  asked(conversationId: string, since: string): boolean {
    const found = this.#db
      .prepare(
        `SELECT 1 FROM agent_questions
         WHERE conversation_id = ? AND status = 'open' AND created_at >= ?`,
      )
      .get(conversationId, since);
    return found !== undefined;
  }

  /** When the agent last asked for requests, over restarts; null: never. */
  agentSeenAt(): string | null {
    const row = this.#db.prepare('SELECT value FROM app_metadata WHERE key = ?').get(SEEN_KEY) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  markAgentSeen(at: string): void {
    this.#db
      .prepare(
        `INSERT INTO app_metadata (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .run(SEEN_KEY, at);
  }

  #one(sql: string, value: string | Record<string, string>): FixRecord | null {
    const row = this.#db.prepare(sql).get(value) as Row | undefined;
    return row === undefined ? null : toRecord(row);
  }
}
