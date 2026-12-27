import {
  AgentDetail,
  AgentListResponse,
  AgentRun,
  AgentRunListResponse,
  DefinitionDiff,
  DefinitionRevisionContent,
  PreviewAgentResponse,
  ValidateAgentResponse,
  type AgentStatus,
  type AssignSkillsRequest,
  type CreateAgentRequest,
  type DuplicateDefinitionRequest,
  type PreviewAgentRequest,
  type RollbackDefinitionRequest,
  type SetAgentStatusRequest,
  type StartAgentRunRequest,
  type UpdateAgentRequest,
  type ValidateAgentRequest,
} from '@studio/contracts';
import { createApiClient, DEFAULT_SEND_TIMEOUT_MS, type ApiClientOptions } from './client';
import { queryString, seg, write } from './request';

/**
 * Starting a run answers 202 as soon as the run is recorded; the work itself is followed
 * through `agent.run.*` events. The deadline covers the start only, like a chat send.
 */
export const AGENT_RUN_START_TIMEOUT_MS = DEFAULT_SEND_TIMEOUT_MS;

export interface AgentsApiOptions extends ApiClientOptions {
  runStartTimeoutMs?: number;
}

export type AgentsApi = ReturnType<typeof createAgentsApi>;

/**
 * `/api/agents*` and `/api/agent-runs*`. Conflicts work as for skills: 409 `conflict`, reason
 * through `conflictKind(error)`. The interface never writes `AGENT.md` text itself: it sends a
 * structured `definition` and the server renders it (`preview`).
 */
export function createAgentsApi(options: AgentsApiOptions = {}) {
  const { runStartTimeoutMs, ...clientOptions } = options;
  const { request, requestEmpty } = createApiClient(clientOptions);
  const base = '/api/agents';
  const runs = '/api/agent-runs';
  const path = (id: string) => `${base}/${seg(id)}`;

  return {
    /** Agents (without `status`: those not archived) and the tool catalogue. */
    list: (params: { status?: AgentStatus } = {}) =>
      request(AgentListResponse, `${base}${queryString({ status: params.status })}`),

    get: (id: string) => request(AgentDetail, path(id)),

    validate: (markdown: string) =>
      request(
        ValidateAgentResponse,
        `${base}/validate`,
        write('POST', { markdown } satisfies ValidateAgentRequest),
      ),

    /** Renders a structured definition as `AGENT.md` text on the server. Saves nothing. */
    preview: (body: PreviewAgentRequest) =>
      request(PreviewAgentResponse, `${base}/preview`, write('POST', body)),

    /** 201. Exactly one of `markdown` and `definition`. */
    create: (body: CreateAgentRequest) => request(AgentDetail, base, write('POST', body)),

    update: (id: string, body: UpdateAgentRequest) =>
      request(AgentDetail, path(id), write('PUT', body)),

    /** 204. A built-in without a user copy is a `builtin_read_only` conflict. */
    remove: (id: string) => requestEmpty(path(id), write('DELETE')),

    duplicate: (id: string, newId: string) =>
      request(
        AgentDetail,
        `${path(id)}/duplicate`,
        write('POST', { name: newId } satisfies DuplicateDefinitionRequest),
      ),

    /** `archived` archives; `enabled` or `disabled` also takes an agent out of the archive. */
    setStatus: (id: string, status: AgentStatus) =>
      request(
        AgentDetail,
        `${path(id)}/status`,
        write('POST', { status } satisfies SetAgentStatusRequest),
      ),

    assignSkills: (id: string, body: AssignSkillsRequest) =>
      request(AgentDetail, `${path(id)}/skills`, write('PUT', body)),

    rollback: (id: string, revision: number) =>
      request(
        AgentDetail,
        `${path(id)}/rollback`,
        write('POST', { revision } satisfies RollbackDefinitionRequest),
      ),

    revision: (id: string, revision: number) =>
      request(DefinitionRevisionContent, `${path(id)}/revisions/${seg(String(revision))}`),

    diff: (id: string, from: number, to: number) =>
      request(DefinitionDiff, `${path(id)}/diff${queryString({ from, to })}`),

    /* ---- Runs ---- */

    /** 202. A REAL model call: it runs the agent outside a conversation, on a user action only. */
    startRun: (id: string, body: StartAgentRunRequest) =>
      request(
        AgentRun,
        `${path(id)}/runs`,
        write('POST', body, runStartTimeoutMs ?? AGENT_RUN_START_TIMEOUT_MS),
      ),

    listRuns: (id: string) => request(AgentRunListResponse, `${path(id)}/runs`),

    /** The runs of one conversation. */
    listConversationRuns: (conversationId: string) =>
      request(AgentRunListResponse, `${runs}${queryString({ conversationId })}`),

    getRun: (runId: string) => request(AgentRun, `${runs}/${seg(runId)}`),

    cancelRun: (runId: string) => request(AgentRun, `${runs}/${seg(runId)}/cancel`, write('POST')),
  };
}

export const agentsApi = createAgentsApi();
