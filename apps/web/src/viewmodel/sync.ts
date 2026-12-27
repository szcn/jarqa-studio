import type {
  AgentQuestion,
  Assertion,
  ConversationWorkspace,
  EventEnvelope,
  ExecutionEvent,
  RunStep,
  TestRun,
  TestRunDetailResponse,
} from '@studio/contracts';
import { ApiClientError } from '../api/client';
import { definitionKeys } from '../api/definitionQueries';
import { eventLogApi, type EventPage } from '../api/eventLog';
import { queryClient } from '../api/queries';
import { questionsApi } from '../api/questions';
import { readAllAssertions, readAllSteps, runKeys } from '../api/runQueries';
import { testRunsApi } from '../api/testRuns';
import { workspaceDraftsApi } from '../api/workspaceDrafts';
import type { ConnectionMonitor } from '../connection/monitor';
import {
  isTerminal,
  syncNeeded,
  type RunSnapshot,
  type ViewAction,
  type ViewSnapshot,
} from './state';
import {
  dispatchViewModel,
  onScopeWatched,
  useViewModel,
  watchedScopes,
  type ViewModelStoreApi,
} from './store';

/**
 * Where the view model is read from when events are not enough. Reads only (`GET`): nothing
 * here starts, repeats or steers a run, a tool call or a model call.
 */
export interface ViewModelSources {
  /** `GET /api/conversations/:id/workspace`: drafts, all questions, agent runs. */
  workspace(conversationId: string): Promise<ConversationWorkspace>;
  /** `GET /api/test-runs?conversationId=`. */
  runs(conversationId: string): Promise<TestRun[]>;
  /** `GET /api/test-runs/:id`. */
  run(runId: string): Promise<TestRunDetailResponse>;
  /** `GET /api/test-runs/:id/steps` (all pages). */
  steps(runId: string): Promise<RunStep[]>;
  /** `GET /api/test-runs/:id/assertions?status=failed` and `=error`. */
  failures(runId: string): Promise<Assertion[]>;
  /** `GET /api/questions/:id`. */
  question(questionId: string): Promise<AgentQuestion>;
  /**
   * `GET /api/event-log?scope=&id=&after=`: one page of the scope's persisted events. Optional:
   * without it (a server before FAZ 5) the view model is rebuilt from the REST reads alone.
   */
  events?(scope: 'conversation' | 'run', id: string, after: number): Promise<EventPage>;
}

/**
 * The app's own query cache and the same keys the panels use, so a read made here is the read
 * a mounted panel would have made (one request in flight per key), always fresh.
 */
export const querySources: ViewModelSources = {
  workspace: (conversationId) =>
    queryClient.fetchQuery({
      queryKey: definitionKeys.conversationWorkspace(conversationId),
      queryFn: () => workspaceDraftsApi.forConversation(conversationId),
      staleTime: 0,
    }),
  runs: async (conversationId) =>
    (
      await queryClient.fetchQuery({
        queryKey: runKeys.list(conversationId, null),
        queryFn: () => testRunsApi.list({ conversationId }),
        staleTime: 0,
      })
    ).items,
  run: (runId) =>
    queryClient.fetchQuery({
      queryKey: runKeys.detail(runId),
      queryFn: () => testRunsApi.get(runId),
      staleTime: 0,
    }),
  steps: (runId) =>
    queryClient.fetchQuery({
      queryKey: runKeys.steps(runId),
      queryFn: () => readAllSteps(runId),
      staleTime: 0,
    }),
  failures: async (runId) => {
    const read = (status: 'failed' | 'error') =>
      queryClient.fetchQuery({
        queryKey: runKeys.assertions(runId, { status }),
        queryFn: () => readAllAssertions(runId, { status }),
        staleTime: 0,
      });
    const [failed, errored] = await Promise.all([read('failed'), read('error')]);
    return [...failed, ...errored];
  },
  question: (questionId) =>
    queryClient.fetchQuery({
      queryKey: definitionKeys.question(questionId),
      queryFn: () => questionsApi.get(questionId),
      staleTime: 0,
    }),
  // Not cached: a page is folded into the view model and let go.
  events: (scope, id, after) => eventLogApi.page(scope, id, { after }),
};

type ViewMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'> & {
  /** Envelopes of events this client cannot read; without it each one looks like a hole. */
  onUnknownEvent?: (listener: (event: EventEnvelope) => void) => () => void;
  /** The server's last sequence at every `hello`. */
  onHello?: ConnectionMonitor['onHello'];
};

export interface ViewModelOptions {
  store?: ViewModelStoreApi;
  sources?: ViewModelSources;
  now?: () => number;
}

/**
 * After a failed sync, holes do not cause another one for this long (an outside cue still
 * does), and a retry is due by itself after it: doubled after each failure, at most
 * `SYNC_RETRY_MAX_MS`.
 */
export const SYNC_RETRY_MS = 5000;
export const SYNC_RETRY_MAX_MS = 60_000;

/** Pages of the event log read for one scope in one go (500 events each); the rest waits for the next sync. */
export const REPLAY_MAX_PAGES = 20;

const gone = (error: unknown) => error instanceof ApiClientError && error.status === 404;

/**
 * The one subscription that feeds the view model. Every event goes through the reducer. When
 * events may have been missed (the monitor says so: first contact, reconnect, refused resume,
 * gap; or the reducer finds a hole itself) the scopes on screen are read again: their events
 * from the persisted log (`GET /api/event-log`, paged from where the last replay stopped),
 * then their state from REST, folded in as snapshots. The same happens when a scope comes on
 * screen, so a reload brings the activity history back. What events do not carry (the
 * evidence of a failed assertion) is read from REST as well.
 *
 * Reconnecting reads; it never sends: no test, tool or model call is started from here.
 */
export function startViewModel(monitor: ViewMonitor, options: ViewModelOptions = {}): () => void {
  const store = options.store ?? useViewModel;
  const sources = options.sources ?? querySources;
  const now = options.now ?? Date.now;
  const dispatch = (action: ViewAction) => dispatchViewModel(action, store);
  let stopped = false;
  let syncing = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failedAt: number | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  /** A failed read is tried again by itself, later each time, until a sync succeeds. */
  function retryLater() {
    if (stopped || retryTimer !== undefined) return;
    const delay = Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_MS * 2 ** failures);
    failures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!stopped && syncNeeded(store.getState())) scheduleSync();
    }, delay);
  }

  async function runFacts(runId: string, run: TestRun | null): Promise<RunSnapshot> {
    // A finished run needs nothing more for its summary; a live one says what it is doing.
    if (run !== null && isTerminal(run.state)) return { runId, run };
    const [detail, steps, failures] = await Promise.all([
      sources.run(runId),
      sources.steps(runId),
      sources.failures(runId),
    ]);
    return { runId, run: detail.run, cases: detail.cases, steps, failures };
  }

  async function readScope(key: string): Promise<ViewSnapshot> {
    const id = key.slice(2);
    if (key.startsWith('c:')) {
      const [workspace, runs] = await Promise.all([sources.workspace(id), sources.runs(id)]);
      return {
        conversation: {
          conversationId: id,
          drafts: workspace.drafts,
          questions: workspace.questions,
          agentRuns: workspace.runs,
        },
        runs: await Promise.all(runs.map((run) => runFacts(run.id, run))),
      };
    }
    const detail = await sources.run(id);
    const facts = isTerminal(detail.run.state)
      ? { runId: id, run: detail.run, cases: detail.cases }
      : {
          runId: id,
          run: detail.run,
          cases: detail.cases,
          steps: await sources.steps(id),
          failures: await sources.failures(id),
        };
    return {
      runs: [facts],
      questions: detail.questionId === null ? [] : [await sources.question(detail.questionId)],
    };
  }

  /** How far each scope's log was replayed: the `after` of its next page. */
  const replayed = new Map<string, number>();

  /**
   * Reads the scope's persisted events from where the last replay stopped and folds them in:
   * the activity history and the event-carried facts come back after a reload or a gap.
   * Returns the log's sequence the replay reached (null: nothing was read) and whether the
   * scope's events are now all in (false: the log could not serve them, or the read failed).
   */
  async function replayScope(key: string): Promise<{ upTo: number | null; whole: boolean }> {
    if (sources.events === undefined) return { upTo: null, whole: false };
    const scope = key.startsWith('c:') ? 'conversation' : 'run';
    const id = key.slice(2);
    let after = replayed.get(key) ?? 0;
    let upTo: number | null = null;
    try {
      for (let page = 0; page < REPLAY_MAX_PAGES; page += 1) {
        const answer = await sources.events(scope, id, after);
        if (stopped) return { upTo, whole: false };
        if (answer.items.length > 0) dispatch({ type: 'replay', events: answer.items });
        after = Math.max(after, answer.lastSequence);
        upTo = after;
        // Live events may have moved it further meanwhile: never back.
        replayed.set(key, Math.max(replayed.get(key) ?? 0, after));
        if (answer.resyncRequired) return { upTo, whole: false };
        if (!answer.hasMore) return { upTo, whole: true };
      }
      return { upTo, whole: false };
    } catch (error) {
      if (gone(error)) replayed.delete(key);
      // The REST reads below still repair what is on screen.
      return { upTo, whole: false };
    }
  }

  /**
   * A live event of a replayed scope, while nothing is missing: the scope's log is in up to it,
   * so the next replay (a later gap) starts after it, not where the last replay stopped. Else
   * a long session would read its whole history again at every gap, and mark gaps that are not.
   */
  function advanceReplay(event: ExecutionEvent) {
    const state = store.getState();
    if (syncNeeded(state) || state.minSequence === null) return;
    const keys = [
      event.sessionId === null ? null : `c:${event.sessionId}`,
      event.testRunId === null || event.testRunId === undefined ? null : `r:${event.testRunId}`,
    ];
    for (const key of keys) {
      if (key === null) continue;
      const at = replayed.get(key);
      // The stream holds every event since the replay point only if it began by then.
      if (at === undefined || event.sequence <= at || state.minSequence > at + 1) continue;
      replayed.set(key, event.sequence);
    }
  }

  /**
   * Reads one scope and folds it in: its events from the log first, then what REST says now
   * (the newer word). `ok` is false when the REST read failed (the scope stays as it was).
   */
  async function syncScope(key: string): Promise<{ ok: boolean; whole: boolean }> {
    const replay = await replayScope(key);
    // REST is read after the log, so it is at least as new as the log's end.
    const asOf = Math.max(store.getState().maxSequence ?? -1, replay.upTo ?? -1);
    try {
      const snapshot = await readScope(key);
      if (!stopped) dispatch({ type: 'snapshot', asOf: asOf < 0 ? null : asOf, snapshot });
      return { ok: true, whole: replay.whole };
    } catch (error) {
      // Deleted meanwhile: nothing to read is not a failure.
      return { ok: gone(error), whole: replay.whole };
    }
  }

  async function syncAll(): Promise<void> {
    if (syncing) {
      again = true;
      return;
    }
    syncing = true;
    try {
      do {
        again = false;
        const upTo = store.getState().maxSequence;
        const results = await Promise.all(watchedScopes().map(syncScope));
        if (stopped) return;
        if (results.every((result) => result.ok)) {
          failedAt = null;
          failures = 0;
          clearTimeout(retryTimer);
          retryTimer = undefined;
          // Every scope on screen got its events back from the log: nothing was lost.
          dispatch({
            type: 'synced',
            upTo,
            recovered: results.length > 0 && results.every((result) => result.whole),
          });
        } else {
          failedAt = now();
          retryLater();
        }
      } while (again);
    } finally {
      syncing = false;
    }
  }

  /** Several cues in one tick (the reducer's hole and the monitor's) cause one sync. */
  function scheduleSync() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped) void syncAll();
    }, 0);
  }

  /* What events do not carry, read per run: one read in flight, one more if asked meanwhile. */
  const reading = new Map<string, { again: boolean }>();
  function readRunFacts(runId: string, what: 'steps' | 'failures' | 'run') {
    const key = `${what}:${runId}`;
    const pending = reading.get(key);
    if (pending) {
      pending.again = true;
      return;
    }
    const entry = { again: false };
    reading.set(key, entry);
    void (async () => {
      try {
        do {
          entry.again = false;
          const asOf = store.getState().maxSequence;
          const facts: RunSnapshot =
            what === 'steps'
              ? { runId, steps: await sources.steps(runId) }
              : what === 'failures'
                ? { runId, failures: await sources.failures(runId) }
                : await sources.run(runId).then((d) => ({ runId, run: d.run, cases: d.cases }));
          if (stopped) return;
          dispatch({ type: 'snapshot', asOf, snapshot: { runs: [facts] } });
        } while (entry.again);
      } catch {
        // The next event of the run, or the next sync, reads again.
      } finally {
        reading.delete(key);
      }
    })();
  }

  function onScreen(runId: string, conversationId: string | null): boolean {
    const keys = watchedScopes();
    return (
      keys.includes(`r:${runId}`) ||
      (conversationId !== null && keys.includes(`c:${conversationId}`))
    );
  }

  function afterEvent(event: ExecutionEvent) {
    const state = store.getState();
    if (syncNeeded(state) && !syncing && (failedAt === null || now() - failedAt >= SYNC_RETRY_MS)) {
      scheduleSync();
    }
    switch (event.type) {
      case 'run.created':
        // Which agent run drives it: the event says (FAZ 5); only an older server leaves it to REST.
        if (
          event.payload.agentRunId === undefined &&
          onScreen(event.payload.runId, event.payload.conversationId)
        ) {
          readRunFacts(event.payload.runId, 'run');
        }
        return;
      case 'run.step.updated': {
        const { runId, stepId, status } = event.payload;
        const run = state.runs[runId];
        if (status !== 'running' || run === undefined || !onScreen(runId, run.conversationId)) {
          return;
        }
        // What the step drives: the event says (`kind`, `tool`); REST only when it did not.
        if ((run.steps[stepId]?.surface ?? null) === null) readRunFacts(runId, 'steps');
        return;
      }
      case 'run.assertion.recorded': {
        const { runId, status } = event.payload;
        if (status !== 'failed' && status !== 'error') return;
        const run = state.runs[runId];
        if (run !== undefined && onScreen(runId, run.conversationId)) {
          readRunFacts(runId, 'failures');
        }
        return;
      }
      default:
    }
  }

  /** A scope that comes on screen is read; a failed read is not left at that. */
  function firstRead(key: string) {
    void syncScope(key).then((result) => {
      if (result.ok || stopped) return;
      dispatch({ type: 'sync.requested' });
      retryLater();
    });
  }

  const resync = () => {
    dispatch({ type: 'sync.requested' });
    scheduleSync();
  };
  const stops = [
    monitor.onEvent((event) => {
      dispatch({ type: 'event', event });
      advanceReplay(event);
      afterEvent(event);
    }),
    monitor.onUnknownEvent?.((event) =>
      dispatch({ type: 'sequence', sequence: event.sequence, at: event.timestamp }),
    ),
    monitor.onSyncNeeded(resync),
    // Another server process: its live runs were cut off, and only REST says how they ended.
    monitor.onBootChanged(resync),
    onScopeWatched((key) => {
      // A scope the view model let go of meanwhile (pruned) is read from the start again.
      const state = store.getState();
      const id = key.slice(2);
      const known = key.startsWith('c:') ? id in state.conversations : id in state.runs;
      if (!known) replayed.delete(key);
      firstRead(key);
    }),
    // A server whose log ends before what this page saw is not the log it followed (restored
    // or wiped data): its sequences start again, and every stamp here would ignore them.
    monitor.onHello?.(({ lastSequence }) => {
      const seen = store.getState().maxSequence;
      if (seen === null || lastSequence >= seen) return;
      replayed.clear();
      dispatch({ type: 'reset' });
      resync();
    }),
  ];
  // Scopes that came on screen before this module loaded.
  for (const key of watchedScopes()) firstRead(key);

  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(retryTimer);
    for (const stop of stops) stop?.();
  };
}
