import {
  DEFAULT_PARALLEL_POLICY,
  type ExecutionEvent,
  type ExecutionEventInput,
  type GraphCounts,
} from '@studio/contracts';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { call, json, withFetch } from '../test/fetch';
import {
  CONV,
  GRAPH,
  graphTask,
  liveTask,
  liveView,
  taskGraph,
  viewSuggestion,
} from '../test/graphs';
import { viewEvent } from '../test/viewmodel';
import {
  applyGraph,
  createGraphsApi,
  foldGraphActivity,
  graphKeys,
  liveGraphsForEvent,
  staleGraphKeysForEvent,
  startGraphSync,
  useGraphActivity,
} from './graphs';

const apiWith = withFetch(createGraphsApi);

const counts = (running: number): GraphCounts => ({
  total: 3 + running,
  pending: 3,
  ready: 0,
  running,
  waitingForInput: 0,
  completed: 0,
  failed: 0,
  cancelled: 0,
  skipped: 0,
  blocked: 0,
});

const graphUpdated = (sequence: number, revision: number, running: number, graphId = GRAPH) =>
  viewEvent(sequence, {
    type: 'graph.updated',
    sessionId: CONV,
    payload: {
      graphId,
      conversationId: CONV,
      status: 'running',
      revision,
      counts: counts(running),
    },
  } as ExecutionEventInput);

const taskUpdated = (sequence: number, revision: number) =>
  viewEvent(sequence, {
    type: 'graph.task.updated',
    sessionId: CONV,
    payload: {
      graphId: GRAPH,
      conversationId: CONV,
      taskId: 'ui',
      status: 'running',
      waitingOn: null,
      reasonCode: null,
      attempt: 1,
      agentId: 'agent-ui',
      agentRunId: 'ar-ui',
      testRunId: 'tr-ui',
      questionId: null,
      verdict: null,
      revision,
    },
  } as ExecutionEventInput);

const toolPayload = (n: number) => ({
  conversationId: CONV,
  messageId: null,
  runId: 'ar-ui',
  toolUseId: `tu-${n}`,
  tool: 'browser.click',
  summary: 'tıkla',
});

function fakeMonitor() {
  const listeners = {
    event: new Set<(event: ExecutionEvent) => void>(),
    sync: new Set<() => void>(),
    boot: new Set<() => void>(),
  };
  const subscribe =
    <T>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => void set.delete(listener);
    };
  return {
    monitor: {
      onEvent: subscribe(listeners.event),
      onSyncNeeded: subscribe(listeners.sync),
      onBootChanged: subscribe(listeners.boot),
    } as unknown as Parameters<typeof startGraphSync>[0],
    emit: (event: ExecutionEvent) => listeners.event.forEach((listener) => listener(event)),
    sync: () => listeners.sync.forEach((listener) => listener()),
  };
}

beforeEach(() => useConnection.setState({ ...initialConnectionState, health: 'ok' }));
afterEach(() => {
  vi.useRealTimers();
  useConnection.setState(initialConnectionState);
  useGraphActivity.setState({ byConversation: {} }, true);
});

describe('graphs api', () => {
  it('reads the planned routes and validates against the contract', async () => {
    const graph = taskGraph([graphTask('ui')]);
    const list = apiWith(() => json({ items: [graph] }));
    await expect(list.api.list(CONV)).resolves.toEqual({ items: [graph] });
    expect(call(list.fetch)).toMatchObject({
      url: `/api/conversations/${CONV}/graphs`,
      method: 'GET',
    });

    const detail = apiWith(() => json(graph));
    await detail.api.get(GRAPH);
    expect(call(detail.fetch).url).toBe(`/api/graphs/${GRAPH}`);

    const live = apiWith(() => json(liveView(graph, [liveTask('ui')])));
    await live.api.live(GRAPH);
    expect(call(live.fetch).url).toBe(`/api/graphs/${GRAPH}/live`);

    const view = apiWith(() => json(viewSuggestion()));
    await view.api.workspaceView(CONV);
    expect(call(view.fetch).url).toBe(`/api/conversations/${CONV}/workspace-view`);
  });

  it('starts and cancels a graph with POST, and reads the parallel policy (paket A)', async () => {
    const graph = taskGraph([graphTask('ui')]);
    const start = apiWith(() => json(graph));
    await start.api.start(GRAPH);
    expect(call(start.fetch)).toMatchObject({ url: `/api/graphs/${GRAPH}/start`, method: 'POST' });
    const cancel = apiWith(() => json({ ...graph, status: 'cancelled' }));
    await expect(cancel.api.cancel(GRAPH)).resolves.toMatchObject({ status: 'cancelled' });
    expect(call(cancel.fetch)).toMatchObject({
      url: `/api/graphs/${GRAPH}/cancel`,
      method: 'POST',
    });
    const policy = apiWith(() => json(DEFAULT_PARALLEL_POLICY));
    await expect(policy.api.policy()).resolves.toEqual(DEFAULT_PARALLEL_POLICY);
    expect(call(policy.fetch).url).toBe('/api/graph-policy');
  });

  it('a write answer becomes the cached graph unless the cache is already newer', () => {
    const client = new QueryClient();
    const graph = taskGraph([graphTask('ui')], { revision: 4 });
    applyGraph(graph, client);
    expect(client.getQueryData(graphKeys.detail(GRAPH))).toEqual(graph);
    applyGraph({ ...graph, revision: 2, status: 'planned' }, client);
    expect(client.getQueryData<{ revision: number }>(graphKeys.detail(GRAPH))?.revision).toBe(4);
  });

  it('refuses a live view that breaks the contract (a percentage is not a field)', async () => {
    const graph = taskGraph([graphTask('ui')]);
    const bad = { ...liveView(graph, [liveTask('ui')]), revision: 0 };
    const live = apiWith(() => json(bad));
    await expect(live.api.live(GRAPH)).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});

describe('graph events', () => {
  it('names what each event made stale and skips a revision the cache already has', () => {
    const client = new QueryClient();
    const created = viewEvent(5, {
      type: 'graph.created',
      sessionId: CONV,
      payload: { graphId: GRAPH, conversationId: CONV, taskCount: 3, issueCount: 0 },
    } as ExecutionEventInput);
    expect(staleGraphKeysForEvent(created, client)).toEqual([graphKeys.list(CONV)]);
    expect(staleGraphKeysForEvent(graphUpdated(6, 4, 1), client)).toEqual([
      graphKeys.detail(GRAPH),
      graphKeys.live(GRAPH),
      graphKeys.list(CONV),
    ]);

    const graph = taskGraph([graphTask('ui')], { revision: 4 });
    client.setQueryData(graphKeys.detail(GRAPH), graph);
    client.setQueryData(graphKeys.live(GRAPH), liveView(graph, [liveTask('ui')]));
    // The copies already have revision 4: an event of revision 4 (or older) changes nothing.
    expect(staleGraphKeysForEvent(taskUpdated(7, 4), client)).toEqual([]);
    expect(staleGraphKeysForEvent(taskUpdated(8, 3), client)).toEqual([]);
    expect(staleGraphKeysForEvent(taskUpdated(9, 5), client)).toEqual([
      graphKeys.detail(GRAPH),
      graphKeys.live(GRAPH),
    ]);
  });

  it('finds the live views a tool or evidence event belongs to', () => {
    const client = new QueryClient();
    const graph = taskGraph([graphTask('ui'), graphTask('api')]);
    client.setQueryData(
      graphKeys.live(GRAPH),
      liveView(graph, [
        liveTask('ui', { agentRunId: 'ar-ui', testRunId: 'tr-ui', status: 'running' }),
        liveTask('api'),
      ]),
    );
    const tool = viewEvent(3, {
      type: 'tool.started',
      payload: toolPayload(1),
    } as unknown as ExecutionEventInput);
    expect(liveGraphsForEvent(tool, client)).toEqual([GRAPH]);
    const other = { ...tool, agentRunId: 'ar-other' } as ExecutionEvent;
    expect(liveGraphsForEvent(other, client)).toEqual([]);
    const evidence = { ...tool, type: 'run.evidence.added', agentRunId: null, testRunId: 'tr-ui' };
    expect(liveGraphsForEvent(evidence as unknown as ExecutionEvent, client)).toEqual([GRAPH]);
  });

  it('follows the newest graph of a conversation and how many tasks ran at once', () => {
    let state = { byConversation: {} };
    state = foldGraphActivity(state, graphUpdated(10, 2, 1));
    state = foldGraphActivity(state, graphUpdated(11, 3, 2));
    state = foldGraphActivity(state, graphUpdated(12, 4, 1));
    expect(state.byConversation).toMatchObject({
      [CONV]: { graphId: GRAPH, running: 1, peakRunning: 2, revision: 4, seq: 12 },
    });
    // A replayed (older) event and an update of another graph change nothing.
    expect(foldGraphActivity(state, graphUpdated(11, 3, 3))).toBe(state);
    expect(foldGraphActivity(state, graphUpdated(13, 9, 4, 'graph-old'))).toBe(state);
    // A new graph replaces it.
    const created = viewEvent(14, {
      type: 'graph.created',
      sessionId: CONV,
      payload: { graphId: 'graph-2', conversationId: CONV, taskCount: 2, issueCount: 0 },
    } as ExecutionEventInput);
    expect(foldGraphActivity(state, created).byConversation[CONV]).toMatchObject({
      graphId: 'graph-2',
      status: 'planned',
      peakRunning: 0,
    });
  });
});

describe('graph sync', () => {
  it('drops the read on its way before reading again (cancel, then invalidate)', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const signals: AbortSignal[] = [];
    void client
      .fetchQuery({
        queryKey: graphKeys.live(GRAPH),
        queryFn: ({ signal }) => {
          signals.push(signal);
          return new Promise(() => undefined);
        },
      })
      .catch(() => undefined);
    const { monitor, emit } = fakeMonitor();
    const stop = startGraphSync(monitor, client);
    const cancel = vi.spyOn(client, 'cancelQueries');
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    emit(taskUpdated(20, 9));
    expect(cancel).toHaveBeenCalledWith({ queryKey: graphKeys.live(GRAPH) });
    expect(invalidate).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: graphKeys.live(GRAPH) }),
    );
    expect(signals[0]!.aborted).toBe(true);
    stop();
  });

  it('feeds the activity store and reads a live view at most once per window on tool events', async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const graph = taskGraph([graphTask('ui')]);
    client.setQueryData(
      graphKeys.live(GRAPH),
      liveView(graph, [liveTask('ui', { agentRunId: 'ar-ui', status: 'running' })]),
    );
    const { monitor, emit, sync } = fakeMonitor();
    const stop = startGraphSync(monitor, client, 1000);
    const cancel = vi.spyOn(client, 'cancelQueries');

    emit(graphUpdated(30, 9, 2));
    expect(useGraphActivity.getState().byConversation[CONV]).toMatchObject({ peakRunning: 2 });

    cancel.mockClear();
    const tool = (sequence: number) =>
      viewEvent(sequence, {
        type: 'tool.completed',
        payload: toolPayload(sequence),
      } as unknown as ExecutionEventInput);
    emit(tool(31));
    emit(tool(32));
    emit(tool(33));
    expect(cancel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    // The burst's last one is not lost: one more read when the window closes.
    expect(cancel).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cancel).toHaveBeenCalledTimes(2);

    cancel.mockClear();
    sync();
    expect(cancel).toHaveBeenCalledWith({ queryKey: graphKeys.all });
    stop();
  });
});
