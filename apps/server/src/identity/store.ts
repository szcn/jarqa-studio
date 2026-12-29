/**
 * K-342: users, who acts in a conversation, and the Claude account records (no token here).
 * Synchronous SQLite, like the other stores.
 */
import { randomUUID } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import type { Actor } from './actor.ts';

export interface ClaudeAccountRow {
  user_id: string;
  saved_at: string;
  expires_at: string;
  last_used_at: string | null;
  rejected_at: string | null;
}

/** How often a returning user's `last_seen_at` is written. */
const SEEN_WRITE_MS = 5 * 60_000;

/** What the proxy may send as an identity: printable, no spaces, at most 254 characters. */
export const IDENTITY_PATTERN = /^[\x21-\x7e\u00a1-\uffff]{1,254}$/;

/** `ad.soyad@sirket.com` → `ad.soyad`; anything else as it is. */
export function displayNameOf(identity: string): string {
  const at = identity.indexOf('@');
  return (at > 0 ? identity.slice(0, at) : identity).slice(0, 200);
}

export class IdentityStore {
  readonly #sqlite: BetterSqlite3.Database;
  readonly #known = new Map<string, { actor: Actor; seenAt: number }>();
  readonly #now: () => Date;

  constructor(sqlite: BetterSqlite3.Database, now: () => Date = () => new Date()) {
    this.#sqlite = sqlite;
    this.#now = now;
  }

  /** The user of an identity, created on first sight. Null for a value no proxy would send. */
  resolve(rawIdentity: string): Actor | null {
    const identity = rawIdentity.trim().toLowerCase();
    if (!IDENTITY_PATTERN.test(identity)) return null;
    const now = this.#now();
    const known = this.#known.get(identity);
    if (known && now.getTime() - known.seenAt < SEEN_WRITE_MS) return known.actor;
    const at = now.toISOString();
    const row = this.#sqlite
      .prepare(
        `INSERT INTO users (id, identity, display_name, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (identity) DO UPDATE SET last_seen_at = excluded.last_seen_at
         RETURNING id, display_name`,
      )
      .get(randomUUID(), identity, displayNameOf(identity), at, at) as {
      id: string;
      display_name: string;
    };
    const actor: Actor = { id: row.id, name: row.display_name };
    this.#known.set(identity, { actor, seenAt: now.getTime() });
    return actor;
  }

  /** The person whose message a conversation's next model call answers. */
  setConversationActor(conversationId: string, userId: string): void {
    this.#sqlite
      .prepare(
        `UPDATE conversations
         SET actor_user_id = ?, created_by = COALESCE(created_by, ?) WHERE id = ?`,
      )
      .run(userId, userId, conversationId);
  }

  /**
   * K-360: does this person own what the id names? A conversation is its creator's; a test run
   * and an agent question are their conversation's. Unknown ids are nobody's.
   */
  owns(userId: string, what: 'conversation' | 'run' | 'question', id: string): boolean {
    const sql =
      what === 'conversation'
        ? 'SELECT created_by AS owner FROM conversations WHERE id = ?'
        : `SELECT c.created_by AS owner FROM ${what === 'run' ? 'test_runs' : 'agent_questions'} r
           JOIN conversations c ON c.id = r.conversation_id WHERE r.id = ?`;
    const row = this.#sqlite.prepare(sql).get(id) as { owner: string | null } | undefined;
    return row !== undefined && row.owner === userId;
  }

  /** K-358 (local): the next model call of this conversation is the machine's own again. */
  clearConversationActor(conversationId: string): void {
    this.#sqlite
      .prepare('UPDATE conversations SET actor_user_id = NULL WHERE id = ?')
      .run(conversationId);
  }

  /**
   * Who a provider turn belongs to, from its `conversationId`: a conversation's id, an agent
   * run's `run-<id>` or a report narrative's `report-<testRunId>`. Null when unknown.
   */
  actorOfTurn(key: string): string | null {
    const direct = this.#sqlite
      .prepare('SELECT actor_user_id AS id FROM conversations WHERE id = ?')
      .get(key) as { id: string | null } | undefined;
    if (direct) return direct.id;
    const linked = key.startsWith('run-')
      ? { table: 'agent_runs', id: key.slice(4) }
      : key.startsWith('report-')
        ? { table: 'test_runs', id: key.slice(7) }
        : null;
    if (linked === null) return null;
    const row = this.#sqlite
      .prepare(
        `SELECT c.actor_user_id AS id FROM ${linked.table} r
         JOIN conversations c ON c.id = r.conversation_id WHERE r.id = ?`,
      )
      .get(linked.id) as { id: string | null } | undefined;
    return row?.id ?? null;
  }

  /** K-371: what the sign-in sent for this person (lower case). Server-side use only. */
  identityOf(userId: string): string | null {
    const row = this.#sqlite.prepare('SELECT identity FROM users WHERE id = ?').get(userId) as
      { identity: string } | undefined;
    return row?.identity ?? null;
  }

  account(userId: string): ClaudeAccountRow | null {
    return (
      (this.#sqlite.prepare('SELECT * FROM claude_accounts WHERE user_id = ?').get(userId) as
        ClaudeAccountRow | undefined) ?? null
    );
  }

  saveAccount(userId: string, savedAt: string, expiresAt: string): void {
    this.#sqlite
      .prepare(
        `INSERT INTO claude_accounts (user_id, saved_at, expires_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET saved_at = excluded.saved_at,
           expires_at = excluded.expires_at, last_used_at = NULL, rejected_at = NULL`,
      )
      .run(userId, savedAt, expiresAt);
  }

  deleteAccount(userId: string): void {
    this.#sqlite.prepare('DELETE FROM claude_accounts WHERE user_id = ?').run(userId);
  }

  markUsed(userId: string, at: string): void {
    this.#sqlite
      .prepare('UPDATE claude_accounts SET last_used_at = ?, rejected_at = NULL WHERE user_id = ?')
      .run(at, userId);
  }

  markRejected(userId: string, at: string): void {
    this.#sqlite
      .prepare('UPDATE claude_accounts SET rejected_at = ? WHERE user_id = ?')
      .run(at, userId);
  }

  /** Users with an account that was not rejected and has not expired, most recently used first. */
  usableAccountUsers(nowIso: string): string[] {
    const rows = this.#sqlite
      .prepare(
        `SELECT user_id FROM claude_accounts WHERE rejected_at IS NULL AND expires_at > ?
         ORDER BY COALESCE(last_used_at, saved_at) DESC`,
      )
      .all(nowIso) as { user_id: string }[];
    return rows.map((r) => r.user_id);
  }
}
