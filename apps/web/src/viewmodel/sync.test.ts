import type { EventEnvelope, ExecutionEvent } from '@studio/contracts';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { queryClient } from '../api/queries';
import { agentQuestion, agentRun, conversationWorkspace, skillDraft } from '../test/definitions';
import { fakeFetch, json } from '../test/fetch';
import { assertion, httpStep, runStep, testCase, testRun, testRunDetail } from '../test/runs';
import { runScript, viewEvent, viewEvents } from '../test/viewmodel';
import { selectFocus } from './focus';
import { syncNeeded } from './state';
import { resetViewModel, useViewModel, watchScope } from './store';
import {
  querySources,
  startViewModel,
  SYNC_RETRY_MAX_MS,
  SYNC_RETRY_MS,
  type ViewModelSources,
} from './sync';

function fakeMonitor() {
  const sets = {
    event: new Set<(event: ExecutionEvent) => void>(),
    unknown: new Set<(event: EventEnvelope) => void>(),
    sync: new Set<() => void>(),
    boot: new Set<(change: { previous: string; current: string }) => void>(),
    hello: new Set<(hello: { lastSequence: number; resyncRequired: boolean }) => void>(),
  };
  const subscribe =
    <T>(set: Set<(value: T) => void>) =>
    (listener: (value: T) => void) => {
      set.add(listener);
      return () => void set.delete(listener);
    };
  return {
    onEvent: subscribe(sets.event),
    onUnknownEvent: subscribe(sets.unknown),
    onSyncNeeded: subscribe(sets.sync as Set<(value: void) => void>),
    onBootChanged: subscribe(sets.boot),
    onHello: subscribe(sets.hello),
    hello: (lastSequence: number, resyncRequired = false) => {
      for (const listener of [...sets.hello]) listener({ lastSequence, resyncRequired });
    },
    emit: (...events: ExecutionEvent[]) => {
      for (const event of events) for (const listener of [...sets.event]) listener(event);
    },
    emitUnknown: (event: EventEnvelope) => {
      for (const listener of [...sets.unknown]) listener(event);
    },
    syncNeeded: () => {
      for (const listener of [...sets.sync]) listener();
    },
    bootChanged: () => {
      for (const listener of [...sets.boot]) listener({ previous: 'a', current: 'b' });
    },
    listeners: () =>
      sets.event.size + sets.unknown.size + sets.sync.size + sets.boot.size + sets.hello.size,
  };
}

const eventPage = (items: ExecutionEvent[], lastSequence: number, over = {}) => ({
  items,
  lastSequence,
  hasMore: false,
  resyncRequired: false,
  ...over,
});

type FakeSources = { [K in keyof ViewModelSources]-?: Mock<NonNullable<ViewModelSources[K]>> };

function fakeSources(over: Partial<FakeSources> = {}): FakeSources {
  return {
    workspace: vi.fn(async () => conversationWorkspace()),
    runs: vi.fn(async () => [testRun('run-1')]),
    run: vi.fn(async () => testRunDetail({ run: testRun('run-1') })),
    steps: vi.fn(async () => [runStep('run-1-step-1', { index: 0 })]),
    failures: vi.fn(async () => []),
    question: vi.fn(async () => agentQuestion('q1')),
    events: vi.fn(async (_scope: string, _id: string, after: number) => eventPage([], after)),
    ...over,
  };
}

const reads = (sources: Partial<FakeSources>) =>
  Object.values(sources).reduce((sum, source) => sum + (source?.mock.calls.length ?? 0), 0);

/** Lets the zero-delay sync timer and the promise chains behind it run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

let stop: (() => void) | undefined;
let unwatch: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  resetViewModel();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  for (const off of unwatch) off();
  unwatch = [];
  vi.useRealTimers();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const watch = (key: string) => unwatch.push(watchScope(key));

describe('startViewModel', () => {
  it('feeds every event to the store through one subscription, and stops', () => {
    const monitor = fakeMonitor();
    const sources = fakeSources();
    stop = startViewModel(monitor, { sources });
    expect(monitor.listeners()).toBe(5);
    monitor.emit(...viewEvents(1, runScript({ steps: 2 })));
    const state = useViewModel.getState();
    expect(state.runs['run-1']?.state).toBe('running');
    expect(state.activity['c:c1']!.length).toBeGreaterThan(5);
    // Nothing is on screen: nothing was read.
    expect(reads(sources)).toBe(0);

    stop();
    stop = undefined;
    expect(monitor.listeners()).toBe(0);
    monitor.emit(
      viewEvent(500, { type: 'conversation.updated', payload: { conversationId: 'c1' } }),
    );
    expect(useViewModel.getState()).toBe(state);
  });

  it('reads a scope from REST when it comes on screen (a reload starts empty)', async () => {
    const monitor = fakeMonitor();
    const sources = fakeSources({
      workspace: vi.fn(async () =>
        conversationWorkspace({
          drafts: [skillDraft('d1')],
          runs: [agentRun('agent-run-1', { conversationId: 'c1' })],
        }),
      ),
      run: vi.fn(async () =>
        testRunDetail({ run: testRun('run-1'), cases: [testCase('case-1', { state: 'running' })] }),
      ),
      steps: vi.fn(async () => [httpStep('s1', { index: 0, status: 'running', caseId: 'case-1' })]),
      failures: vi.fn(async () => [assertion('as-1', { status: 'failed' })]),
    });
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    watch('c:c1');
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(1);
    expect(sources.workspace).toHaveBeenCalledWith('c1');
    expect(sources.runs).toHaveBeenCalledTimes(1);
    expect(sources.steps).toHaveBeenCalledWith('run-1');
    const state = useViewModel.getState();
    expect(state.maxSequence).toBeNull();
    expect(selectFocus(state, { conversationId: 'c1' })).toMatchObject({
      kind: 'failed_assertion',
      sourceSequence: null,
    });
    expect(Object.keys(state.drafts)).toEqual(['d1']);
  });

  it('reads scopes that were on screen before it started', async () => {
    const sources = fakeSources();
    watch('r:run-1');
    stop = startViewModel(fakeMonitor(), { sources });
    await settle();
    expect(sources.run).toHaveBeenCalledWith('run-1');
    expect(sources.workspace).not.toHaveBeenCalled();
    expect(useViewModel.getState().runs['run-1']?.state).toBe('running');
  });

  it('reads the scopes on screen again when the monitor says events may be missing', async () => {
    const monitor = fakeMonitor();
    const sources = fakeSources();
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    await settle();
    const before = reads(sources);

    monitor.emit(...viewEvents(1, runScript({ steps: 1 })).slice(0, 5));
    monitor.syncNeeded();
    expect(syncNeeded(useViewModel.getState())).toBe(true);
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(2);
    expect(reads(sources)).toBeGreaterThan(before);
    expect(syncNeeded(useViewModel.getState())).toBe(false);

    // Another server process answered: the same.
    monitor.bootChanged();
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(3);
  });

  it('finds a gap in the sequence itself, syncs once, and marks it settled', async () => {
    const monitor = fakeMonitor();
    const sources = {
      ...fakeSources({
        // What the lost events would have said: the run is over.
        runs: vi.fn(async () => [testRun('run-1', { state: 'completed', result: 'failed' })]),
      }),
      // A server without the event log: what was lost stays lost, REST repairs the state.
      events: undefined,
    };
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    await settle();
    const events = viewEvents(1, runScript({ steps: 3, failAt: 3, finish: true }));
    monitor.emit(...events.slice(0, 8));
    await settle();
    const before = reads(sources);

    // The connection dropped: the rest of the run never arrives, then a later event does.
    monitor.emit(
      viewEvent(500, {
        type: 'conversation.updated',
        sessionId: 'c1',
        payload: { conversationId: 'c1' },
      }),
    );
    expect(syncNeeded(useViewModel.getState())).toBe(true);
    // The monitor notices the same gap in the same tick: still one sync.
    monitor.syncNeeded();
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(2);
    expect(reads(sources)).toBe(before + 2);
    const state = useViewModel.getState();
    expect(syncNeeded(state)).toBe(false);
    expect(state.gapMarks).toHaveLength(1);
    // No result was lost: REST said how the run ended.
    expect(state.runs['run-1']).toMatchObject({ state: 'completed', result: 'failed', seq: null });
    expect(selectFocus(state, { conversationId: 'c1', runId: 'run-1' })?.kind).toBe('run_summary');
  });

  it('does not take an event it cannot read for a gap', async () => {
    const monitor = fakeMonitor();
    const sources = fakeSources();
    stop = startViewModel(monitor, { sources });
    monitor.emit(viewEvent(1, { type: 'conversation.updated', payload: { conversationId: 'c1' } }));
    monitor.emitUnknown({
      ...viewEvent(2, { type: 'conversation.updated', payload: { conversationId: 'c1' } }),
      type: 'future.event',
      payload: { anything: true },
    });
    monitor.emit(viewEvent(3, { type: 'conversation.updated', payload: { conversationId: 'c1' } }));
    await settle();
    expect(syncNeeded(useViewModel.getState())).toBe(false);
    expect(useViewModel.getState().maxSequence).toBe(3);
  });

  it('asks REST what a running step drives, only for a run on screen', async () => {
    const monitor = fakeMonitor();
    const sources = fakeSources({
      steps: vi.fn(async () => [
        httpStep('run-1-step-1', { index: 0, status: 'running', caseId: 'run-1-case-1' }),
      ]),
    });
    stop = startViewModel(monitor, { sources });
    const events = viewEvents(1, [
      ...runScript({ runId: 'run-1', steps: 0 }),
      ...runScript({ conversationId: 'c2', runId: 'run-2', steps: 0 }),
    ]);
    monitor.emit(...events);
    // The run has no step yet when the conversation comes on screen.
    sources.steps.mockResolvedValueOnce([]);
    watch('c:c1');
    await settle();
    sources.steps.mockClear();
    sources.run.mockClear();

    const step = (seq: number, runId: string, conversationId: string) =>
      viewEvent(seq, {
        type: 'run.step.updated',
        sessionId: conversationId,
        runId,
        stepId: `${runId}-step-1`,
        payload: { runId, stepId: `${runId}-step-1`, caseId: null, index: 0, status: 'running' },
      });
    monitor.emit(step(events.length + 1, 'run-2', 'c2'));
    await settle();
    expect(sources.steps).not.toHaveBeenCalled();

    monitor.emit(step(events.length + 2, 'run-1', 'c1'));
    await settle();
    expect(sources.steps).toHaveBeenCalledTimes(1);
    expect(sources.steps).toHaveBeenCalledWith('run-1');
    expect(selectFocus(useViewModel.getState(), { conversationId: 'c1' })).toMatchObject({
      kind: 'api_step',
      panel: 'api_inspector',
      target: { runId: 'run-1', stepId: 'run-1-step-1' },
      sourceSequence: events.length + 2,
    });
    // The same step again: what it drives is known, nothing is read.
    monitor.emit(
      viewEvent(events.length + 3, {
        type: 'run.evidence.added',
        sessionId: 'c1',
        runId: 'run-1',
        payload: { runId: 'run-1', evidenceId: 'e1', type: 'http_exchange' },
      }),
    );
    await settle();
    expect(sources.steps).toHaveBeenCalledTimes(1);
  });

  it('tries a failed first read again by itself, later each time, until it succeeds', async () => {
    const monitor = fakeMonitor();
    let fail = 3;
    const sources = fakeSources({
      workspace: vi.fn(async () => {
        if (fail > 0) {
          fail -= 1;
          throw new Error('offline');
        }
        return conversationWorkspace();
      }),
    });
    const later = async (ms: number) => {
      // The fake clock clamps a zero delay set inside a timer: a few ms more let it run.
      await vi.advanceTimersByTimeAsync(ms);
      await vi.advanceTimersByTimeAsync(10);
    };
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(1);
    expect(syncNeeded(useViewModel.getState())).toBe(true);
    // No event comes: the retry is due by itself, then twice as late.
    await later(SYNC_RETRY_MS);
    expect(sources.workspace).toHaveBeenCalledTimes(2);
    await later(SYNC_RETRY_MS);
    expect(sources.workspace).toHaveBeenCalledTimes(2);
    await later(SYNC_RETRY_MS);
    expect(sources.workspace).toHaveBeenCalledTimes(3);
    await later(SYNC_RETRY_MS * 4);
    expect(sources.workspace).toHaveBeenCalledTimes(4);
    expect(syncNeeded(useViewModel.getState())).toBe(false);
    // Succeeded: nothing more is read by itself.
    await later(SYNC_RETRY_MAX_MS * 2);
    expect(sources.workspace).toHaveBeenCalledTimes(4);
  });

  it('starts again when the server log ends before what was seen (restored or wiped data)', async () => {
    const monitor = fakeMonitor();
    const sources = fakeSources();
    stop = startViewModel(monitor, { sources });
    monitor.emit(...viewEvents(100, runScript({ steps: 1, finish: true })));
    expect(useViewModel.getState().maxSequence).toBeGreaterThan(100);
    // The same server again: nothing changes.
    monitor.hello(useViewModel.getState().maxSequence!);
    expect(useViewModel.getState().runs['run-1']).toBeDefined();
    // A server whose log is shorter: its new events (low sequences) must not be ignored.
    monitor.hello(3, true);
    expect(useViewModel.getState().runs).toEqual({});
    monitor.emit(...viewEvents(4, runScript({ runId: 'run-2', steps: 1 })));
    expect(useViewModel.getState().runs['run-2']?.state).toBe('running');
  });

  it('after a failed sync waits before a gap causes another, and keeps the flag', async () => {
    const monitor = fakeMonitor();
    let clock = 1_000_000;
    const sources = fakeSources({
      workspace: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    stop = startViewModel(monitor, { sources, now: () => clock });
    watch('c:c1');
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(1);

    const tick = (seq: number) =>
      viewEvent(seq, { type: 'conversation.updated', payload: { conversationId: 'c9' } });
    monitor.emit(tick(1), tick(5));
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(2);
    expect(syncNeeded(useViewModel.getState())).toBe(true);

    monitor.emit(tick(6));
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(2);

    clock += SYNC_RETRY_MS;
    sources.workspace.mockImplementation(async () => conversationWorkspace());
    monitor.emit(tick(7));
    await settle();
    expect(sources.workspace).toHaveBeenCalledTimes(3);
    expect(syncNeeded(useViewModel.getState())).toBe(false);
  });

  it('reconnecting only reads: every request the real sources make is a GET', async () => {
    const run = testRun('run-1', { state: 'waiting_for_input' });
    const fetch = fakeFetch((url) => {
      const path = new URL(url, 'http://studio.test').pathname;
      if (path === '/api/event-log') return json(eventPage([], 0));
      if (path.endsWith('/workspace')) return json(conversationWorkspace());
      if (path === '/api/test-runs') return json({ items: [run] });
      if (path.endsWith('/steps')) return json({ items: [runStep('s1')], hasMore: false });
      if (path.endsWith('/assertions')) return json({ items: [], hasMore: false });
      if (path.startsWith('/api/questions/')) return json(agentQuestion('q1'));
      return json(testRunDetail({ run, questionId: 'q1' }));
    });
    vi.stubGlobal('fetch', fetch);
    vi.useRealTimers();
    const monitor = fakeMonitor();
    stop = startViewModel(monitor, { sources: querySources });
    watch('c:c1');
    watch('r:run-1');
    monitor.emit(...viewEvents(1, runScript({ steps: 2, failAt: 1 })));
    monitor.syncNeeded();
    monitor.bootChanged();
    await vi.waitFor(() => expect(syncNeeded(useViewModel.getState())).toBe(false));
    await vi.waitFor(() => expect(useViewModel.getState().questions.q1?.status).toBe('open'));

    expect(fetch.mock.calls.length).toBeGreaterThan(8);
    const requests = fetch.mock.calls.map(([url, init]) => ({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: new URL(String(url), 'http://studio.test').pathname,
      body: init?.body ?? null,
    }));
    expect(requests.filter((request) => request.method !== 'GET' || request.body !== null)).toEqual(
      [],
    );
    for (const request of requests) {
      expect(request.path).toMatch(
        /^\/api\/(event-log|conversations\/[^/]+\/workspace|test-runs(\/[^/]+(\/(steps|assertions))?)?|questions\/[^/]+)$/,
      );
    }
  });

  it('brings the activity back from the event log when a scope comes on screen (a reload)', async () => {
    const monitor = fakeMonitor();
    const history = viewEvents(1, runScript({ steps: 3, failAt: 2 }));
    const sources = fakeSources({
      // Two pages: the first says there is more.
      events: vi.fn(async (_scope: string, _id: string, after: number) =>
        after === 0
          ? eventPage(history.slice(0, 10), 10, { hasMore: true })
          : eventPage(
              history.filter((event) => event.sequence > after),
              history.length + 40,
            ),
      ),
      run: vi.fn(async () =>
        testRunDetail({ run: testRun('run-1'), cases: [testCase('run-1-case-1')] }),
      ),
      steps: vi.fn(async () => []),
    });
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    await settle();
    expect(sources.events.mock.calls).toEqual([
      ['conversation', 'c1', 0],
      ['conversation', 'c1', 10],
    ]);
    const state = useViewModel.getState();
    // The history is on screen again, in order, and none of it counts as a hole.
    expect(state.activity['c:c1']!.map((line) => line.sequence)).toEqual(
      history
        .map((event) => event.sequence)
        .filter((seq) => state.activity['c:c1']!.some((line) => line.sequence === seq)),
    );
    expect(state.activity['c:c1']!.length).toBeGreaterThan(10);
    expect(syncNeeded(state)).toBe(false);
    expect(state.maxSequence).toBeNull();
    // What it suggests was read back, not watched: no live sequence is claimed.
    expect(selectFocus(state, { conversationId: 'c1' })).toMatchObject({
      kind: 'failed_assertion',
      target: { stepId: 'run-1-step-2', assertionId: 'run-1-as-2' },
      sourceSequence: null,
    });

    // The stream goes on after the log's end: nothing is replayed twice, nothing is a hole.
    monitor.emit(
      viewEvent(history.length + 41, {
        type: 'conversation.updated',
        sessionId: 'c1',
        payload: { conversationId: 'c1' },
      }),
    );
    await settle();
    expect(syncNeeded(useViewModel.getState())).toBe(false);
    expect(sources.events).toHaveBeenCalledTimes(2);
  });

  it('fills a gap from the event log: no lost result, no repeated line, no gap mark', async () => {
    const monitor = fakeMonitor();
    const events = viewEvents(1, runScript({ steps: 3, failAt: 3, finish: true }));
    const sources = fakeSources({
      runs: vi.fn(async () => [testRun('run-1', { state: 'completed', result: 'failed' })]),
      events: vi.fn(async (_scope: string, _id: string, after: number) =>
        eventPage(
          events.filter((event) => event.sequence > after),
          500,
        ),
      ),
    });
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    await settle();
    // The log answers the first read whole; the stream then delivers the same events again.
    monitor.emit(...events.slice(0, 8));
    await settle();
    const lines = useViewModel.getState().activity['c:c1']!;
    expect(new Set(lines.map((line) => line.id)).size).toBe(lines.length);

    // The connection dropped: the rest never arrives on the stream, then a later event does.
    monitor.emit(
      viewEvent(500, {
        type: 'conversation.updated',
        sessionId: 'c1',
        payload: { conversationId: 'c1' },
      }),
    );
    expect(syncNeeded(useViewModel.getState())).toBe(true);
    await settle();
    const state = useViewModel.getState();
    expect(syncNeeded(state)).toBe(false);
    // Read back from the log (from where the last replay stopped), so nothing is marked lost.
    expect(sources.events).toHaveBeenLastCalledWith('conversation', 'c1', 500);
    expect(state.gapMarks).toEqual([]);
    expect(state.runs['run-1']).toMatchObject({ state: 'completed', result: 'failed' });
    const after = state.activity['c:c1']!;
    expect(after.map((line) => line.sequence)).toEqual(
      [...after.map((line) => line.sequence)].sort((a, b) => a - b),
    );
    expect(new Set(after.map((line) => line.id)).size).toBe(after.length);
  });

  it('replays a later gap from the last live event, not from where the last replay stopped', async () => {
    const monitor = fakeMonitor();
    const tick = (seq: number) =>
      viewEvent(seq, {
        type: 'conversation.updated',
        sessionId: 'c1',
        payload: { conversationId: 'c1' },
      });
    const sources = fakeSources({
      // The first read: the log has events up to 10, delivered live as well.
      events: vi.fn(async (_scope: string, _id: string, after: number) =>
        eventPage([], Math.max(after, 10)),
      ),
    });
    stop = startViewModel(monitor, { sources });
    monitor.emit(tick(10));
    watch('c:c1');
    await settle();
    expect(sources.events).toHaveBeenLastCalledWith('conversation', 'c1', 0);
    // A long live session: events 11-40 arrive in order.
    for (let seq = 11; seq <= 40; seq += 1) monitor.emit(tick(seq));
    // Then 41-44 are lost: the replay starts after 40, and nothing is marked lost.
    monitor.emit(tick(45));
    await settle();
    expect(sources.events).toHaveBeenLastCalledWith('conversation', 'c1', 40);
    expect(useViewModel.getState().gapMarks).toEqual([]);
  });

  it('falls back to REST alone when the log cannot serve the gap', async () => {
    const monitor = fakeMonitor();
    const sources = fakeSources({
      events: vi.fn(async (_scope: string, _id: string, after: number) =>
        eventPage([], Math.max(after, 9), { resyncRequired: true }),
      ),
    });
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    await settle();
    const tick = (seq: number) =>
      viewEvent(seq, {
        type: 'conversation.updated',
        sessionId: 'c1',
        payload: { conversationId: 'c1' },
      });
    monitor.emit(tick(1), tick(9));
    await settle();
    const state = useViewModel.getState();
    expect(syncNeeded(state)).toBe(false);
    expect(state.gapMarks).toHaveLength(1);
    expect(sources.workspace).toHaveBeenCalledTimes(2);
  });

  it('does not ask REST what a step drives or who drives a run when the event says so', async () => {
    const monitor = fakeMonitor();
    const sources = fakeSources({ steps: vi.fn(async () => []) });
    stop = startViewModel(monitor, { sources });
    watch('c:c1');
    await settle();
    sources.steps.mockClear();
    sources.run.mockClear();
    monitor.emit(...viewEvents(1, runScript({ steps: 2 })));
    await settle();
    expect(sources.steps).not.toHaveBeenCalled();
    expect(sources.run).not.toHaveBeenCalled();
    expect(selectFocus(useViewModel.getState(), { conversationId: 'c1' })).toMatchObject({
      kind: 'api_step',
      target: { runId: 'run-1', stepId: 'run-1-step-2' },
    });
  });
});
