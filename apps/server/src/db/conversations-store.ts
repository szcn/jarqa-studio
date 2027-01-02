import type BetterSqlite3 from 'better-sqlite3';
import type {
  Conversation,
  Message,
  MessageError,
  MessagePart,
  MessageStatus,
  MessageUsage,
  ProviderKind,
} from '@studio/contracts';
import type { ConversationsTable, MessagesTable } from './schema.ts';
import { currentActor } from '../identity/actor.ts';
import { visibleConversations } from '../identity/ownership.ts';
import type { Viewer } from '../identity/ownership.ts';

type ConversationRow = ConversationsTable & { message_count: number };

export interface ConversationRecord {
  conversation: Conversation;
  /** Never leaves the server. */
  providerSessionId: string | null;
}

/** K-450: a conversation as the list's search and derived filters read it. */
export interface ConversationHead {
  id: string;
  title: string;
  updatedAt: string;
  /** Never leaves the server as it is. */
  createdBy: string | null;
}

export interface MessageRecord {
  message: Message;
  ordinal: number;
  providerMessageId: string | null;
}

export interface NewMessage {
  id: string;
  conversationId: string;
  role: Message['role'];
  status: MessageStatus;
  parts: MessagePart[];
  replyTo: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Assistant message of an agent turn. */
  agentId?: string;
  agentRunId?: string;
}

export interface MessageFinish {
  status: MessageStatus;
  parts: MessagePart[];
  model: string | null;
  error: MessageError | null;
  stopReason: string | null;
  usage: MessageUsage | null;
  providerMessageId: string | null;
  sessionMode: Message['sessionMode'];
  completedAt: string;
}

export interface ClientRequestRecord {
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
}

const CONVERSATION_SELECT = `
  SELECT c.*, (SELECT count(*) FROM messages m
               WHERE m.conversation_id = c.id AND m.superseded_at IS NULL) AS message_count
  FROM conversations c`;

function toConversation(row: ConversationRow): ConversationRecord {
  return {
    conversation: {
      id: row.id,
      title: row.title,
      titleSource: row.title_source as Conversation['titleSource'],
      providerKind: row.provider_kind as ProviderKind,
      model: row.model,
      agentId: row.agent_id,
      activeMessageId: row.active_message_id,
      messageCount: row.message_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
    },
    providerSessionId: row.provider_session_id,
  };
}

function toMessage(row: MessagesTable): MessageRecord {
  return {
    message: {
      id: row.id,
      conversationId: row.conversation_id,
      role: row.role as Message['role'],
      status: row.status as MessageStatus,
      parts: JSON.parse(row.parts_json) as MessagePart[],
      replyTo: row.reply_to,
      model: row.model,
      error: row.error_json === null ? null : (JSON.parse(row.error_json) as MessageError),
      stopReason: row.stop_reason,
      usage: row.usage_json === null ? null : (JSON.parse(row.usage_json) as MessageUsage),
      supersededAt: row.superseded_at,
      sessionMode: row.session_mode as Message['sessionMode'],
      agentId: row.agent_id,
      agentRunId: row.agent_run_id,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    },
    ordinal: row.ordinal,
    providerMessageId: row.provider_message_id,
  };
}

/**
 * Conversations and messages. Synchronous (better-sqlite3) so that the engine can make its
 * multi-row state changes atomic with `transaction()`.
 */
export class ConversationStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  transaction<T>(fn: () => T): T {
    return this.#sqlite.transaction(fn).immediate();
  }

  /* ---- conversations ---- */

  insertConversation(c: {
    id: string;
    title: string;
    providerKind: ProviderKind;
    model: string | null;
    agentId?: string | null;
    now: string;
  }): void {
    this.#sqlite
      .prepare(
        `INSERT INTO conversations (id, title, title_source, provider_kind, model, agent_id, created_at, updated_at, created_by)
         VALUES (?, ?, 'auto', ?, ?, ?, ?, ?, ?)`,
      )
      // K-373: a conversation is its creator's from the start (nobody's when the machine's own).
      .run(
        c.id,
        c.title,
        c.providerKind,
        c.model,
        c.agentId ?? null,
        c.now,
        c.now,
        currentActor()?.id ?? null,
      );
  }

  getConversation(id: string): ConversationRecord | undefined {
    const row = this.#sqlite.prepare(`${CONVERSATION_SELECT} WHERE c.id = ?`).get(id) as
      ConversationRow | undefined;
    return row ? toConversation(row) : undefined;
  }

  /** The list's own conditions: archived or not, and (K-373) only what the viewer may see. */
  #listed(options: { archived: boolean; viewer?: Viewer }): { where: string[]; params: unknown[] } {
    const where = [`c.archived_at IS ${options.archived ? 'NOT NULL' : 'NULL'}`];
    const params: unknown[] = [];
    if (options.viewer !== undefined) {
      const mine = visibleConversations('c', options.viewer);
      where.push(mine.sql);
      params.push(...mine.params);
    }
    return { where, params };
  }

  /**
   * K-450: every listed conversation in the list's order, with only what a search or a derived
   * filter reads. The same conditions as `listConversations`, no cursor and no limit.
   */
  listConversationHeads(options: { archived: boolean; viewer?: Viewer }): ConversationHead[] {
    const { where, params } = this.#listed(options);
    return this.#sqlite
      .prepare(
        `SELECT c.id, c.title, c.updated_at AS updatedAt, c.created_by AS createdBy
         FROM conversations c WHERE ${where.join(' AND ')}
         ORDER BY c.updated_at DESC, c.id DESC`,
      )
      .all(...params) as ConversationHead[];
  }

  /** K-450: these conversations in the order asked, in one query; a missing one is left out. */
  getConversations(ids: readonly string[]): Conversation[] {
    if (ids.length === 0) return [];
    const rows = this.#sqlite
      .prepare(`${CONVERSATION_SELECT} WHERE c.id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as ConversationRow[];
    const byId = new Map(rows.map((row) => [row.id, toConversation(row).conversation]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  /** Newest first by (updated_at, id). `cursor` is the pair of the last item already seen. */
  listConversations(options: {
    archived: boolean;
    limit: number;
    cursor?: { updatedAt: string; id: string };
    /** K-373: only what this viewer may see (shared installation); absent: everything. */
    viewer?: Viewer;
  }): Conversation[] {
    const { where, params } = this.#listed(options);
    if (options.cursor) {
      where.push('(c.updated_at, c.id) < (?, ?)');
      params.push(options.cursor.updatedAt, options.cursor.id);
    }
    const rows = this.#sqlite
      .prepare(
        `${CONVERSATION_SELECT} WHERE ${where.join(' AND ')}
         ORDER BY c.updated_at DESC, c.id DESC LIMIT ?`,
      )
      .all(...params, options.limit) as ConversationRow[];
    return rows.map((row) => toConversation(row).conversation);
  }

  updateConversation(
    id: string,
    patch: Partial<{
      title: string;
      titleSource: Conversation['titleSource'];
      model: string | null;
      agentId: string | null;
      activeMessageId: string | null;
      providerSessionId: string | null;
      archivedAt: string | null;
      updatedAt: string;
    }>,
  ): void {
    const columns: Record<string, string> = {
      title: 'title',
      titleSource: 'title_source',
      model: 'model',
      agentId: 'agent_id',
      activeMessageId: 'active_message_id',
      providerSessionId: 'provider_session_id',
      archivedAt: 'archived_at',
      updatedAt: 'updated_at',
    };
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      sets.push(`${columns[key]} = ?`);
      params.push(value);
    }
    if (sets.length === 0) return;
    this.#sqlite
      .prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params, id);
  }

  /**
   * The provider started a different session for this conversation: rewind points that belong
   * to the old one no longer exist there.
   */
  clearProviderMessageIds(conversationId: string): void {
    this.#sqlite
      .prepare('UPDATE messages SET provider_message_id = NULL WHERE conversation_id = ?')
      .run(conversationId);
  }

  deleteConversation(id: string): boolean {
    return this.#sqlite.prepare('DELETE FROM conversations WHERE id = ?').run(id).changes > 0;
  }

  /** Conversations whose answer was still being generated (only possible after a crash). */
  listBusy(): Array<{ conversationId: string; messageId: string }> {
    return (
      this.#sqlite
        .prepare(
          'SELECT id, active_message_id FROM conversations WHERE active_message_id IS NOT NULL',
        )
        .all() as Array<{ id: string; active_message_id: string }>
    ).map((row) => ({ conversationId: row.id, messageId: row.active_message_id }));
  }

  /* ---- messages ---- */

  insertMessage(m: NewMessage): void {
    this.#sqlite
      .prepare(
        `INSERT INTO messages (id, conversation_id, ordinal, role, status, parts_json, reply_to, created_at, completed_at,
                               agent_id, agent_run_id)
         VALUES (?, ?, (SELECT coalesce(max(ordinal), 0) + 1 FROM messages WHERE conversation_id = ?),
                 ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id,
        m.conversationId,
        m.conversationId,
        m.role,
        m.status,
        JSON.stringify(m.parts),
        m.replyTo,
        m.createdAt,
        m.completedAt,
        m.agentId ?? null,
        m.agentRunId ?? null,
      );
  }

  getMessage(conversationId: string, id: string): MessageRecord | undefined {
    const row = this.#sqlite
      .prepare('SELECT * FROM messages WHERE id = ? AND conversation_id = ?')
      .get(id, conversationId) as MessagesTable | undefined;
    return row ? toMessage(row) : undefined;
  }

  /**
   * Current (not superseded) messages, oldest first. With `beforeOrdinal`/`limit` it returns
   * the newest `limit` messages older than that point, plus whether even older ones exist.
   */
  listMessages(
    conversationId: string,
    options: { beforeOrdinal?: number; limit?: number } = {},
  ): { items: MessageRecord[]; hasMore: boolean } {
    const params: unknown[] = [conversationId];
    let where = 'conversation_id = ? AND superseded_at IS NULL';
    if (options.beforeOrdinal !== undefined) {
      where += ' AND ordinal < ?';
      params.push(options.beforeOrdinal);
    }
    const limit = options.limit ?? -1;
    const rows = this.#sqlite
      .prepare(`SELECT * FROM messages WHERE ${where} ORDER BY ordinal DESC LIMIT ?`)
      .all(...params, limit < 0 ? -1 : limit + 1) as MessagesTable[];
    const hasMore = limit >= 0 && rows.length > limit;
    if (hasMore) rows.pop();
    return { items: rows.reverse().map(toMessage), hasMore };
  }

  /** Periodic checkpoint of a streaming answer, so a crash keeps what was already shown. */
  saveParts(id: string, parts: MessagePart[]): void {
    this.#sqlite
      .prepare('UPDATE messages SET parts_json = ? WHERE id = ?')
      .run(JSON.stringify(parts), id);
  }

  finishMessage(id: string, f: MessageFinish): void {
    this.#sqlite
      .prepare(
        `UPDATE messages SET status = ?, parts_json = ?, model = ?, error_json = ?, stop_reason = ?,
                usage_json = ?, provider_message_id = ?, session_mode = ?, completed_at = ? WHERE id = ?`,
      )
      .run(
        f.status,
        JSON.stringify(f.parts),
        f.model,
        f.error ? JSON.stringify(f.error) : null,
        f.stopReason,
        f.usage ? JSON.stringify(f.usage) : null,
        f.providerMessageId,
        f.sessionMode,
        f.completedAt,
        id,
      );
  }

  /** Marks every current message at or after `fromOrdinal` as superseded; returns their ids. */
  supersedeFrom(conversationId: string, fromOrdinal: number, now: string): string[] {
    const ids = (
      this.#sqlite
        .prepare(
          `SELECT id FROM messages WHERE conversation_id = ? AND ordinal >= ? AND superseded_at IS NULL
           ORDER BY ordinal`,
        )
        .all(conversationId, fromOrdinal) as Array<{ id: string }>
    ).map((row) => row.id);
    this.#sqlite
      .prepare(
        `UPDATE messages SET superseded_at = ? WHERE conversation_id = ? AND ordinal >= ? AND superseded_at IS NULL`,
      )
      .run(now, conversationId, fromOrdinal);
    return ids;
  }

  /* ---- idempotency ---- */

  getClientRequest(clientRequestId: string): ClientRequestRecord | undefined {
    const row = this.#sqlite
      .prepare('SELECT * FROM client_requests WHERE client_request_id = ?')
      .get(clientRequestId) as
      | { conversation_id: string; user_message_id: string; assistant_message_id: string }
      | undefined;
    return row
      ? {
          conversationId: row.conversation_id,
          userMessageId: row.user_message_id,
          assistantMessageId: row.assistant_message_id,
        }
      : undefined;
  }

  insertClientRequest(clientRequestId: string, record: ClientRequestRecord, now: string): void {
    this.#sqlite
      .prepare(
        `INSERT INTO client_requests (client_request_id, conversation_id, user_message_id, assistant_message_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        clientRequestId,
        record.conversationId,
        record.userMessageId,
        record.assistantMessageId,
        now,
      );
  }

  /* ---- provider state ---- */

  getLastConnectedAt(kind: ProviderKind): string | null {
    const row = this.#sqlite
      .prepare('SELECT last_connected_at FROM provider_state WHERE kind = ?')
      .get(kind) as { last_connected_at: string | null } | undefined;
    return row?.last_connected_at ?? null;
  }

  setLastConnectedAt(kind: ProviderKind, at: string): void {
    this.#sqlite
      .prepare(
        `INSERT INTO provider_state (kind, last_connected_at, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (kind) DO UPDATE SET last_connected_at = excluded.last_connected_at, updated_at = excluded.updated_at`,
      )
      .run(kind, at, at);
  }

  deleteDraft(id: string): void {
    this.#sqlite.prepare('DELETE FROM composer_drafts WHERE id = ?').run(id);
  }
}
