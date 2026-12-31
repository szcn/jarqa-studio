import { RunNarrative, RunReport, type GenerateNarrativeRequest } from '@studio/contracts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { isNotFound } from '../runs/model';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { queryClient } from './queries';
import { seg, write } from './request';
import { isRetryableRead, runKeys, runNarrativeKey, runReadRetry } from './runQueries';

/**
 * The report screen's reads: `GET /api/test-runs/:id/report` (`RunReport`) and the narrative
 * beside it (`GET | POST …/report/narrative`, `RunNarrative`). The report is derived by the
 * server from the run's records on every read; the interface shows it and derives no count, no
 * verdict and no classification of its own. The narrative is a separate read: the report never
 * waits for it and is complete without it.
 */

/** The server builds the whole report from the database and the evidence files. */
export const REPORT_READ_TIMEOUT_MS = 20_000;
/** Asking for a narrative answers at once (`generating`); the model works afterwards. */
export const NARRATIVE_REQUEST_TIMEOUT_MS = 15_000;
/**
 * How often a narrative that is being written is asked for again WHILE THE EVENT CHANNEL IS
 * DOWN. With the channel open, `report.narrative.updated` announces every change
 * (`staleRunKeysForEvent`) and nothing is polled.
 */
export const NARRATIVE_POLL_MS = import.meta.env.MODE === 'test' ? 20 : 2000;

/** How often a live run's report is asked for again WHILE THE EVENT CHANNEL IS DOWN (K-395). */
export const LIVE_REPORT_POLL_MS = import.meta.env.MODE === 'test' ? 20 : 5000;

export interface RunReportApiOptions extends ApiClientOptions {
  reportTimeoutMs?: number;
}

export type RunReportApi = ReturnType<typeof createRunReportApi>;

export function createRunReportApi(options: RunReportApiOptions = {}) {
  const { reportTimeoutMs, ...clientOptions } = options;
  const { request } = createApiClient(clientOptions);
  const path = (id: string) => `/api/test-runs/${seg(id)}/report`;
  return {
    /** 404 when the run does not exist. */
    report: (id: string, read: ReadOptions = {}) =>
      request(RunReport, path(id), {
        ...read,
        timeoutMs: reportTimeoutMs ?? REPORT_READ_TIMEOUT_MS,
      }),

    /** Always answers; `status` says whether there is a narrative. */
    narrative: (id: string, read: ReadOptions = {}) =>
      request(RunNarrative, `${path(id)}/narrative`, read),

    /**
     * Starts a REAL model call (202, `generating`). 200 with `provider_unavailable` when the
     * provider cannot be used; 409 `conflict` while the run has not ended.
     */
    generateNarrative: (id: string, body: GenerateNarrativeRequest = {}) =>
      request(
        RunNarrative,
        `${path(id)}/narrative`,
        write('POST', body, NARRATIVE_REQUEST_TIMEOUT_MS),
      ),
  };
}

export const runReportApi = createRunReportApi();

/**
 * Both keys sit below the run's summary key on purpose: every event that changes what a run's
 * records say (`run.state`, `run.case.updated`, a step, an assertion, evidence) already makes
 * the summary stale (`staleRunKeysForEvent`), and the report and the narrative's `stale` flag
 * are derived from the same records.
 */
export const reportKeys = {
  report: (runId: string) => [...runKeys.summary(runId), 'report'] as const,
  narrative: runNarrativeKey,
};

const NONE = ['runs', 'none'] as const;
const retry = (failures: number, error: unknown) =>
  failures < runReadRetry.retries && isRetryableRead(error);
const retryDelay = (attempt: number) => runReadRetry.baseMs * 2 ** attempt;

export interface RunReportQuery {
  report: RunReport | null;
  /** The run does not exist (404). */
  missing: boolean;
  error: unknown;
  loading: boolean;
  refetch(): void;
}

/** The report of a run, as the server derived it. One read. */
export function useRunReport(runId: string | null): RunReportQuery {
  const online = useConnection(isOnline);
  // K-395: the report of a run on its way follows the run's events. Only while the event
  // channel is not open it is read again on a timer, so the page still turns into the report
  // when the run ends.
  const eventsLive = useConnection((state) => state.socket === 'open');
  const query = useQuery(
    {
      queryKey: runId === null ? NONE : reportKeys.report(runId),
      queryFn: ({ signal }) => runReportApi.report(runId!, { signal }),
      enabled: online && runId !== null,
      retry,
      retryDelay,
      staleTime: 0,
      refetchInterval: (query) =>
        !eventsLive && query.state.data?.technical.final === false ? LIVE_REPORT_POLL_MS : false,
    },
    queryClient,
  );
  return {
    report: query.data ?? null,
    missing: query.isError && isNotFound(query.error),
    error: query.isError ? query.error : null,
    loading: query.data === undefined && !query.isError,
    refetch: () => void query.refetch(),
  };
}

/**
 * Claude's narrative of a report. Read on its own. The server announces every change of it with
 * an event; only while the event channel is not open a narrative that is `generating` is read
 * again every `NARRATIVE_POLL_MS`, so a lost channel never leaves "being written" standing.
 */
export function useRunNarrative(runId: string | null, enabled = true) {
  const online = useConnection(isOnline);
  const eventsLive = useConnection((state) => state.socket === 'open');
  return useQuery(
    {
      queryKey: runId === null ? NONE : reportKeys.narrative(runId),
      queryFn: ({ signal }) => runReportApi.narrative(runId!, { signal }),
      enabled: online && enabled && runId !== null,
      retry: false,
      staleTime: 0,
      refetchInterval: (query) =>
        !eventsLive && query.state.data?.status === 'generating' ? NARRATIVE_POLL_MS : false,
    },
    queryClient,
  );
}

/**
 * Asks the server to write a narrative: a real model call that counts against the provider's
 * quota, so the screen asks before it calls this. The answer (generating, or the provider is
 * unavailable) replaces what the narrative box shows.
 */
export function useGenerateNarrative(runId: string) {
  return useMutation(
    {
      mutationFn: (body: GenerateNarrativeRequest = {}) =>
        runReportApi.generateNarrative(runId, body),
      onSuccess: (narrative) => queryClient.setQueryData(reportKeys.narrative(runId), narrative),
    },
    queryClient,
  );
}
