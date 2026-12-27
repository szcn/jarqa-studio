import {
  EventEnvelope,
  EVENTS_WS_PATH,
  HEARTBEAT_INTERVAL_MS,
  ServerMessage,
  type ExecutionEvent,
  type ExecutionEventOf,
} from '@studio/contracts';
import { z } from 'zod';
import { create } from 'zustand';
import { api as defaultApi, type ApiClient } from '../api/client';
import {
  bootChanged as bootChangedBetween,
  canResume,
  classifySequence,
  connectionReducer,
  initialConnectionState,
  isOnline,
  nextHealthDelay,
  nextSocketDelay,
  socketPath,
  type ConnectionEvent,
  type ConnectionState,
} from './machine';

/**
 * An event frame whose envelope this client understands but whose type (or payload) it does not:
 * a newer server added it. Only the sequence is read, so the cursor still advances and the next
 * known event is not mistaken for a gap (which would force a full resync on every such event).
 */
const UnknownEventFrame = z.object({ kind: z.literal('event'), event: EventEnvelope });

/**
 * A piece of a streaming reply. Not an event: it has no sequence number, is never replayed, and
 * is placed by its `offset` (see `transport.ts`).
 */
export type DeltaFrame = Extract<ServerMessage, { kind: 'delta' }>;

/**
 * "A new live browser frame is ready" (`run.frame`). It arrives in an event envelope but is not
 * part of the durable stream: it is never logged or replayed and takes no sequence number of
 * its own (the envelope repeats the last one given). The image is read from
 * `GET /api/test-runs/:id/frame`.
 */
export type RunFrame = ExecutionEventOf<'run.frame'>['payload'];
const RUN_FRAME_TYPE = 'run.frame';

/**
 * FAZ 8 §10: "the Workspace Agent suggests a view" (`workspace.view.suggested`). Not durable
 * either (`docs/EVENTS.md`: never logged or replayed): its envelope repeats the last sequence
 * given, so it would be dropped as a duplicate. Heard apart, like a frame; the suggestion itself
 * is read from `GET /api/conversations/:id/workspace-view` (`workspace/viewSuggestion.ts`).
 */
export type ViewSuggestionNotice = ExecutionEventOf<'workspace.view.suggested'>;
const VIEW_SUGGESTED_TYPE = 'workspace.view.suggested';

export interface BootChange {
  previous: string;
  current: string;
}

/** Reactive view of the machine. Components read it; only the monitor dispatches. */
export const useConnection = create<ConnectionState>(() => initialConnectionState);

type Listener<T> = (value: T) => void;

function emitter<T>() {
  const listeners = new Set<Listener<T>>();
  return {
    emit(value: T) {
      for (const listener of [...listeners]) {
        try {
          listener(value);
        } catch (error) {
          console.error('[connection] listener failed', error);
        }
      }
    },
    subscribe(listener: Listener<T>) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export interface MonitorOptions {
  api?: Pick<ApiClient, 'health'>;
  createSocket?: (url: string) => WebSocket;
  now?: () => number;
}

/** Silence longer than this (no event, no heartbeat) means the socket is dead: reconnect. */
export const WATCHDOG_MS = 3 * HEARTBEAT_INTERVAL_MS;
/**
 * A sync is held back until the event stream says hello, so nothing can change between the
 * REST snapshot and the start of the stream. If the stream does not open within this window
 * the sync runs anyway (REST alone still works) and runs again once the stream is up.
 */
export const HELLO_GRACE_MS = 1500;

/**
 * Owns the health poll loop and the event WebSocket. Runs for the lifetime of the page. It is
 * the only place that polls `/api/health`; pages read the result from `useConnection`.
 *
 * `onSyncNeeded` is the cue for local-first stores to reconcile with the server. It fires
 * after the event stream is established (see HELLO_GRACE_MS) whenever REST state may be stale:
 * first contact, recovery from an outage, a refused resume, a sequence gap.
 *
 * `onBootChanged` fires when a different server process answers. The event sequence is durable,
 * so this is not a reset and does not by itself cause a sync; but replies that were streaming
 * were cut off, and whoever shows one must read it again from REST.
 */
export function createConnectionMonitor(options: MonitorOptions = {}) {
  const api = options.api ?? defaultApi;
  const now = options.now ?? Date.now;
  const createSocket =
    options.createSocket ??
    ((path: string) => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return new WebSocket(`${protocol}//${window.location.host}${path}`);
    });

  const syncNeeded = emitter<void>();
  const events = emitter<ExecutionEvent>();
  const unknownEvents = emitter<EventEnvelope>();
  const deltas = emitter<DeltaFrame>();
  const frames = emitter<RunFrame>();
  const viewSuggestions = emitter<ViewSuggestionNotice>();
  const bootChanges = emitter<BootChange>();
  const hellos = emitter<{ lastSequence: number; resyncRequired: boolean }>();

  let running = false;
  let healthTimer: ReturnType<typeof setTimeout> | undefined;
  let socketTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let socket: WebSocket | undefined;
  let checking: Promise<void> | undefined;
  let syncWanted = false;
  let syncCount = 0;

  function fireSync() {
    syncCount += 1;
    clearTimeout(graceTimer);
    graceTimer = undefined;
    syncWanted = false;
    syncNeeded.emit();
  }

  function requestSync() {
    syncWanted = true;
    if (useConnection.getState().socket === 'open') {
      fireSync();
      return;
    }
    graceTimer ??= setTimeout(() => {
      graceTimer = undefined;
      // Still no stream: sync from REST now, and again when the stream says hello.
      if (running && syncWanted && isOnline(useConnection.getState())) syncNeeded.emit();
    }, HELLO_GRACE_MS);
  }

  function dispatch(event: ConnectionEvent) {
    const before = useConnection.getState();
    const after = connectionReducer(before, event);
    if (after === before) return;
    useConnection.setState(after, true);
    const cameOnline = !isOnline(before) && isOnline(after);
    if (cameOnline || after.resyncToken !== before.resyncToken) requestSync();
    if (bootChangedBetween(before, after)) {
      bootChanges.emit({ previous: before.bootId ?? '', current: after.bootId ?? '' });
    }
  }

  function scheduleHealth() {
    clearTimeout(healthTimer);
    if (!running) return;
    healthTimer = setTimeout(() => void checkNow(), nextHealthDelay(useConnection.getState()));
  }

  function checkNow(): Promise<void> {
    checking ??= (async () => {
      try {
        const health = await api.health();
        dispatch({
          type: 'health.ok',
          at: now(),
          bootId: health.bootId,
          version: health.version,
          uptimeMs: health.uptimeMs,
          guards: health.policy?.guards ?? null,
        });
        ensureSocket();
      } catch {
        dispatch({ type: 'health.failed', at: now() });
        closeSocket();
      } finally {
        checking = undefined;
        scheduleHealth();
      }
    })();
    return checking;
  }

  function ensureSocket() {
    if (!running || socket || socketTimer !== undefined) return;
    openSocket();
  }

  function armWatchdog() {
    clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      // No frame for three heartbeat intervals: the connection is half-open. Start over.
      closeSocket();
      scheduleSocket();
    }, WATCHDOG_MS);
  }

  function openSocket() {
    socketTimer = undefined;
    if (!running || !isOnline(useConnection.getState())) return;
    dispatch({ type: 'socket.connecting' });
    const resuming = canResume(useConnection.getState());
    let current: WebSocket;
    try {
      current = createSocket(socketPath(useConnection.getState(), EVENTS_WS_PATH));
    } catch {
      dispatch({ type: 'socket.closed' });
      scheduleSocket();
      return;
    }
    socket = current;
    armWatchdog();
    current.onmessage = (message) => {
      if (socket !== current) return;
      // Any frame proves the connection is alive, even one this client cannot read.
      armWatchdog();
      let raw: unknown;
      try {
        raw = JSON.parse(String(message.data));
      } catch {
        return;
      }
      const parsed = ServerMessage.safeParse(raw);
      // Unknown or malformed messages are ignored: a newer server must not break this client.
      if (!parsed.success) {
        // An event of a type this client does not know still consumes its sequence number.
        const unknown = UnknownEventFrame.safeParse(raw);
        if (!unknown.success) return;
        // A live frame this client cannot read is dropped; its sequence is not its own.
        if (unknown.data.event.type === RUN_FRAME_TYPE) return;
        if (unknown.data.event.type === VIEW_SUGGESTED_TYPE) return;
        const { sequence } = unknown.data.event;
        if (classifySequence(useConnection.getState(), sequence) === 'duplicate') return;
        unknownEvents.emit(unknown.data.event);
        dispatch({ type: 'socket.event', sequence });
        return;
      }
      const frame = parsed.data;
      if (frame.kind === 'heartbeat') return;
      if (frame.kind === 'delta') {
        // Consumes no sequence number and never touches the cursor.
        deltas.emit(frame);
        return;
      }
      if (frame.kind === 'hello') {
        // The sequence is durable: only the server can refuse a resume, whichever process it is.
        const resumed = resuming && !frame.resyncRequired;
        const firedBefore = syncCount;
        dispatch({
          type: 'socket.hello',
          bootId: frame.bootId,
          lastSequence: frame.lastSequence,
          resyncRequired: frame.resyncRequired,
        });
        hellos.emit({ lastSequence: frame.lastSequence, resyncRequired: frame.resyncRequired });
        // Without a replay, anything that changed before this hello was not streamed to us.
        if ((!resumed || syncWanted) && syncCount === firedBefore) fireSync();
        return;
      }
      if (frame.event.type === RUN_FRAME_TYPE) {
        // Before the sequence check on purpose: a live frame carries the last sequence already
        // given, so it would be dropped as a duplicate. It never moves the cursor, never counts
        // as a gap, and `onEvent` listeners do not hear it.
        frames.emit(frame.event.payload);
        return;
      }
      if (frame.event.type === VIEW_SUGGESTED_TYPE) {
        // Same as a frame: not durable, its sequence is not its own.
        viewSuggestions.emit(frame.event);
        return;
      }
      // Replayed or duplicated events are dropped before any listener hears about them.
      if (classifySequence(useConnection.getState(), frame.event.sequence) === 'duplicate') return;
      events.emit(frame.event);
      // After the listeners: a gap bumps the resync token, which re-pulls everything anyway.
      dispatch({ type: 'socket.event', sequence: frame.event.sequence });
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = undefined;
      clearTimeout(watchdogTimer);
      dispatch({ type: 'socket.closed' });
      scheduleSocket();
    };
    current.onerror = () => {
      // `close` always follows; nothing to do here except keep the error from being unhandled.
    };
  }

  function scheduleSocket() {
    clearTimeout(socketTimer);
    socketTimer = undefined;
    if (!running || !isOnline(useConnection.getState())) return;
    socketTimer = setTimeout(openSocket, nextSocketDelay(useConnection.getState()));
  }

  function closeSocket() {
    clearTimeout(socketTimer);
    socketTimer = undefined;
    clearTimeout(watchdogTimer);
    const current = socket;
    socket = undefined;
    if (current) {
      current.onclose = null;
      current.onmessage = null;
      try {
        current.close();
      } catch {
        /* already closed */
      }
      dispatch({ type: 'socket.closed' });
    }
  }

  function onVisible() {
    if (document.visibilityState === 'visible') void checkNow();
  }

  return {
    start() {
      if (running) return;
      running = true;
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('online', onVisible);
      void checkNow();
    },
    stop() {
      running = false;
      clearTimeout(healthTimer);
      clearTimeout(graceTimer);
      graceTimer = undefined;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
      closeSocket();
    },
    /** Runs a health check immediately (used by "Yeniden kontrol et"). */
    checkNow,
    onSyncNeeded: syncNeeded.subscribe,
    onEvent: events.subscribe,
    /**
     * Envelopes of events this client cannot read (a newer server's type or payload). They
     * took a sequence number: whoever counts sequences itself must count these too.
     */
    onUnknownEvent: unknownEvents.subscribe,
    /** Pieces of streaming replies, in arrival order. */
    onDelta: deltas.subscribe,
    /** Live browser frames (`run.frame`), newest last. Not events: see `RunFrame`. */
    onFrame: frames.subscribe,
    /** Workspace view suggestions (`workspace.view.suggested`). Not events: see the type. */
    onViewSuggestion: viewSuggestions.subscribe,
    onBootChanged: bootChanges.subscribe,
    /**
     * Every `hello`: the server's last sequence. Lower than what was already seen means the
     * server's event log is not the one this page followed (restored or wiped data).
     */
    onHello: hellos.subscribe,
  };
}

export type ConnectionMonitor = ReturnType<typeof createConnectionMonitor>;

export const connectionMonitor = createConnectionMonitor();
