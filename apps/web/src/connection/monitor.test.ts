import { HEARTBEAT_INTERVAL_MS, type ExecutionEvent } from '@studio/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveStatus, initialConnectionState } from './machine';
import {
  createConnectionMonitor,
  HELLO_GRACE_MS,
  useConnection,
  WATCHDOG_MS,
  type BootChange,
  type ConnectionMonitor,
  type DeltaFrame,
  type RunFrame,
  type ViewSuggestionNotice,
} from './monitor';

/** Just enough of a WebSocket for the monitor: the test plays the server. */
class FakeSocket {
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closedByClient = false;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  close() {
    this.closedByClient = true;
  }

  /** Server -> client frame. */
  send(frame: unknown) {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }

  /** The connection drops (server went away, network cut). */
  drop() {
    this.onclose?.();
  }
}

const NOW = '2026-12-19T00:00:00.000Z';

const helloFrame = (lastSequence: number, bootId = 'boot-1', resyncRequired = false) => ({
  kind: 'hello',
  serverTime: NOW,
  bootId,
  lastSequence,
  resyncRequired,
});

const deltaFrame = (offset: number, text: string, messageId = 'msg-1') => ({
  kind: 'delta',
  conversationId: 'conv-1',
  messageId,
  partIndex: 0,
  offset,
  text,
});

const eventFrame = (sequence: number) => ({
  kind: 'event',
  event: {
    v: 1,
    id: `evt-${sequence}`,
    timestamp: NOW,
    sequence,
    sessionId: null,
    runId: null,
    agentId: null,
    stepId: null,
    type: 'draft.updated',
    payload: { draftId: 'new-conversation', deleted: false },
  },
});

/** `run.frame` as the server sends it: an event envelope that repeats the last sequence. */
const runFrame = (lastSequence: number, frameSequence: number, payload: object = {}) => ({
  kind: 'event',
  event: {
    v: 1,
    id: `frame-${frameSequence}`,
    timestamp: NOW,
    sequence: lastSequence,
    sessionId: null,
    runId: 'run-1',
    agentId: null,
    stepId: null,
    type: 'run.frame',
    payload: {
      runId: 'run-1',
      sequence: frameSequence,
      capturedAt: NOW,
      url: 'http://127.0.0.1:8895/giris',
      title: 'Giriş',
      ...payload,
    },
  },
});

interface Rig {
  monitor: ConnectionMonitor;
  sockets: FakeSocket[];
  socket(): FakeSocket;
  health: { bootId: string; fail: boolean; calls: number; guards?: 'off' | 'on' };
  events: ExecutionEvent[];
  deltas: DeltaFrame[];
  frames: RunFrame[];
  boots: BootChange[];
  syncs: () => number;
}

let active: ConnectionMonitor | undefined;

function rig(): Rig {
  const sockets: FakeSocket[] = [];
  const health: Rig['health'] = { bootId: 'boot-1', fail: false, calls: 0 };
  const events: ExecutionEvent[] = [];
  const deltas: DeltaFrame[] = [];
  const frames: RunFrame[] = [];
  const boots: BootChange[] = [];
  let syncs = 0;
  const monitor = createConnectionMonitor({
    api: {
      async health() {
        health.calls += 1;
        if (health.fail) throw new Error('unreachable');
        return {
          status: 'ok' as const,
          name: 'jarqa-studio' as const,
          version: '0.1.0',
          bootId: health.bootId,
          uptimeMs: 1000,
          time: NOW,
          ...(health.guards
            ? { policy: { guards: health.guards, skillMode: health.guards === 'off' } }
            : {}),
        };
      },
    },
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  monitor.onEvent((event) => events.push(event));
  monitor.onDelta((delta) => deltas.push(delta));
  monitor.onFrame((frame) => frames.push(frame));
  monitor.onBootChanged((change) => boots.push(change));
  monitor.onSyncNeeded(() => {
    syncs += 1;
  });
  active = monitor;
  return {
    monitor,
    sockets,
    socket: () => sockets.at(-1)!,
    health,
    events,
    deltas,
    frames,
    boots,
    syncs: () => syncs,
  };
}

/** Starts the monitor and lets the first health check and socket attempt happen. */
async function started(): Promise<Rig> {
  const r = rig();
  r.monitor.start();
  await vi.advanceTimersByTimeAsync(0);
  return r;
}

const state = () => useConnection.getState();

beforeEach(() => {
  vi.useFakeTimers();
  useConnection.setState(initialConnectionState, true);
});
afterEach(() => {
  active?.stop();
  active = undefined;
  vi.useRealTimers();
});

describe('connection monitor: stream and resume', () => {
  it('opens the first socket without resume parameters and connects on hello', async () => {
    const r = await started();
    expect(r.sockets).toHaveLength(1);
    expect(r.socket().url).toBe('/api/events');
    expect(deriveStatus(state())).toBe('connecting');

    r.socket().send(helloFrame(7));
    expect(deriveStatus(state())).toBe('connected');
    expect(state().lastSequence).toBe(7);
  });

  it('reconnects with resumeFrom only: the sequence is durable, no bootId is sent', async () => {
    const r = await started();
    r.socket().send(helloFrame(7));
    r.socket().send(eventFrame(8));
    r.socket().send(eventFrame(9));
    r.socket().drop();
    expect(deriveStatus(state())).toBe('connecting');

    await vi.advanceTimersByTimeAsync(2000);
    expect(r.sockets).toHaveLength(2);
    expect(r.socket().url).toBe('/api/events?resumeFrom=9');
  });

  it('backs off 2s, 4s, 8s, then 10s between failed socket attempts', async () => {
    const r = await started();
    r.socket().send(helloFrame(0));
    const gaps: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const before = r.sockets.length;
      r.socket().drop(); // never said hello after the first one: a failed attempt
      let waited = 0;
      while (r.sockets.length === before && waited < 20_000) {
        await vi.advanceTimersByTimeAsync(500);
        waited += 500;
      }
      gaps.push(waited);
    }
    expect(gaps).toEqual([2000, 4000, 8000, 10_000, 10_000]);
  });

  it('drops duplicate and replayed events before any listener hears them', async () => {
    const r = await started();
    r.socket().send(helloFrame(10));
    r.socket().send(eventFrame(11));
    r.socket().send(eventFrame(11));
    r.socket().send(eventFrame(9));
    r.socket().send(eventFrame(12));
    expect(r.events.map((event) => event.sequence)).toEqual([11, 12]);
    expect(state().lastSequence).toBe(12);

    // A resumed stream replays from our cursor; anything at or below it is not delivered twice.
    r.socket().drop();
    await vi.advanceTimersByTimeAsync(2000);
    r.socket().send(helloFrame(14));
    r.socket().send(eventFrame(12));
    r.socket().send(eventFrame(13));
    r.socket().send(eventFrame(14));
    expect(r.events.map((event) => event.sequence)).toEqual([11, 12, 13, 14]);
  });

  it('ignores frames it cannot read without breaking the stream', async () => {
    const r = await started();
    r.socket().send(helloFrame(0));
    r.socket().send('not json');
    r.socket().send({ kind: 'from-the-future', payload: 1 });
    r.socket().send({ kind: 'heartbeat', serverTime: NOW });
    r.socket().send(eventFrame(1));
    expect(r.events).toHaveLength(1);
    expect(deriveStatus(state())).toBe('connected');
  });
  it('advances the cursor past an event type it does not know, so the next one is no gap', async () => {
    const r = await started();
    r.socket().send(helloFrame(10));
    const syncsAfterHello = r.syncs();
    const future = eventFrame(11) as { kind: string; event: Record<string, unknown> };
    r.socket().send({
      ...future,
      event: { ...future.event, type: 'message.future', payload: { x: 1 } },
    });
    expect(state().lastSequence).toBe(11);
    r.socket().send(eventFrame(12));
    expect(r.events.map((event) => event.sequence)).toEqual([12]);
    expect(r.syncs()).toBe(syncsAfterHello);
    // A replayed unknown event is a duplicate like any other.
    r.socket().send({ ...future, event: { ...future.event, type: 'message.future' } });
    expect(state().lastSequence).toBe(12);
    // A newer envelope version is unreadable: nothing is advanced, the next event shows the gap.
    const v2 = eventFrame(13) as { kind: string; event: Record<string, unknown> };
    r.socket().send({ ...v2, event: { ...v2.event, v: 2, type: 'message.future' } });
    expect(state().lastSequence).toBe(12);
  });
  it('hands the envelope of an event it cannot read to its own listener, once', async () => {
    const r = await started();
    const unknown: number[] = [];
    r.monitor.onUnknownEvent((event) => unknown.push(event.sequence));
    r.socket().send(helloFrame(10));
    const future = eventFrame(11) as { kind: string; event: Record<string, unknown> };
    const frame = { ...future, event: { ...future.event, type: 'message.future', payload: 1 } };
    r.socket().send(frame);
    r.socket().send(frame);
    r.socket().send(eventFrame(12));
    expect(unknown).toEqual([11]);
    expect(r.events.map((event) => event.sequence)).toEqual([12]);
  });
});

describe('connection monitor: streaming deltas', () => {
  it('hands live frames to their own listener: no cursor move, no gap, not an event', async () => {
    const r = await started();
    r.socket().send(helloFrame(7));
    r.socket().send(eventFrame(8));
    const syncs = r.syncs();

    // A frame repeats the last sequence given (8). It is not a duplicate to drop.
    r.socket().send(runFrame(8, 1));
    r.socket().send(runFrame(8, 2));
    expect(r.frames.map((frame) => frame.sequence)).toEqual([1, 2]);
    expect(r.frames[0]).toMatchObject({ runId: 'run-1', title: 'Giriş', capturedAt: NOW });
    expect(r.events.map((event) => event.sequence)).toEqual([8]);
    expect(state().lastSequence).toBe(8);

    // Whatever sequence the envelope carries, it is never read: neither a gap nor an advance.
    r.socket().send(runFrame(40, 3));
    r.socket().send(runFrame(2, 4));
    expect(r.frames).toHaveLength(4);
    expect(state().lastSequence).toBe(8);
    expect(r.syncs()).toBe(syncs);

    // The durable stream goes on exactly where it was.
    r.socket().send(eventFrame(9));
    expect(r.events.map((event) => event.sequence)).toEqual([8, 9]);
    expect(r.syncs()).toBe(syncs);
  });

  it('hands workspace view suggestions to their own listener: not durable, not an event', async () => {
    const r = await started();
    const notices: ViewSuggestionNotice[] = [];
    r.monitor.onViewSuggestion((notice) => notices.push(notice));
    r.socket().send(helloFrame(7));
    r.socket().send(eventFrame(8));
    const syncs = r.syncs();
    const suggested = (sequence: number, suggestionId: string) => ({
      kind: 'event',
      event: {
        v: 1,
        id: `view-${suggestionId}`,
        timestamp: NOW,
        // Not durable: the envelope repeats the last sequence given.
        sequence,
        sessionId: 'conv-1',
        runId: null,
        agentId: null,
        stepId: null,
        type: 'workspace.view.suggested',
        payload: {
          conversationId: 'conv-1',
          suggestionId,
          view: 'parallel_execution',
          source: 'rules',
          reason: 'graph_parallel',
          basedOnSequence: 8,
        },
      },
    });
    r.socket().send(suggested(8, 's-1'));
    r.socket().send(suggested(8, 's-2'));
    expect(notices.map((notice) => notice.payload.suggestionId)).toEqual(['s-1', 's-2']);
    expect(r.events.map((event) => event.sequence)).toEqual([8]);
    expect(state().lastSequence).toBe(8);
    expect(r.syncs()).toBe(syncs);
    r.socket().send(eventFrame(9));
    expect(r.events.map((event) => event.sequence)).toEqual([8, 9]);
  });

  it('drops a live frame it cannot read without touching the cursor', async () => {
    const r = await started();
    r.socket().send(helloFrame(7));
    const syncs = r.syncs();
    r.socket().send(runFrame(30, 1, { capturedAt: 'dün' }));
    expect(r.frames).toEqual([]);
    expect(r.events).toEqual([]);
    expect(state().lastSequence).toBe(7);
    expect(r.syncs()).toBe(syncs);
  });

  it('hands deltas to their own listener without consuming a sequence number', async () => {
    const r = await started();
    r.socket().send(helloFrame(10));
    r.socket().send(eventFrame(11));
    r.socket().send(deltaFrame(0, 'Mer'));
    r.socket().send(deltaFrame(3, 'haba'));
    expect(r.deltas.map((delta) => [delta.offset, delta.text])).toEqual([
      [0, 'Mer'],
      [3, 'haba'],
    ]);
    expect(r.events).toHaveLength(1);
    expect(state().lastSequence).toBe(11);
    // The next event is still "next": deltas left no hole in the sequence.
    const syncs = r.syncs();
    r.socket().send(eventFrame(12));
    expect(r.syncs()).toBe(syncs);
    expect(r.events.map((event) => event.sequence)).toEqual([11, 12]);
  });

  it("delivers repeated and out-of-order deltas as they come: placing them is the store's job", async () => {
    const r = await started();
    r.socket().send(helloFrame(0));
    r.socket().send(deltaFrame(5, 'b'));
    r.socket().send(deltaFrame(0, 'a'));
    r.socket().send(deltaFrame(0, 'a'));
    expect(r.deltas.map((delta) => delta.offset)).toEqual([5, 0, 0]);
  });

  it('drops a malformed delta and keeps the watchdog quiet with valid ones', async () => {
    const r = await started();
    const socket = r.socket();
    socket.send(helloFrame(0));
    socket.send({ kind: 'delta', conversationId: 'conv-1', messageId: 'msg-1', text: 'x' });
    expect(r.deltas).toEqual([]);
    for (let i = 0; i < 8; i += 1) {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
      socket.send(deltaFrame(i, 'x'));
    }
    expect(socket.closedByClient).toBe(false);
    expect(r.deltas).toHaveLength(8);
  });
});

describe('connection monitor: when to re-read REST state', () => {
  it('holds the first sync until the stream says hello, then runs it exactly once', async () => {
    const r = await started();
    expect(r.syncs()).toBe(0); // health is ok, but the stream is not up yet
    r.socket().send(helloFrame(3));
    expect(r.syncs()).toBe(1);
    await vi.advanceTimersByTimeAsync(HELLO_GRACE_MS * 2);
    expect(r.syncs()).toBe(1);
  });

  it('syncs from REST alone when the stream stays silent, and again once it is up', async () => {
    const r = await started();
    await vi.advanceTimersByTimeAsync(HELLO_GRACE_MS);
    expect(r.syncs()).toBe(1);
    r.socket().send(helloFrame(3));
    expect(r.syncs()).toBe(2);
  });

  it('does not sync again after a clean resume', async () => {
    const r = await started();
    r.socket().send(helloFrame(3));
    r.socket().drop();
    await vi.advanceTimersByTimeAsync(2000);
    r.socket().send(helloFrame(5)); // same boot, resyncRequired false: the gap is replayed
    r.socket().send(eventFrame(4));
    r.socket().send(eventFrame(5));
    expect(r.syncs()).toBe(1);
    expect(r.events.map((event) => event.sequence)).toEqual([4, 5]);
  });

  it('resets the sequence and syncs when the server refuses the resume', async () => {
    const r = await started();
    r.socket().send(helloFrame(3));
    r.socket().send(eventFrame(4));
    r.socket().drop();
    await vi.advanceTimersByTimeAsync(2000);
    r.socket().send(helloFrame(900, 'boot-1', true));
    expect(r.syncs()).toBe(2);
    expect(state().lastSequence).toBe(900);
  });

  it('resumes across a server restart: no reset, no sync, but a boot change is announced', async () => {
    const r = await started();
    r.socket().send(helloFrame(40));
    r.socket().send(eventFrame(41));
    r.socket().drop();
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.socket().url).toBe('/api/events?resumeFrom=41');
    expect(r.boots).toEqual([]);

    // A new process answers and replays from our cursor: the durable sequence goes on.
    r.socket().send(helloFrame(43, 'boot-2'));
    expect(r.boots).toEqual([{ previous: 'boot-1', current: 'boot-2' }]);
    expect(r.syncs()).toBe(1);
    expect(state().bootId).toBe('boot-2');
    expect(state().lastSequence).toBe(41);
    r.socket().send(eventFrame(41)); // replayed duplicate
    r.socket().send(eventFrame(42));
    r.socket().send(eventFrame(43));
    expect(r.events.map((event) => event.sequence)).toEqual([41, 42, 43]);
    expect(r.syncs()).toBe(1);
  });

  it('syncs after a restart only when the new process refuses the resume', async () => {
    const r = await started();
    r.socket().send(helloFrame(40));
    r.socket().drop();
    await vi.advanceTimersByTimeAsync(2000);
    r.socket().send(helloFrame(7, 'boot-2', true));
    expect(r.boots).toHaveLength(1);
    expect(r.syncs()).toBe(2);
    expect(state().lastSequence).toBe(7);
  });

  it('announces the restart once when a health check sees it first, and keeps the cursor', async () => {
    const r = await started();
    r.socket().send(helloFrame(40));
    expect(r.syncs()).toBe(1);

    r.health.bootId = 'boot-2';
    r.socket().drop();
    await vi.advanceTimersByTimeAsync(5000); // next health poll notices the new process
    expect(state().bootId).toBe('boot-2');
    expect(state().lastSequence).toBe(40);
    expect(r.boots).toEqual([{ previous: 'boot-1', current: 'boot-2' }]);
    expect(r.socket().url).toBe('/api/events?resumeFrom=40');
    r.socket().send(helloFrame(40, 'boot-2'));
    expect(r.boots).toHaveLength(1);
    expect(r.syncs()).toBe(1);
    await vi.advanceTimersByTimeAsync(HELLO_GRACE_MS * 2);
    expect(r.syncs()).toBe(1);
  });

  it('does not announce a boot change on first contact', async () => {
    const r = await started();
    r.socket().send(helloFrame(3));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.boots).toEqual([]);
  });

  it('delivers the event and syncs when a sequence gap shows events were lost', async () => {
    const r = await started();
    r.socket().send(helloFrame(10));
    r.socket().send(eventFrame(11));
    r.socket().send(eventFrame(14));
    expect(r.events.map((event) => event.sequence)).toEqual([11, 14]);
    expect(r.syncs()).toBe(2);
    expect(state().lastSequence).toBe(14);
    r.socket().send(eventFrame(15));
    expect(r.syncs()).toBe(2);
  });

  it('syncs again after an outage', async () => {
    const r = await started();
    r.socket().send(helloFrame(1));
    r.health.fail = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(deriveStatus(state())).toBe('unreachable');
    expect(r.socket().closedByClient).toBe(true);

    r.health.fail = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(deriveStatus(state())).toBe('connecting');
    r.socket().send(helloFrame(1));
    expect(deriveStatus(state())).toBe('connected');
    expect(r.syncs()).toBe(2);
  });
});

describe('connection monitor: liveness watchdog', () => {
  it('closes and reconnects after three heartbeat intervals of silence', async () => {
    expect(WATCHDOG_MS).toBe(3 * HEARTBEAT_INTERVAL_MS);
    const r = await started();
    const first = r.socket();
    first.send(helloFrame(5));

    await vi.advanceTimersByTimeAsync(WATCHDOG_MS - 1);
    expect(first.closedByClient).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.closedByClient).toBe(true);
    expect(deriveStatus(state())).toBe('connecting');

    await vi.advanceTimersByTimeAsync(2000);
    expect(r.sockets).toHaveLength(2);
    expect(r.socket().url).toBe('/api/events?resumeFrom=5');
  });

  it('is kept quiet by heartbeats and by events', async () => {
    const r = await started();
    const socket = r.socket();
    socket.send(helloFrame(0));
    for (let i = 1; i <= 8; i += 1) {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
      socket.send(i % 2 ? { kind: 'heartbeat', serverTime: NOW } : eventFrame(i / 2));
    }
    expect(socket.closedByClient).toBe(false);
    expect(r.sockets).toHaveLength(1);
    expect(r.events).toHaveLength(4); // heartbeats are not events
  });

  it('also recycles a socket that never says hello', async () => {
    const r = await started();
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(r.sockets[0]!.closedByClient).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.sockets.length).toBeGreaterThan(1);
  });
});

describe('connection monitor: health polling', () => {
  it('is the only health poller: one request per 5s while healthy', async () => {
    const r = await started();
    r.socket().send(helloFrame(0));
    expect(r.health.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(r.health.calls).toBe(4);
    expect(state().serverUptimeMs).toBe(1000);
    expect(state().serverVersion).toBe('0.1.0');
  });

  it('keeps the guards the health check reports (K-330), null when it does not say', async () => {
    const r = await started();
    expect(state().serverGuards).toBeNull();
    r.health.guards = 'off';
    await vi.advanceTimersByTimeAsync(5000);
    expect(state().serverGuards).toBe('off');
    r.health.guards = 'on';
    await vi.advanceTimersByTimeAsync(5000);
    expect(state().serverGuards).toBe('on');
  });
});
