import type BetterSqlite3 from 'better-sqlite3';
import { ExecutionEvent } from '@studio/contracts';
import type { EventScope } from '@studio/contracts';

/** How many events the log keeps; older ones are pruned at startup. */
export const EVENT_LOG_RETENTION = 50_000;

/**
 * Persistent, append-only event log. Synchronous on purpose: the bus assigns the sequence and
 * stores the event in the same step, so a published event is never lost to a crash and a
 * sequence number is never handed out twice.
 */
/** The indexed column each scope is paged by (`migrations/0006_event_scopes.sql`). */
const SCOPE_COLUMN: Record<EventScope, string> = {
  conversation: 'session_id',
  run: 'test_run_id',
  agentRun: 'agent_run_id',
};

export interface EventPage {
  items: ExecutionEvent[];
  /** The next `after`: the page's last sequence while there is more, else the log's last. */
  lastSequence: number;
  hasMore: boolean;
  /** `after` cannot be served faithfully from the log; the reader resyncs over REST. */
  resyncRequired: boolean;
}

export class EventStore {
  readonly #insert: BetterSqlite3.Statement;
  readonly #after: BetterSqlite3.Statement;
  readonly #countAfter: BetterSqlite3.Statement;
  readonly #last: BetterSqlite3.Statement;
  readonly #prune: BetterSqlite3.Statement;
  readonly #oldest: BetterSqlite3.Statement;
  readonly #scoped: Record<EventScope, BetterSqlite3.Statement>;
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
    this.#insert = sqlite.prepare(
      `INSERT INTO events (sequence, id, type, session_id, timestamp, event_json, test_run_id, agent_run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#oldest = sqlite.prepare('SELECT min(sequence) AS s FROM events');
    const scoped = (scope: EventScope): BetterSqlite3.Statement =>
      sqlite.prepare(
        `SELECT sequence, event_json FROM events WHERE ${SCOPE_COLUMN[scope]} = ? AND sequence > ?
         ORDER BY sequence LIMIT ?`,
      );
    this.#scoped = {
      conversation: scoped('conversation'),
      run: scoped('run'),
      agentRun: scoped('agentRun'),
    };
    this.#after = sqlite.prepare(
      'SELECT event_json FROM events WHERE sequence > ? ORDER BY sequence LIMIT ?',
    );
    this.#countAfter = sqlite.prepare('SELECT count(*) AS n FROM events WHERE sequence > ?');
    this.#last = sqlite.prepare('SELECT max(sequence) AS s FROM events');
    this.#prune = sqlite.prepare('DELETE FROM events WHERE sequence <= ?');
  }

  lastSequence(): number {
    return (this.#last.get() as { s: number | null }).s ?? 0;
  }

  append(event: ExecutionEvent): void {
    this.#insert.run(
      event.sequence,
      event.id,
      event.type,
      event.sessionId,
      event.timestamp,
      JSON.stringify(event),
      event.testRunId,
      event.agentRunId,
    );
  }

  /**
   * One page of a scope's events after `after`, in sequence order. Reads only.
   *
   * `resyncRequired` mirrors the stream's `resumeFrom`: true when `after` is ahead of the log
   * (another data directory; nothing is returned) or older than what the log still holds
   * (pruned; what is left is returned, but events in between are gone), and when a stored event
   * no longer matches the contract (it is left out). `after = 0` is "no cursor": the reader
   * holds no state that could be stale, so it gets the retained history without that flag.
   */
  page(scope: EventScope, id: string, after: number, limit: number): EventPage {
    const last = this.lastSequence();
    if (after > last)
      return { items: [], lastSequence: last, hasMore: false, resyncRequired: true };
    const oldest = (this.#oldest.get() as { s: number | null }).s;
    let resyncRequired = after > 0 && oldest !== null && after < oldest - 1;

    const rows = this.#scoped[scope].all(id, after, limit + 1) as Array<{
      sequence: number;
      event_json: string;
    }>;
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const items: ExecutionEvent[] = [];
    for (const row of rows) {
      const parsed = ExecutionEvent.safeParse(JSON.parse(row.event_json));
      if (parsed.success) items.push(parsed.data);
      else resyncRequired = true;
    }
    const tail = rows[rows.length - 1];
    return {
      items,
      lastSequence: hasMore && tail ? tail.sequence : last,
      hasMore,
      resyncRequired,
    };
  }

  /**
   * Events after `sequence`, or `null` when there are more than `limit` of them or one of
   * them no longer matches the current contract (the caller then asks the client to resync).
   */
  readAfter(sequence: number, limit: number): ExecutionEvent[] | null {
    if ((this.#countAfter.get(sequence) as { n: number }).n > limit) return null;
    const rows = this.#after.all(sequence, limit) as Array<{ event_json: string }>;
    const events: ExecutionEvent[] = [];
    let expected = sequence + 1;
    for (const row of rows) {
      const parsed = ExecutionEvent.safeParse(JSON.parse(row.event_json));
      // A pruned (missing) or outdated event cannot be replayed faithfully.
      if (!parsed.success || parsed.data.sequence !== expected) return null;
      events.push(parsed.data);
      expected += 1;
    }
    return events;
  }

  /**
   * FAZ 8 E (K-256): a conversation's newest events of the given types, oldest first (at most
   * `limit`). Events that no longer match the contract are left out. Reads only.
   */
  latestOfTypes(conversationId: string, types: readonly string[], limit: number): ExecutionEvent[] {
    if (types.length === 0 || limit <= 0) return [];
    const rows = this.#sqlite
      .prepare(
        `SELECT event_json FROM events WHERE session_id = ? AND type IN (${types.map(() => '?').join(', ')})
         ORDER BY sequence DESC LIMIT ?`,
      )
      .all(conversationId, ...types, limit) as Array<{ event_json: string }>;
    const events: ExecutionEvent[] = [];
    for (const row of rows.reverse()) {
      const parsed = ExecutionEvent.safeParse(JSON.parse(row.event_json));
      if (parsed.success) events.push(parsed.data);
    }
    return events;
  }

  /** Keeps the newest `retain` events. The highest sequence is never removed. */
  prune(retain: number = EVENT_LOG_RETENTION): number {
    return this.#prune.run(this.lastSequence() - Math.max(1, retain)).changes;
  }
}
