import { randomUUID } from 'node:crypto';
import { EVENT_SCHEMA_VERSION, ExecutionEvent } from '@studio/contracts';
import type { ExecutionEventInput } from '@studio/contracts';
import { deriveEventIds } from './scope.ts';

export interface EventDelivery {
  /**
   * Published with `publishEphemeral`: not in the log, no sequence number of its own, never
   * replayed. A subscriber may drop or coalesce it (the stream does, see `events/channel.ts`).
   */
  ephemeral: boolean;
}

export type EventListener = (event: ExecutionEvent, delivery: EventDelivery) => void;

export interface ReplayResult {
  /** Buffered events with sequence > the requested one, in order. Empty when `gap`. */
  events: ExecutionEvent[];
  /** True when the request cannot be served from the buffer; the client must resync over REST. */
  gap: boolean;
}

export interface EventBusOptions {
  /** Ring buffer capacity (events kept for replay). */
  bufferSize?: number;
  /**
   * Persistent log. With it the sequence continues across restarts and replay falls back to
   * the log when the in-memory buffer no longer covers the request.
   */
  store?: EventLog;
  /** Most events served from the log for one replay; beyond that the client resyncs. */
  maxLogReplay?: number;
  /** Called when a subscriber throws; a faulty subscriber never breaks publishing. */
  onListenerError?: (err: unknown) => void;
  /**
   * A-01: with this handler a failed append (after the one resync of a sequence conflict) is
   * reported here instead of thrown. Callers publish AFTER their change was committed, so a
   * log failure must not turn a done change into an error. The event is neither delivered nor
   * buffered; replay from before it answers `gap` and `onLoss` listeners are told (the event
   * stream drops its clients, which resync over REST). Without the handler the error is thrown.
   */
  onAppendError?: (err: unknown, event: ExecutionEvent) => void;
  /** The log already held the next sequence number; the counter was moved from `had` to `found`. */
  onSequenceConflict?: (had: number, found: number) => void;
}

/** SQLite's answer to a second row with the same `events.sequence` (the primary key). */
function isSequenceConflict(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  return code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'SQLITE_CONSTRAINT_UNIQUE';
}

export interface EventLog {
  lastSequence(): number;
  append(event: ExecutionEvent): void;
  readAfter(sequence: number, limit: number): ExecutionEvent[] | null;
}

export const DEFAULT_EVENT_BUFFER_SIZE = 1000;
export const DEFAULT_MAX_LOG_REPLAY = 2000;

/**
 * In-process event path. Stamps the envelope version, assigns id, timestamp and a strictly increasing, gapless
 * `sequence`, fills the envelope ids from the payload (`scope.ts`), validates against the contract, appends to the persistent log (when given; the
 * sequence then continues across restarts, otherwise it starts at 1), keeps the most recent
 * events in memory for replay and fans out synchronously to subscribers.
 */
export class EventBus {
  readonly #capacity: number;
  readonly #buffer: ExecutionEvent[] = [];
  readonly #listeners = new Set<EventListener>();
  readonly #onListenerError: (err: unknown) => void;
  readonly #onSequenceConflict: (had: number, found: number) => void;
  readonly #onAppendError: ((err: unknown, event: ExecutionEvent) => void) | undefined;
  readonly #lossListeners = new Set<() => void>();
  /** The last sequence before an event was lost; a replay from there or earlier is a gap. */
  #lostAt: number | null = null;
  readonly #store: EventLog | undefined;
  readonly #maxLogReplay: number;
  #sequence = 0;

  constructor(options: EventBusOptions = {}) {
    this.#store = options.store;
    this.#maxLogReplay = options.maxLogReplay ?? DEFAULT_MAX_LOG_REPLAY;
    this.#sequence = options.store?.lastSequence() ?? 0;
    const capacity = options.bufferSize ?? DEFAULT_EVENT_BUFFER_SIZE;
    if (!Number.isInteger(capacity) || capacity < 1)
      throw new RangeError('bufferSize must be a positive integer');
    this.#capacity = capacity;
    this.#onListenerError = options.onListenerError ?? (() => {});
    this.#onSequenceConflict = options.onSequenceConflict ?? (() => {});
    this.#onAppendError = options.onAppendError;
  }

  get lastSequence(): number {
    return this.#sequence;
  }

  get bufferedCount(): number {
    return this.#buffer.length;
  }

  get subscriberCount(): number {
    return this.#listeners.size;
  }

  /** Throws (ZodError) and consumes no sequence number when the event violates the contract. */
  publish(input: ExecutionEventInput): ExecutionEvent {
    let event = ExecutionEvent.parse({
      v: EVENT_SCHEMA_VERSION,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sequence: this.#sequence + 1,
      ...deriveEventIds(input),
      type: input.type,
      payload: input.payload,
    });
    // A failed append stops here, before the sequence advances: nothing is published unrecorded.
    try {
      event = this.#append(event);
    } catch (err) {
      if (!this.#onAppendError) throw err;
      this.#lostAt = this.#sequence;
      this.#onAppendError(err, event);
      for (const listener of [...this.#lossListeners])
        try {
          listener();
        } catch (failure) {
          this.#onListenerError(failure);
        }
      return event;
    }
    this.#sequence = event.sequence;
    this.#buffer.push(event);
    if (this.#buffer.length > this.#capacity) this.#buffer.shift();

    this.#deliver(event, { ephemeral: false });
    return event;
  }

  #append(event: ExecutionEvent): ExecutionEvent {
    if (!this.#store) return event;
    try {
      this.#store.append(event);
      return event;
    } catch (err) {
      if (!isSequenceConflict(err)) throw err;
    }
    // K-129: someone else wrote to the log (it should never happen with the data directory
    // lock). The counter follows the log once, and what this bus buffered no longer covers the
    // sequence: replay goes to the log from now on.
    const last = this.#store.lastSequence();
    this.#onSequenceConflict(this.#sequence, last);
    this.#sequence = last;
    this.#buffer.length = 0;
    const moved = { ...event, sequence: last + 1 };
    this.#store.append(moved);
    return moved;
  }

  /** Called when an event could not be recorded (see `onAppendError`). */
  onLoss(listener: () => void): () => void {
    this.#lossListeners.add(listener);
    return () => {
      this.#lossListeners.delete(listener);
    };
  }

  /**
   * Fans an event out WITHOUT recording it: no new sequence number (it carries the last one
   * assigned), no log entry, no replay. For high-frequency signals whose content is read over
   * REST anyway (`run.frame`). A client must not treat it as part of the ordered stream.
   */
  publishEphemeral(input: ExecutionEventInput): ExecutionEvent {
    const event = ExecutionEvent.parse({
      v: EVENT_SCHEMA_VERSION,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sequence: this.#sequence,
      ...deriveEventIds(input),
      type: input.type,
      payload: input.payload,
    });
    this.#deliver(event, { ephemeral: true });
    return event;
  }

  #deliver(event: ExecutionEvent, delivery: EventDelivery): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event, delivery);
      } catch (err) {
        this.#onListenerError(err);
      }
    }
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Events after `sequence`, or `gap` when they are no longer (or were never) available. */
  replayAfter(sequence: number): ReplayResult {
    if (sequence > this.#sequence) return { events: [], gap: true }; // from another data dir
    // An event after this point was never recorded: only a REST resync covers it.
    if (this.#lostAt !== null && sequence <= this.#lostAt) return { events: [], gap: true };
    if (sequence === this.#sequence) return { events: [], gap: false };
    const oldest = this.#buffer[0]?.sequence;
    if (oldest !== undefined && oldest <= sequence + 1)
      return { events: this.#buffer.filter((e) => e.sequence > sequence), gap: false };
    const logged = this.#store?.readAfter(sequence, this.#maxLogReplay);
    return logged ? { events: logged, gap: false } : { events: [], gap: true };
  }
}
