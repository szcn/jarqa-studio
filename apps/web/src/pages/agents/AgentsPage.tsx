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
  listCard,
  listHeadWide,
  listMono,
  listRowWide,
  ListSkeleton,
  listText,
  listTitleWide,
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
import { brandCase } from '../../lib/brandCase';
import { cx } from '../../lib/cx';
import { formatDateTime } from '../../lib/format';
import { PageCount, PageFrame, PageToolbar } from '../PageFrame';

/** `active` is the server's default: every agent that is not archived. */
type StatusFilter = 'active' | AgentStatus;

const FILTERS: readonly StatusFilter[] = ['active', 'enabled', 'disabled', 'archived'];

/**
 * The columns of the list: head and rows share them. Six columns need room, so the list is a
 * table from the container width of 64rem on (the `…Wide` recipes) and stacks below that. The
 * name and the role share what the fixed columns leave: a role is a phrase, not a key, and cut
 * to a fixed width it would lose its end on the very screens that have room for it.
 */
const COLUMNS = '@5xl:grid-cols-[minmax(0,1.6fr)_minmax(12rem,1fr)_5rem_7rem_8.5rem_2rem]';

/** A cell that spans the two lines (name, description) a row has as a table. */
const BOTH_LINES = '@5xl:row-start-1 @5xl:row-end-3';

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

  const extras = (mayWrite && mode !== null) || failure !== null;

  return (
    <li
      className={cx(listRowWide, 'grid-cols-[minmax(0,1fr)_2rem] @5xl:gap-y-0.5', COLUMNS)}
      data-testid={`agent-row-${agent.id}`}
      data-status={agent.status}
      data-source={agent.source}
    >
      {/* One stacked cell on a card; in the table its three parts are cells of the row itself:
          the name above the description, the role and the id in the column beside them. The
          name and the description hold on to each other (`self-end`, `self-start`) when a role
          of two lines makes the row taller. */}
      <div className="flex min-w-0 flex-col gap-0.5 @5xl:contents">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @5xl:col-start-1 @5xl:row-start-1 @5xl:self-end">
          <Link
            to="/agents/$agentId"
            params={{ agentId: agent.id }}
            className={listTitleWide}
            data-testid="agent-link"
          >
            {agent.name}
          </Link>
          {builtin ? <Badge>{t('agents.builtin')}</Badge> : null}
          {isDefault ? (
            <span className="flex" data-testid="agent-default">
              <Badge tone="ai">{t('agents.list.default')}</Badge>
            </span>
          ) : null}
          {agent.valid ? null : (
            <Badge tone="failure">{t('agents.list.invalid', { count: agent.errorCount })}</Badge>
          )}
        </div>
        <div
          className={cx(
            'flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5',
            '@5xl:col-start-2 @5xl:flex-col @5xl:flex-nowrap @5xl:items-stretch',
            BOTH_LINES,
          )}
        >
          <p className="line-clamp-2 min-w-0 text-sm text-pretty text-fg-body">{agent.role}</p>
          <span className={listMono}>{agent.id}</span>
        </div>
        <p className="line-clamp-2 text-sm text-pretty text-fg-secondary @5xl:col-start-1 @5xl:row-start-2 @5xl:line-clamp-1 @5xl:self-start">
          {agent.description}
        </p>
      </div>
      {/* Placed by line, not by `order`: the confirmation below the row must not push it down. */}
      <div className={cx('col-start-2 row-start-1 flex justify-end @5xl:col-start-6', BOTH_LINES)}>
        <Menu
          items={items}
          trigger={
            <IconButton
              label={t('agents.actions.menu', { name: agent.name })}
              loading={busy}
              data-testid="agent-actions"
            >
              <Ellipsis aria-hidden="true" />
            </IconButton>
          }
        />
      </div>
      <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 @5xl:contents">
        <span className={cx('flex min-w-0 @5xl:col-start-3', BOTH_LINES)}>
          <AgentStatusLabel status={agent.status} />
        </span>
        <span
          className={cx(listText, '@5xl:col-start-4', BOTH_LINES)}
          data-testid="agent-skill-count"
        >
          {t('agents.list.skillCount', { count: agent.skills.length })}
        </span>
        <span
          className={cx(
            'flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-fg-secondary',
            '@5xl:col-start-5',
            BOTH_LINES,
          )}
        >
          {/* In the table the head names the column; it is not read out (`aria-hidden`), so the
              name stays for a screen reader (K-469). */}
          <span className="@5xl:sr-only">{t('agents.list.lastRun')}</span>
          <LastRun agentId={agent.id} />
        </span>
      </div>
      {extras ? (
        <div className="col-span-full flex max-w-(--layout-page-w) min-w-0 flex-col gap-3 pt-1.5 pb-1">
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
        </div>
      ) : null}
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
      // The rows on the screen: the server applies the status filter, so this is the number
      // of agents in the chosen status. Nothing is counted while no list is drawn.
      count={
        online && !agents.isPending && !agents.isError && agents.data.items.length > 0 ? (
          <PageCount role="status" data-testid="agents-count">
            {t('agents.list.count', { count: agents.data.items.length })}
          </PageCount>
        ) : null
      }
      actions={
        mayWrite ? (
          <Button
            variant="primary"
            icon={<Plus className="size-3.5" aria-hidden="true" />}
            disabled={creating}
            onClick={() => setCreating(true)}
            data-testid="agent-create-open"
          >
            {t('agents.create.open')}
          </Button>
        ) : (
          <SharedReadOnlyNote />
        )
      }
    >
      <div className="flex flex-col gap-4" data-testid="agents-page">
        <PageToolbar>
          <Select
            aria-label={t('agents.filter.label')}
            prefix={t('agents.filter.label')}
            data-testid="agents-filter"
            className="h-9 pointer-coarse:h-10"
            value={filter}
            onValueChange={(value) => setFilter(value)}
            options={options}
          />
        </PageToolbar>

        {creating ? (
          // A form of short fields: at the width of a line of text, as on the agent's own page,
          // not across the whole window.
          <div className="max-w-(--layout-content-w)">
            <CreateAgentForm
              onCancel={() => setCreating(false)}
              onCreated={(detail) =>
                void navigate({ to: '/agents/$agentId', params: { agentId: detail.agent.id } })
              }
            />
          </div>
        ) : null}

        {!online ? (
          <Notice tone="warning" testId="agents-offline">
            {t('agents.offline')}
          </Notice>
        ) : agents.isPending ? (
          <ListSkeleton label={t('common.loading')} data-testid="agents-loading" />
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
          <div className={listCard}>
            <div aria-hidden="true" className={cx(listHeadWide, COLUMNS)}>
              <span>{t('agents.list.column.agent')}</span>
              <span>{t('agents.list.column.role')}</span>
              <span>{t('agents.list.column.status')}</span>
              {/* "Skill" is a product word: upper-cased as English, not as Turkish ("SKİLL"). */}
              <span>{brandCase(t('agents.list.column.skills'))}</span>
              <span>{t('agents.list.column.lastRun')}</span>
              <span />
            </div>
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
          </div>
        )}
      </div>
    </PageFrame>
  );
}
