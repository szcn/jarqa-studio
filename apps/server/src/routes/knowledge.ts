import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  CreateKnowledgeSourceRequest,
  Id,
  KnowledgeDocumentContentQuery,
  KnowledgeDocumentListQuery,
  KnowledgeDocumentRef,
  KnowledgePreviewRequest,
  KnowledgeRunListQuery,
  PutKnowledgeProfileRequest,
  StartKnowledgeSyncRequest,
  UpdateKnowledgeSourceRequest,
} from '@studio/contracts';
import type {
  KnowledgeDocument,
  KnowledgeDocumentContent,
  KnowledgeDocumentListResponse,
  KnowledgeHealth,
  KnowledgeProfileStatus,
  KnowledgeRunListResponse,
  KnowledgeSource,
  KnowledgeSourceDeleteResponse,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { AppError, parseOrThrow } from '../errors.ts';
import type { KnowledgeService } from '../knowledge/service.ts';

const KNOWLEDGE = `${API_PREFIX}/knowledge`;
const Params = z.object({ id: Id });

/**
 * Company knowledge (FAZ 7.3, `docs/KNOWLEDGE.md`). With `STUDIO_KNOWLEDGE_ENABLED` off only
 * `GET …/health` answers (`enabled: false`); every other route is `knowledge_disabled` (409: a
 * state of this install, not a server fault).
 * State-changing requests come from Studio's own origins only (`http/security.ts`).
 */
export function registerKnowledgeRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const service = (): KnowledgeService => {
    if (!ctx.knowledge)
      throw new AppError(
        'knowledge_disabled',
        409,
        'Şirket bilgisi kapalı (STUDIO_KNOWLEDGE_ENABLED).',
      );
    return ctx.knowledge.service;
  };
  const idOf = (params: unknown): string => parseOrThrow(Params, params, 'params').id;

  app.get(`${KNOWLEDGE}/health`, async (): Promise<KnowledgeHealth> => {
    if (!ctx.knowledge)
      return {
        enabled: false,
        status: 'unknown',
        reachable: false,
        version: null,
        profile: null,
        codePolicy: null,
        error: null,
        checkedAt: new Date().toISOString(),
      };
    return ctx.knowledge.service.health();
  });

  app.put(`${KNOWLEDGE}/profile`, async (request): Promise<KnowledgeProfileStatus> => {
    const body = parseOrThrow(PutKnowledgeProfileRequest, request.body, 'body');
    return service().setDeclaredProfile(body.declared);
  });

  /* --------------------------------------------------------- sources */

  app.get(`${KNOWLEDGE}/sources`, async (): Promise<KnowledgeSourceListResponse> =>
    service().listSources(),
  );

  app.post(`${KNOWLEDGE}/sources`, async (request, reply) => {
    const body = parseOrThrow(CreateKnowledgeSourceRequest, request.body, 'body');
    const created: KnowledgeSource = await service().createSource(body);
    return reply.code(201).send(created);
  });

  app.get(`${KNOWLEDGE}/sources/:id`, async (request): Promise<KnowledgeSource> =>
    service().getSource(idOf(request.params)),
  );

  app.patch(`${KNOWLEDGE}/sources/:id`, async (request): Promise<KnowledgeSource> => {
    const body = parseOrThrow(UpdateKnowledgeSourceRequest, request.body, 'body');
    return service().updateSource(idOf(request.params), body);
  });

  /** Revocation: the source's documents leave every bank (purge run), then the source goes. */
  app.delete(`${KNOWLEDGE}/sources/:id`, async (request, reply) => {
    const run = service().deleteSource(idOf(request.params));
    const body: KnowledgeSourceDeleteResponse = { run };
    return reply.code(202).send(body);
  });

  /** Counts, content check and estimate; nothing is written to any bank. */
  app.post(`${KNOWLEDGE}/sources/:id/preview`, async (request): Promise<KnowledgeSyncPlan> => {
    const body = parseOrThrow(KnowledgePreviewRequest, request.body ?? {}, 'body');
    return service().preview(idOf(request.params), body);
  });

  app.post(`${KNOWLEDGE}/sources/:id/sync`, async (request, reply) => {
    const body = parseOrThrow(StartKnowledgeSyncRequest, request.body ?? {}, 'body');
    const run: KnowledgeSyncRun = await service().startSync(idOf(request.params), body);
    return reply.code(202).send(run);
  });

  /* ------------------------------------------------------------ runs */

  app.get(`${KNOWLEDGE}/runs`, async (request): Promise<KnowledgeRunListResponse> => {
    const query = parseOrThrow(KnowledgeRunListQuery, request.query, 'query');
    return { items: service().listRuns(query) };
  });

  app.get(`${KNOWLEDGE}/runs/:id`, async (request): Promise<KnowledgeSyncRun> =>
    service().getRun(idOf(request.params)),
  );

  app.post(`${KNOWLEDGE}/runs/:id/cancel`, async (request): Promise<KnowledgeSyncRun> =>
    service().cancelRun(idOf(request.params)),
  );

  app.post(`${KNOWLEDGE}/runs/:id/resume`, async (request, reply) => {
    const run: KnowledgeSyncRun = await service().resumeRun(idOf(request.params));
    return reply.code(202).send(run);
  });

  /* ------------------------------------------------------- documents */

  app.get(`${KNOWLEDGE}/documents`, async (request): Promise<KnowledgeDocumentListResponse> => {
    const query = parseOrThrow(KnowledgeDocumentListQuery, request.query, 'query');
    return service().listDocuments(query);
  });

  /** The stored text of one document, as plain text: unmasked unless the source masks (K-187, #249). */
  app.get(`${KNOWLEDGE}/documents/content`, async (request): Promise<KnowledgeDocumentContent> => {
    const query = parseOrThrow(KnowledgeDocumentContentQuery, request.query, 'query');
    return service().documentContent(query);
  });

  /** Document ids hold `/`: they travel in the body, not the path. */
  app.post(`${KNOWLEDGE}/documents/delete`, async (request): Promise<KnowledgeDocument> => {
    const body = parseOrThrow(KnowledgeDocumentRef, request.body, 'body');
    return service().deleteDocument(body);
  });

  app.post(`${KNOWLEDGE}/documents/include`, async (request): Promise<KnowledgeDocument> => {
    const body = parseOrThrow(KnowledgeDocumentRef, request.body, 'body');
    return service().includeDocument(body);
  });
}
