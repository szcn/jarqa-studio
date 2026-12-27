import { describe, expect, it } from 'vitest';
import type { ExecutionEvent } from '@studio/contracts';
import { openDatabase } from '../src/db/connection.ts';
import type { DatabaseHandle } from '../src/db/connection.ts';
import { EventStore } from '../src/db/events-store.ts';
import { EventBus } from '../src/events/bus.ts';
import type { EventLog } from '../src/events/bus.ts';
import { onCleanup, startApp, tempDir } from './helpers.ts';

function open(dataDir: string = tempDir()): { db: DatabaseHandle; store: EventStore } {
  const db = openDatabase(dataDir);
  onCleanup(() => db.close());
  return { db, store: new EventStore(db.sqlite) };
}

function tick(bus: EventBus, n = 1): ExecutionEvent[] {
  const out: ExecutionEvent[] = [];
  for (let i = 0; i < n; i += 1)
    out.push(bus.publish({ type: 'draft.updated', payload: { draftId: 'tick', deleted: false } }));
  return out;
}

const sequences = (events: ExecutionEvent[] | null): number[] | null =>
  events === null ? null : events.map((e) => e.sequence);

describe('EventStore', () => {
  it('starts empty and returns appended events after a sequence, in order', () => {
    const { store } = open();
    expect(store.lastSequence()).toBe(0);
    expect(store.readAfter(0, 10)).toEqual([]);

    const bus = new EventBus({ store });
    const published = tick(bus, 5);
    expect(store.lastSequence()).toBe(5);
    expect(store.readAfter(0, 10)).toEqual(published);
    expect(sequences(store.readAfter(3, 10))).toEqual([4, 5]);
    expect(store.readAfter(5, 10)).toEqual([]);
    expect(store.readAfter(99, 10)).toEqual([]);
  });

  it('stores the envelope columns next to the JSON', () => {
    const { db, store } = open();
    const bus = new EventBus({ store });
    const event = bus.publish({
      type: 'conversation.deleted',
      sessionId: 'conv-1',
      payload: { conversationId: 'conv-1' },
    });
    const row = db.sqlite.prepare('SELECT * FROM events').get() as Record<string, unknown>;
    expect(row).toMatchObject({
      sequence: 1,
      id: event.id,
      type: 'conversation.deleted',
      session_id: 'conv-1',
      timestamp: event.timestamp,
    });
    expect(JSON.parse(row.event_json as string)).toEqual(event);
  });

  it('refuses a duplicate sequence or id', () => {
    const { store } = open();
    const [event] = tick(new EventBus({ store }));
    expect(() => store.append(event!)).toThrow();
    expect(() => store.append({ ...event!, sequence: 2 })).toThrow();
    expect(store.lastSequence()).toBe(1);
  });

  it('returns null instead of a partial answer when more than `limit` events are missing', () => {
    const { store } = open();
    tick(new EventBus({ store }), 6);
    expect(sequences(store.readAfter(0, 6))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(store.readAfter(0, 5)).toBeNull();
    expect(sequences(store.readAfter(1, 5))).toEqual([2, 3, 4, 5, 6]);
    expect(store.readAfter(3, 2)).toBeNull();
  });

  it('prunes the oldest events, keeps the newest, and reports a gap for what is gone', () => {
    const { store } = open();
    const bus = new EventBus({ store });
    tick(bus, 10);
    expect(store.prune(20)).toBe(0);
    expect(store.prune(10)).toBe(0);
    expect(store.prune(3)).toBe(7);
    expect(store.lastSequence()).toBe(10);
    expect(sequences(store.readAfter(7, 100))).toEqual([8, 9, 10]);
    // 1..7 are gone: a replay that needs any of them cannot be served.
    expect(store.readAfter(0, 100)).toBeNull();
    expect(store.readAfter(6, 100)).toBeNull();
    expect(store.prune(3)).toBe(0);

    // Publishing continues after the pruned range.
    expect(tick(bus)[0]!.sequence).toBe(11);
    expect(sequences(store.readAfter(7, 100))).toEqual([8, 9, 10, 11]);
  });

  it('never removes the highest sequence, so numbers are not handed out twice', () => {
    const dataDir = tempDir();
    const first = open(dataDir);
    tick(new EventBus({ store: first.store }), 4);
    first.store.prune(1);
    expect(first.store.lastSequence()).toBe(4);
    first.store.prune(0);
    expect(first.store.lastSequence()).toBe(4);
    expect(sequences(first.store.readAfter(3, 10))).toEqual([4]);
    expect(tick(new EventBus({ store: first.store }))[0]!.sequence).toBe(5);
  });

  it('returns null when a stored event no longer matches the contract', () => {
    const { db, store } = open();
    const bus = new EventBus({ store });
    tick(bus, 2);
    db.sqlite
      .prepare(
        'INSERT INTO events (sequence, id, type, session_id, timestamp, event_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        3,
        'legacy',
        'legacy.event',
        null,
        new Date().toISOString(),
        JSON.stringify({ type: 'legacy.event', sequence: 3 }),
      );
    expect(store.readAfter(0, 10)).toBeNull();
    expect(store.readAfter(2, 10)).toBeNull();
    expect(store.readAfter(3, 10)).toEqual([]);
  });

  it('returns null when a sequence is missing in the middle', () => {
    const { db, store } = open();
    tick(new EventBus({ store }), 5);
    db.sqlite.prepare('DELETE FROM events WHERE sequence = 3').run();
    expect(store.readAfter(0, 10)).toBeNull();
    expect(store.readAfter(2, 10)).toBeNull();
    expect(sequences(store.readAfter(3, 10))).toEqual([4, 5]);
  });
});

describe('EventBus with a persistent log', () => {
  it('continues the sequence after the database is reopened', async () => {
    const dataDir = tempDir();
    const first = open(dataDir);
    const before = tick(new EventBus({ store: first.store }), 3);
    await first.db.close();

    const second = open(dataDir);
    const bus = new EventBus({ store: second.store });
    expect(bus.lastSequence).toBe(3);
    expect(bus.bufferedCount).toBe(0);
    const [next] = tick(bus);
    expect(next!.sequence).toBe(4);
    // Events from before the restart are replayed from the log, the new one from memory.
    expect(bus.replayAfter(0)).toEqual({ events: [...before, next], gap: false });
    expect(sequences(bus.replayAfter(2).events)).toEqual([3, 4]);
    expect(bus.replayAfter(4)).toEqual({ events: [], gap: false });
    expect(bus.replayAfter(5)).toEqual({ events: [], gap: true });
  });

  it('serves a replay from the log when the memory buffer is too short, up to maxLogReplay', () => {
    const { store } = open();
    const bus = new EventBus({ store, bufferSize: 2, maxLogReplay: 5 });
    tick(bus, 8);
    expect(bus.bufferedCount).toBe(2);
    expect(sequences(bus.replayAfter(6).events)).toEqual([7, 8]);
    expect(sequences(bus.replayAfter(3).events)).toEqual([4, 5, 6, 7, 8]);
    expect(bus.replayAfter(3).gap).toBe(false);
    expect(bus.replayAfter(2)).toEqual({ events: [], gap: true });
  });

  it('does not advance the sequence, buffer or notify anyone when the append fails', () => {
    const { store } = open();
    let failing = true;
    const flaky: EventLog = {
      lastSequence: () => store.lastSequence(),
      readAfter: (sequence, limit) => store.readAfter(sequence, limit),
      append: (event) => {
        if (failing) throw new Error('disk full');
        store.append(event);
      },
    };
    const bus = new EventBus({ store: flaky });
    const heard: number[] = [];
    bus.subscribe((e) => heard.push(e.sequence));
    expect(() => tick(bus)).toThrow('disk full');
    expect(bus.lastSequence).toBe(0);
    expect(bus.bufferedCount).toBe(0);
    expect(heard).toEqual([]);
    expect(store.lastSequence()).toBe(0);

    failing = false;
    expect(tick(bus, 2).map((e) => e.sequence)).toEqual([1, 2]);
    failing = true;
    expect(() => tick(bus)).toThrow('disk full');
    expect(bus.lastSequence).toBe(2);
    expect(bus.bufferedCount).toBe(2);
    failing = false;
    // The number that failed is used by the next event: no gap in the log.
    expect(tick(bus)[0]!.sequence).toBe(3);
    expect(heard).toEqual([1, 2, 3]);
    expect(sequences(store.readAfter(0, 10))).toEqual([1, 2, 3]);
  });

  it('does not log an event that violates the contract', () => {
    const { store } = open();
    const bus = new EventBus({ store });
    expect(() =>
      bus.publish({ type: 'draft.updated', payload: { draftId: 'UPPER CASE', deleted: false } }),
    ).toThrow();
    expect(store.lastSequence()).toBe(0);
    expect(tick(bus)[0]!.sequence).toBe(1);
  });
});

describe('event log in the running app', () => {
  it('persists every published event and continues numbering across a restart', async () => {
    const dataDir = tempDir();
    const one = await startApp({ dataDir });
    await one.app.ready();
    one.app.studio.bus.publish({
      type: 'draft.updated',
      payload: { draftId: 'a', deleted: false },
    });
    const last = one.app.studio.bus.lastSequence;
    expect(last).toBe(2);
    expect(one.app.studio.stores.events.lastSequence()).toBe(2);
    await one.app.close();

    const two = await startApp({ dataDir });
    await two.app.ready();
    expect(two.app.studio.bus.lastSequence).toBe(3);
    const logged = two.app.studio.stores.events.readAfter(0, 100)!;
    expect(logged.map((e) => [e.sequence, e.type])).toEqual([
      [1, 'system.server.started'],
      [2, 'draft.updated'],
      [3, 'system.server.started'],
    ]);
    expect(two.app.studio.bootId).not.toBe(one.app.studio.bootId);
  });
});
