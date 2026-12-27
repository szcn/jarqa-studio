import {
  pinnedSkillRef,
  type GraphLiveView,
  type TaskGraph,
  type WorkspacePanel,
} from '@studio/contracts';
import { ExternalLink, Globe, Network, Workflow } from 'lucide-react';
import { useCallback, useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { agentsApi } from '../../../api/agents';
import { definitionKeys } from '../../../api/definitionQueries';
import { queryClient } from '../../../api/queries';
import { applyGraph, useGraphLive, useTaskGraph } from '../../../api/graphs';
import { QuestionPart } from '../../../chat/parts/QuestionPart';
import { Badge, Button, StatusIndicator, toast } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { formatDuration, formatTime } from '../../../lib/format';
import type { PanelDefinition, WorkspacePanelProps } from '../../registry';
import { GraphTaskAgent } from '../../../graph/GraphTaskAgent';
import { usePanelWorkspace } from '../../store';
import { KnowledgeBriefingSummary } from '../knowledge/roles';
import LiveBrowserPanel from '../live/LiveBrowserPanel';
import { errorText, PanelError, PanelLoading, PanelMessage, Section } from '../parts';
import { GraphActions } from './GraphActions';
import { GraphHeader, GraphIssueList } from './GraphParts';
import {
  defaultTask,
  GRAPH_STATUS,
  issuesByTask,
  liveRows,
  TASK_STATUS,
  taskDuration,
  taskRows,
  type TaskRow,
} from './model';
import { isNotFound } from '../../../runs/model';
import { useTargetGraph } from './useTargetGraph';

/**
 * `multi_agent` panel (FAZ 8 §11). Target: `graphId` (optionally `graphTaskId`, the task the
 * detail opens on) or `conversationId` (the conversation's newest graph).
 *
 * Every task of the graph with its agent, state, what it waits for, the skills pinned for it,
 * the company sources it used, its real tool calls, evidence and measured time (`GraphLiveView`,
 * `GET /api/graphs/:id/live`, read again on `graph.*`, `tool.*` and evidence events by
 * `startGraphSync`). Choosing a task opens its detail beside the list, with the live browser of
 * its own test run (`GraphLiveTask.testRunId`): the list keeps moving while one agent's browser
 * is watched, and each task's run and evidence stay its own. Nothing is estimated: no
 * percentage, a duration only between two server times.
 *
 * The graph is started and cancelled here (`GraphActions`); before it starts a task's agent can
 * be changed in its detail (`GraphTaskAgent`, the selection rationale with it). A task that asks
 * the user (`task.needs_input`) shows its question card in its detail: such a question is
 * answered only there (`POST /api/questions/:id/answer`), never by a chat message.
 */
/**
 * The catalogue's display name of an agent id (I-UX #430): the list and the detail name the
 * agent the way the rest of the product does ("UI Test Expert" beside `ui-test-expert`). An id
 * the catalogue does not have (or a catalogue not read) shows the id alone. It reads only the
 * agent list the page already holds (the task detail's agent choice reads it): no request of
 * its own.
 */
function useAgentNames(): (agentId: string) => string | null {
  const agents = useQuery(
    {
      queryKey: definitionKeys.agentList(null),
      queryFn: () => agentsApi.list({}),
      enabled: false,
    },
    queryClient,
  );
  const names = useMemo(
    () => new Map((agents.data?.items ?? []).map((agent) => [agent.id, agent.name])),
    [agents.data],
  );
  return useCallback((agentId: string) => names.get(agentId) ?? null, [names]);
}

function AgentName({ name }: { name: string | null }) {
  if (name === null) return null;
  return <span className="text-sm text-fg-body">{name}</span>;
}

export default function MultiAgentPanel({ panel, definition }: WorkspacePanelProps) {
  const target = useTargetGraph(panel.target);
  const icon = <Network aria-hidden="true" />;
  switch (target.state) {
    case 'no_target':
    case 'skill':
      return <PanelMessage icon={icon} title={t('graph.noTarget')} />;
    case 'none':
      return (
        <PanelMessage icon={icon} title={t('graph.noGraphTitle')} body={t('graph.noGraphBody')} />
      );
    case 'error':
      return <PanelError error={target.error} onRetry={target.retry} />;
    case 'loading':
      return <PanelLoading />;
    case 'ready':
      return (
        <MultiAgentView
          key={target.graphId}
          graphId={target.graphId}
          focusTask={panel.target.graphTaskId ?? null}
          definition={definition}
        />
      );
  }
}

function MultiAgentView({
  graphId,
  focusTask,
  definition,
}: {
  graphId: string;
  focusTask: string | null;
  definition: PanelDefinition;
}) {
  const graph = useTaskGraph(graphId);
  const live = useGraphLive(graphId);
  const agentName = useAgentNames();
  const [chosen, setChosen] = useState<string | null>(null);
  const store = usePanelWorkspace();
  const openWorkflow = useCallback(() => {
    const state = store.getState();
    const existing = state.layout.panels.find(
      (panel) => panel.kind === 'workflow_graph' && panel.target.graphId === graphId,
    );
    if (existing) state.focusPanel(existing.id, { by: 'user' });
    else if (state.openPanel({ kind: 'workflow_graph', target: { graphId } }) === null)
      toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
  }, [store, graphId]);
  /** `TaskGraph.selectionId` is the selection draft's id (`TaskSelection.id`). */
  const openSelection = useCallback(
    (draftId: string) => {
      const state = store.getState();
      const existing = state.layout.panels.find(
        (panel) => panel.kind === 'task_selection' && panel.target.draftId === draftId,
      );
      if (existing) state.focusPanel(existing.id, { by: 'user' });
      else if (state.openPanel({ kind: 'task_selection', target: { draftId } }) === null)
        toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
    },
    [store],
  );

  if (graph.data === undefined) {
    // #375: the live view alone draws the list while the graph is not read (or failed).
    if (live.data !== undefined && live.data.graphId === graphId)
      return (
        <LiveOnlyView
          live={live.data}
          error={graph.isError ? graph.error : null}
          onRetry={() => void graph.refetch()}
        />
      );
    if (graph.isError)
      return <PanelError error={graph.error} onRetry={() => void graph.refetch()} />;
    return <PanelLoading />;
  }
  const rows = taskRows(graph.data, live.data);
  const selectedId =
    chosen !== null && rows.some((row) => row.id === chosen)
      ? chosen
      : defaultTask(rows, focusTask);
  const selected = rows.find((row) => row.id === selectedId) ?? null;
  const titleOf = (taskId: string) => rows.find((row) => row.id === taskId)?.title ?? taskId;
  const issues = issuesByTask(graph.data.issues);
  const asOf = live.data?.graphId === graphId ? live.data.asOf : null;

  return (
    <div
      className="@container flex min-w-0 flex-col gap-4 p-4"
      data-testid="multi-agent-panel"
      data-graph-id={graphId}
      data-revision={graph.data.revision}
    >
      <GraphHeader graph={graph.data} asOf={asOf} />
      <div className="flex flex-wrap items-start gap-2">
        <GraphActions graph={graph.data} />
        <Button size="sm" variant="ghost" onClick={openWorkflow} data-testid="graph-open-workflow">
          <Workflow className="size-3.5" aria-hidden="true" />
          {t('graph.openWorkflow')}
        </Button>
        {graph.data.selectionId === null ? null : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => openSelection(graph.data.selectionId!)}
            data-testid="graph-open-selection"
          >
            {t('graph.openSelection')}
          </Button>
        )}
      </div>
      {graph.data.knowledge === null ? null : (
        <KnowledgeBriefingSummary briefing={graph.data.knowledge} />
      )}
      {live.isError && live.data === undefined ? (
        <p role="status" className="text-xs text-warning" data-testid="graph-live-error">
          {t('graph.liveUnavailable')}
          {/* 404 for the live view of a graph that was just read: this server has no live view. */}
          {isNotFound(live.error) ? null : ` ${errorText(live.error)}`}
        </p>
      ) : null}
      <GraphIssueList issues={graph.data.issues} titleOf={titleOf} />
      <div className="grid min-w-0 gap-4 @3xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Section title={t('graph.tasks')} count={rows.length}>
          <ul className="flex min-w-0 flex-col gap-2" data-testid="graph-tasks">
            {rows.map((row) => (
              <TaskItem
                key={row.id}
                row={row}
                asOf={asOf}
                selected={row.id === selectedId}
                issueCount={issues.get(row.id)?.length ?? 0}
                titleOf={titleOf}
                agentName={agentName(row.agentId)}
                onSelect={() => setChosen(row.id)}
              />
            ))}
          </ul>
        </Section>
        {selected === null ? null : (
          <TaskDetail
            key={selected.id}
            graph={graph.data}
            row={selected}
            asOf={asOf}
            agentName={agentName(selected.agentId)}
            definition={definition}
          />
        )}
      </div>
    </div>
  );
}

/** The tasks from the live view only, while the graph itself cannot be shown (#375). */
function LiveOnlyView({
  live,
  error,
  onRetry,
}: {
  live: GraphLiveView;
  error: unknown;
  onRetry: () => void;
}) {
  const rows = liveRows(live);
  const titleOf = (taskId: string) => rows.find((row) => row.id === taskId)?.title ?? taskId;
  const agentName = useAgentNames();
  const status = GRAPH_STATUS[live.status];
  return (
    <div
      className="@container flex min-w-0 flex-col gap-4 p-4"
      data-testid="multi-agent-panel"
      data-graph-id={live.graphId}
      data-revision={live.revision}
      data-source="live"
    >
      <StatusIndicator
        variant="pill"
        tone={status.tone}
        pulse={status.live}
        label={t(status.labelKey)}
        data-testid="graph-status"
        data-status={live.status}
      />
      {error === null ? null : <PanelError error={error} onRetry={onRetry} />}
      <Section title={t('graph.tasks')} count={rows.length}>
        <ul className="flex min-w-0 flex-col gap-2" data-testid="graph-tasks">
          {rows.map((row) => (
            <TaskItem
              key={row.id}
              row={row}
              asOf={live.asOf}
              selected={false}
              issueCount={0}
              titleOf={titleOf}
              agentName={agentName(row.agentId)}
              onSelect={null}
            />
          ))}
        </ul>
      </Section>
    </div>
  );
}

function TaskItem({
  row,
  asOf,
  selected,
  issueCount,
  titleOf,
  agentName,
  onSelect,
}: {
  row: TaskRow;
  asOf: string | null;
  selected: boolean;
  issueCount: number;
  titleOf: (taskId: string) => string;
  agentName: string | null;
  /** Null: there is no detail to open (the live view alone, #375); nothing is offered. */
  onSelect: (() => void) | null;
}) {
  const status = TASK_STATUS[row.status];
  const duration = taskDuration(row, asOf);
  const describedBy = useId();
  const card = 'flex w-full min-w-0 flex-col gap-1 rounded-sm border px-3 py-2 text-left';
  const body = (
    // #443: the card's own lines (wait, counts, browser) describe the button to a screen
    // reader; its label carries the title, the state and the agent.
    <span id={describedBy} className="contents">
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 text-sm font-medium break-words text-fg">{row.title}</span>
        <StatusIndicator tone={status.tone} pulse={status.live} label={t(status.labelKey)} />
        {row.verdict === null ? null : (
          <Badge
            tone={
              row.verdict === 'passed'
                ? 'success'
                : row.verdict === 'failed'
                  ? 'failure'
                  : 'warning'
            }
          >
            {t(`graph.verdict.${row.verdict}`)}
          </Badge>
        )}
        {issueCount > 0 ? (
          <Badge tone="failure">{t('graph.issue.count', { n: issueCount })}</Badge>
        ) : null}
      </span>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <AgentName name={agentName} />
        <span
          className="font-mono text-xs break-all text-fg-secondary"
          data-testid="graph-task-agent"
        >
          {row.agentId}
        </span>
      </span>
      <WaitLine row={row} titleOf={titleOf} />
      <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-muted">
        {row.toolCalls === null ? null : (
          <span data-testid="graph-task-tools">
            {t('graph.toolTotal', { n: row.toolCalls.total })}
          </span>
        )}
        <span data-testid="graph-task-evidence">
          {t('graph.evidence', { n: row.evidenceCount })}
        </span>
        {duration === null ? null : (
          <span data-testid="graph-task-duration">
            {duration.running
              ? t('graph.elapsed', { duration: formatDuration(duration.ms) })
              : formatDuration(duration.ms)}
          </span>
        )}
        {row.browserOpen === true ? (
          <span className="inline-flex items-center gap-1" data-testid="graph-task-browser">
            <Globe className="size-3" aria-hidden="true" />
            {t('graph.browserOpen')}
          </span>
        ) : null}
      </span>
    </span>
  );
  return (
    <li data-testid="graph-task" data-task-id={row.id} data-status={row.status}>
      {onSelect === null ? (
        <div className={cx(card, 'border-line bg-panel')}>{body}</div>
      ) : (
        <button
          type="button"
          onClick={onSelect}
          aria-pressed={selected}
          aria-label={t('graph.selectFull', {
            title: row.title,
            status: t(status.labelKey),
            agent: agentName ?? row.agentId,
          })}
          aria-describedby={describedBy}
          className={cx(
            card,
            // I-UX #431: the selection is a neutral raised card; the brand red read as a failure.
            selected ? 'border-line-strong bg-raised' : 'border-line bg-panel hover:bg-hover',
          )}
        >
          {body}
        </button>
      )}
    </li>
  );
}

/** What a task waits for, or why it ended, in words. */
function WaitLine({ row, titleOf }: { row: TaskRow; titleOf: (taskId: string) => string }) {
  const parts: string[] = [];
  if (row.waitingOn !== null) parts.push(t(`graph.waitingOn.${row.waitingOn}`));
  if (row.waitingFor.length > 0) {
    parts.push(t('graph.waitingFor', { tasks: row.waitingFor.map(titleOf).join(', ') }));
  }
  if (row.reasonCode !== null) parts.push(t(`graph.reason.${row.reasonCode}`));
  if (parts.length === 0) return null;
  return (
    <span className="text-xs break-words text-fg-secondary" data-testid="graph-task-wait">
      {parts.join(' · ')}
    </span>
  );
}

function TaskDetail({
  graph,
  row,
  asOf,
  agentName,
  definition,
}: {
  graph: TaskGraph;
  row: TaskRow;
  asOf: string | null;
  agentName: string | null;
  definition: PanelDefinition;
}) {
  const task = graph.tasks.find((item) => item.id === row.id) ?? null;
  const store = usePanelWorkspace();
  const runId = row.testRunId;
  const openTab = useCallback(() => {
    if (runId === null) return;
    if (store.getState().openPanel({ kind: 'live_browser', target: { runId } }) === null) {
      toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
    }
  }, [store, runId]);
  const duration = taskDuration(row, asOf);
  const browserPanel: WorkspacePanel | null =
    runId === null
      ? null
      : { id: `graph-browser-${row.id}`, kind: 'live_browser', pinned: false, target: { runId } };

  return (
    <section
      className="flex min-w-0 flex-col gap-3 rounded-sm border border-line p-3"
      aria-label={t('graph.detail', { title: row.title })}
      data-testid="graph-task-detail"
      data-task-id={row.id}
    >
      <h4 className="text-sm font-semibold break-words text-fg">{row.title}</h4>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt className="text-fg-muted">{t('graph.agent')}</dt>
        <dd
          className="flex min-w-0 flex-wrap items-baseline gap-x-2"
          data-testid="graph-detail-agent"
        >
          <AgentName name={agentName} />
          <span className="font-mono break-all text-fg">{row.agentId}</span>
        </dd>
        <dt className="text-fg-muted">{t('graph.kindLabel')}</dt>
        <dd className="text-fg">{t(`graph.kind.${row.kind}`)}</dd>
        <dt className="text-fg-muted">{t('graph.attempts')}</dt>
        <dd className="font-mono text-fg">{row.attempts}</dd>
        <dt className="text-fg-muted">{t('graph.duration')}</dt>
        <dd className="text-fg" data-testid="graph-detail-duration">
          {duration === null
            ? t('graph.notStarted')
            : duration.running && asOf !== null
              ? t('graph.elapsedAsOf', {
                  duration: formatDuration(duration.ms),
                  time: formatTime(new Date(asOf)),
                })
              : formatDuration(duration.ms)}
        </dd>
        <dt className="text-fg-muted">{t('graph.skills')}</dt>
        <dd className="flex flex-wrap gap-1" data-testid="graph-detail-skills">
          {row.skills.length === 0
            ? t('graph.none')
            : row.skills.map((skill) => (
                <span key={pinnedSkillRef(skill)} className="font-mono break-all text-fg">
                  {pinnedSkillRef(skill)}
                </span>
              ))}
        </dd>
        <dt className="text-fg-muted">{t('graph.knowledge')}</dt>
        <dd className="font-mono break-all text-fg" data-testid="graph-detail-knowledge">
          {row.knowledgeRefs.length === 0 ? t('graph.none') : row.knowledgeRefs.join(', ')}
        </dd>
        <dt className="text-fg-muted">{t('graph.tools')}</dt>
        <dd className="text-fg" data-testid="graph-detail-tools">
          {row.toolCalls === null ? (
            t('graph.unknown')
          ) : (
            <>
              {t('graph.toolCounts', {
                total: row.toolCalls.total,
                running: row.toolCalls.running,
                failed: row.toolCalls.failed,
                denied: row.toolCalls.denied,
              })}
              {row.toolCalls.last === null ? null : (
                <span className="block font-mono text-fg-secondary">
                  {t('graph.lastTool', {
                    tool: row.toolCalls.last.tool,
                    status: t(`graph.toolStatus.${row.toolCalls.last.status}`),
                  })}
                </span>
              )}
            </>
          )}
        </dd>
        {row.currentStep === null ? null : (
          <>
            <dt className="text-fg-muted">{t('graph.currentStep')}</dt>
            <dd className="break-words text-fg" data-testid="graph-detail-step">
              {row.currentStep}
            </dd>
          </>
        )}
        <dt className="text-fg-muted">{t('graph.evidenceLabel')}</dt>
        <dd className="font-mono text-fg">{row.evidenceCount}</dd>
        {runId === null ? null : (
          <>
            <dt className="text-fg-muted">{t('graph.run')}</dt>
            <dd className="font-mono break-all text-fg" data-testid="graph-detail-run">
              {runId}
            </dd>
          </>
        )}
      </dl>
      {row.questionId === null ? null : (
        <Section title={t('graph.question')}>
          <div data-testid="graph-task-question" data-question-id={row.questionId}>
            <QuestionPart part={{ type: 'question', questionId: row.questionId }} />
          </div>
        </Section>
      )}
      {task === null ? null : (
        <Section title={t('graph.agentChoice')}>
          <GraphTaskAgent
            graph={graph}
            task={{ ...task, agentId: row.agentId, status: row.status }}
            onChanged={applyGraph}
          />
        </Section>
      )}
      {row.outputSummary === null ? null : (
        <Section title={t('graph.output')}>
          <p className="text-sm break-words whitespace-pre-wrap text-fg-body">
            {row.outputSummary}
          </p>
          <p className="text-xs text-fg-muted">{t('graph.outputNote')}</p>
        </Section>
      )}
      <Section title={t('graph.browser')}>
        {browserPanel === null ? (
          <p className="text-sm text-fg-secondary" data-testid="graph-detail-no-browser">
            {t('graph.noBrowser')}
          </p>
        ) : (
          <div className="flex min-w-0 flex-col gap-2">
            <div>
              <Button size="sm" onClick={openTab} data-testid="graph-open-browser">
                <ExternalLink className="size-3.5" aria-hidden="true" />
                {t('graph.openBrowser')}
              </Button>
            </div>
            <div
              className="rounded-sm border border-line"
              data-testid="graph-detail-browser"
              data-run-id={runId}
            >
              <LiveBrowserPanel panel={browserPanel} definition={definition} />
            </div>
          </div>
        )}
      </Section>
    </section>
  );
}
