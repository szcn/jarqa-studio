import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, Id, StartReviewRequest } from '@studio/contracts';
import type { ReviewListResponse, ReviewReport } from '@studio/contracts';
import { parseOrThrow } from '../errors.ts';
import type { ReviewService } from '../review/index.ts';

const Params = z.object({ id: Id });

/**
 * FAZ 8 §12 (K-257): independent QA review.
 * - `POST /api/test-runs/:id/reviews` → 202 `ReviewReport` (`running`): a REAL reviewer run
 *   starts. 404 unknown run; 409 run not ended, a review already running, the reviewer executed
 *   in the run, or `review_round_limit`; 400 the agent is not a reviewer.
 * - `GET /api/test-runs/:id/reviews` → `ReviewListResponse`, newest first.
 * - `GET /api/reviews/:id` → `ReviewReport`.
 */
export function registerReviewRoutes(app: FastifyInstance, review: ReviewService): void {
  const idOf = (params: unknown): string => parseOrThrow(Params, params, 'params').id;

  app.post(`${API_PREFIX}/test-runs/:id/reviews`, async (request, reply) => {
    const body = parseOrThrow(StartReviewRequest, request.body ?? {}, 'body');
    const report: ReviewReport = await review.start(idOf(request.params), body);
    return reply.code(202).send(report);
  });

  app.get(`${API_PREFIX}/test-runs/:id/reviews`, async (request): Promise<ReviewListResponse> => ({
    items: review.list(idOf(request.params)),
  }));

  app.get(`${API_PREFIX}/reviews/:id`, async (request): Promise<ReviewReport> =>
    review.get(idOf(request.params)),
  );
}
