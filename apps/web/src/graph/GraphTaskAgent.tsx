import type { GraphTask, TaskGraph } from '@studio/contracts';
import { useId, useState } from 'react';
import { useAgents } from '../api/definitionQueries';
import { Button, Select, type SelectOption } from '../ds';
import { t } from '../i18n';
import { AgentRationale, ExpertRoleBadges } from './AgentRationale';
import {
  canChangeAgent,
  describeAgentChangeFailure,
  useSetGraphTaskAgent,
  type GraphAgentApi,
} from './useGraphTaskAgent';

/*
 * FAZ 8 §6 (W2): a graph task's agent, why it was chosen, and the way to change it before the
 * task starts. For the graph panels (W1) to mount on a task; it reads the agent list itself and
 * hands the server's new graph to `onChanged`. A refused change is shown in the server's words.
 */

export interface GraphTaskAgentProps {
  /** `status` given: the change is offered only before the graph starts (409 otherwise). */
  graph: Pick<TaskGraph, 'id' | 'revision'> & Partial<Pick<TaskGraph, 'status'>>;
  task: Pick<GraphTask, 'id' | 'agentId' | 'status' | 'rationale' | 'override'>;
  onChanged?(graph: TaskGraph): void;
  /** Tests only: another client. */
  api?: GraphAgentApi;
}

export function GraphTaskAgent({ graph, task, onChanged, api }: GraphTaskAgentProps) {
  const labelId = useId();
  const agents = useAgents();
  const [choice, setChoice] = useState(task.agentId);
  const [changedTo, setChangedTo] = useState<string | null>(null);
  const change = useSetGraphTaskAgent({
    api,
    onChanged: (next) => {
      setChangedTo(next.tasks.find((item) => item.id === task.id)?.agentId ?? choice);
      onChanged?.(next);
    },
  });
  const editable = canChangeAgent(task.status, graph.status);

  // Only an agent that can run is offered; the current one stays listed whatever its state.
  const items = agents.data?.items ?? [];
  const options: SelectOption<string>[] = items
    .filter((agent) => agent.id === task.agentId || (agent.status === 'enabled' && agent.valid))
    .map((agent) => ({
      value: agent.id,
      label:
        agent.status === 'enabled' && agent.valid
          ? `${agent.name} (${agent.id})`
          : `${agent.name} (${agent.id}) · ${t('agentRationale.change.unusable')}`,
    }));
  if (!options.some((option) => option.value === task.agentId))
    options.unshift({ value: task.agentId, label: task.agentId });

  const failure = change.isError ? describeAgentChangeFailure(change.error) : null;

  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="graph-task-agent"
      data-task={task.id}
      data-agent={task.agentId}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-body">{task.agentId}</span>
        <ExpertRoleBadges agentId={task.agentId} />
      </div>
      <AgentRationale rationale={task.rationale} override={task.override} />
      {editable ? (
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <span id={labelId} className="text-xs font-medium text-fg-secondary">
              {t('agentRationale.change.label')}
            </span>
            <Select
              value={choice}
              onValueChange={(value) => {
                setChoice(value);
                change.reset();
                setChangedTo(null);
              }}
              options={options}
              aria-labelledby={labelId}
              disabled={change.isPending}
              data-testid="graph-task-agent-select"
            />
          </div>
          <Button
            size="sm"
            data-testid="graph-task-agent-submit"
            disabled={change.isPending || choice === task.agentId}
            onClick={() =>
              change.mutate({
                graphId: graph.id,
                taskId: task.id,
                agentId: choice,
                baseRevision: graph.revision,
              })
            }
          >
            {t(change.isPending ? 'agentRationale.change.saving' : 'agentRationale.change.submit')}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-fg-muted" data-testid="graph-task-agent-locked">
          {t('agentRationale.change.locked')}
        </p>
      )}
      {changedTo === null ? null : (
        <p className="text-xs text-fg-secondary" role="status" data-testid="graph-task-agent-done">
          {t('agentRationale.change.done', { agent: changedTo })}
        </p>
      )}
      {failure === null ? null : (
        <div
          role="alert"
          data-testid="graph-task-agent-error"
          data-kind={failure.kind}
          className="flex flex-col gap-1 rounded-sm border border-line bg-panel px-3 py-2"
        >
          <p className="text-sm text-fg">{failure.summary}</p>
          {failure.detail === null ? null : (
            <p className="font-mono text-xs break-words whitespace-pre-wrap text-fg-muted">
              {failure.detail}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
