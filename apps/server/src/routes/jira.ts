import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  CreateJiraConnectionRequest,
  CreateJiraDefectDraftRequest,
  CreateJiraWriteApprovalRequest,
  Id,
  JiraIssueKey,
  JiraReadIssueRequest,
  JiraRelatedRequest,
  JiraResolveRequest,
  JiraWriteTarget,
  PutJiraCredentialRequest,
  UpdateJiraConnectionRequest,
  UpdateJiraDefectDraftRequest,
} from '@studio/contracts';
import type {
  ConversationJiraContext,
  JiraConnection,
  JiraConnectionListResponse,
  JiraDefectDraft,
  JiraDefectDraftListResponse,
  JiraFieldListResponse,
  JiraIssueDiff,
  JiraIssueRead,
  JiraIssueReadListResponse,
  JiraProjectListResponse,
  JiraRecheckResponse,
  JiraRegressionCandidateListResponse,
  JiraRelated,
  JiraResolveResponse,
  JiraRunLink,
  JiraSourceDocument,
  JiraWriteApprovalListResponse,
  JiraWritePreview,
  JiraWriteResult,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { SKILL_JIRA_PATH, SKILL_TOKEN_HEADER } from '../agents/skill-workspace.ts';
import { AppError, parseOrThrow } from '../errors.ts';
import { narrowed } from '../identity/ownership.ts';

const JIRA = `${API_PREFIX}/jira`;
const Params = z.object({ id: Id });
const IssueParams = z.object({ id: Id, key: JiraIssueKey });
const DiffQuery = z.object({ against: Id.optional() });
const DraftQuery = z.object({ runId: Id.optional() });
const KeyParams = z.object({ key: JiraIssueKey });
const SkillJiraParams = KeyParams;
const ConnectionQuery = z.object({ connectionId: Id.optional() });

/** Aborted when the client goes away before the answer was sent. */
function signalOf(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}

/**
 * Jira (FAZ 7, `docs/JIRA.md`). Read-only towards Jira, except the guarded write path
 * (`…/approvals`, `…/execute`), which needs writes switched on AND a per-write approval.
 * State-changing requests are accepted from Studio's own origins only (`http/security.ts`).
 */
export function registerJiraRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { service, defects } = ctx.jira;
  const idOf = (params: unknown): string => parseOrThrow(Params, params, 'params').id;

  /* ------------------------------ connections ------------------------------ */

  // K-330b: the skill-mode workspace's `bin/jira-oku` (GET-only, this run's token; text).
  app.get(`${SKILL_JIRA_PATH}/:key`, async (request, reply) => {
    const { key } = parseOrThrow(SkillJiraParams, request.params, 'params');
    const token = request.headers[SKILL_TOKEN_HEADER];
    const text =
      typeof token === 'string' && token !== ''
        ? await ctx.agents.runtime.skillJira(token, key)
        : null;
    if (text === null)
      throw new AppError('forbidden', 403, 'Geçersiz ya da süresi dolmuş skill belirteci');
    return reply.type('text/plain; charset=utf-8').send(text);
  });

  app.get(`${JIRA}/connections`, async (): Promise<JiraConnectionListResponse> => ({
    items: await service.readConnections(),
    secureStoreAvailable: service.secureStoreAvailable,
    testMode: service.testMode,
  }));

  /** The token goes straight to the OS keychain; it is never logged, stored elsewhere or returned. */
  app.post(`${JIRA}/connections`, async (request, reply) => {
    const body = parseOrThrow(CreateJiraConnectionRequest, request.body, 'body');
    const created: JiraConnection = await service.createConnection(body);
    return reply.code(201).send(created);
  });

  app.get(`${JIRA}/connections/:id`, async (request): Promise<JiraConnection> =>
    service.readConnection(idOf(request.params)),
  );

  app.patch(`${JIRA}/connections/:id`, async (request): Promise<JiraConnection> => {
    const body = parseOrThrow(UpdateJiraConnectionRequest, request.body, 'body');
    return service.updateConnection(idOf(request.params), body);
  });

  app.delete(`${JIRA}/connections/:id`, async (request, reply) => {
    await service.deleteConnection(idOf(request.params));
    return reply.code(204).send();
  });

  app.put(`${JIRA}/connections/:id/credential`, async (request): Promise<JiraConnection> => {
    const body = parseOrThrow(PutJiraCredentialRequest, request.body, 'body');
    return service.putCredential(idOf(request.params), body);
  });

  app.post(`${JIRA}/connections/:id/check`, async (request, reply): Promise<JiraConnection> =>
    service.check(idOf(request.params), signalOf(reply)),
  );

  app.get(
    `${JIRA}/connections/:id/fields`,
    async (request, reply): Promise<JiraFieldListResponse> => ({
      items: await service.fields(idOf(request.params), signalOf(reply)),
    }),
  );

  /** Projects the account can browse (max 50, `truncated`); one read-only request to Jira. */
  app.get(
    `${JIRA}/connections/:id/projects`,
    async (request, reply): Promise<JiraProjectListResponse> =>
      service.projects(idOf(request.params), signalOf(reply)),
  );

  app.get(
    `${JIRA}/connections/:id/issues/:key/reads`,
    async (request): Promise<JiraIssueReadListResponse> => {
      const { id, key } = parseOrThrow(IssueParams, request.params, 'params');
      return { items: narrowed(request, 'jiraRead', service.listReads(id, key), (r) => r.id) };
    },
  );

  /* -------------------------------- reading -------------------------------- */

  /** Recognises keys and issue URLs in a text. No network request. */
  app.post(`${JIRA}/resolve`, async (request): Promise<JiraResolveResponse> => {
    const body = parseOrThrow(JiraResolveRequest, request.body, 'body');
    return service.resolve(body.text);
  });

  app.post(`${JIRA}/issues/read`, async (request, reply) => {
    const body = parseOrThrow(JiraReadIssueRequest, request.body, 'body');
    const read: JiraIssueRead = await service.readIssue({
      ...body,
      byPerson: true,
      signal: signalOf(reply),
    });
    return reply.code(201).send(read);
  });

  app.post(`${JIRA}/issues/related`, async (request, reply): Promise<JiraRelated> => {
    const body = parseOrThrow(JiraRelatedRequest, request.body, 'body');
    return service.related({ ...body, signal: signalOf(reply) });
  });

  /** Finished runs of the issue and of its subtasks / linked issues (FAZ 6 verdict). No request to Jira. */
  app.get(
    `${JIRA}/issues/:key/regression-candidates`,
    async (request): Promise<JiraRegressionCandidateListResponse> => {
      const { key } = parseOrThrow(KeyParams, request.params, 'params');
      const query = parseOrThrow(ConnectionQuery, request.query, 'query');
      return {
        items: narrowed(
          request,
          'run',
          service.regressionCandidatesFor(key, query.connectionId),
          (c) => c.runId,
        ),
      };
    },
  );

  app.get(`${JIRA}/reads/:id`, async (request): Promise<JiraIssueRead> =>
    service.getRead(idOf(request.params)),
  );

  /** The read's source document (K-114). Built from the stored read; no Jira request. */
  app.get(`${JIRA}/reads/:id/source`, async (request): Promise<JiraSourceDocument> =>
    service.sourceDocument(idOf(request.params)),
  );

  app.get(`${JIRA}/reads/:id/diff`, async (request): Promise<JiraIssueDiff> => {
    const query = parseOrThrow(DiffQuery, request.query, 'query');
    return service.diffFor(idOf(request.params), query.against);
  });

  app.get(
    `${API_PREFIX}/conversations/:id/jira`,
    async (request): Promise<ConversationJiraContext> => service.context(idOf(request.params)),
  );

  app.delete(`${API_PREFIX}/conversations/:id/jira/focus`, async (request, reply) => {
    service.clearFocus(idOf(request.params));
    return reply.code(204).send();
  });

  app.get(`${API_PREFIX}/test-runs/:id/jira`, async (request): Promise<JiraRunLink> =>
    service.runLink(idOf(request.params)),
  );

  app.post(
    `${API_PREFIX}/test-runs/:id/jira/recheck`,
    async (request, reply): Promise<JiraRecheckResponse> =>
      service.recheck(idOf(request.params), signalOf(reply)),
  );

  /* ----------------------------- defect drafts ----------------------------- */

  app.get(`${JIRA}/defect-drafts`, async (request): Promise<JiraDefectDraftListResponse> => {
    const query = parseOrThrow(DraftQuery, request.query, 'query');
    return { items: narrowed(request, 'run', defects.list(query.runId ?? null), (d) => d.runId) };
  });

  app.post(`${JIRA}/defect-drafts`, async (request, reply) => {
    const body = parseOrThrow(CreateJiraDefectDraftRequest, request.body, 'body');
    const draft: JiraDefectDraft = defects.create(body.runId, body.caseId);
    return reply.code(201).send(draft);
  });

  app.get(`${JIRA}/defect-drafts/:id`, async (request): Promise<JiraDefectDraft> =>
    defects.get(idOf(request.params)),
  );

  app.patch(`${JIRA}/defect-drafts/:id`, async (request): Promise<JiraDefectDraft> => {
    const body = parseOrThrow(UpdateJiraDefectDraftRequest, request.body, 'body');
    return defects.update(idOf(request.params), body);
  });

  app.post(`${JIRA}/defect-drafts/:id/cancel`, async (request): Promise<JiraDefectDraft> =>
    defects.cancel(idOf(request.params)),
  );

  /* --------------------------- guarded external write --------------------------- */

  /** The exact request a write would send. Sends nothing. */
  app.post(
    `${JIRA}/defect-drafts/:id/write-preview`,
    async (request): Promise<JiraWritePreview> => {
      const target = parseOrThrow(JiraWriteTarget, request.body, 'body');
      return defects.preview(idOf(request.params), target);
    },
  );

  /** The user's approval of ONE write: exact target + content hash of the shown request. */
  app.post(`${JIRA}/defect-drafts/:id/approvals`, async (request, reply) => {
    const body = parseOrThrow(CreateJiraWriteApprovalRequest, request.body, 'body');
    return reply.code(201).send(await defects.approve(idOf(request.params), body));
  });

  app.get(
    `${JIRA}/defect-drafts/:id/approvals`,
    async (request): Promise<JiraWriteApprovalListResponse> => ({
      items: defects.approvals(idOf(request.params)),
    }),
  );

  app.post(`${JIRA}/approvals/:id/execute`, async (request): Promise<JiraWriteResult> =>
    defects.execute(idOf(request.params)),
  );
}
