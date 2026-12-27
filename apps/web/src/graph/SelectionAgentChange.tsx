import type { TaskSelection } from '@studio/contracts';
import { useId, useState } from 'react';
import { ApiClientError } from '../api/client';
import { conflictKind } from '../api/conflict';
import { useAgents } from '../api/definitionQueries';
import { orchestrationApi, type OrchestrationApi } from '../api/orchestration';
import { readFailureText } from '../api/readFailure';
import { workspaceDraftsApi } from '../api/workspaceDrafts';
import { Button, Select, type SelectOption } from '../ds';
import { t } from '../i18n';
import { applyDraft } from '../workspace/draftsStore';

/*
 * FAZ 8 §6 (W2, paket B): in a single-agent selection the user puts another agent in place of
 * the suggested one. The server checks the new agent and answers with the changed selection;
 * the selection draft (whose id the selection's is) is read again so every view shows the
 * server's copy. A refusal is said in words, with the server's own text below.
 */

interface Failure {
  summary: string;
  detail: string | null;
}

function describe(error: unknown): Failure {
  const { summary, detail } = readFailureText(error);
  const kind = conflictKind(error);
  if (kind === 'agent_unusable') return { summary: t('selection.change.agentUnusable'), detail };
  if (kind === 'graph_started') return { summary: t('selection.change.graphStarted'), detail };
  if (error instanceof ApiClientError && error.status === 400)
    return { summary: t('selection.change.alreadyIn'), detail };
  if (error instanceof ApiClientError && error.status === 404)
    return { summary: t('selection.change.missing'), detail };
  return { summary: `${t('selection.change.failed')} ${summary}`, detail };
}

export function SelectionAgentChange({
  selection,
  agentId,
  api = orchestrationApi,
}: {
  selection: Pick<TaskSelection, 'id' | 'agents'>;
  agentId: string;
  api?: Pick<OrchestrationApi, 'changeSelectionAgent'>;
}) {
  const labelId = useId();
  const agents = useAgents();
  const [choice, setChoice] = useState(agentId);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const taken = new Set(selection.agents.map((agent) => agent.agentId));

  // Only an agent that can run and is not in the selection already; the current one stays.
  const options: SelectOption<string>[] = (agents.data?.items ?? [])
    .filter(
      (agent) =>
        agent.id === agentId ||
        // The one picked stays shown even if it stopped being usable (the refusal says why).
        agent.id === choice ||
        (agent.status === 'enabled' && agent.valid && !taken.has(agent.id)),
    )
    .map((agent) => ({ value: agent.id, label: `${agent.name} (${agent.id})` }));
  if (!options.some((option) => option.value === agentId))
    options.unshift({ value: agentId, label: agentId });

  async function change() {
    setBusy(true);
    setFailure(null);
    setDone(null);
    try {
      const next = await api.changeSelectionAgent(selection.id, agentId, choice);
      setDone(next.agents.some((agent) => agent.agentId === choice) ? choice : null);
      // The selection is kept as a draft with the same id: show the server's copy everywhere.
      applyDraft(await workspaceDraftsApi.get(selection.id));
    } catch (error) {
      setFailure(describe(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="selection-agent-change"
      data-agent={agentId}
    >
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span id={labelId} className="text-xs font-medium text-fg-secondary">
            {t('agentRationale.change.label')}
          </span>
          <Select
            value={choice}
            onValueChange={(value) => {
              setChoice(value);
              setFailure(null);
              setDone(null);
            }}
            options={options}
            aria-labelledby={labelId}
            disabled={busy}
            data-testid="selection-agent-select"
          />
        </div>
        <Button
          size="sm"
          loading={busy}
          disabled={busy || choice === agentId}
          onClick={() => void change()}
          data-testid="selection-agent-submit"
        >
          {t('agentRationale.change.submit')}
        </Button>
      </div>
      {done === null ? null : (
        <p className="text-xs text-fg-secondary" role="status" data-testid="selection-agent-done">
          {t('agentRationale.change.done', { agent: done })}
        </p>
      )}
      {failure === null ? null : (
        <div
          role="alert"
          data-testid="selection-agent-error"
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
