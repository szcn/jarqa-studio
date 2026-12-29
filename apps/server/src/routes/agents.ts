import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AgentStatus,
  API_PREFIX,
  AssignSkillsRequest,
  CreateAgentRequest,
  DefinitionName,
  DiffQuery,
  DuplicateDefinitionRequest,
  PreviewAgentRequest,
  RollbackDefinitionRequest,
  SetAgentStatusRequest,
  StartAgentRunRequest,
  UpdateAgentRequest,
  ValidateAgentRequest,
} from '@studio/contracts';
import type {
  AgentDetail,
  AgentPerformance,
  AgentListResponse,
  AgentRunListResponse,
  DefinitionDiff,
  DefinitionRevisionContent,
  PreviewAgentResponse,
  ToolListResponse,
  ValidateAgentResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';

const BASE = `${API_PREFIX}/agents`;
const IdParams = z.object({ id: DefinitionName });
const RevisionParams = z.object({
  id: DefinitionName,
  revision: z.coerce.number().int().positive(),
});
const ListQuery = z.object({ status: AgentStatus.optional() });

/** An `AGENT.md` of 200 000 characters, JSON-escaped, next to a structured definition. */
const MARKDOWN_BODY_LIMIT = 2 * 1024 * 1024;

export function registerAgentRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { service, runtime, runs } = ctx.agents;
  const idOf = (params: unknown): string => parseOrThrow(IdParams, params, 'params').id;
  const large = { bodyLimit: MARKDOWN_BODY_LIMIT };

  app.get(`${API_PREFIX}/tools`, async (): Promise<ToolListResponse> => ({
    items: service.tools(),
  }));

  app.get(BASE, async (request): Promise<AgentListResponse> => {
    const query = parseOrThrow(ListQuery, request.query, 'query');
    return {
      items: service.list({ status: query.status }),
      tools: service.tools(),
      defaultAgentId: runtime.defaultAgentId(ctx.providers.defaultKind),
    };
  });

  app.post(`${BASE}/validate`, large, async (request): Promise<ValidateAgentResponse> => {
    const body = parseOrThrow(ValidateAgentRequest, request.body, 'body');
    return service.validate(body.markdown);
  });

  app.post(`${BASE}/preview`, large, async (request): Promise<PreviewAgentResponse> => {
    const body = parseOrThrow(PreviewAgentRequest, request.body, 'body');
    return service.preview(body.definition, body.baseMarkdown);
  });

  app.post(BASE, large, async (request, reply) => {
    const body = parseOrThrow(CreateAgentRequest, request.body, 'body');
    return reply.code(201).send(service.create(body));
  });

  app.get(`${BASE}/:id`, async (request): Promise<AgentDetail> =>
    service.get(idOf(request.params)),
  );

  app.put(`${BASE}/:id`, large, async (request): Promise<AgentDetail> => {
    const body = parseOrThrow(UpdateAgentRequest, request.body, 'body');
    return service.update(idOf(request.params), body);
  });

  app.post(`${BASE}/:id/duplicate`, async (request, reply) => {
    const body = parseOrThrow(DuplicateDefinitionRequest, request.body, 'body');
    return reply.code(201).send(service.duplicate(idOf(request.params), body.name));
  });

  app.post(`${BASE}/:id/status`, async (request): Promise<AgentDetail> => {
    const body = parseOrThrow(SetAgentStatusRequest, request.body, 'body');
    return service.setStatus(idOf(request.params), body.status);
  });

  app.put(`${BASE}/:id/skills`, async (request): Promise<AgentDetail> => {
    const body = parseOrThrow(AssignSkillsRequest, request.body, 'body');
    return service.assignSkills(idOf(request.params), body.skills, body.baseRevision);
  });

  app.post(`${BASE}/:id/rollback`, async (request): Promise<AgentDetail> => {
    const body = parseOrThrow(RollbackDefinitionRequest, request.body, 'body');
    return service.rollback(idOf(request.params), body.revision);
  });

  app.get(
    `${BASE}/:id/revisions/:revision`,
    async (request): Promise<DefinitionRevisionContent> => {
      const { id, revision } = parseOrThrow(RevisionParams, request.params, 'params');
      return { revision, markdown: service.revisionContent(id, revision) };
    },
  );

  app.get(`${BASE}/:id/diff`, async (request): Promise<DefinitionDiff> => {
    const query = parseOrThrow(DiffQuery, request.query, 'query');
    return service.diff(idOf(request.params), query.from, query.to);
  });

  app.delete(`${BASE}/:id`, async (request, reply) => {
    service.delete(idOf(request.params));
    return reply.code(204).send();
  });

  /** A REAL model call. Answers as soon as the run is recorded; its end arrives as an event. */
  app.post(`${BASE}/:id/runs`, async (request, reply) => {
    const id = idOf(request.params);
    const body = parseOrThrow(StartAgentRunRequest, request.body, 'body');
    if (body.draftId === undefined && !service.load(id)) throw new NotFoundError('Ajan bulunamadı');
    const { run, done } = await runtime.start({
      agentId: id,
      input: body.input,
      taskType: body.taskType,
      skills: body.skills,
      model: body.model,
      draftId: body.draftId,
    });
    done.catch((err: unknown) => request.log.error({ err, runId: run.id }, 'agent run crashed'));
    return reply.code(202).send(run);
  });

  app.get(`${BASE}/:id/runs`, async (request): Promise<AgentRunListResponse> => ({
    items: runs.listByAgent(idOf(request.params), undefined, ctx.ownership.viewer(request)),
  }));

  /** FAZ 8 §6 (K-252): verified past performance, counts only; zeros when nothing is stored. */
  app.get(`${BASE}/:id/performance`, async (request): Promise<AgentPerformance> =>
    ctx.agents.orchestrator.performance(idOf(request.params)),
  );
}
