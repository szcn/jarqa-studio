/**
 * K-438: what Studio keeps about Slack (migration 0035): which thread a conversation answers in,
 * what was already said there, and which events were taken. No message text, no token and no
 * e-mail address. Synchronous SQLite, like the other stores.
 */
import type BetterSqlite3 from 'better-sqlite3';

export interface SlackThread {
  conversationId: string;
  teamId: string;
  channelId: string;
  /** The root message; in a direct message the message that opened the conversation. */
  threadTs: string;
  kind: 'channel' | 'im';
  /** Only this member writes into the conversation from Slack. */
  slackUserId: string;
  createdAt: string;
}

interface ThreadRow {
  conversation_id: string;
  team_id: string;
  channel_id: string;
  thread_ts: string;
  kind: 'channel' | 'im';
  slack_user_id: string;
  created_at: string;
}

const threadOf = (row: ThreadRow): SlackThread => ({
  conversationId: row.conversation_id,
  teamId: row.team_id,
  channelId: row.channel_id,
  threadTs: row.thread_ts,
  kind: row.kind,
  slackUserId: row.slack_user_id,
  createdAt: row.created_at,
});

/** How long a taken event is remembered: Slack's last retry comes well within an hour. */
const EVENT_KEEP_MS = 24 * 60 * 60 * 1000;

export class SlackStore {
  readonly #sqlite: BetterSqlite3.Database;
  readonly #now: () => Date;

  constructor(sqlite: BetterSqlite3.Database, now: () => Date = () => new Date()) {
    this.#sqlite = sqlite;
    this.#now = now;
  }

  /** Inside the transaction that creates the conversation: no event of it is seen before this. */
  createThread(thread: Omit<SlackThread, 'createdAt'>): void {
    this.#sqlite
      .prepare(
        `INSERT INTO slack_threads
           (conversation_id, team_id, channel_id, thread_ts, kind, slack_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread.conversationId,
        thread.teamId,
        thread.channelId,
        thread.threadTs,
        thread.kind,
        thread.slackUserId,
        this.#now().toISOString(),
      );
  }

  threadOfConversation(conversationId: string): SlackThread | null {
    const row = this.#sqlite
      .prepare('SELECT * FROM slack_threads WHERE conversation_id = ?')
      .get(conversationId) as ThreadRow | undefined;
    return row ? threadOf(row) : null;
  }

  threadAt(channelId: string, threadTs: string): SlackThread | null {
    const row = this.#sqlite
      .prepare('SELECT * FROM slack_threads WHERE channel_id = ? AND thread_ts = ?')
      .get(channelId, threadTs) as ThreadRow | undefined;
    return row ? threadOf(row) : null;
  }

  /** The conversation a new direct message continues: the channel's newest. */
  latestIn(channelId: string): SlackThread | null {
    const row = this.#sqlite
      .prepare(
        'SELECT * FROM slack_threads WHERE channel_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(channelId) as ThreadRow | undefined;
    return row ? threadOf(row) : null;
  }

  /** Every conversation that has a thread (ids only): what the event path looks events up in. */
  conversationIds(): string[] {
    const rows = this.#sqlite.prepare('SELECT conversation_id AS id FROM slack_threads').all() as {
      id: string;
    }[];
    return rows.map((row) => row.id);
  }

  /** Threads opened since `sinceIso`, for the look after a restart. */
  threadsSince(sinceIso: string): SlackThread[] {
    const rows = this.#sqlite
      .prepare('SELECT * FROM slack_threads WHERE created_at >= ? ORDER BY created_at')
      .all(sinceIso) as ThreadRow[];
    return rows.map(threadOf);
  }

  /**
   * Claims one thing to say (`status`, `question:<id>`, `result:<runId>`, `answer:<messageId>`)
   * BEFORE it is sent. False: it was claimed before (by this process or the one before a restart)
   * and is not sent again.
   */
  claimPost(conversationId: string, key: string): boolean {
    const done = this.#sqlite
      .prepare(
        'INSERT OR IGNORE INTO slack_posts (conversation_id, key, created_at) VALUES (?, ?, ?)',
      )
      .run(conversationId, key, this.#now().toISOString());
    return done.changes > 0;
  }

  /** Slack's id of a sent message, to edit it later. */
  setPostTs(conversationId: string, key: string, messageTs: string): void {
    this.#sqlite
      .prepare('UPDATE slack_posts SET message_ts = ? WHERE conversation_id = ? AND key = ?')
      .run(messageTs, conversationId, key);
  }

  /** Undefined: never claimed. Null: claimed, Slack's id unknown (the send failed or was cut off). */
  postTs(conversationId: string, key: string): string | null | undefined {
    const row = this.#sqlite
      .prepare('SELECT message_ts AS ts FROM slack_posts WHERE conversation_id = ? AND key = ?')
      .get(conversationId, key) as { ts: string | null } | undefined;
    return row === undefined ? undefined : row.ts;
  }

  /** A claim whose send Slack refused outright (nothing was posted): it may be tried again. */
  releasePost(conversationId: string, key: string): void {
    this.#sqlite
      .prepare(
        'DELETE FROM slack_posts WHERE conversation_id = ? AND key = ? AND message_ts IS NULL',
      )
      .run(conversationId, key);
  }

  /** True the first time an event (or an interaction) is seen; Slack delivers some twice. */
  takeEvent(eventId: string): boolean {
    const now = this.#now();
    const done = this.#sqlite
      .prepare('INSERT OR IGNORE INTO slack_events (event_id, received_at) VALUES (?, ?)')
      .run(eventId.slice(0, 200), now.toISOString());
    return done.changes > 0;
  }

  /** Forgets events older than a day. */
  pruneEvents(): number {
    const before = new Date(this.#now().getTime() - EVENT_KEEP_MS).toISOString();
    return this.#sqlite.prepare('DELETE FROM slack_events WHERE received_at < ?').run(before)
      .changes;
  }
}
