import type { AgentStatus, AgentSummary } from '@studio/contracts';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  Archive,
  ArchiveRestore,
  Bot,
  Copy,
  Ellipsis,
  FolderOpen,
  Plus,
  Power,
  PowerOff,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { CreateAgentForm, DuplicateAgentForm } from '../../agents/AgentForms';
import { describeFailure, latestRun, type WriteFailure } from '../../agents/model';
import {
  AgentStatusLabel,
  FailureNotice,
  InlineConfirm,
  Notice,
  RunStatusLabel,
} from '../../agents/parts';
import { agentsApi } from '../../api/agents';
import {
  applyAgentDetail,
  definitionKeys,
  useAgentRuns,
  useAgents,
} from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  Menu,
  Panel,
  Select,
  Skeleton,
  type MenuEntry,
  type SelectOption,
} from '../../ds';
import { SharedReadOnlyNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { PageFrame } from '../PageFrame';

/** `active` is the server's default: every agent that is not archived. */
type StatusFilter = 'active' | AgentStatus;

const FILTERS: readonly StatusFilter[] = ['active', 'enabled', 'disabled', 'archived'];

/** The agent's most recent run, read from its own run list. */
function LastRun({ agentId }: { agentId: string }) {
  const runs = useAgentRuns(agentId);
  if (runs.isPending) return <Skeleton className="h-3 w-24" />;
  if (runs.isError)
    return <span className="text-xs text-fg-muted">{t('agents.list.lastRunUnknown')}</span>;
  const run = latestRun(runs.data.items);
  if (run === null)
    return <span className="text-xs text-fg-muted">{t('agents.list.neverRun')}</span>;
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5" data-testid="agent-last-run">
      <RunStatusLabel status={run.status} />
      <time dateTime={run.startedAt} className="text-xs text-fg-muted">
        {formatDateTime(run.startedAt)}
      </time>
    </span>
  );
}

function AgentRow({
  agent,
  isDefault,
  mayWrite,
}: {
  agent: AgentSummary;
  isDefault: boolean;
  /** K-429: false for a Test mühendisi: the row opens the agent and offers nothing else. */
  mayWrite: boolean;
}) {
  const navigate = useNavigate();
  const [mode, setMode] = useState<'duplicate' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const builtin = agent.source === 'builtin';

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setFailure(null);
    try {
      await work();
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setBusy(false);
    }
  }

  const setStatus = (status: AgentStatus) =>
    act(async () => applyAgentDetail(await agentsApi.setStatus(agent.id, status)));

  const remove = () =>
    act(async () => {
      await agentsApi.remove(agent.id);
      setMode(null);
      queryClient.removeQueries({ queryKey: definitionKeys.agent(agent.id) });
      await queryClient.invalidateQueries({ queryKey: definitionKeys.agentLists });
    });

  const open = () => void navigate({ to: '/agents/$agentId', params: { agentId: agent.id } });

  const items: MenuEntry[] = [
    { id: 'open', label: t('agents.actions.open'), icon: <FolderOpen />, onSelect: open },
  ];
  if (mayWrite)
    items.push({
      id: 'duplicate',
      label: t('agents.actions.duplicate'),
      icon: <Copy />,
      onSelect: () => setMode('duplicate'),
    });
  // A built-in agent is read-only: it is changed through a copy.
  if (!builtin && mayWrite) {
    items.push({ separator: true, id: 'sep-status' });
    if (agent.status !== 'enabled')
      items.push({
        id: 'enable',
        label: t(
          agent.status === 'archived' ? 'agents.actions.unarchive' : 'agents.actions.enable',
        ),
        icon: agent.status === 'archived' ? <ArchiveRestore /> : <Power />,
        onSelect: () => void setStatus('enabled'),
      });
    if (agent.status === 'enabled')
      items.push({
        id: 'disable',
        label: t('agents.actions.disable'),
        icon: <PowerOff />,
        onSelect: () => void setStatus('disabled'),
      });
    if (agent.status !== 'archived')
      items.push({
        id: 'archive',
        label: t('agents.actions.archive'),
        icon: <Archive />,
        onSelect: () => void setStatus('archived'),
      });
    items.push(
      { separator: true, id: 'sep-delete' },
      {
        id: 'delete',
        label: t('agents.actions.delete'),
        icon: <Trash2 />,
        danger: true,
        onSelect: () => setMode('delete'),
      },
    );
  }

  return (
    <li
      className="flex flex-col gap-3 border-b border-line-subtle px-4 py-3.5 last:border-b-0"
      data-testid={`agent-row-${agent.id}`}
      data-status={agent.status}
      data-source={agent.source}
    >
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link
              to="/agents/$agentId"
              params={{ agentId: agent.id }}
              className="rounded-xs text-sm font-semibold text-fg underline-offset-2 hover:underline"
              data-testid="agent-link"
            >
              {agent.name}
            </Link>
            <span className="font-mono text-xs text-fg-muted">{agent.id}</span>
            {builtin ? <Badge>{t('agents.builtin')}</Badge> : null}
            {isDefault ? (
              <span data-testid="agent-default">
                <Badge tone="ai">{t('agents.list.default')}</Badge>
              </span>
            ) : null}
            {agent.valid ? null : (
              <Badge tone="failure">{t('agents.list.invalid', { count: agent.errorCount })}</Badge>
            )}
          </div>
          <p className="text-sm text-fg-body">{agent.role}</p>
          <p className="line-clamp-2 text-sm text-pretty text-fg-secondary">{agent.description}</p>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <AgentStatusLabel status={agent.status} />
            <span className="text-xs text-fg-secondary" data-testid="agent-skill-count">
              {t('agents.list.skillCount', { count: agent.skills.length })}
            </span>
            <span className="flex flex-wrap items-center gap-1.5 text-xs text-fg-secondary">
              {t('agents.list.lastRun')}
              <LastRun agentId={agent.id} />
            </span>
          </div>
        </div>
        <Menu
          items={items}
          trigger={
            <IconButton
              label={t('agents.actions.menu', { name: agent.name })}
              variant="outline"
              loading={busy}
              data-testid="agent-actions"
            >
              <Ellipsis className="size-4" aria-hidden="true" />
            </IconButton>
          }
        />
      </div>
      {mayWrite && mode === 'duplicate' ? (
        <DuplicateAgentForm
          sourceId={agent.id}
          sourceName={agent.name}
          onCancel={() => setMode(null)}
          onDuplicated={(detail) =>
            void navigate({ to: '/agents/$agentId', params: { agentId: detail.agent.id } })
          }
        />
      ) : null}
      {mayWrite && mode === 'delete' ? (
        <InlineConfirm
          testId="agent-delete-confirm"
          danger
          busy={busy}
          title={t('agents.delete.title', { name: agent.name })}
          body={t('agents.delete.body')}
          confirmLabel={t('agents.actions.delete')}
          onConfirm={() => void remove()}
          onCancel={() => setMode(null)}
        />
      ) : null}
      {failure ? <FailureNotice failure={failure} testId="agent-row-error" /> : null}
    </li>
  );
}

/** `/agents`: the agent library. Only what the server returns is listed. */
export default function AgentsPage() {
  const navigate = useNavigate();
  const online = useConnection(isOnline);
  const [filter, setFilter] = useState<StatusFilter>('active');
  // K-429: a Test mühendisi reads the library; creating and changing are an administrator's.
  const mayWrite = useMayWriteShared();
  const [wantsCreate, setCreating] = useState(false);
  const creating = mayWrite && wantsCreate;
  const agents = useAgents(filter === 'active' ? {} : { status: filter });

  const options: SelectOption<StatusFilter>[] = FILTERS.map((value) => ({
    value,
    label: t(`agents.filter.${value}`),
  }));

  return (
    <PageFrame
      title={t('agents.title')}
      description={t(mayWrite ? 'agents.list.description' : 'roles.agentsDescription')}
    >
      <div className="flex flex-col gap-4" data-testid="agents-page">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span id="agents-filter-label" className="text-sm text-fg-secondary">
              {t('agents.filter.label')}
            </span>
            <Select
              value={filter}
              onValueChange={(value) => setFilter(value)}
              options={options}
              aria-labelledby="agents-filter-label"
              data-testid="agents-filter"
            />
          </div>
          {mayWrite ? (
            <Button
              variant="primary"
              icon={<Plus className="size-4" aria-hidden="true" />}
              disabled={creating}
              onClick={() => setCreating(true)}
              data-testid="agent-create-open"
            >
              {t('agents.create.open')}
            </Button>
          ) : (
            <SharedReadOnlyNote />
          )}
        </div>

        {creating ? (
          <CreateAgentForm
            onCancel={() => setCreating(false)}
            onCreated={(detail) =>
              void navigate({ to: '/agents/$agentId', params: { agentId: detail.agent.id } })
            }
          />
        ) : null}

        {!online ? (
          <Notice tone="warning" testId="agents-offline">
            {t('agents.offline')}
          </Notice>
        ) : agents.isPending ? (
          <Panel flush aria-busy="true" data-testid="agents-loading">
            <div className="flex flex-col gap-3 p-4">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3 w-80 max-w-full" />
              <Skeleton className="h-3 w-64 max-w-full" />
            </div>
          </Panel>
        ) : agents.isError ? (
          <Panel>
            <ErrorState
              compact
              title={t('agents.list.loadError')}
              description={describeFailure(agents.error).message}
              detail={describeFailure(agents.error).detail ?? undefined}
              actions={
                <Button size="sm" onClick={() => void agents.refetch()}>
                  {t('common.retry')}
                </Button>
              }
            />
          </Panel>
        ) : agents.data.items.length === 0 ? (
          <div className="flex justify-center rounded-md border border-line bg-panel px-4 py-10">
            <EmptyState
              icon={<Bot aria-hidden="true" />}
              title={t(
                filter === 'active' ? 'agents.list.emptyTitle' : 'agents.list.emptyFilterTitle',
              )}
              description={t(
                filter === 'active' ? 'agents.list.emptyBody' : 'agents.list.emptyFilterBody',
              )}
            />
          </div>
        ) : (
          <Panel flush>
            <ul data-testid="agent-list" aria-label={t('agents.title')}>
              {agents.data.items.map((agent) => (
                <AgentRow
                  key={agent.id}
                  agent={agent}
                  isDefault={agent.id === agents.data.defaultAgentId}
                  mayWrite={mayWrite}
                />
              ))}
            </ul>
          </Panel>
        )}
      </div>
    </PageFrame>
  );
}
