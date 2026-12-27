import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AnswerQuestionRequest,
  API_PREFIX,
  Id,
  SaveWorkspaceDraftRequest,
  DefinitionName,
  SelectForTaskRequest,
  SetConversationAgentRequest,
  SetSelectedAgentRequest,
  UpdateWorkspaceDraftRequest,
} from '@studio/contracts';
import type {
  AgentQuestion,
  AnswerQuestionResponse,
  Conversation,
  ConversationWorkspace,
  TaskSelection,
  WorkspaceDraft,
  WorkspaceDraftRevisionsResponse,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { AnswerOnce } from '../conversations/answer-once.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';

const IdParams = z.object({ id: Id });
const SelectionAgentParams = z.object({ id: Id, agentId: DefinitionName });
const DRAFTS = `${API_PREFIX}/workspace-drafts`;
/** A draft of 200 000 characters, JSON-escaped. */
const DRAFT_BODY_LIMIT = 2 * 1024 * 1024;

export function registerWorkspaceRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { drafts, questions, runs, runtime, orchestrator } = ctx.agents;
  const idOf = (params: unknown): string => parseOrThrow(IdParams, params, 'params').id;
  const answers = new AnswerOnce(ctx.database.sqlite, runtime);

  /** A REAL model call (the orchestrator agent). Chooses; runs nothing. */
  app.post(`${API_PREFIX}/orchestration/select`, async (request, reply): Promise<TaskSelection> => {
    const body = parseOrThrow(SelectForTaskRequest, request.body, 'body');
    // The answer is this response: when the client goes away nobody will read it, so the
    // model call is stopped instead of running (and being paid for) to the end.
    const gone = new AbortController();
    const onClose = (): void => {
      if (!reply.raw.writableFinished) gone.abort();
    };
    reply.raw.once('close', onClose);
    try {
      return await orchestrator.select(body.task, body.conversationId, gone.signal);
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  /** FAZ 8 §6 (K-252): the user replaces a selected agent; no model call. */
  app.put(
    `${API_PREFIX}/selections/:id/agents/:agentId`,
    async (request): Promise<TaskSelection> => {
      const params = parseOrThrow(SelectionAgentParams, request.params, 'params');
      const body = parseOrThrow(SetSelectedAgentRequest, request.body, 'body');
      return orchestrator.setAgent(params.id, params.agentId, body.agentId);
    },
  );

  app.get(
    `${API_PREFIX}/conversations/:id/workspace`,
    async (request): Promise<ConversationWorkspace> => {
      const id = idOf(request.params);
      if (!ctx.stores.conversations.getConversation(id))
        throw new NotFoundError('Konuşma bulunamadı');
      return {
        drafts: drafts.list(id),
        questions: questions.listByConversation(id).map((item) => runtime.withWaiting(item)),
        runs: runs.listByConversation(id),
      };
    },
  );

  /** 409 while an answer is running. The new agent starts from the visible history. */
  app.put(`${API_PREFIX}/conversations/:id/agent`, async (request): Promise<Conversation> => {
    const body = parseOrThrow(SetConversationAgentRequest, request.body, 'body');
    return ctx.engine.setAgent(idOf(request.params), body.agentId);
  });

  app.get(`${DRAFTS}/:id`, async (request): Promise<WorkspaceDraft> =>
    drafts.get(idOf(request.params)),
  );

  /** Read only: what the draft's content was at each kept iteration, newest first. */
  app.get(`${DRAFTS}/:id/revisions`, async (request): Promise<WorkspaceDraftRevisionsResponse> => ({
    items: drafts.revisions(idOf(request.params)),
  }));

  app.put(
    `${DRAFTS}/:id`,
    { bodyLimit: DRAFT_BODY_LIMIT },
    async (request): Promise<WorkspaceDraft> => {
      const body = parseOrThrow(UpdateWorkspaceDraftRequest, request.body, 'body');
      // K-248: a stale `baseIteration` is a 409 `stale_iteration`; nothing changes.
      return drafts.updateContent(idOf(request.params), body.content, body.baseIteration);
    },
  );

  /** Atomic. An invalid draft is a 400 and the saved definition stays byte for byte as it was. */
  app.post(`${DRAFTS}/:id/save`, async (request): Promise<WorkspaceDraft> => {
    const body = parseOrThrow(SaveWorkspaceDraftRequest, request.body ?? {}, 'body');
    return drafts.save(idOf(request.params), {
      name: body.name,
      origin: 'user',
      acceptUnresolvedConflictIds: body.acceptUnresolvedConflictIds,
    });
  });

  app.post(`${DRAFTS}/:id/discard`, async (request): Promise<WorkspaceDraft> =>
    drafts.discard(idOf(request.params)),
  );

  app.get(`${API_PREFIX}/questions/:id`, async (request): Promise<AgentQuestion> =>
    runtime.question(idOf(request.params)),
  );

  /**
   * Answers a question of any kind and continues the conversation. Secret values go to the
   * run's in-memory vault only; environment approvals register the environment. 409 when the
   * question is not open, except for a retry of the request that answered it (same
   * `clientRequestId`, same answers): that gets the first response and changes nothing.
   */
  app.post(
    `${API_PREFIX}/questions/:id/answer`,
    async (request): Promise<AnswerQuestionResponse> => {
      const body = parseOrThrow(AnswerQuestionRequest, request.body, 'body');
      return answers.answer(idOf(request.params), body);
    },
  );

  app.post(`${API_PREFIX}/questions/:id/dismiss`, async (request): Promise<AgentQuestion> =>
    runtime.dismissQuestion(idOf(request.params)),
  );
}
