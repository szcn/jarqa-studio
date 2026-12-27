import type BetterSqlite3 from 'better-sqlite3';
import { ComposedSkill } from '@studio/contracts';

/**
 * `skill_compositions` (migration 0017): one row per composition. The searched fields are
 * columns; the record itself is `data_json`, read back through the contract schema.
 */
export class CompositionStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  put(record: ComposedSkill): void {
    this.#sqlite
      .prepare(
        `INSERT INTO skill_compositions (id, conversation_id, status, revision, draft_id, agent_run_id,
           data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET status = excluded.status, revision = excluded.revision,
           draft_id = excluded.draft_id, agent_run_id = excluded.agent_run_id,
           data_json = excluded.data_json, updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.conversationId,
        record.status,
        record.revision,
        record.draftId,
        record.agentRunId,
        JSON.stringify(record),
        record.createdAt,
        record.updatedAt,
      );
  }

  get(id: string): ComposedSkill | undefined {
    const row = this.#sqlite
      .prepare('SELECT data_json FROM skill_compositions WHERE id = ?')
      .get(id) as { data_json: string } | undefined;
    return row ? ComposedSkill.parse(JSON.parse(row.data_json)) : undefined;
  }

  /** Newest first. */
  listByConversation(conversationId: string): ComposedSkill[] {
    return (
      this.#sqlite
        .prepare(
          'SELECT data_json FROM skill_compositions WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC',
        )
        .all(conversationId) as Array<{ data_json: string }>
    ).map((row) => ComposedSkill.parse(JSON.parse(row.data_json)));
  }

  byDraft(draftId: string): ComposedSkill | undefined {
    const row = this.#sqlite
      .prepare(
        'SELECT data_json FROM skill_compositions WHERE draft_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(draftId) as { data_json: string } | undefined;
    return row ? ComposedSkill.parse(JSON.parse(row.data_json)) : undefined;
  }

  /** Compositions a previous process left `running`. */
  listRunning(): ComposedSkill[] {
    return (
      this.#sqlite
        .prepare(`SELECT data_json FROM skill_compositions WHERE status = 'running'`)
        .all() as Array<{ data_json: string }>
    ).map((row) => ComposedSkill.parse(JSON.parse(row.data_json)));
  }
}
