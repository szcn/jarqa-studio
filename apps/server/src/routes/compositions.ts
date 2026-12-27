/**
 * FAZ 8 package C endpoints (K-247, K-248): skill composition (§7) and collaborative skill
 * authoring (§8). Contract: `packages/contracts/src/composition.ts`.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  ComposeSkillRequest,
  ConflictId,
  CustomizeCompositionRequest,
  DecideProposalRequest,
  Id,
  ResolveConflictRequest,
  StandardProposalRequest,
} from '@studio/contracts';
import type {
  ComposedSkill,
  CompositionListResponse,
  DraftMergeResult,
  DraftProposalListResponse,
  StandardProposalResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import type { Composition } from '../composition/index.ts';
import { parseOrThrow } from '../errors.ts';

const IdParams = z.object({ id: Id });
const ConflictParams = z.object({ id: Id, conflictId: ConflictId });
const ProposalParams = z.object({ id: Id, proposalId: Id });
const COMPOSITIONS = `${API_PREFIX}/compositions`;
const DRAFTS = `${API_PREFIX}/workspace-drafts`;
/** A composition submission's customisation ops, or a decision over 200 hunks. */
const BODY_LIMIT = 1024 * 1024;

export function registerCompositionRoutes(
  app: FastifyInstance,
  ctx: StudioContext,
  composition: Composition,
): void {
  const { service } = composition;
  const drafts = ctx.agents.drafts;
  const idOf = (params: unknown): string => parseOrThrow(IdParams, params, 'params').id;

  /** 202: the pipeline runs in the background; `composition.updated` follows each stage. */
  app.post(COMPOSITIONS, async (request, reply): Promise<ComposedSkill> => {
    const body = parseOrThrow(ComposeSkillRequest, request.body, 'body');
    return reply.code(202).send(service.start(body));
  });

  app.get(`${COMPOSITIONS}/:id`, async (request): Promise<ComposedSkill> =>
    service.get(idOf(request.params)),
  );

  app.get(
    `${API_PREFIX}/conversations/:id/compositions`,
    async (request): Promise<CompositionListResponse> => ({
      items: service.list(idOf(request.params)),
    }),
  );

  app.post(
    `${COMPOSITIONS}/:id/conflicts/:conflictId/resolve`,
    async (request): Promise<ComposedSkill> => {
      const params = parseOrThrow(ConflictParams, request.params, 'params');
      const body = parseOrThrow(ResolveConflictRequest, request.body, 'body');
      return service.resolveConflict(params.id, params.conflictId, body);
    },
  );

  app.post(
    `${COMPOSITIONS}/:id/customize`,
    { bodyLimit: BODY_LIMIT },
    async (request): Promise<ComposedSkill> => {
      const body = parseOrThrow(CustomizeCompositionRequest, request.body, 'body');
      return service.customize(idOf(request.params), body);
    },
  );

  app.post(`${COMPOSITIONS}/:id/cancel`, async (request): Promise<ComposedSkill> =>
    service.cancel(idOf(request.params)),
  );

  /* §8 collaborative authoring */

  app.get(`${DRAFTS}/:id/proposals`, async (request): Promise<DraftProposalListResponse> => ({
    items: drafts.proposals(idOf(request.params)),
  }));

  app.post(
    `${DRAFTS}/:id/proposals/:proposalId/decide`,
    { bodyLimit: BODY_LIMIT },
    async (request): Promise<DraftMergeResult> => {
      const params = parseOrThrow(ProposalParams, request.params, 'params');
      const body = parseOrThrow(DecideProposalRequest, request.body, 'body');
      return drafts.decideProposal(params.id, params.proposalId, body);
    },
  );

  app.post(
    `${API_PREFIX}/skills/standard-proposals`,
    async (request, reply): Promise<StandardProposalResponse> => {
      const body = parseOrThrow(StandardProposalRequest, request.body, 'body');
      return reply.code(202).send(service.standardProposals(body));
    },
  );
}
