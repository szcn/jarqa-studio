import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionEvent, ServerMessage } from '@studio/contracts';
import { ClientChannel } from '../src/events/channel.ts';
import type { ChannelSink } from '../src/events/channel.ts';
import { loadConfig } from '../src/config.ts';
import { connect } from './chat-helpers.ts';
import { listen, startApp, waitFor } from './helpers.ts';

/** A subscriber that takes bytes only when the test lets it. */
class SlowSink implements ChannelSink {
  readonly written: ServerMessage[] = [];
  readonly writtenAt: number[] = [];
  buffered = 0;
  terminated = false;
  /** When false the peer reads nothing: every byte sent stays buffered. */
  reading = true;

  bufferedAmount(): number {
    return this.buffered;
  }
  send(data: string): void {
    this.written.push(JSON.parse(data) as ServerMessage);
    this.writtenAt.push(Date.now());
    if (!this.reading) this.buffered += Buffer.byteLength(data);
  }
  terminate(): void {
    this.terminated = true;
  }
  drain(): void {
    this.buffered = 0;
    this.reading = true;
  }
  frames(runId?: string): ExecutionEvent[] {
    return this.written.flatMap((m) =>
      m.kind === 'event' &&
      m.event.type === 'run.frame' &&
      (runId === undefined || m.event.testRunId === runId)
        ? [m.event]
        : [],
    );
  }
  control(): ExecutionEvent[] {
    return this.written.flatMap((m) =>
      m.kind === 'event' && m.event.type !== 'run.frame' ? [m.event] : [],
    );
  }
}

let serial = 0;
function envelope(runId: string) {
  serial += 1;
  return {
    v: 1 as const,
    id: `e${serial}`,
    timestamp: new Date().toISOString(),
    sequence: serial,
    sessionId: null,
    runId,
    agentId: null,
    stepId: null,
    testRunId: runId,
    agentRunId: null,
    caseId: null,
    messageId: null,
  };
}
const frame = (runId: string, sequence: number): ExecutionEvent => ({
  ...envelope(runId),
  type: 'run.frame',
  payload: {
    runId,
    sequence,
    capturedAt: new Date().toISOString(),
    url: 'http://shop.test/',
    title: 'Sayfa',
    sensitive: false,
    browserOpen: true,
  },
});
const state = (runId: string, to: 'running' | 'paused' | 'cancelled'): ExecutionEvent => ({
  ...envelope(runId),
  type: 'run.state',
  payload: { runId, conversationId: null, state: to, pausePending: false, result: null },
});
const frameSequence = (event: ExecutionEvent | undefined): number | undefined =>
  event?.type === 'run.frame' ? event.payload.sequence : undefined;

afterEach(() => {
  vi.useRealTimers();
});

describe('ClientChannel: frame traffic never delays control events', () => {
  it('a burst is coalesced to N frames per second per run; the newest frame wins', () => {
    vi.useFakeTimers();
    const sink = new SlowSink();
    const channel = new ClientChannel(sink, { framesPerSecond: 5 });
    const started = Date.now();

    // 3 seconds, two runs, one frame per run every millisecond: 6000 notifications.
    const controlLag: number[] = [];
    for (let ms = 0; ms < 3000; ms += 1) {
      channel.offerFrame(frame('A', ms));
      channel.offerFrame(frame('B', ms));
      if (ms % 500 === 250) {
        // A state event in the middle of the burst is on the wire before `send` returns.
        const before = sink.written.length;
        const event = state('A', 'paused');
        channel.send({ kind: 'event', event });
        expect(sink.written[before]).toEqual({ kind: 'event', event });
        controlLag.push(sink.written.length - before - 1);
      }
      vi.advanceTimersByTime(1);
    }
    vi.advanceTimersByTime(1000);

    expect(controlLag).toEqual([0, 0, 0, 0, 0, 0]);
    expect(sink.control()).toHaveLength(6);
    for (const runId of ['A', 'B']) {
      const times = sink.written.flatMap((m, index) =>
        m.kind === 'event' && m.event.type === 'run.frame' && m.event.testRunId === runId
          ? [sink.writtenAt[index]! - started]
          : [],
      );
      // 3 s at 5/s: the leading frame, one per 200 ms, and the trailing newest one.
      expect(times.length).toBeGreaterThanOrEqual(15);
      expect(times.length).toBeLessThanOrEqual(16);
      // Never more than 5 in any one-second window.
      for (const from of times)
        expect(times.filter((t) => t >= from && t < from + 1000).length).toBeLessThanOrEqual(5);
      for (let i = 1; i < times.length; i += 1)
        expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(200);
      // Newest wins: frames arrive in order and the last one written is the last one offered.
      const sequences = sink.frames(runId).map(frameSequence) as number[];
      expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
      expect(sequences.at(-1)).toBe(2999);
    }
    expect(channel.stats).toMatchObject({
      framesSent: sink.frames().length,
      framesCoalesced: 6000 - sink.frames().length,
      // At most one frame per run ever waits: memory does not grow with the burst.
      maxFramesPending: 2,
      terminated: false,
    });
  });

  it('a slow subscriber gets no frames at all while it is behind; state events still go out', () => {
    vi.useFakeTimers();
    const sink = new SlowSink();
    const channel = new ClientChannel(sink, {
      framesPerSecond: 5,
      frameHoldBytes: 1000,
      maxBufferedBytes: 1_000_000,
    });
    channel.offerFrame(frame('A', 0));
    expect(sink.frames()).toHaveLength(1);

    // The peer stops reading and falls behind.
    sink.reading = false;
    sink.buffered = 5000;
    const delivered: ExecutionEvent[] = [];
    for (let ms = 1; ms <= 5000; ms += 1) {
      channel.offerFrame(frame('A', ms));
      if (ms % 1000 === 0) {
        const event = state('A', 'running');
        delivered.push(event);
        channel.send({ kind: 'event', event });
      }
      vi.advanceTimersByTime(1);
    }
    // Five seconds of frames: not one was added to the backlog, every state event was.
    expect(sink.frames()).toHaveLength(1);
    expect(sink.control()).toEqual(delivered);
    expect(channel.stats.maxFramesPending).toBe(1);
    expect(sink.terminated).toBe(false);

    // The peer catches up: it gets the newest frame, once.
    sink.drain();
    vi.advanceTimersByTime(250);
    expect(sink.frames().map(frameSequence)).toEqual([0, 5000]);
    vi.advanceTimersByTime(5000);
    expect(sink.frames()).toHaveLength(2);
  });

  it('a persisted event is never dropped: a hopeless backlog ends the connection instead', () => {
    vi.useFakeTimers();
    const sink = new SlowSink();
    let warned = 0;
    const channel = new ClientChannel(sink, {
      framesPerSecond: 5,
      frameHoldBytes: 1000,
      maxBufferedBytes: 10_000,
      onSlow: () => (warned += 1),
    });
    sink.reading = false;
    let sent = 0;
    while (!sink.terminated && sent < 1000) {
      channel.send({ kind: 'event', event: state('A', 'running') });
      channel.offerFrame(frame('A', sent));
      sent += 1;
    }
    // Every state event up to the cut is on the wire, in order, with no frame in between.
    expect(sink.terminated).toBe(true);
    expect(warned).toBe(1);
    expect(channel.closed).toBe(true);
    expect(channel.stats.terminated).toBe(true);
    expect(sink.control()).toHaveLength(sent - 1);
    expect(sink.frames()).toHaveLength(1);
    // After the cut nothing is written and no timer is left behind.
    const written = sink.written.length;
    channel.send({ kind: 'event', event: state('A', 'cancelled') });
    channel.offerFrame(frame('A', 9999));
    vi.advanceTimersByTime(10_000);
    expect(sink.written).toHaveLength(written);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closing a channel cancels its pending frames', () => {
    vi.useFakeTimers();
    const sink = new SlowSink();
    const channel = new ClientChannel(sink, { framesPerSecond: 5 });
    channel.offerFrame(frame('A', 1));
    channel.offerFrame(frame('A', 2));
    expect(vi.getTimerCount()).toBe(1);
    channel.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(sink.frames().map(frameSequence)).toEqual([1]);
    expect(() => new ClientChannel(sink, { framesPerSecond: 0 })).toThrow(RangeError);
  });
});

describe('event stream: frames and control events over a real socket', () => {
  const runFrame = (runId: string, sequence: number) =>
    ({
      type: 'run.frame',
      runId,
      payload: {
        runId,
        sequence,
        capturedAt: new Date().toISOString(),
        url: 'http://shop.test/sepet?adim=odeme',
        title: 'Sepet',
        sensitive: false,
      },
    }) as const;
  const tick = (draftId: string) =>
    ({ type: 'draft.updated', payload: { draftId, deleted: false } }) as const;

  /** Publishes `total` frames for two runs with a control event after every 500 of them. */
  async function burst(framesPerSecond: number, total: number) {
    const { app } = await startApp({ config: { frameEventsPerSecond: framesPerSecond } });
    const port = await listen(app);
    const client = await connect(port);
    await waitFor(() => client.messages.length >= 1);
    const receivedAt = new Map<string, number>();
    client.socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as ServerMessage;
      if (message.kind === 'event' && message.event.type === 'draft.updated')
        receivedAt.set(message.event.payload.draftId, performance.now());
    });

    const sentAt = new Map<string, number>();
    const started = performance.now();
    for (let n = 0; n < total; n += 1) {
      app.studio.bus.publishEphemeral(runFrame(n % 2 === 0 ? 'run-a' : 'run-b', n));
      if (n % 500 === 499) {
        const id = `c${n}`;
        sentAt.set(id, performance.now());
        app.studio.bus.publish(tick(id));
        // Let the socket breathe, as the real engine does between frames.
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    const publishMs = performance.now() - started;
    await waitFor(() => receivedAt.size === sentAt.size, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const lags = [...sentAt].map(([id, at]) => receivedAt.get(id)! - at);
    const events = client.events();
    const frames = events.filter((e) => e.type === 'run.frame');
    return {
      publishMs,
      elapsedMs: performance.now() - started,
      framesReceived: frames.length,
      frames,
      controlReceived: events.filter((e) => e.type === 'draft.updated').length,
      controlSent: sentAt.size,
      maxLagMs: Math.max(...lags),
      bytes: client.raw.reduce((sum, text) => sum + Buffer.byteLength(text), 0),
      order: events.filter((e) => e.type === 'draft.updated').map((e) => e.sequence),
    };
  }

  it('a burst of 20 000 frames reaches the client as a handful; every control event arrives', async () => {
    const total = 20_000;
    const limited = await burst(5, total);
    // Effectively the behaviour before FAZ 5: every frame notification is written.
    const unlimited = await burst(Number.POSITIVE_INFINITY, total);

    expect(limited.controlReceived).toBe(limited.controlSent);
    expect(limited.order).toEqual([...limited.order].sort((a, b) => a - b));
    // 5 per second per run, two runs, plus the leading and trailing frame of each.
    const ceiling = 2 * (Math.ceil((limited.elapsedMs / 1000) * 5) + 2);
    expect(limited.framesReceived).toBeLessThanOrEqual(ceiling);
    expect(limited.framesReceived).toBeGreaterThanOrEqual(2);
    // The newest frame of each run is the last one the client hears about.
    for (const [runId, last] of [
      ['run-a', total - 2],
      ['run-b', total - 1],
    ] as const)
      expect(frameSequence(limited.frames.filter((e) => e.testRunId === runId).at(-1))).toBe(last);
    expect(unlimited.framesReceived).toBe(total);
    expect(limited.bytes).toBeLessThan(unlimited.bytes / 20);

    if (process.env.FAZ5_MEASURE === '1')
      process.stdout.write(
        `${JSON.stringify(
          Object.fromEntries(
            Object.entries({ limited, unlimited }).map(([name, m]) => [
              name,
              {
                framesPublished: total,
                framesReceived: m.framesReceived,
                controlEvents: `${m.controlReceived}/${m.controlSent}`,
                maxControlLagMs: Math.round(m.maxLagMs * 10) / 10,
                bytesOnWire: m.bytes,
                publishMs: Math.round(m.publishMs),
              },
            ]),
          ),
          null,
          2,
        )}\n`,
      );
  });

  it('a client that stopped reading has nothing but control events waiting when it resumes', async () => {
    const { app } = await startApp();
    const port = await listen(app);
    const client = await connect(port);
    await waitFor(() => client.messages.length >= 1);
    const before = client.messages.length;

    // The browser tab is frozen: nothing is read from the socket.
    client.socket.pause();
    for (let n = 0; n < 5000; n += 1) {
      app.studio.bus.publishEphemeral(runFrame('run-a', n));
      if (n === 2500) app.studio.bus.publish(tick('mid-burst'));
    }
    app.studio.bus.publish(tick('after-burst'));
    await new Promise((resolve) => setTimeout(resolve, 450));
    client.socket.resume();
    await waitFor(() =>
      client
        .events()
        .some((e) => e.type === 'draft.updated' && e.payload.draftId === 'after-burst'),
    );

    const arrived = client.messages
      .slice(before)
      .flatMap((m) => (m.kind === 'event' ? [m.event] : []));
    const position = (draftId: string): number =>
      arrived.findIndex((e) => e.type === 'draft.updated' && e.payload.draftId === draftId);
    // In front of the first control event: only the one frame written before the burst piled up.
    expect(position('mid-burst')).toBeLessThanOrEqual(1);
    expect(position('after-burst')).toBeLessThanOrEqual(4);
    expect(arrived.filter((e) => e.type === 'run.frame').length).toBeLessThanOrEqual(4);
    await waitFor(
      () =>
        frameSequence(
          client
            .events()
            .filter((e) => e.type === 'run.frame')
            .at(-1),
        ) === 4999,
    );
  });

  it('STUDIO_FRAME_EVENTS_PER_SECOND configures the rate', () => {
    expect(loadConfig({}).frameEventsPerSecond).toBe(5);
    expect(loadConfig({ STUDIO_FRAME_EVENTS_PER_SECOND: '12' }).frameEventsPerSecond).toBe(12);
    expect(() => loadConfig({ STUDIO_FRAME_EVENTS_PER_SECOND: '0' })).toThrow();
    expect(() => loadConfig({ STUDIO_FRAME_EVENTS_PER_SECOND: '31' })).toThrow();
  });
});
