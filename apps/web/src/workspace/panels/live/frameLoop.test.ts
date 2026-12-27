import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestRunsApi } from '../../../api/testRuns';
import type { RunFrame } from '../../../connection/monitor';
import { apiError, fakeFetch } from '../../../test/fetch';
import { frameResponse, runAt } from '../../../test/runs';
import {
  createFrameLoop,
  FRAME_MIN_INTERVAL_MS,
  FRAME_QUIET_AFTER_MS,
  frameLiveness,
  type FrameLoopState,
} from './frameLoop';

/** A server double: answers the frame route with whatever `next` holds; counts the reads. */
function server() {
  const state = {
    next: (): Response | Promise<Response> => apiError(404, 'not_found'),
    reads: 0,
  };
  const fetch = fakeFetch((url) => {
    if (!url.endsWith('/api/test-runs/run-1/frame')) return apiError(404, 'not_found');
    state.reads += 1;
    return state.next();
  });
  const api = createTestRunsApi({ fetch: fetch as typeof globalThis.fetch });
  return { state, api };
}

function harness(runId = 'run-1') {
  const { state: remote, api } = server();
  const listeners = new Set<(frame: RunFrame) => void>();
  const created: string[] = [];
  const revoked: string[] = [];
  const states: FrameLoopState[] = [];
  const loop = createFrameLoop({
    runId,
    fetchFrame: (id) => api.frame(id),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onChange: (state) => states.push(state),
    createUrl: () => {
      const url = `blob:kare-${created.length + 1}`;
      created.push(url);
      return url;
    },
    revokeUrl: (url) => void revoked.push(url),
  });
  const notice = (sequence: number, over: Partial<RunFrame> = {}) => {
    const frame: RunFrame = {
      runId: 'run-1',
      sequence,
      capturedAt: runAt(sequence),
      url: `http://127.0.0.1:8896/sayfa-${sequence}`,
      title: `Sayfa ${sequence}`,
      sensitive: false,
      browserOpen: true,
      ...over,
    };
    for (const listener of [...listeners]) listener(frame);
  };
  /** The server now holds frame `sequence`. */
  const hold = (sequence: number, sensitive = false) => {
    remote.next = () => frameResponse(sequence, { sensitive });
  };
  /** Lets the reads that are under way finish, without moving the clock. */
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return { loop, remote, listeners, created, revoked, states, notice, hold, settle };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(runAt(0)));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('frame loop: reading', () => {
  it('reads the newest frame and draws it with its time', async () => {
    const h = harness();
    h.hold(4);
    expect(h.loop.getState().phase).toBe('loading');

    h.loop.refresh();
    await h.settle();

    expect(h.loop.getState()).toMatchObject({
      phase: 'ready',
      frame: { sequence: 4, capturedAt: runAt(4), src: 'blob:kare-1', sensitive: false },
      error: null,
    });
    expect(h.remote.reads).toBe(1);
  });

  it('says so honestly when the run has no frame (404), and makes no object URL', async () => {
    const h = harness();
    h.loop.refresh();
    await h.settle();

    expect(h.loop.getState()).toMatchObject({ phase: 'empty', frame: null, error: null });
    expect(h.created).toEqual([]);
  });

  it('follows the browser being closed and reopened: the last frame stays, the next one replaces it', async () => {
    const h = harness();
    h.hold(2);
    h.notice(2);
    await h.settle();
    expect(h.loop.getState()).toMatchObject({ browserOpen: true, frame: { sequence: 2 } });

    // The agent closed the browser: the server repeats the last frame's facts, marked closed.
    h.notice(2, { browserOpen: false });
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.loop.getState()).toMatchObject({ browserOpen: false, frame: { sequence: 2 } });
    expect(h.created).toHaveLength(1);

    // Reopened: the run's sequence went on (3, not 1 again), so the new frame is drawn.
    h.hold(3);
    h.notice(3);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.loop.getState()).toMatchObject({ browserOpen: true, frame: { sequence: 3 } });

    // The run detail says the same thing when it is read later.
    h.loop.setMeta({
      sequence: 3,
      capturedAt: runAt(3),
      url: 'http://127.0.0.1:8896/sayfa-3',
      title: 'Sayfa 3',
      sensitive: false,
      browserOpen: false,
    });
    expect(h.loop.getState().browserOpen).toBe(false);
  });

  it('ignores the frames of other runs', async () => {
    const h = harness();
    h.hold(1);
    h.notice(1, { runId: 'run-2' });
    await h.settle();
    expect(h.remote.reads).toBe(0);
  });

  it('merges notices that arrive during a read into ONE follow-up read', async () => {
    const h = harness();
    let answer!: (response: Response) => void;
    h.remote.next = () => new Promise<Response>((resolve) => (answer = resolve));

    h.notice(1);
    await h.settle();
    expect(h.remote.reads).toBe(1);
    for (let sequence = 2; sequence <= 6; sequence += 1) h.notice(sequence);
    expect(h.remote.reads).toBe(1);

    h.hold(6);
    answer(frameResponse(1));
    await h.settle();
    // The follow-up waits for the pace; it is not sent on the heels of the first read.
    expect(h.remote.reads).toBe(1);
    expect(h.loop.getState().frame?.sequence).toBe(1);

    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.remote.reads).toBe(2);
    expect(h.loop.getState().frame?.sequence).toBe(6);

    await vi.advanceTimersByTimeAsync(5000);
    expect(h.remote.reads).toBe(2);
  });

  it('starts at most about two reads a second however many notices arrive', async () => {
    const h = harness();
    let sequence = 0;
    h.remote.next = () => frameResponse(sequence);
    // 40 notices in two seconds (one every 50 ms).
    for (let tick = 0; tick < 40; tick += 1) {
      sequence += 1;
      h.notice(sequence);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(h.remote.reads).toBeGreaterThanOrEqual(3);
    expect(h.remote.reads).toBeLessThanOrEqual(5);

    // Nothing is lost: once the notices stop, the newest frame is the one drawn.
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.loop.getState().frame?.sequence).toBe(40);
  });

  it('draws only the newest sequence: an older answer is dropped', async () => {
    const h = harness();
    h.hold(5);
    h.loop.refresh();
    await h.settle();

    h.hold(3);
    h.notice(3);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.remote.reads).toBe(2);
    expect(h.loop.getState().frame).toMatchObject({ sequence: 5, src: 'blob:kare-1' });
    expect(h.created).toHaveLength(1);
    expect(h.revoked).toEqual([]);
  });

  it('does not make a second URL for the frame already drawn', async () => {
    const h = harness();
    h.hold(2);
    h.loop.refresh();
    await h.settle();
    h.loop.refresh();
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.remote.reads).toBe(2);
    expect(h.created).toHaveLength(1);
  });

  it('keeps the frame on screen and reports the failure when a read fails', async () => {
    const h = harness();
    h.hold(1);
    h.loop.refresh();
    await h.settle();

    h.remote.next = () => apiError(500, 'internal');
    h.notice(2);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    const state = h.loop.getState();
    expect(state.frame).toMatchObject({ sequence: 1, src: 'blob:kare-1' });
    expect(state.error).not.toBeNull();
    expect(h.revoked).toEqual([]);

    h.hold(2);
    h.notice(2);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.loop.getState()).toMatchObject({ frame: { sequence: 2 }, error: null });
  });

  it('shows the address and title only for the frame they were reported with', async () => {
    const h = harness();
    h.hold(1);
    h.loop.refresh();
    await h.settle();
    expect(h.loop.getState().frame).toMatchObject({ url: null, title: null });

    h.loop.setMeta({
      sequence: 1,
      capturedAt: runAt(1),
      url: 'http://127.0.0.1:8896/giris',
      title: 'Giriş',
      sensitive: false,
    });
    expect(h.loop.getState().frame).toMatchObject({
      url: 'http://127.0.0.1:8896/giris',
      title: 'Giriş',
    });

    h.hold(2);
    h.notice(2);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.loop.getState().frame).toMatchObject({
      sequence: 2,
      url: 'http://127.0.0.1:8896/sayfa-2',
      title: 'Sayfa 2',
    });
  });
});

describe('frame loop: object URLs', () => {
  it('revokes the previous URL when a newer frame replaces it', async () => {
    const h = harness();
    h.hold(1);
    h.loop.refresh();
    await h.settle();
    h.hold(2);
    h.notice(2);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    h.hold(3);
    h.notice(3);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.created).toEqual(['blob:kare-1', 'blob:kare-2', 'blob:kare-3']);
    expect(h.revoked).toEqual(['blob:kare-1', 'blob:kare-2']);
    expect(h.loop.getState().frame?.src).toBe('blob:kare-3');
  });

  it('on dispose: releases the URL, stops listening and cancels the waiting read', async () => {
    const h = harness();
    h.hold(1);
    h.loop.refresh();
    await h.settle();
    h.notice(2); // waits for the pace
    expect(h.listeners.size).toBe(1);

    h.loop.dispose();

    expect(h.revoked).toEqual(['blob:kare-1']);
    expect(h.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.remote.reads).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('makes no URL for an answer that arrives after dispose', async () => {
    const h = harness();
    let answer!: (response: Response) => void;
    h.remote.next = () => new Promise<Response>((resolve) => (answer = resolve));
    h.loop.refresh();
    await h.settle();
    const emitted = h.states.length;

    h.loop.dispose();
    answer(frameResponse(1));
    await h.settle();

    expect(h.created).toEqual([]);
    expect(h.states).toHaveLength(emitted);
  });
});

describe('frame loop: sensitive frames', () => {
  it('does not draw a sensitive frame until asked, then draws it', async () => {
    const h = harness();
    h.hold(1, true);
    h.loop.refresh();
    await h.settle();

    expect(h.loop.getState()).toMatchObject({
      phase: 'ready',
      revealed: false,
      frame: { sequence: 1, sensitive: true, src: null },
    });
    expect(h.created).toEqual([]);

    h.loop.reveal();
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.loop.getState()).toMatchObject({
      revealed: true,
      frame: { sequence: 1, sensitive: true, src: 'blob:kare-1' },
    });
  });

  it('does not even read a frame it was told is sensitive, until asked', async () => {
    const h = harness();
    h.hold(3, true);
    // The run detail says the newest frame may show a secret.
    h.loop.setMeta({
      sequence: 3,
      capturedAt: runAt(3),
      url: 'http://127.0.0.1:8896/giris',
      title: 'Giriş',
      sensitive: true,
    });
    h.loop.refresh();
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.remote.reads).toBe(0);
    expect(h.loop.getState()).toMatchObject({
      phase: 'ready',
      revealed: false,
      frame: {
        sequence: 3,
        capturedAt: runAt(3),
        sensitive: true,
        src: null,
        url: 'http://127.0.0.1:8896/giris',
        title: 'Giriş',
      },
    });

    // A newer sensitive notice is not read either.
    h.hold(4, true);
    h.notice(4, { sensitive: true });
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.remote.reads).toBe(0);
    expect(h.loop.getState().frame).toMatchObject({ sequence: 4, src: null });
    expect(h.created).toEqual([]);

    h.loop.reveal();
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.remote.reads).toBe(1);
    expect(h.loop.getState()).toMatchObject({
      revealed: true,
      frame: { sequence: 4, sensitive: true, src: 'blob:kare-1' },
    });

    // Hidden again: the next sensitive frame is, again, not read.
    h.loop.hide();
    h.hold(5, true);
    h.notice(5, { sensitive: true });
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.remote.reads).toBe(1);
    expect(h.loop.getState().frame).toMatchObject({ sequence: 5, src: null });
    expect(h.revoked).toEqual(['blob:kare-1']);
  });

  it('keeps the choice while the frames stay sensitive', async () => {
    const h = harness();
    h.hold(1, true);
    h.loop.refresh();
    await h.settle();
    h.loop.reveal();
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    h.hold(2, true);
    h.notice(2, { sensitive: true });
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.loop.getState()).toMatchObject({
      revealed: true,
      frame: { sequence: 2, src: 'blob:kare-2' },
    });
    expect(h.revoked).toEqual(['blob:kare-1']);
  });

  it('hides again when a frame turns sensitive after a plain one', async () => {
    const h = harness();
    h.hold(1, true);
    h.loop.refresh();
    await h.settle();
    h.loop.reveal();
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    h.hold(2, false);
    h.notice(2);
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);
    expect(h.loop.getState().frame).toMatchObject({ sequence: 2, src: 'blob:kare-2' });

    h.hold(3, true);
    h.notice(3, { sensitive: true });
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.loop.getState()).toMatchObject({
      revealed: false,
      frame: { sequence: 3, sensitive: true, src: null },
    });
    // The plain frame's picture is gone and no picture was made for the sensitive one.
    expect(h.revoked).toEqual(['blob:kare-1', 'blob:kare-2']);
    expect(h.created).toHaveLength(2);
  });

  it('a plain frame becoming sensitive is hidden without ever being asked', async () => {
    const h = harness();
    h.hold(1, false);
    h.loop.refresh();
    await h.settle();
    h.hold(2, true);
    h.notice(2, { sensitive: true });
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    expect(h.loop.getState().frame).toMatchObject({ sequence: 2, src: null });
    expect(h.revoked).toEqual(['blob:kare-1']);
  });

  it('hide releases the picture at once', async () => {
    const h = harness();
    h.hold(1, true);
    h.loop.refresh();
    await h.settle();
    h.loop.reveal();
    await vi.advanceTimersByTimeAsync(FRAME_MIN_INTERVAL_MS);

    h.loop.hide();

    expect(h.revoked).toEqual(['blob:kare-1']);
    expect(h.loop.getState()).toMatchObject({ revealed: false, frame: { src: null } });
  });
});

describe('frameLiveness', () => {
  const base = {
    capturedAt: runAt(10),
    now: Date.parse(runAt(12)),
    connected: true,
    runState: 'running',
  } as const;

  it('is live for a frame of a working run on an open channel', () => {
    expect(frameLiveness(base)).toEqual({ live: true, reason: null, quiet: false, ageSeconds: 2 });
    expect(frameLiveness({ ...base, runState: 'verifying' }).live).toBe(true);
  });

  it('stays live when the frame grows old: a still page sends no frames; it is only noted', () => {
    const now = Date.parse(base.capturedAt) + FRAME_QUIET_AFTER_MS;
    expect(frameLiveness({ ...base, now })).toMatchObject({ live: true, quiet: false });
    expect(frameLiveness({ ...base, now: now + 1 })).toMatchObject({
      live: true,
      reason: null,
      quiet: true,
    });
    expect(frameLiveness({ ...base, now: now + 3_600_000 }).live).toBe(true);
  });

  it('notes an unchanged picture only while it is live', () => {
    const now = Date.parse(base.capturedAt) + FRAME_QUIET_AFTER_MS + 1;
    expect(frameLiveness({ ...base, now, connected: false }).quiet).toBe(false);
    expect(frameLiveness({ ...base, now, runState: 'paused' }).quiet).toBe(false);
    expect(frameLiveness({ ...base, now, runState: 'completed' }).quiet).toBe(false);
  });

  it('is not live while the event channel is closed, however fresh the frame', () => {
    expect(frameLiveness({ ...base, connected: false })).toMatchObject({
      live: false,
      reason: 'disconnected',
    });
  });

  it.each(['completed', 'cancelled', 'failed', 'error'] as const)(
    'is not live once the run is %s',
    (runState) => {
      expect(frameLiveness({ ...base, runState })).toMatchObject({ live: false, reason: 'ended' });
      // The run's end is the reason even when the channel is closed too.
      expect(frameLiveness({ ...base, runState, connected: false }).reason).toBe('ended');
    },
  );

  it('is not live while the run`s browser is closed, even though the run works on', () => {
    expect(frameLiveness({ ...base, browserOpen: false })).toMatchObject({
      live: false,
      reason: 'browser_closed',
      quiet: false,
    });
    expect(frameLiveness({ ...base, browserOpen: true }).live).toBe(true);
    // The run's end and a closed channel are named first; a pause is not.
    expect(frameLiveness({ ...base, browserOpen: false, runState: 'completed' }).reason).toBe(
      'ended',
    );
    expect(frameLiveness({ ...base, browserOpen: false, connected: false }).reason).toBe(
      'disconnected',
    );
    expect(frameLiveness({ ...base, browserOpen: false, runState: 'paused' }).reason).toBe(
      'browser_closed',
    );
  });

  it('is not live while the run is paused or waiting for an answer', () => {
    expect(frameLiveness({ ...base, runState: 'paused' }).reason).toBe('paused');
    expect(frameLiveness({ ...base, runState: 'waiting_for_input' }).reason).toBe('waiting');
  });

  it('is not live while the run is not known yet', () => {
    expect(frameLiveness({ ...base, runState: undefined })).toMatchObject({
      live: false,
      reason: null,
    });
  });

  it('never reports a negative age (clock skew)', () => {
    expect(frameLiveness({ ...base, now: Date.parse(runAt(5)) }).ageSeconds).toBe(0);
  });
});
