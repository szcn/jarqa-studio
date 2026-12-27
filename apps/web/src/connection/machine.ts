/**
 * Connection state machine (pure). Inputs are facts observed by the monitor: health poll
 * results and WebSocket lifecycle. The UI status is derived, never set directly:
 *
 *   connected    health ok AND event channel open
 *   connecting   nothing known yet, or health ok while the event channel is (re)opening
 *   unreachable  the latest health check failed
 */
export type ConnectionStatus = 'connected' | 'connecting' | 'unreachable';
export type HealthState = 'unknown' | 'ok' | 'failed';
export type SocketState = 'idle' | 'connecting' | 'open' | 'closed';

export interface ConnectionState {
  health: HealthState;
  socket: SocketState;
  /** Consecutive failed health checks. */
  healthFailures: number;
  /** Consecutive failed socket attempts since the last successful hello. */
  socketFailures: number;
  lastCheckedAt: number | null;
  lastOkAt: number | null;
  serverVersion: string | null;
  /** Server uptime as reported by the latest successful health check (at `lastOkAt`). */
  serverUptimeMs: number | null;
  /**
   * K-330: the server's `STUDIO_GUARDS` as the latest successful health check reported it
   * (`policy.guards`); null while unknown or when the server does not say (an older server).
   */
  serverGuards: 'off' | 'on' | null;
  /**
   * The server process last heard from. Informational: the event sequence is durable and keeps
   * counting across restarts, so a new id resets nothing. It does mean replies that were
   * streaming were cut off; the monitor announces the change through `onBootChanged`.
   */
  bootId: string | null;
  /** Highest event sequence seen; sent as `resumeFrom` on reconnect. */
  lastSequence: number | null;
  /** Bumped whenever REST state must be re-read (resume refused, sequence gap). */
  resyncToken: number;
}

export type ConnectionEvent =
  | {
      type: 'health.ok';
      at: number;
      bootId: string;
      version: string;
      uptimeMs?: number;
      guards?: 'off' | 'on' | null;
    }
  | { type: 'health.failed'; at: number }
  | { type: 'socket.connecting' }
  | { type: 'socket.hello'; bootId: string; lastSequence: number; resyncRequired: boolean }
  | { type: 'socket.event'; sequence: number }
  | { type: 'socket.closed' };

export const initialConnectionState: ConnectionState = {
  health: 'unknown',
  socket: 'idle',
  healthFailures: 0,
  socketFailures: 0,
  lastCheckedAt: null,
  lastOkAt: null,
  serverVersion: null,
  serverUptimeMs: null,
  serverGuards: null,
  bootId: null,
  lastSequence: null,
  resyncToken: 0,
};

export function connectionReducer(state: ConnectionState, event: ConnectionEvent): ConnectionState {
  switch (event.type) {
    case 'health.ok':
      return {
        ...state,
        health: 'ok',
        healthFailures: 0,
        lastCheckedAt: event.at,
        lastOkAt: event.at,
        serverVersion: event.version,
        serverUptimeMs: event.uptimeMs ?? null,
        serverGuards: event.guards ?? null,
        bootId: event.bootId,
      };
    case 'health.failed':
      return {
        ...state,
        health: 'failed',
        healthFailures: state.healthFailures + 1,
        lastCheckedAt: event.at,
      };
    case 'socket.connecting':
      return { ...state, socket: 'connecting' };
    case 'socket.hello':
      return {
        ...state,
        socket: 'open',
        socketFailures: 0,
        bootId: event.bootId,
        lastSequence:
          event.resyncRequired || state.lastSequence === null
            ? event.lastSequence
            : state.lastSequence, // the server replays what we missed after `resumeFrom`
        resyncToken: event.resyncRequired ? state.resyncToken + 1 : state.resyncToken,
      };
    case 'socket.event': {
      // Duplicate or replayed event: already processed (see `classifySequence`).
      if (state.lastSequence !== null && event.sequence <= state.lastSequence) return state;
      // A hole in the sequence means events were lost: track from here and re-read REST state.
      const gap = state.lastSequence !== null && event.sequence > state.lastSequence + 1;
      return {
        ...state,
        lastSequence: event.sequence,
        resyncToken: gap ? state.resyncToken + 1 : state.resyncToken,
      };
    }
    case 'socket.closed':
      if (state.socket === 'idle') return state;
      return {
        ...state,
        socket: 'closed',
        socketFailures: state.socket === 'open' ? 1 : state.socketFailures + 1,
      };
  }
}

export function deriveStatus(state: ConnectionState): ConnectionStatus {
  if (state.health === 'failed') return 'unreachable';
  if (state.health === 'ok' && state.socket === 'open') return 'connected';
  return 'connecting';
}

/** REST is usable as soon as health answers, even while the event channel is still opening. */
export function isOnline(state: ConnectionState): boolean {
  return state.health === 'ok';
}

export const HEALTHY_POLL_MS = 5000;
export const BACKOFF_MIN_MS = 2000;
export const BACKOFF_MAX_MS = 10_000;

/** 2s, 4s, 8s, then capped at 10s. */
export function backoffDelay(failures: number): number {
  const exponent = Math.max(0, failures - 1);
  return Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(exponent, 10));
}

export function nextHealthDelay(state: ConnectionState): number {
  return state.health === 'ok' ? HEALTHY_POLL_MS : backoffDelay(state.healthFailures);
}

export function nextSocketDelay(state: ConnectionState): number {
  return backoffDelay(state.socketFailures);
}

/** How an incoming event sequence relates to what was already processed. */
export type SequenceClass = 'next' | 'duplicate' | 'gap';

export function classifySequence(state: ConnectionState, sequence: number): SequenceClass {
  if (state.lastSequence === null) return 'next';
  if (sequence <= state.lastSequence) return 'duplicate';
  return sequence === state.lastSequence + 1 ? 'next' : 'gap';
}

/** True when the next socket attempt asks the server to replay what was missed. */
export function canResume(state: ConnectionState): boolean {
  return state.lastSequence !== null;
}

/**
 * Path for the next socket attempt: resumes after the last sequence we processed. The sequence
 * is durable, so the resume is valid whichever server process answers; only the server decides
 * (through `resyncRequired`) that it cannot replay from there.
 */
export function socketPath(state: ConnectionState, basePath: string): string {
  if (!canResume(state)) return basePath;
  return `${basePath}?resumeFrom=${state.lastSequence}`;
}

/** True when `after` names a different server process than the one `before` knew. */
export function bootChanged(before: ConnectionState, after: ConnectionState): boolean {
  return before.bootId !== null && after.bootId !== null && before.bootId !== after.bootId;
}
