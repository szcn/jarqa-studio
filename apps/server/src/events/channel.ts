import type { ExecutionEvent, ServerMessage } from '@studio/contracts';

/** What a channel writes to: a WebSocket in the server, a fake in tests. */
export interface ChannelSink {
  /** Bytes accepted by `send` that the peer has not taken yet. */
  bufferedAmount(): number;
  send(data: string): void;
  /** Cuts the connection at once (no close handshake: it would queue behind the backlog). */
  terminate(): void;
}

export interface ChannelOptions {
  /** Most ephemeral notifications per second, per run, that reach this subscriber. */
  framesPerSecond: number;
  /** A client this far behind is cut off; it reconnects and resumes (or resyncs). */
  maxBufferedBytes?: number;
  /** While the peer is this far behind, frame notifications are held back (newest kept). */
  frameHoldBytes?: number;
  now?: () => number;
  onSlow?: () => void;
}

export interface ChannelStats {
  /** Messages written, of every kind. */
  sent: number;
  framesSent: number;
  /** Frame notifications replaced by a newer one before they were written. */
  framesCoalesced: number;
  /** Most frame notifications ever waiting at once (at most one per run). */
  maxFramesPending: number;
  terminated: boolean;
}

export const DEFAULT_FRAME_EVENTS_PER_SECOND = 5;
export const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
export const DEFAULT_FRAME_HOLD_BYTES = 256 * 1024;
/**
 * Wire text of a message, computed once per message (I-03): every subscriber gets the same event
 * object from the bus and the same broadcast object, so 30 tabs cost one `JSON.stringify`, not
 * 30. An `event` message is keyed by its event (each channel wraps it in its own envelope).
 */
const wireText = new WeakMap<object, string>();

export function serializeMessage(message: ServerMessage): string {
  const key: object = message.kind === 'event' ? message.event : message;
  let text = wireText.get(key);
  if (text === undefined) {
    text = JSON.stringify(message);
    wireText.set(key, text);
  }
  return text;
}

/** Idle per-run slots are forgotten once there are more than this many. */
const MAX_IDLE_SLOTS = 64;

interface FrameSlot {
  lastSentAt: number;
  pending: ExecutionEvent | null;
  timer: NodeJS.Timeout | null;
}

/**
 * One subscriber's send path. Two lanes:
 *
 * - **Control** (`send`): hello, persisted events, deltas, heartbeats. Written at once, in the
 *   order given; nothing is ever queued in front of them here. A persisted event is never
 *   dropped: a peer more than `maxBufferedBytes` behind is cut off instead, and on reconnect
 *   `resumeFrom` replays what it missed or answers `resyncRequired`.
 * - **Frames** (`offerFrame`): ephemeral notifications (`run.frame`; also
 *   `workspace.view.suggested`, one slot per conversation). At most one waits per run
 *   and the newest wins; at most `framesPerSecond` per run are written, and none while the peer
 *   is more than `frameHoldBytes` behind. A frame notification only says "a newer frame exists"
 *   (the image is read over REST), so dropping the older ones loses nothing.
 *
 * A burst of frames therefore costs a subscriber a bounded number of small messages and can
 * neither delay nor displace a state event.
 */
export class ClientChannel {
  readonly #sink: ChannelSink;
  readonly #intervalMs: number;
  readonly #maxBufferedBytes: number;
  readonly #frameHoldBytes: number;
  readonly #now: () => number;
  readonly #onSlow: () => void;
  readonly #slots = new Map<string, FrameSlot>();
  #pending = 0;
  #closed = false;
  readonly stats: ChannelStats = {
    sent: 0,
    framesSent: 0,
    framesCoalesced: 0,
    maxFramesPending: 0,
    terminated: false,
  };

  constructor(sink: ChannelSink, options: ChannelOptions) {
    if (!(options.framesPerSecond > 0)) throw new RangeError('framesPerSecond must be positive');
    this.#sink = sink;
    this.#intervalMs = 1000 / options.framesPerSecond;
    this.#maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    this.#frameHoldBytes = options.frameHoldBytes ?? DEFAULT_FRAME_HOLD_BYTES;
    this.#now = options.now ?? Date.now;
    this.#onSlow = options.onSlow ?? (() => {});
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Control lane: written now, or the connection is cut when the peer is hopelessly behind. */
  send(message: ServerMessage): void {
    if (this.#closed) return;
    if (this.#sink.bufferedAmount() > this.#maxBufferedBytes) {
      this.stats.terminated = true;
      this.close();
      this.#onSlow();
      this.#sink.terminate();
      return;
    }
    this.stats.sent += 1;
    this.#sink.send(serializeMessage(message));
  }

  /** Frame lane: rate-limited per run, newest wins, held back while the peer is behind. */
  offerFrame(event: ExecutionEvent): void {
    if (this.#closed) return;
    // A run's frames share a slot; a conversation's view suggestions (K-256) share another.
    const key = `${event.type}\n${event.testRunId ?? event.runId ?? event.sessionId ?? ''}`;
    let slot = this.#slots.get(key);
    if (!slot) {
      if (this.#slots.size >= MAX_IDLE_SLOTS) this.#forgetIdle();
      slot = { lastSentAt: Number.NEGATIVE_INFINITY, pending: null, timer: null };
      this.#slots.set(key, slot);
    }
    if (slot.pending) this.stats.framesCoalesced += 1;
    else this.#pending += 1;
    slot.pending = event;
    this.stats.maxFramesPending = Math.max(this.stats.maxFramesPending, this.#pending);
    this.#flush(slot);
  }

  /** Stops the timers; nothing is written after this. */
  close(): void {
    this.#closed = true;
    for (const slot of this.#slots.values()) if (slot.timer) clearTimeout(slot.timer);
    this.#slots.clear();
    this.#pending = 0;
  }

  #flush(slot: FrameSlot): void {
    if (this.#closed || !slot.pending) return;
    const wait = slot.lastSentAt + this.#intervalMs - this.#now();
    const behind = this.#sink.bufferedAmount() > this.#frameHoldBytes;
    if (wait <= 0 && !behind) {
      const event = slot.pending;
      slot.pending = null;
      this.#pending -= 1;
      slot.lastSentAt = this.#now();
      this.stats.framesSent += 1;
      this.send({ kind: 'event', event });
      return;
    }
    if (slot.timer) return;
    // Behind: look again after one interval; the slot keeps only the newest frame meanwhile.
    slot.timer = setTimeout(
      () => {
        slot.timer = null;
        this.#flush(slot);
      },
      Math.max(1, Math.ceil(behind ? Math.max(wait, this.#intervalMs) : wait)),
    );
    slot.timer.unref();
  }

  #forgetIdle(): void {
    const idleBefore = this.#now() - this.#intervalMs;
    for (const [key, slot] of this.#slots)
      if (!slot.pending && !slot.timer && slot.lastSentAt < idleBefore) this.#slots.delete(key);
  }
}
