import {
  TaskGraph,
  type GraphStatus,
  type GraphTaskStatus,
  type SetGraphTaskAgentRequest,
} from '@studio/contracts';
import { useMutation } from '@tanstack/react-query';
import { ApiClientError, createApiClient, type ApiClientOptions } from '../api/client';
import { conflictKind } from '../api/conflict';
import { queryClient } from '../api/queries';
import { readFailureText } from '../api/readFailure';
import { seg, write } from '../api/request';
import { t } from '../i18n';

/*
 * FAZ 8 §6 (W2): the user changes a graph task's agent before it starts.
 * `PUT /api/graphs/:id/tasks/:taskId/agent` (`SetGraphTaskAgentRequest`) → `TaskGraph`.
 * The server answers 409 `graph_started` when the task is no longer `pending` / `ready`,
 * 409 `stale_revision` when `baseRevision` is old, 400 `graph_invalid` when the agent cannot run.
 * The server keeps the suggestion in `GraphTask.override`.
 */

export type GraphAgentApi = ReturnType<typeof createGraphAgentApi>;

export function createGraphAgentApi(options: ApiClientOptions = {}) {
  const { request } = createApiClient(options);
  return {
    setTaskAgent: (graphId: string, taskId: string, body: SetGraphTaskAgentRequest) =>
      request(
        TaskGraph,
        `/api/graphs/${seg(graphId)}/tasks/${seg(taskId)}/agent`,
        write('PUT', body),
      ),
  };
}

export const graphAgentApi = createGraphAgentApi();

/**
 * The task statuses in which the server still lets the agent be changed: not started yet, or
 * blocked (a task blocked by its agent becomes runnable with another one).
 */
const CHANGEABLE: readonly GraphTaskStatus[] = ['pending', 'ready', 'blocked'];
/** The graph statuses in which it has not started (`invalid`: nothing runnable yet). */
const NOT_STARTED: readonly GraphStatus[] = ['planned', 'invalid'];

/**
 * Whether the change is offered. The server refuses it (409 `graph_started`) once the graph has
 * started, even for a task still waiting for its dependencies; without the graph's status only
 * the task's is known.
 */
export const canChangeAgent = (status: GraphTaskStatus, graphStatus?: GraphStatus) =>
  CHANGEABLE.includes(status) && (graphStatus === undefined || NOT_STARTED.includes(graphStatus));

export interface AgentChangeFailure {
  kind: 'graph_started' | 'stale_revision' | 'other';
  /** One sentence for the user. */
  summary: string;
  /** The server's own words (message, fields, code, request id), as `readFailureText` gives them. */
  detail: string | null;
}

export function describeAgentChangeFailure(error: unknown): AgentChangeFailure {
  const { summary, detail } = readFailureText(error);
  const reason = conflictKind(error);
  if (reason === 'graph_started')
    return { kind: 'graph_started', summary: t('agentRationale.change.graphStarted'), detail };
  if (reason === 'stale_revision')
    return { kind: 'stale_revision', summary: t('agentRationale.change.stale'), detail };
  return {
    kind: 'other',
    summary: error instanceof ApiClientError ? summary : t('agentRationale.change.failed'),
    detail,
  };
}

export interface SetGraphTaskAgentVariables {
  graphId: string;
  taskId: string;
  agentId: string;
  baseRevision: number;
}

/** The change as a mutation; `onChanged` gets the graph the server answered with. */
export function useSetGraphTaskAgent(
  options: { onChanged?(graph: TaskGraph): void; api?: GraphAgentApi } = {},
) {
  const api = options.api ?? graphAgentApi;
  return useMutation(
    {
      mutationFn: ({ graphId, taskId, agentId, baseRevision }: SetGraphTaskAgentVariables) =>
        api.setTaskAgent(graphId, taskId, { agentId, baseRevision }),
      onSuccess: (graph) => options.onChanged?.(graph),
    },
    queryClient,
  );
}
