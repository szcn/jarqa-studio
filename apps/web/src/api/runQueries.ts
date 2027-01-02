import type { AssertionStatus, EvidenceType, ExecutionEvent } from '@studio/contracts';
import { useQueries, useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { ApiClientError, type ReadOptions } from './client';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { environmentsApi } from './environments';
import { evidenceApi } from './evidence';
import { queryClient } from './queries';
import { testRunsApi } from './testRuns';

export interface RunStepsParams {
  caseId?: string;
}
export interface RunAssertionsParams {
  caseId?: string;
  status?: AssertionStatus;
}
export interface RunEvidenceParams {
  caseId?: string;
  stepId?: string;
  type?: EvidenceType;
}

/**
 * Query keys of everything FAZ 4 reads. All start with `runs`. What belongs to one run sits
 * below `run(id)` (steps, assertions, evidence list, instructions), so one invalidation
 * reaches them all; the run's detail has its own branch (`details`).
 */
export const runKeys = {
  all: ['runs'] as const,

  lists: ['runs', 'list'] as const,
  list: (conversationId: string | null = null, limit: number | null = null) =>
    ['runs', 'list', { conversationId, limit }] as const,

  details: ['runs', 'detail'] as const,
  detail: (runId: string) => ['runs', 'detail', runId] as const,

  run: (runId: string) => ['runs', 'run', runId] as const,
  stepLists: (runId: string) => ['runs', 'run', runId, 'steps'] as const,
  steps: (runId: string, params: RunStepsParams = {}) =>
    ['runs', 'run', runId, 'steps', { caseId: params.caseId ?? null }] as const,
  assertionLists: (runId: string) => ['runs', 'run', runId, 'assertions'] as const,
  assertions: (runId: string, params: RunAssertionsParams = {}) =>
    [
      'runs',
      'run',
      runId,
      'assertions',
      { caseId: params.caseId ?? null, status: params.status ?? null },
    ] as const,
  evidenceLists: (runId: string) => ['runs', 'run', runId, 'evidence'] as const,
  runEvidence: (runId: string, params: RunEvidenceParams = {}) =>
    [
      'runs',
      'run',
      runId,
      'evidence',
      { caseId: params.caseId ?? null, stepId: params.stepId ?? null, type: params.type ?? null },
    ] as const,
  instructions: (runId: string) => ['runs', 'run', runId, 'instructions'] as const,
  /** `GET /api/test-runs/:id/summary`: derived from everything below the run. */
  summary: (runId: string) => ['runs', 'run', runId, 'summary'] as const,

  /** One piece of evidence by its own id; `evidenceContent` is below it. */
  evidence: (evidenceId: string) => ['runs', 'evidence', evidenceId] as const,
  /** For the panels that read a file (`evidenceApi.content|text|json`); written once, never stale. */
  evidenceContent: (evidenceId: string, as: 'file' | 'text' | 'json') =>
    ['runs', 'evidence', evidenceId, 'content', as] as const,

  environments: ['runs', 'environments'] as const,
  /** K-425 (#657): the NAMES in one environment's vault. Never a value, in the key or the data. */
  environmentSecrets: (environmentId: string) =>
    ['runs', 'environment-secrets', environmentId] as const,

  /** FAZ 8 §12 (`api/reviews.ts`): a run's reviews, newest first, and one review by its id. */
  reviews: (runId: string) => ['runs', 'run', runId, 'reviews'] as const,
  review: (reviewId: string) => ['runs', 'review', reviewId] as const,
};

const PAGE = 200;
/** A run has at most 400 steps (`RunLimits`); this only stops a server that never says "done". */
const MAX_PAGES = 25;

/** Every step of the run (or of one test), oldest first, read page by page. */
export async function readAllSteps(
  runId: string,
  params: RunStepsParams = {},
  read: ReadOptions = {},
) {
  const items = [];
  let after: number | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await testRunsApi.steps(runId, { ...params, after, limit: PAGE }, read);
    items.push(...answer.items);
    const last = answer.items.at(-1);
    if (!answer.hasMore || last === undefined) break;
    after = last.index;
  }
  return items;
}

/** Every assertion of the run (or of one test, or of one status), oldest first. */
export async function readAllAssertions(
  runId: string,
  params: RunAssertionsParams = {},
  read: ReadOptions = {},
) {
  const items = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await testRunsApi.assertions(runId, { ...params, after, limit: PAGE }, read);
    items.push(...answer.items);
    const last = answer.items.at(-1);
    if (!answer.hasMore || last === undefined) break;
    after = last.id;
  }
  return items;
}

/** Every piece of evidence of the run (or of one test, step or type), oldest first, page by page. */
export async function readAllEvidence(
  runId: string,
  params: RunEvidenceParams = {},
  read: ReadOptions = {},
) {
  const items = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await testRunsApi.evidence(runId, { ...params, after, limit: PAGE }, read);
    items.push(...answer.items);
    const next = answer.nextCursor ?? answer.items.at(-1)?.id;
    if (answer.hasMore !== true || next === undefined) break;
    after = next;
  }
  return items;
}

/* ---- Hooks ---- */

/**
 * A failed read of a run or of the run list is tried again `retries` times before it is shown,
 * waiting `baseMs` before the first retry and twice as long before each one after it (0.5 s,
 * 1 s, 2 s). Unit tests do not wait: the pace is not what they measure.
 */
export const runReadRetry = {
  retries: 3,
  baseMs: import.meta.env.MODE === 'test' ? 1 : 500,
};

/**
 * Worth another try: the server could not be reached or failed (network, timeout, 5xx, an
 * answer that is not the contract's). What the server refused (404 and the other 4xx) is its
 * answer; asking again changes nothing.
 */
export function isRetryableRead(error: unknown): boolean {
  if (!(error instanceof ApiClientError)) return true;
  if (error.kind === 'api' || error.kind === 'http') return (error.status ?? 500) >= 500;
  return true;
}

const retryRead = (failures: number, error: unknown) =>
  failures < runReadRetry.retries && isRetryableRead(error);
const retryReadDelay = (attempt: number) => runReadRetry.baseMs * 2 ** attempt;

/**
 * Same rules as the FAZ 3 hooks: the app's one cache (no provider, so a workspace panel can use
 * them as well as a page), only while the server is reachable. A null id means "nothing
 * selected": the query stays idle. Freshness comes from `startRunSync`. The query function is
 * given the query's `signal`: a read that was replaced or is no longer wanted is cut off.
 *
 * `retry`: the run's detail and the run lists try again a few times (`runReadRetry`) before
 * they report a failure, because a run that ended must not stay "Çalışıyor" over one lost read.
 * The other reads do not retry; a failed read that is still shown is read again by
 * `startRunSync` once the server answers a health check.
 */
function useRunQuery<T>(
  queryKey: QueryKey,
  queryFn: (read: ReadOptions) => Promise<T>,
  enabled = true,
  retry = false,
) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey,
      queryFn: ({ signal }) => queryFn({ signal }),
      enabled: online && enabled,
      retry: retry ? retryRead : false,
      retryDelay: retryReadDelay,
      staleTime: 0,
    },
    queryClient,
  );
}

const NONE = ['runs', 'none'] as const;

/** Runs, newest first; of one conversation when `conversationId` is given. */
export function useTestRuns(params: { conversationId?: string; limit?: number } = {}) {
  const { conversationId, limit } = params;
  return useRunQuery(
    runKeys.list(conversationId ?? null, limit ?? null),
    (read) => testRunsApi.list({ conversationId, limit }, read),
    true,
    true,
  );
}

/** The run, its tests, its open question (`questionId`) and the newest frame's metadata. */
export function useTestRun(runId: string | null) {
  return useRunQuery(
    runId === null ? NONE : runKeys.detail(runId),
    (read) => testRunsApi.get(runId!, read),
    runId !== null,
    true,
  );
}

/** All steps, oldest first (`RunStep[]`). */
export function useRunSteps(runId: string | null, params: RunStepsParams = {}) {
  const { caseId } = params;
  return useRunQuery(
    runId === null ? NONE : runKeys.steps(runId, { caseId }),
    (read) => readAllSteps(runId!, { caseId }, read),
    runId !== null,
  );
}

/** All assertions, oldest first (`Assertion[]`). */
export function useRunAssertions(runId: string | null, params: RunAssertionsParams = {}) {
  const { caseId, status } = params;
  return useRunQuery(
    runId === null ? NONE : runKeys.assertions(runId, { caseId, status }),
    (read) => readAllAssertions(runId!, { caseId, status }, read),
    runId !== null,
  );
}

/** Evidence metadata of a run (`Evidence[]`), optionally of one test, step or type. */
export function useRunEvidence(runId: string | null, params: RunEvidenceParams = {}) {
  const { caseId, stepId, type } = params;
  return useRunQuery(
    runId === null ? NONE : runKeys.runEvidence(runId, { caseId, stepId, type }),
    (read) => readAllEvidence(runId!, { caseId, stepId, type }, read),
    runId !== null,
  );
}

/**
 * The server's summary of a run: counts of tests, steps, assertions and evidence, the tests
 * with their classification, the skills and agents that took part. Derived on every read;
 * while the run is live it is the state so far (`final: false`).
 */
export function useRunSummary(runId: string | null) {
  return useRunQuery(
    runId === null ? NONE : runKeys.summary(runId),
    (read) => testRunsApi.summary(runId!, read),
    runId !== null,
  );
}

/** One piece of evidence (metadata). */
export function useEvidence(evidenceId: string | null) {
  return useRunQuery(
    evidenceId === null ? NONE : runKeys.evidence(evidenceId),
    () => evidenceApi.get(evidenceId!),
    evidenceId !== null,
  );
}

/** The user's instructions to a run, with their delivery state (`RunInstruction[]`). */
export function useRunInstructions(runId: string | null) {
  return useRunQuery(
    runId === null ? NONE : runKeys.instructions(runId),
    async (read) => (await testRunsApi.instructions(runId!, read)).items,
    runId !== null,
  );
}

export function useEnvironments() {
  return useRunQuery(runKeys.environments, async () => (await environmentsApi.list()).items);
}

/**
 * K-425 (#657): the same read for several environments at once (the "also write to" choices of
 * the vault form), in the order given. Shares the cache with `useEnvironmentSecretNames`.
 */
export function useEnvironmentSecretNamesOf(environmentIds: readonly string[]) {
  const online = useConnection(isOnline);
  return useQueries(
    {
      queries: environmentIds.map((environmentId) => ({
        queryKey: runKeys.environmentSecrets(environmentId),
        queryFn: async ({ signal }: ReadOptions) =>
          (await environmentsApi.secretNames(environmentId, { signal })).names,
        enabled: online,
        retry: false,
        staleTime: 0,
      })),
    },
    queryClient,
  );
}

/** K-425 (#657): the entry names of an environment's vault, sorted as the server keeps them. */
export function useEnvironmentSecretNames(environmentId: string) {
  return useRunQuery(
    runKeys.environmentSecrets(environmentId),
    async (read) => (await environmentsApi.secretNames(environmentId, read)).names,
  );
}

/* ---- Event sync ---- */

/**
 * The query keys an event makes stale. Events carry ids and states only; content is always
 * read again from REST:
 * - `run.created`: the run lists
 * - `run.state`: that run's detail and everything below the run (a stop or a failure also
 *   closes its open tests and steps), and the lists
 * - `run.case.updated`: the detail (tests, counts) and the lists (counts)
 * - `run.step.updated`: the step lists and the detail (`currentStep`)
 * - `run.assertion.recorded`: the assertion lists and the detail (test counts)
 * - `run.evidence.added`: the evidence lists, and steps and assertions (their `evidenceIds`)
 * - `run.instruction`: the run's instructions
 * - `run.queue`: the details (`queue`). The event names the conversation, not the run; places in
 *   the line change seldom
 * - `environment.changed`: the environments
 * - `report.narrative.updated`: the narrative of the run's report (FAZ 6)
 * - `app.build.changed`: the details (`appBuilds`). The event does not name the test run, so every
 *   open detail is read again; an acquisition starts and ends once, this is rare
 * - `question.asked` / `question.answered`: the detail (`questionId`, `waiting_for_input`) of
 *   the run the event names in `testRunId`, and the lists; nothing when it names no run. The
 *   question itself is refreshed by `startDefinitionSync`.
 * - work on a request that began or ended (an answer: `message.started` / `completed` / `failed` /
 *   `cancelled`; a task graph: `graph.updated` with its end), K-462: the open details. What the
 *   whole request came to (`request`) is there only while nothing more of it can come
 *
 * `run.frame` never reaches here (`monitor.onFrame`). The old draft events at the end of
 * `ExecutionEvent` (`run.paused`, `run.completed`, `assertion.*`, `evidence.created`,
 * `user.input.required`, …) are never published and are deliberately not listed.
 */
/**
 * The key of a run's narrative read. It sits below the run's summary key, so everything that
 * makes the summary stale makes the narrative (its `stale` flag) stale as well.
 */
export const runNarrativeKey = (runId: string) => [...runKeys.summary(runId), 'narrative'] as const;
/** The key of a run's report read; below the summary for the same reason (`startRunSync`). */
export const runReportKey = (runId: string) => [...runKeys.summary(runId), 'report'] as const;

const isSummaryKey = (key: QueryKey): boolean =>
  key.length === 4 && key[0] === 'runs' && key[1] === 'run' && key[3] === 'summary';
const isReportKey = (key: QueryKey): boolean =>
  key.length === 5 && key[0] === 'runs' && key[1] === 'run' && key[4] === 'report';

export function staleRunKeysForEvent(event: ExecutionEvent): QueryKey[] {
  switch (event.type) {
    case 'run.created':
      return [runKeys.lists];
    case 'run.state':
      return [runKeys.detail(event.payload.runId), runKeys.run(event.payload.runId), runKeys.lists];
    case 'run.case.updated':
      return [
        runKeys.detail(event.payload.runId),
        runKeys.summary(event.payload.runId),
        runKeys.lists,
      ];
    case 'run.step.updated':
      return [
        runKeys.stepLists(event.payload.runId),
        runKeys.detail(event.payload.runId),
        runKeys.summary(event.payload.runId),
      ];
    case 'run.assertion.recorded':
      return [
        runKeys.assertionLists(event.payload.runId),
        runKeys.detail(event.payload.runId),
        runKeys.summary(event.payload.runId),
      ];
    case 'run.evidence.added':
      return [
        runKeys.evidenceLists(event.payload.runId),
        runKeys.stepLists(event.payload.runId),
        runKeys.assertionLists(event.payload.runId),
        runKeys.summary(event.payload.runId),
      ];
    case 'run.instruction':
      return [runKeys.instructions(event.payload.runId)];
    case 'run.queue':
      return [runKeys.details];
    case 'environment.changed':
      return [runKeys.environments];
    case 'report.narrative.updated':
      // The narrative box of that run's report (`reportKeys.narrative` in `runReport.ts`).
      return [runNarrativeKey(event.payload.testRunId)];
    case 'app.build.changed':
      return [runKeys.details];
    case 'review.updated':
      return [runKeys.reviews(event.payload.testRunId), runKeys.review(event.payload.reviewId)];
    case 'question.asked':
    case 'question.answered':
      // The run the question holds up is named; a question outside a run touches no run.
      return event.payload.testRunId === null
        ? []
        : [runKeys.detail(event.payload.testRunId), runKeys.lists];
    case 'message.started':
    case 'message.completed':
    case 'message.failed':
    case 'message.cancelled':
      return [runKeys.details];
    case 'graph.updated':
      return ['completed', 'cancelled', 'failed'].includes(event.payload.status)
        ? [runKeys.details]
        : [];
    default:
      return [];
  }
}

type RunMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * Events of a working run come in bursts (a step, its assertions, its evidence). A key is
 * invalidated at once the first time, then at most once per this window: everything that names
 * it meanwhile becomes ONE more read at the end of the window.
 */
export const RUN_SYNC_WINDOW_MS = 250;
/**
 * K-430: the same window for a run's report. It is the whole run in one large read, so while the
 * run works it is read at most this often. The end of the run (`run.state`) does not wait.
 */
export const RUN_REPORT_WINDOW_MS = 2000;

/**
 * The one subscription that keeps FAZ 4 queries fresh. Everything is invalidated when events
 * may have been missed (reconnect, gap) or another server process answers (its live runs
 * became `error`). Evidence files are not read again: a file is written once. Only mounted
 * queries are fetched; nothing is sent.
 *
 * Invalidations of one key are coalesced (`RUN_SYNC_WINDOW_MS`). A read that failed and is
 * still on screen (the run's detail with its last good data, say) is read again whenever a
 * health check succeeds, so one lost read never leaves an old state standing.
 */
export function startRunSync(monitor: RunMonitor, client: QueryClient = queryClient): () => void {
  const invalidateAll = () =>
    void client.invalidateQueries({
      queryKey: runKeys.all,
      predicate: (query) => query.queryKey[3] !== 'content',
    });

  /** Keys inside their window; `true`: named again since, so read once more when it closes. */
  const windows = new Map<string, { queryKey: QueryKey; again: boolean }>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const invalidate = (queryKey: QueryKey) => {
    const id = JSON.stringify(queryKey);
    const open = windows.get(id);
    if (open) {
      open.again = true;
      return;
    }
    // A key that sits below a run's summary only by its address (the report) has its own pace. A
    // read of it that is on its way is let finish: cut off by every event, it would never arrive.
    const report = isReportKey(queryKey);
    void client.invalidateQueries(
      {
        queryKey,
        ...(isSummaryKey(queryKey) ? { predicate: (query) => !isReportKey(query.queryKey) } : {}),
      },
      report ? { cancelRefetch: false } : {},
    );
    windows.set(id, { queryKey, again: false });
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        const closed = windows.get(id);
        windows.delete(id);
        if (closed?.again) invalidate(queryKey);
      },
      report ? RUN_REPORT_WINDOW_MS : RUN_SYNC_WINDOW_MS,
    );
    timers.add(timer);
    if (isSummaryKey(queryKey)) invalidate(runReportKey(String(queryKey[2])));
  };

  const rereadFailed = () =>
    void client.refetchQueries({
      queryKey: runKeys.all,
      type: 'active',
      predicate: (query) =>
        query.state.status === 'error' &&
        query.state.fetchStatus === 'idle' &&
        isRetryableRead(query.state.error),
    });

  const stops = [
    monitor.onEvent((event) => {
      for (const queryKey of staleRunKeysForEvent(event)) invalidate(queryKey);
    }),
    monitor.onSyncNeeded(invalidateAll),
    monitor.onBootChanged(invalidateAll),
    useConnection.subscribe((state, previous) => {
      if (state.health === 'ok' && state.lastOkAt !== null && state.lastOkAt !== previous.lastOkAt)
        rereadFailed();
    }),
  ];
  return () => {
    for (const stop of stops) stop();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    windows.clear();
  };
}
