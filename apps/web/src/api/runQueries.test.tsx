import type { ExecutionEvent } from '@studio/contracts';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import {
  assertion,
  environment,
  evidence,
  runEvent,
  runInstruction,
  runStep,
  testRun,
  testRunDetail,
} from '../test/runs';
import { ApiClientError } from './client';
import { environmentsApi } from './environments';
import { evidenceApi } from './evidence';
import { queryClient } from './queries';
import {
  readAllAssertions,
  readAllSteps,
  runKeys,
  staleRunKeysForEvent,
  startRunSync,
  useEnvironments,
  useEvidence,
  useRunAssertions,
  useRunEvidence,
  useRunInstructions,
  useRunSteps,
  useTestRun,
  useTestRuns,
  isRetryableRead,
  runReadRetry,
  runReportKey,
  RUN_REPORT_WINDOW_MS,
  RUN_SYNC_WINDOW_MS,
} from './runQueries';
import { testRunsApi } from './testRuns';

function fakeMonitor() {
  const listeners = {
    event: new Set<(event: ExecutionEvent) => void>(),
    sync: new Set<() => void>(),
    boot: new Set<() => void>(),
  };
  const subscribe =
    <T,>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => void set.delete(listener);
    };
  return {
    listeners,
    monitor: {
      onEvent: subscribe(listeners.event),
      onSyncNeeded: subscribe(listeners.sync),
      onBootChanged: subscribe(listeners.boot),
    } as unknown as Parameters<typeof startRunSync>[0],
    emit: (value: ExecutionEvent) => listeners.event.forEach((listener) => listener(value)),
  };
}

const online = () =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });

beforeEach(online);
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  useConnection.setState(initialConnectionState);
});

const under = (key: readonly unknown[], parent: readonly unknown[]) =>
  parent.every((part, index) => key[index] === part);

describe('run query keys', () => {
  it('nests every key under `runs`, and a run`s lists under the run', () => {
    for (const key of [
      runKeys.list('c1', 20),
      runKeys.detail('r'),
      runKeys.steps('r', { caseId: 'c' }),
      runKeys.assertions('r', { status: 'failed' }),
      runKeys.runEvidence('r', { type: 'screenshot' }),
      runKeys.instructions('r'),
      runKeys.evidence('e'),
      runKeys.evidenceContent('e', 'json'),
      runKeys.environments,
    ]) {
      expect(under(key, runKeys.all)).toBe(true);
    }
    expect(under(runKeys.steps('r', { caseId: 'c' }), runKeys.stepLists('r'))).toBe(true);
    expect(under(runKeys.stepLists('r'), runKeys.run('r'))).toBe(true);
    expect(under(runKeys.assertions('r'), runKeys.assertionLists('r'))).toBe(true);
    expect(under(runKeys.runEvidence('r'), runKeys.evidenceLists('r'))).toBe(true);
    expect(under(runKeys.instructions('r'), runKeys.run('r'))).toBe(true);
    expect(under(runKeys.evidenceContent('e', 'file'), runKeys.evidence('e'))).toBe(true);
    expect(under(runKeys.detail('r'), runKeys.details)).toBe(true);
    // A detail is not below another run, a list or the run's own subtree.
    expect(under(runKeys.detail('r'), runKeys.run('r'))).toBe(false);
    expect(under(runKeys.steps('r2'), runKeys.run('r'))).toBe(false);
    expect(under(runKeys.detail('list'), runKeys.lists)).toBe(false);
    // A run named like a branch cannot collide with it.
    expect(under(runKeys.evidence('x'), runKeys.run('evidence'))).toBe(false);
  });
});

describe('run hooks', () => {
  it('reads the run list and one run', async () => {
    const list = vi.spyOn(testRunsApi, 'list').mockResolvedValue({ items: [testRun('r1')] });
    const get = vi.spyOn(testRunsApi, 'get').mockResolvedValue(testRunDetail());
    const runs = renderHook(() => useTestRuns({ conversationId: 'c1' }));
    const run = renderHook(() => useTestRun('run-1'));
    await waitFor(() => expect(runs.result.current.data?.items).toHaveLength(1));
    await waitFor(() => expect(run.result.current.data?.run.id).toBe('run-1'));
    // Every read is given the query's signal, so a read nobody waits for is cut off.
    const read = { signal: expect.any(AbortSignal) };
    expect(list).toHaveBeenCalledWith({ conversationId: 'c1', limit: undefined }, read);
    expect(get).toHaveBeenCalledWith('run-1', read);
  });

  it('reads steps and assertions to the last page', async () => {
    const steps = vi
      .spyOn(testRunsApi, 'steps')
      .mockResolvedValueOnce({
        items: [runStep('s0', { index: 0 }), runStep('s1', { index: 1 })],
        hasMore: true,
      })
      .mockResolvedValueOnce({ items: [runStep('s2', { index: 2 })], hasMore: false });
    const assertions = vi
      .spyOn(testRunsApi, 'assertions')
      .mockResolvedValueOnce({ items: [assertion('a1')], hasMore: true })
      .mockResolvedValueOnce({ items: [assertion('a2')], hasMore: false });
    const stepsHook = renderHook(() => useRunSteps('run-1', { caseId: 'case-1' }));
    const assertionsHook = renderHook(() => useRunAssertions('run-1', { status: 'failed' }));
    await waitFor(() =>
      expect(stepsHook.result.current.data?.map((step) => step.id)).toEqual(['s0', 's1', 's2']),
    );
    await waitFor(() =>
      expect(assertionsHook.result.current.data?.map((item) => item.id)).toEqual(['a1', 'a2']),
    );
    expect(steps.mock.calls.map(([, params]) => params?.after)).toEqual([undefined, 1]);
    expect(steps.mock.calls[0]![1]).toMatchObject({ caseId: 'case-1' });
    expect(assertions.mock.calls.map(([, params]) => params?.after)).toEqual([undefined, 'a1']);
    expect(assertions.mock.calls[1]![1]).toMatchObject({ status: 'failed' });
  });

  it('stops paging when a page is empty or the server never says it is done', async () => {
    const empty = vi.spyOn(testRunsApi, 'steps').mockResolvedValue({ items: [], hasMore: true });
    await expect(readAllSteps('r')).resolves.toEqual([]);
    expect(empty).toHaveBeenCalledTimes(1);
    const endless = vi
      .spyOn(testRunsApi, 'assertions')
      .mockImplementation(async () => ({ items: [assertion()], hasMore: true }));
    await readAllAssertions('r');
    expect(endless.mock.calls.length).toBeLessThanOrEqual(25);
  });

  it('reads evidence lists, one piece of evidence, instructions and environments', async () => {
    const runEvidence = vi
      .spyOn(testRunsApi, 'evidence')
      .mockResolvedValue({ items: [evidence('e1')] });
    vi.spyOn(evidenceApi, 'get').mockResolvedValue(evidence('e1'));
    vi.spyOn(testRunsApi, 'instructions').mockResolvedValue({ items: [runInstruction()] });
    vi.spyOn(environmentsApi, 'list').mockResolvedValue({ items: [environment()] });
    const list = renderHook(() => useRunEvidence('run-1', { stepId: 's1' }));
    const one = renderHook(() => useEvidence('e1'));
    const instructions = renderHook(() => useRunInstructions('run-1'));
    const environments = renderHook(() => useEnvironments());
    await waitFor(() => expect(list.result.current.data).toHaveLength(1));
    await waitFor(() => expect(one.result.current.data?.id).toBe('e1'));
    await waitFor(() => expect(instructions.result.current.data).toHaveLength(1));
    await waitFor(() => expect(environments.result.current.data).toHaveLength(1));
    expect(runEvidence).toHaveBeenCalledWith(
      'run-1',
      { caseId: undefined, stepId: 's1', type: undefined, after: undefined, limit: 200 },
      { signal: expect.any(AbortSignal) },
    );
  });

  it('stays idle without an id and while the server is unreachable', async () => {
    const get = vi.spyOn(testRunsApi, 'get').mockResolvedValue(testRunDetail());
    const steps = vi.spyOn(testRunsApi, 'steps');
    const none = renderHook(() => [useTestRun(null), useRunSteps(null), useEvidence(null)]);
    expect(none.result.current.map((query) => query.fetchStatus)).toEqual(['idle', 'idle', 'idle']);
    useConnection.setState(initialConnectionState);
    const offline = renderHook(() => useTestRun('run-1'));
    expect(offline.result.current.fetchStatus).toBe('idle');
    expect(get).not.toHaveBeenCalled();
    expect(steps).not.toHaveBeenCalled();
  });

  it('tries a failed read of a run and of the run list again a bounded number of times', async () => {
    const get = vi.spyOn(testRunsApi, 'get').mockRejectedValue(new Error('yok'));
    const list = vi
      .spyOn(testRunsApi, 'list')
      .mockRejectedValue(new ApiClientError('network', 'ulaşılamadı'));
    const run = renderHook(() => useTestRun('run-1'));
    const runs = renderHook(() => useTestRuns());
    await waitFor(() => expect(run.result.current.isError).toBe(true));
    await waitFor(() => expect(runs.result.current.isError).toBe(true));
    expect(get).toHaveBeenCalledTimes(1 + runReadRetry.retries);
    expect(list).toHaveBeenCalledTimes(1 + runReadRetry.retries);
  });

  it('a retry that succeeds is not an error: the run is read', async () => {
    const get = vi
      .spyOn(testRunsApi, 'get')
      .mockRejectedValueOnce(new ApiClientError('http', 'HTTP 502', { status: 502 }))
      .mockResolvedValue(testRunDetail());
    const { result } = renderHook(() => useTestRun('run-1'));
    await waitFor(() => expect(result.current.data?.run.id).toBe('run-1'));
    expect(result.current.isError).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('does not ask again for what the server refused, and other reads do not retry', async () => {
    const missing = new ApiClientError('api', 'yok', { status: 404, code: 'not_found' });
    expect(isRetryableRead(missing)).toBe(false);
    expect(isRetryableRead(new ApiClientError('timeout', 'süre'))).toBe(true);
    expect(isRetryableRead(new ApiClientError('api', 'iç', { status: 500 }))).toBe(true);
    const get = vi.spyOn(testRunsApi, 'get').mockRejectedValue(missing);
    const steps = vi.spyOn(testRunsApi, 'steps').mockRejectedValue(new Error('yok'));
    const run = renderHook(() => useTestRun('run-1'));
    const list = renderHook(() => useRunSteps('run-1'));
    await waitFor(() => expect(run.result.current.isError).toBe(true));
    await waitFor(() => expect(list.result.current.isError).toBe(true));
    expect(get).toHaveBeenCalledTimes(1);
    expect(steps).toHaveBeenCalledTimes(1);
  });

  it('cuts off a read that was replaced', async () => {
    const signals: AbortSignal[] = [];
    const get = vi.spyOn(testRunsApi, 'get').mockResolvedValueOnce(testRunDetail());
    const { result } = renderHook(() => useTestRun('run-1'));
    await waitFor(() => expect(result.current.data).toBeDefined());
    get.mockImplementation((_id, read) => {
      signals.push(read!.signal!);
      return new Promise(() => {});
    });
    // A run event invalidates; the next one replaces the read that is still under way.
    void queryClient.invalidateQueries({ queryKey: runKeys.detail('run-1') });
    await waitFor(() => expect(signals).toHaveLength(1));
    void queryClient.invalidateQueries({ queryKey: runKeys.detail('run-1') });
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
  });
});

describe('staleRunKeysForEvent', () => {
  const keys = (input: Parameters<typeof runEvent>[0]) => staleRunKeysForEvent(runEvent(input));

  it('a narrative event makes exactly that run`s narrative stale', () => {
    expect(
      keys({
        type: 'report.narrative.updated',
        payload: { testRunId: 'r', status: 'ready', generatedAt: null, model: 'alpha' },
      }),
    ).toEqual([[...runKeys.summary('r'), 'narrative']]);
  });

  it('names what each run event makes stale', () => {
    expect(keys({ type: 'run.created', payload: { runId: 'r', conversationId: 'c' } })).toEqual([
      runKeys.lists,
    ]);
    expect(
      keys({
        type: 'run.state',
        payload: {
          runId: 'r',
          conversationId: 'c',
          state: 'paused',
          pausePending: false,
          result: null,
        },
      }),
    ).toEqual([runKeys.detail('r'), runKeys.run('r'), runKeys.lists]);
    expect(
      keys({
        type: 'run.case.updated',
        payload: { runId: 'r', caseId: 'c', state: 'finished', result: 'failed' },
      }),
    ).toEqual([runKeys.detail('r'), runKeys.summary('r'), runKeys.lists]);
    expect(
      keys({
        type: 'run.step.updated',
        payload: { runId: 'r', stepId: 's', caseId: null, index: 3, status: 'running' },
      }),
    ).toEqual([runKeys.stepLists('r'), runKeys.detail('r'), runKeys.summary('r')]);
    expect(
      keys({
        type: 'run.assertion.recorded',
        payload: { runId: 'r', caseId: 'c', assertionId: 'a', status: 'failed' },
      }),
    ).toEqual([runKeys.assertionLists('r'), runKeys.detail('r'), runKeys.summary('r')]);
    expect(
      keys({
        type: 'run.evidence.added',
        payload: { runId: 'r', evidenceId: 'e', type: 'screenshot' },
      }),
    ).toEqual([
      runKeys.evidenceLists('r'),
      runKeys.stepLists('r'),
      runKeys.assertionLists('r'),
      runKeys.summary('r'),
    ]);
    // A state change reaches the summary through the run's own branch.
    expect(runKeys.summary('r').slice(0, 3)).toEqual([...runKeys.run('r')]);
    expect(
      keys({
        type: 'run.instruction',
        payload: { runId: 'r', instructionId: 'i', status: 'delivered' },
      }),
    ).toEqual([runKeys.instructions('r')]);
    expect(keys({ type: 'environment.changed', payload: { environmentId: 'e' } })).toEqual([
      runKeys.environments,
    ]);
    // K-466: the event knows the conversation only.
    expect(keys({ type: 'run.queue', payload: { conversationId: 'c', queue: null } })).toEqual([
      runKeys.details,
    ]);
  });

  it('refreshes only the run a question event names, and no run when it names none', () => {
    expect(
      keys({
        type: 'question.asked',
        payload: { questionId: 'q', conversationId: 'c', messageId: 'm', testRunId: 'r' },
      }),
    ).toEqual([runKeys.detail('r'), runKeys.lists]);
    expect(
      keys({
        type: 'question.answered',
        payload: { questionId: 'q', conversationId: 'c', status: 'dismissed', testRunId: 'r' },
      }),
    ).toEqual([runKeys.detail('r'), runKeys.lists]);
    expect(
      keys({
        type: 'question.asked',
        payload: { questionId: 'q', conversationId: 'c', messageId: 'm', testRunId: null },
      }),
    ).toEqual([]);
  });

  it('K-462: an answer or a task graph that ended, or a new answer: what the request came to', () => {
    const answer = { conversationId: 'c', messageId: 'm', agentId: null, agentRunId: null };
    const error = { code: 'network' as const, message: 'Bağlantı koptu.', retryable: true };
    const over = [runKeys.details];
    expect(
      keys({
        type: 'message.started',
        payload: { ...answer, replyTo: null, providerKind: 'claude-local' },
      }),
    ).toEqual(over);
    expect(
      keys({ type: 'message.completed', payload: { ...answer, stopReason: null, usage: null } }),
    ).toEqual(over);
    expect(keys({ type: 'message.failed', payload: { ...answer, error } })).toEqual(over);
    expect(keys({ type: 'message.cancelled', payload: { ...answer, reason: 'user' } })).toEqual(
      over,
    );
    expect(
      keys({
        type: 'message.created',
        payload: { conversationId: 'c', messageId: 'm', role: 'user' },
      }),
    ).toEqual([]);
    const counts = {
      total: 1,
      pending: 0,
      ready: 0,
      running: 0,
      waitingForInput: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
      blocked: 0,
    };
    const graph = (
      status: 'running' | 'waiting_for_input' | 'completed' | 'cancelled' | 'failed',
    ) =>
      keys({
        type: 'graph.updated',
        payload: { graphId: 'g', conversationId: 'c', status, revision: 1, counts },
      });
    for (const status of ['completed', 'cancelled', 'failed'] as const)
      expect(graph(status), status).toEqual(over);
    for (const status of ['running', 'waiting_for_input'] as const)
      expect(graph(status), status).toEqual([]);
  });

  it('ignores the old draft events, which are never published, and unrelated events', () => {
    expect(keys({ type: 'run.paused', payload: {} })).toEqual([]);
    expect(keys({ type: 'run.resumed', payload: {} })).toEqual([]);
    expect(keys({ type: 'run.cancelled', payload: {} })).toEqual([]);
    expect(keys({ type: 'run.completed', payload: { verdict: 'passed' } })).toEqual([]);
    expect(keys({ type: 'assertion.failed', payload: { evidenceId: 'e', summary: 's' } })).toEqual(
      [],
    );
    expect(keys({ type: 'evidence.created', payload: { evidenceId: 'e' } })).toEqual([]);
    expect(keys({ type: 'user.input.required', payload: { requestId: 'q' } })).toEqual([]);
    expect(keys({ type: 'skill.changed', payload: { name: 's', revision: 1 } })).toEqual([]);
    expect(keys({ type: 'conversation.created', payload: { conversationId: 'c' } })).toEqual([]);
  });
});

describe('startRunSync', () => {
  const seeded = () => {
    const client = new QueryClient();
    const all = [
      runKeys.list(),
      runKeys.detail('r1'),
      runKeys.detail('r2'),
      runKeys.steps('r1'),
      runKeys.assertions('r1'),
      runKeys.runEvidence('r1'),
      runKeys.instructions('r1'),
      runKeys.steps('r2'),
      runKeys.evidence('e1'),
      runKeys.evidenceContent('e1', 'file'),
      runKeys.environments,
    ];
    for (const key of all) client.setQueryData(key, 'seeded');
    const stale = () =>
      all.filter((key) => client.getQueryState(key)?.isInvalidated === true).map((key) => key);
    return { client, stale, all };
  };

  it('invalidates exactly what an event made stale', () => {
    const { client, stale } = seeded();
    const { monitor, emit } = fakeMonitor();
    startRunSync(monitor, client);
    emit(
      runEvent({
        type: 'run.step.updated',
        payload: { runId: 'r1', stepId: 's', caseId: null, index: 0, status: 'succeeded' },
      }),
    );
    expect(stale()).toEqual([runKeys.detail('r1'), runKeys.steps('r1')]);
  });

  it('refreshes the whole run when its state changes, and only the named run on a question', () => {
    const { client, stale } = seeded();
    const { monitor, emit } = fakeMonitor();
    startRunSync(monitor, client);
    emit(
      runEvent({
        type: 'run.state',
        payload: {
          runId: 'r1',
          conversationId: null,
          state: 'cancelled',
          pausePending: false,
          result: null,
        },
      }),
    );
    expect(stale()).toEqual([
      runKeys.list(),
      runKeys.detail('r1'),
      runKeys.steps('r1'),
      runKeys.assertions('r1'),
      runKeys.runEvidence('r1'),
      runKeys.instructions('r1'),
    ]);
    emit(
      runEvent({
        type: 'question.asked',
        payload: { questionId: 'q', conversationId: 'c', messageId: 'm', testRunId: 'r2' },
      }),
    );
    expect(stale()).toContainEqual(runKeys.detail('r2'));
    expect(stale()).not.toContainEqual(runKeys.steps('r2'));
  });

  it('K-462: reads every open run again, and nothing else, when an answer ends', () => {
    const { client, stale } = seeded();
    const { monitor, emit } = fakeMonitor();
    startRunSync(monitor, client);
    emit(
      runEvent({
        type: 'message.completed',
        payload: {
          conversationId: 'c',
          messageId: 'm',
          agentId: null,
          agentRunId: null,
          stopReason: null,
          usage: null,
        },
      }),
    );
    expect(stale()).toEqual([runKeys.detail('r1'), runKeys.detail('r2')]);
  });

  it('invalidates everything but evidence files on a resync and on a new server process', () => {
    for (const cue of ['sync', 'boot'] as const) {
      const { client, stale, all } = seeded();
      const { monitor, listeners } = fakeMonitor();
      startRunSync(monitor, client);
      listeners[cue].forEach((listener) => listener());
      expect(stale()).toEqual(all.filter((key) => key[3] !== 'content'));
    }
  });

  it('does nothing for an old draft event, and nothing after it is stopped', () => {
    const { client, stale } = seeded();
    const { monitor, emit, listeners } = fakeMonitor();
    const stop = startRunSync(monitor, client);
    emit(runEvent({ type: 'run.completed', payload: { verdict: 'passed' } }));
    expect(stale()).toEqual([]);
    stop();
    expect(listeners.event.size + listeners.sync.size + listeners.boot.size).toBe(0);
    emit(runEvent({ type: 'run.created', payload: { runId: 'r', conversationId: null } }));
    expect(stale()).toEqual([]);
  });

  it('coalesces a burst of events of one run into one read now and one after the window', () => {
    vi.useFakeTimers();
    try {
      const { client } = seeded();
      const { monitor, emit } = fakeMonitor();
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      const stop = startRunSync(monitor, client);
      const step = (index: number, runId = 'r1') =>
        emit(
          runEvent({
            type: 'run.step.updated',
            payload: { runId, stepId: `s${index}`, caseId: null, index, status: 'succeeded' },
          }),
        );
      // The report has its own pace (the next test).
      const calls = () =>
        invalidate.mock.calls.filter(([filters]) => filters?.queryKey?.[4] !== 'report');
      const keysOf = () => calls().map(([filters]) => filters?.queryKey);

      step(0);
      // The first event is not held back. A step names three keys: the step lists, the run's
      // detail and its summary.
      const keys = (runId: string) => [
        runKeys.stepLists(runId),
        runKeys.detail(runId),
        runKeys.summary(runId),
      ];
      expect(keysOf()).toEqual(keys('r1'));
      for (let index = 1; index <= 20; index += 1) step(index);
      expect(calls()).toHaveLength(3);
      // Another run has its own window.
      step(0, 'r2');
      expect(calls()).toHaveLength(6);

      vi.advanceTimersByTime(RUN_SYNC_WINDOW_MS);
      // Twenty events became one more read of each key of r1; r2 was not named again.
      expect(keysOf().slice(6)).toEqual(keys('r1'));
      vi.advanceTimersByTime(RUN_SYNC_WINDOW_MS * 4);
      expect(calls()).toHaveLength(9);

      // Stopped inside a window: the pending read is dropped with it.
      step(21);
      step(22);
      stop();
      vi.advanceTimersByTime(RUN_SYNC_WINDOW_MS * 4);
      expect(calls()).toHaveLength(12);
    } finally {
      vi.useRealTimers();
    }
  });

  it('K-430: a working run’s report is read at its own, slower pace and never cut off; the end of the run does not wait', async () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient();
      const { monitor, emit } = fakeMonitor();
      const answers: (() => void)[] = [];
      const signals: AbortSignal[] = [];
      const observer = new QueryObserver(client, {
        queryKey: runReportKey('r1'),
        queryFn: ({ signal }) => {
          signals.push(signal);
          return new Promise<string>((resolve) => answers.push(() => resolve('rapor')));
        },
      });
      const unsubscribe = observer.subscribe(() => undefined);
      const settle = async () => {
        answers.at(-1)!();
        await vi.advanceTimersByTimeAsync(0);
      };
      await settle();
      expect(signals).toHaveLength(1);
      const stop = startRunSync(monitor, client);
      const step = () =>
        emit(
          runEvent({
            type: 'run.step.updated',
            payload: { runId: 'r1', stepId: 's', caseId: null, index: 0, status: 'succeeded' },
          }),
        );

      step();
      expect(signals).toHaveLength(2);
      // Events keep coming while the read is on its way: it is let finish.
      for (let turn = 0; turn < 6; turn += 1) {
        await vi.advanceTimersByTimeAsync(RUN_SYNC_WINDOW_MS);
        step();
      }
      expect(signals).toHaveLength(2);
      expect(signals[1]!.aborted).toBe(false);
      await settle();
      await vi.advanceTimersByTimeAsync(RUN_REPORT_WINDOW_MS);
      expect(signals).toHaveLength(3);
      await settle();

      // The run ends inside the window: read at once.
      step();
      const before = signals.length;
      emit(
        runEvent({
          type: 'run.state',
          payload: {
            runId: 'r1',
            conversationId: null,
            state: 'completed',
            pausePending: false,
            result: 'passed',
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(signals.length).toBeGreaterThan(before);
      stop();
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a failed run again when a health check succeeds, and leaves a refusal alone', async () => {
    const get = vi
      .spyOn(testRunsApi, 'get')
      .mockImplementation((id) =>
        id === 'gone'
          ? Promise.reject(new ApiClientError('api', 'yok', { status: 404, code: 'not_found' }))
          : Promise.reject(new ApiClientError('network', 'ulaşılamadı')),
      );
    const { monitor } = fakeMonitor();
    const stop = startRunSync(monitor);
    const run = renderHook(() => useTestRun('run-1'));
    const gone = renderHook(() => useTestRun('gone'));
    await waitFor(() => expect(run.result.current.isError).toBe(true));
    await waitFor(() => expect(gone.result.current.isError).toBe(true));
    const before = get.mock.calls.length;

    get.mockResolvedValue(testRunDetail());
    useConnection.setState({ health: 'ok', lastOkAt: 1234 });
    await waitFor(() => expect(run.result.current.data?.run.id).toBe('run-1'));
    expect(run.result.current.isError).toBe(false);
    expect(get.mock.calls.slice(before).map(([id]) => id)).toEqual(['run-1']);
    stop();
  });
});
