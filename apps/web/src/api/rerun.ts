import {
  RerunPlan,
  RerunResponse,
  RunComparison,
  RunSnapshot,
  type RerunMissingVersionMode,
  type RerunRequest,
} from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { runListApi, type RunListApi } from '../runs/list/adapter';
import { ApiClientError, createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { queryClient } from './queries';
import { queryString, seg, write } from './request';
import { runKeys } from './runQueries';
import { RUN_RERUN_TIMEOUT_MS } from './testRuns';

/**
 * What a rerun is asked with. The same three values go to the plan (`GET …/rerun-plan`) and to
 * the start (`POST …/rerun`), so what was shown is what is started.
 */
export interface RerunSelection {
  scope: 'all' | 'failed';
  /** Named tests; when given, the server reruns exactly these. */
  caseIds?: readonly string[];
  allowSideEffects: boolean;
  /**
   * What to do with tests whose recorded agent or skill version no longer exists
   * (`RerunPlan.missingVersion`). Absent: the server's default (`replay_recorded`).
   */
  onMissingVersion?: RerunMissingVersionMode;
}

export const rerunPlanQuery = (selection: RerunSelection) => ({
  scope: selection.scope,
  caseIds:
    selection.caseIds !== undefined && selection.caseIds.length > 0
      ? selection.caseIds.join(',')
      : undefined,
  allowSideEffects: selection.allowSideEffects ? '1' : '0',
  onMissingVersion: selection.onMissingVersion,
});

export const rerunBody = (
  selection: RerunSelection,
  clientRequestId?: string,
): z.input<typeof RerunRequest> => ({
  ...(clientRequestId === undefined ? {} : { clientRequestId }),
  scope: selection.scope,
  ...(selection.caseIds !== undefined && selection.caseIds.length > 0
    ? { caseIds: [...selection.caseIds] }
    : {}),
  allowSideEffects: selection.allowSideEffects,
  ...(selection.onMissingVersion !== undefined
    ? { onMissingVersion: selection.onMissingVersion }
    : {}),
});

export interface RerunApiOptions extends ApiClientOptions {
  rerunTimeoutMs?: number;
}
export type RerunApi = ReturnType<typeof createRerunApi>;

/**
 * FAZ 6: rerun plan, rerun start, comparison and the run's snapshot. Everything shown from here
 * is the server's own answer: which definitions are recorded, how the side-effect permission is
 * judged against the environment as it is NOW, and how two runs' tests are classified.
 */
export function createRerunApi(options: RerunApiOptions = {}) {
  const { rerunTimeoutMs, ...clientOptions } = options;
  const { request } = createApiClient(clientOptions);
  const path = (id: string) => `/api/test-runs/${seg(id)}`;

  return {
    /** How a rerun would go, without starting it. Writes nothing. */
    plan: (id: string, selection: RerunSelection, read: ReadOptions = {}) =>
      request(RerunPlan, `${path(id)}/rerun-plan${queryString(rerunPlanQuery(selection))}`, read),

    /** 202: a NEW run (`run.rerunOf` = `id`); the source run's records do not change. */
    start: (id: string, selection: RerunSelection, clientRequestId?: string) =>
      request(
        RerunResponse,
        `${path(id)}/rerun`,
        write(
          'POST',
          rerunBody(selection, clientRequestId),
          rerunTimeoutMs ?? RUN_RERUN_TIMEOUT_MS,
        ),
      ),

    /** `base` is the run before, `target` the run after. 404: a run is not known; 400: same run. */
    compare: (base: string, target: string, read: ReadOptions = {}) =>
      request(RunComparison, `${path(base)}/compare/${seg(target)}`, read),

    /** The run's unchangeable start record: environment, agent and skill versions. */
    snapshot: (id: string, read: ReadOptions = {}) =>
      request(RunSnapshot, `${path(id)}/snapshot`, read),
  };
}

export const rerunApi = createRerunApi();

export const rerunKeys = {
  /** Below `runKeys.run(id)`: a change of the run makes its plan stale as well. */
  plan: (runId: string, selection: RerunSelection) =>
    [...runKeys.run(runId), 'rerun-plan', rerunPlanQuery(selection)] as const,
  snapshot: (runId: string) => [...runKeys.run(runId), 'snapshot'] as const,
  compare: (runId: string, otherId: string) => ['runs', 'compare', runId, otherId] as const,
};

const NONE = ['runs', 'none'] as const;

/** The server's plan of a rerun with this selection; read again whenever the selection changes. */
export function useRerunPlan(runId: string | null, selection: RerunSelection, enabled = true) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: runId === null ? NONE : rerunKeys.plan(runId, selection),
      queryFn: ({ signal }) => rerunApi.plan(runId!, selection, { signal }),
      enabled: online && enabled && runId !== null,
      retry: false,
      staleTime: 0,
      gcTime: 0,
    },
    queryClient,
  );
}

export function useRunSnapshot(runId: string | null) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: runId === null ? NONE : rerunKeys.snapshot(runId),
      queryFn: ({ signal }) => rerunApi.snapshot(runId!, { signal }),
      enabled: online && runId !== null,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/**
 * The comparison of two runs, always read old → new: the server classifies `base` (before)
 * against `target` (after), so when the address names the newer run first the comparison is
 * asked for again the other way round. Nothing is classified here.
 */
export async function readComparison(
  runId: string,
  otherId: string,
  read: ReadOptions = {},
): Promise<RunComparison> {
  const first = await rerunApi.compare(runId, otherId, read);
  if (Date.parse(first.base.createdAt) <= Date.parse(first.target.createdAt)) return first;
  return rerunApi.compare(otherId, runId, read);
}

export function useRunComparison(runId: string | null, otherId: string | null) {
  const online = useConnection(isOnline);
  const ready = runId !== null && otherId !== null;
  return useQuery(
    {
      queryKey: ready ? rerunKeys.compare(runId, otherId) : NONE,
      queryFn: ({ signal }) => readComparison(runId!, otherId!, { signal }),
      enabled: online && ready,
      retry: false,
      staleTime: 0,
    },
    queryClient,
  );
}

/**
 * #160 (K-133): the idempotency key of a rerun request (`RerunRequest.clientRequestId`). The same
 * request sent again after its answer was lost (network, timeout) carries the same key, so the
 * server answers with the run the first request started instead of starting a second one. Any
 * answer that arrived (a run, a refusal) ends the key: the next press is a new request, and an
 * old key must never bring back an earlier run (the server remembers keys for ten minutes).
 */
export function createRerunKeys(newId: () => string = () => crypto.randomUUID()) {
  let last: { runId: string; print: string; id: string } | null = null;
  return {
    keyFor(runId: string, body: unknown): string {
      const print = JSON.stringify(body);
      if (last === null || last.runId !== runId || last.print !== print)
        last = { runId, print, id: newId() };
      return last.id;
    },
    /** After an answer of the server (success or refusal): the next request is a new one. */
    settle(error?: unknown): void {
      // No answer: the same request may still have started the run; ask again with this key.
      if (error instanceof ApiClientError && error.isUnreachable) return;
      last = null;
    },
  };
}

/**
 * #160: a rerun was refused with 409 because one of this source is already being set up or
 * running. The live rerun, if there is one now (`rerunOf` = source, `phase=live`); null when
 * there is none (it was still being set up) or the list cannot be read.
 */
export async function findLiveRerun(
  sourceRunId: string,
  api: Pick<RunListApi, 'list'> = runListApi,
): Promise<string | null> {
  try {
    const page = await api.list({ rerunOf: sourceRunId, phase: 'live', limit: '1' });
    return page.items[0]?.id ?? null;
  } catch {
    return null;
  }
}

/** True for the 409 the server gives a second rerun of the same source (K-133). */
export const isRerunConflict = (error: unknown): boolean =>
  error instanceof ApiClientError && error.kind === 'api' && error.status === 409;
