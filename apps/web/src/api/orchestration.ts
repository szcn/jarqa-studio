import {
  Conversation,
  TaskSelection,
  type SelectForTaskRequest,
  type SetConversationAgentRequest,
  type SetSelectedAgentRequest,
} from '@studio/contracts';
import { createApiClient, type ApiClientOptions } from './client';
import { seg, write } from './request';

/**
 * Selection is one structured call to the real model (the router agent): 40–60 s is normal.
 * The interface shows a waiting state for as long as it takes.
 */
export const SELECT_TIMEOUT_MS = 120_000;

export interface OrchestrationApiOptions extends ApiClientOptions {
  selectTimeoutMs?: number;
}

export type OrchestrationApi = ReturnType<typeof createOrchestrationApi>;

export function createOrchestrationApi(options: OrchestrationApiOptions = {}) {
  const { selectTimeoutMs, ...clientOptions } = options;
  const { request } = createApiClient(clientOptions);

  return {
    /**
     * Picks agents and skills for a task. A REAL model call; it runs nothing. With
     * `conversationId` the result is also kept as that conversation's `selection` draft
     * (`TaskSelection.id` is the draft id).
     */
    select: (body: SelectForTaskRequest) =>
      request(
        TaskSelection,
        '/api/orchestration/select',
        write('POST', body, selectTimeoutMs ?? SELECT_TIMEOUT_MS),
      ),

    /**
     * FAZ 8 §6 (paket B): the user puts another agent in place of one of a single-agent
     * selection's agents. `PUT /api/selections/:selectionId/agents/:currentAgentId` → the
     * changed `TaskSelection` (the agent's `override` names the suggested one; choosing the
     * suggested agent again clears it). 404: the selection or an agent is missing; 400: the new
     * agent is already in the selection; 409 `conflict` with `agent_unusable` or
     * `graph_started`. A task graph's agents are changed on the graph
     * (`PUT /api/graphs/:id/tasks/:taskId/agent`).
     */
    changeSelectionAgent: (selectionId: string, currentAgentId: string, agentId: string) =>
      request(
        TaskSelection,
        `/api/selections/${seg(selectionId)}/agents/${seg(currentAgentId)}`,
        write('PUT', { agentId } satisfies SetSelectedAgentRequest),
      ),

    /**
     * Sets the agent that runs a conversation; null means plain chat without an agent.
     * Answers 409 while a reply is in progress.
     */
    setConversationAgent: (conversationId: string, agentId: string | null) =>
      request(
        Conversation,
        `/api/conversations/${seg(conversationId)}/agent`,
        write('PUT', { agentId } satisfies SetConversationAgentRequest),
      ),
  };
}

export const orchestrationApi = createOrchestrationApi();
