import { ReviewListResponse, ReviewReport, type StartReviewRequest } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { isNotFound } from '../runs/model';
import { createApiClient, type ApiClientOptions, type ReadOptions } from './client';
import { queryClient } from './queries';
import { seg, write } from './request';
import { isRetryableRead, runKeys, runReadRetry } from './runQueries';
import { testRunsApi } from './testRuns';

/**
 * FAZ 8 §12: the independent QA review of a run (package F, migration 0018).
 * - `GET /api/reviews/:id` → `ReviewReport`
 * - `GET /api/test-runs/:id/reviews` → `ReviewListResponse` (newest first)
 * - `POST /api/test-runs/:id/reviews` (`StartReviewRequest`) → 202 `ReviewReport` (`running`).
 *   409 when the run has not ended, `review_round_limit` (in `details.kind`) when its rounds are
 *   used up; 400 when the agent named is not a reviewer.
 *
 * The interface shows the report as the server wrote it: the verdict, the coverage counts and
 * every case's reviewed result are derived on the server (`deriveReviewVerdict`,
 * `deriveReviewedResult`). The review never changes the engine's result (K-052).
 *
 * Freshness: `review.updated` (`staleRunKeysForEvent`) names both keys. Only while the event
 * channel is not open, a review that is still `running` is read again every `REVIEW_POLL_MS`.
 */
export const REVIEW_POLL_MS = import.meta.env.MODE === 'test' ? 20 : 2000;

export type ReviewsApi = ReturnType<typeof createReviewsApi>;

export function createReviewsApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  return {
    /** 404 when the review does not exist. */
    get: (reviewId: string, read: ReadOptions = {}) =>
      request(ReviewReport, `/api/reviews/${seg(reviewId)}`, read),
    /** The run's reviews, newest first; empty when the run has none. 404 for an unknown run. */
    listForRun: (runId: string, read: ReadOptions = {}) =>
      request(ReviewListResponse, `/api/test-runs/${seg(runId)}/reviews`, read),
    /**
     * Starts an independent review of an ended run. `clientRequestId` makes a repeat of the
     * same request (a lost answer) the same review on the server.
     */
    start: (runId: string, body: StartReviewRequest = {}) =>
      request(ReviewReport, `/api/test-runs/${seg(runId)}/reviews`, write('POST', body)),
  };
}

export const reviewsApi = createReviewsApi();

/** The started review becomes the cached copy; the run's list is read again. */
export function applyStartedReview(report: ReviewReport): void {
  queryClient.setQueryData(runKeys.review(report.id), report);
  const filter = { queryKey: runKeys.reviews(report.testRunId) };
  void queryClient.cancelQueries(filter).then(() => queryClient.invalidateQueries(filter));
}

export interface ReviewTarget {
  reviewId?: string;
  runId?: string;
  conversationId?: string;
}

export interface ReviewQuery {
  /** The review shown; null while loading, when there is none, or on a failure. */
  report: ReviewReport | null;
  /** What was asked for: a review by id, the newest review of a run, or nothing at all. */
  source: 'review' | 'run' | 'none';
  /** The run the review belongs to (or the run asked about while it has none). */
  runId: string | null;
  /** The named review or run does not exist (404). */
  missing: boolean;
  error: unknown;
  loading: boolean;
  refetch(): void;
}

const NONE = ['runs', 'none'] as const;
const retry = (failures: number, error: unknown) =>
  failures < runReadRetry.retries && isRetryableRead(error);
const retryDelay = (attempt: number) => runReadRetry.baseMs * 2 ** attempt;

/**
 * The review a `review_findings` panel shows. `reviewId` wins; otherwise the newest review of
 * `runId`; otherwise the newest review of the conversation's newest run.
 */
export function useReview(target: ReviewTarget): ReviewQuery {
  const online = useConnection(isOnline);
  const eventsLive = useConnection((state) => state.socket === 'open');
  const reviewId = target.reviewId ?? null;
  // Only a panel that names neither a review nor a run follows the conversation's newest run.
  const conversationId =
    reviewId === null && target.runId === undefined ? (target.conversationId ?? null) : null;
  const latestRuns = useQuery(
    {
      queryKey: conversationId === null ? NONE : runKeys.list(conversationId, 1),
      queryFn: ({ signal }) =>
        testRunsApi.list({ conversationId: conversationId!, limit: 1 }, { signal }),
      enabled: online && conversationId !== null,
      retry,
      retryDelay,
      staleTime: 0,
    },
    queryClient,
  );
  const followed = conversationId === null ? null : (latestRuns.data?.items[0]?.id ?? null);
  const runId = reviewId === null ? (target.runId ?? followed) : null;
  const poll = (report: ReviewReport | null | undefined) =>
    !eventsLive && report?.status === 'running' ? REVIEW_POLL_MS : false;

  const byId = useQuery(
    {
      queryKey: reviewId === null ? NONE : runKeys.review(reviewId),
      queryFn: ({ signal }) => reviewsApi.get(reviewId!, { signal }),
      enabled: online && reviewId !== null,
      retry,
      retryDelay,
      staleTime: 0,
      refetchInterval: (query) => poll(query.state.data),
    },
    queryClient,
  );
  const byRun = useQuery(
    {
      queryKey: runId === null ? NONE : runKeys.reviews(runId),
      queryFn: ({ signal }) => reviewsApi.listForRun(runId!, { signal }),
      enabled: online && runId !== null,
      retry,
      retryDelay,
      staleTime: 0,
      refetchInterval: (query) => poll(query.state.data?.items[0]),
    },
    queryClient,
  );

  if (reviewId !== null) {
    return {
      report: byId.data ?? null,
      source: 'review',
      runId: byId.data?.testRunId ?? null,
      missing: byId.isError && isNotFound(byId.error),
      error: byId.isError ? byId.error : null,
      loading: byId.data === undefined && !byId.isError,
      refetch: () => void byId.refetch(),
    };
  }
  if (runId !== null) {
    return {
      report: byRun.data?.items[0] ?? null,
      source: 'run',
      runId,
      missing: byRun.isError && isNotFound(byRun.error),
      error: byRun.isError ? byRun.error : null,
      loading: byRun.data === undefined && !byRun.isError,
      refetch: () => void byRun.refetch(),
    };
  }
  const following = conversationId !== null;
  return {
    report: null,
    source: 'none',
    runId: null,
    missing: false,
    error: following && latestRuns.isError ? latestRuns.error : null,
    loading: following && latestRuns.data === undefined && !latestRuns.isError,
    refetch: () => void latestRuns.refetch(),
  };
}
