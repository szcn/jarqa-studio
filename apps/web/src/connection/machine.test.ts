import { describe, expect, it } from 'vitest';
import {
  backoffDelay,
  bootChanged,
  classifySequence,
  connectionReducer,
  deriveStatus,
  HEALTHY_POLL_MS,
  initialConnectionState,
  isOnline,
  nextHealthDelay,
  socketPath,
  type ConnectionEvent,
  type ConnectionState,
} from './machine';

const run = (events: ConnectionEvent[], from: ConnectionState = initialConnectionState) =>
  events.reduce(connectionReducer, from);

const ok = (at = 1000, bootId = 'boot-1'): ConnectionEvent => ({
  type: 'health.ok',
  at,
  bootId,
  version: '0.1.0',
});
const hello = (lastSequence = 0, bootId = 'boot-1', resyncRequired = false): ConnectionEvent => ({
  type: 'socket.hello',
  bootId,
  lastSequence,
  resyncRequired,
});

describe('connection state machine', () => {
  it('starts as connecting, never as connected', () => {
    expect(deriveStatus(initialConnectionState)).toBe('connecting');
    expect(isOnline(initialConnectionState)).toBe(false);
  });

  it('needs both a healthy poll and an open event channel to be connected', () => {
    const healthy = run([ok()]);
    expect(deriveStatus(healthy)).toBe('connecting');
    expect(isOnline(healthy)).toBe(true);

    const connected = run([{ type: 'socket.connecting' }, hello(4)], healthy);
    expect(deriveStatus(connected)).toBe('connected');
    expect(connected.lastSequence).toBe(4);
  });

  it('becomes unreachable on a failed health check and records when it was checked', () => {
    const state = run([{ type: 'health.failed', at: 5000 }]);
    expect(deriveStatus(state)).toBe('unreachable');
    expect(state.lastCheckedAt).toBe(5000);
    expect(state.lastOkAt).toBeNull();
    expect(state.healthFailures).toBe(1);
  });

  it('recovers automatically: unreachable -> connecting -> connected', () => {
    const down = run([
      ok(),
      { type: 'socket.connecting' },
      hello(),
      { type: 'health.failed', at: 2000 },
      { type: 'socket.closed' },
    ]);
    expect(deriveStatus(down)).toBe('unreachable');

    const back = run([ok(3000)], down);
    expect(deriveStatus(back)).toBe('connecting');
    expect(back.healthFailures).toBe(0);
    expect(back.lastOkAt).toBe(3000);

    expect(deriveStatus(run([{ type: 'socket.connecting' }, hello()], back))).toBe('connected');
  });

  it('drops to connecting when only the event channel closes', () => {
    const state = run([ok(), { type: 'socket.connecting' }, hello(), { type: 'socket.closed' }]);
    expect(deriveStatus(state)).toBe('connecting');
    expect(state.socketFailures).toBe(1);
  });

  it('tracks the highest event sequence and resumes from it', () => {
    const state = run([
      ok(),
      hello(10),
      { type: 'socket.event', sequence: 11 },
      { type: 'socket.event', sequence: 12 },
      { type: 'socket.event', sequence: 11 },
      { type: 'socket.closed' },
    ]);
    expect(state.lastSequence).toBe(12);
    expect(socketPath(state, '/api/events')).toBe('/api/events?resumeFrom=12');
    // The hello after a resume must not move the cursor back to the server's latest sequence.
    expect(run([hello(20)], state).lastSequence).toBe(12);
  });

  it('classifies sequences and treats a hole as a resync', () => {
    const state = run([ok(), hello(10), { type: 'socket.event', sequence: 11 }]);
    expect(classifySequence(state, 11)).toBe('duplicate');
    expect(classifySequence(state, 4)).toBe('duplicate');
    expect(classifySequence(state, 12)).toBe('next');
    expect(classifySequence(state, 15)).toBe('gap');
    expect(classifySequence(run([ok()]), 99)).toBe('next');

    const afterGap = run([{ type: 'socket.event', sequence: 15 }], state);
    expect(afterGap.lastSequence).toBe(15);
    expect(afterGap.resyncToken).toBe(state.resyncToken + 1);
    // In-order and duplicate events never ask for a resync.
    expect(run([{ type: 'socket.event', sequence: 12 }], state).resyncToken).toBe(
      state.resyncToken,
    );
    expect(run([{ type: 'socket.event', sequence: 11 }], state)).toBe(state);
  });

  it('keeps the uptime reported by the latest health check', () => {
    expect(run([{ ...ok(), uptimeMs: 4200 } as ConnectionEvent]).serverUptimeMs).toBe(4200);
  });

  it('opens the first socket without resumeFrom', () => {
    expect(socketPath(run([ok()]), '/api/events')).toBe('/api/events');
  });

  it('keeps the durable sequence across a server restart and asks for no resync', () => {
    const before = run([ok(), hello(40), { type: 'socket.event', sequence: 41 }]);
    const afterHealth = run([ok(9000, 'boot-2')], before);
    expect(afterHealth.bootId).toBe('boot-2');
    expect(afterHealth.lastSequence).toBe(41);
    expect(afterHealth.resyncToken).toBe(before.resyncToken);
    expect(socketPath(afterHealth, '/api/events')).toBe('/api/events?resumeFrom=41');
    expect(bootChanged(before, afterHealth)).toBe(true);

    // The new process replays from our cursor: its hello does not move it or force a resync.
    const afterHello = run([{ type: 'socket.closed' }, hello(43, 'boot-2')], afterHealth);
    expect(afterHello.lastSequence).toBe(41);
    expect(afterHello.resyncToken).toBe(before.resyncToken);
    expect(classifySequence(afterHello, 42)).toBe('next');
    expect(bootChanged(afterHealth, afterHello)).toBe(false);
  });

  it('sees a boot change in hello too, and none on first contact', () => {
    const before = run([ok(), hello(40)]);
    const after = run([{ type: 'socket.closed' }, hello(40, 'boot-2')], before);
    expect(bootChanged(before, after)).toBe(true);
    expect(after.resyncToken).toBe(before.resyncToken);
    expect(bootChanged(initialConnectionState, run([ok()]))).toBe(false);
  });

  it('requests a resync when the server could not replay the gap', () => {
    const before = run([
      ok(),
      hello(5),
      { type: 'socket.event', sequence: 6 },
      { type: 'socket.closed' },
    ]);
    const after = run([hello(900, 'boot-1', true)], before);
    expect(after.resyncToken).toBe(before.resyncToken + 1);
    expect(after.lastSequence).toBe(900);
  });

  it('backs off 2s -> 4s -> 8s -> 10s and polls every 5s while healthy', () => {
    expect([1, 2, 3, 4, 5, 50].map(backoffDelay)).toEqual([
      2000, 4000, 8000, 10_000, 10_000, 10_000,
    ]);
    expect(backoffDelay(0)).toBe(2000);

    let state = initialConnectionState;
    const delays: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      state = connectionReducer(state, { type: 'health.failed', at: i });
      delays.push(nextHealthDelay(state));
    }
    expect(delays).toEqual([2000, 4000, 8000, 10_000]);
    expect(nextHealthDelay(run([ok()], state))).toBe(HEALTHY_POLL_MS);
  });
});
