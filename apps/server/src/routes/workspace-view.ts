import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, Id } from '@studio/contracts';
import type { GraphLiveView, WorkspaceViewSuggestion } from '@studio/contracts';
import { NotFoundError, parseOrThrow } from '../errors.ts';
import type { WorkspaceView } from '../workspace-view/index.ts';

const Params = z.object({ id: Id });

/**
 * FAZ 8 E (K-256). Read-only:
 * - `GET /api/graphs/:id/live` → `GraphLiveView`; unknown graph 404.
 * - `GET /api/conversations/:id/workspace-view` → `WorkspaceViewSuggestion`; unknown
 *   conversation 404.
 */
export function registerWorkspaceViewRoutes(
  app: FastifyInstance,
  view: WorkspaceView,
  conversationExists: (id: string) => boolean,
): void {
  app.get(`${API_PREFIX}/graphs/:id/live`, async (request): Promise<GraphLiveView> => {
    const { id } = parseOrThrow(Params, request.params, 'params');
    const live = view.live(id);
    if (!live) throw new NotFoundError('Grafik bulunamadı');
    return live;
  });

  app.get(
    `${API_PREFIX}/conversations/:id/workspace-view`,
    async (request): Promise<WorkspaceViewSuggestion> => {
      const { id } = parseOrThrow(Params, request.params, 'params');
      if (!conversationExists(id)) throw new NotFoundError('Konuşma bulunamadı');
      return view.suggestion(id);
    },
  );

  // Before the database closes: a derivation still scheduled must not read it.
  app.addHook('preClose', async () => view.dispose());
}
