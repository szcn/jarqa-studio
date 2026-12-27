import { Workflow } from 'lucide-react';
import { useGraphLive, useTaskGraph } from '../../../api/graphs';
import { StatusIndicator } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import type { WorkspacePanelProps } from '../../registry';
import { PanelError, PanelLoading, PanelMessage, Section } from '../parts';
import { GraphHeader, GraphIssueList } from './GraphParts';
import { issuesByTask, layoutGraph, TASK_STATUS, taskRows, type TaskRow } from './model';
import { useTargetGraph } from './useTargetGraph';

/**
 * `workflow_graph` panel. Target: `graphId` (optionally `graphTaskId`, the task marked),
 * `compositionId` (the graph that composition belongs to) or `conversationId` (the
 * conversation's newest graph). A skill (`skillId` / `draftId`, or a composition without a
 * graph) has no workflow drawing yet: the panel says so.
 *
 * The task graph as the server validated it (`TaskGraph.tasks` and `edges`): one column per
 * step of dependency, `dependency` edges solid, `data_scope` order (writers of the same test
 * data, run one after another) dashed. A task the ordering cannot place (a cycle, or behind
 * one) stands in a last column marked as such; the reason is in the graph's issues
 * (`GraphIssue`), listed with the drawing. The same graph as a list follows, for reading.
 */
export default function WorkflowGraphPanel({ panel }: WorkspacePanelProps) {
  const target = useTargetGraph(panel.target);
  const icon = <Workflow aria-hidden="true" />;
  switch (target.state) {
    case 'skill':
      return (
        <PanelMessage
          icon={icon}
          title={t('graph.workflow.skillTitle')}
          body={t('graph.workflow.skillBody')}
        />
      );
    case 'no_target':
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
        <WorkflowView
          key={target.graphId}
          graphId={target.graphId}
          focusTask={panel.target.graphTaskId ?? null}
        />
      );
  }
}

const NODE_W = 184;
const NODE_H = 58;
const GAP_X = 56;
const GAP_Y = 18;
const PAD = 8;
/** Below this the drawing stops shrinking (its text would be too small) and scrolls instead. */
const MIN_FIT_W = 560;

const STROKE: Record<string, string> = {
  running: 'stroke-running',
  success: 'stroke-success',
  failure: 'stroke-failure',
  warning: 'stroke-warning',
  neutral: 'stroke-line-strong',
  ai: 'stroke-ai',
  brand: 'stroke-brand',
};

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

function WorkflowView({ graphId, focusTask }: { graphId: string; focusTask: string | null }) {
  const graph = useTaskGraph(graphId);
  const live = useGraphLive(graphId);
  if (graph.data === undefined) {
    if (graph.isError)
      return <PanelError error={graph.error} onRetry={() => void graph.refetch()} />;
    return <PanelLoading />;
  }
  const rows = taskRows(graph.data, live.data);
  const rowOf = new Map(rows.map((row) => [row.id, row]));
  const layout = layoutGraph(graph.data.tasks, graph.data.edges);
  const titleOf = (taskId: string) => rowOf.get(taskId)?.title ?? taskId;
  const issues = issuesByTask(graph.data.issues);
  const position = new Map(
    layout.nodes.map((node) => [
      node.id,
      { x: PAD + node.level * (NODE_W + GAP_X), y: PAD + node.row * (NODE_H + GAP_Y), node },
    ]),
  );
  const width =
    PAD * 2 + Math.max(1, layout.levels) * NODE_W + Math.max(0, layout.levels - 1) * GAP_X;
  const height = PAD * 2 + Math.max(1, layout.rows) * NODE_H + Math.max(0, layout.rows - 1) * GAP_Y;

  return (
    <div
      className="flex min-w-0 flex-col gap-4 p-4"
      data-testid="workflow-graph-panel"
      data-graph-id={graphId}
      data-revision={graph.data.revision}
    >
      <GraphHeader graph={graph.data} asOf={null} />
      <GraphIssueList issues={graph.data.issues} titleOf={titleOf} />
      <div className="overflow-auto rounded-sm border border-line bg-canvas">
        <svg
          role="img"
          aria-label={t('graph.workflow.diagram', { title: graph.data.title, count: rows.length })}
          viewBox={`0 0 ${width} ${height}`}
          // #443: the drawing shrinks to the panel (a third column was cut off at 1440 px in the
          // split view), down to a size that stays legible; narrower than that it scrolls.
          className="block h-auto w-full"
          style={{ maxWidth: width, minWidth: Math.min(width, MIN_FIT_W) }}
          data-width={width}
          data-testid="workflow-diagram"
        >
          <defs>
            <marker
              id={`arrow-${graphId}`}
              viewBox="0 0 8 8"
              refX="8"
              refY="4"
              markerWidth="8"
              markerHeight="8"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L8,4 L0,8 z" className="fill-line-strong" />
            </marker>
          </defs>
          {layout.edges.map((edge) => {
            const from = position.get(edge.from);
            const to = position.get(edge.to);
            if (from === undefined || to === undefined) return null;
            const x1 = from.x + NODE_W;
            const y1 = from.y + NODE_H / 2;
            const x2 = to.x;
            const y2 = to.y + NODE_H / 2;
            // Backwards (into the cycle column or within it): a curve below the boxes.
            const mid = (x1 + x2) / 2;
            const d =
              x2 > x1
                ? `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`
                : `M${from.x + NODE_W / 2},${from.y + NODE_H} C${from.x + NODE_W / 2},${height} ${to.x + NODE_W / 2},${height} ${to.x + NODE_W / 2},${to.y + NODE_H}`;
            return (
              <path
                key={`${edge.from}>${edge.to}>${edge.kind}`}
                d={d}
                fill="none"
                className={cx(
                  'stroke-line-strong',
                  edge.kind === 'data_scope' && '[stroke-dasharray:4_3]',
                )}
                strokeWidth={1.25}
                markerEnd={`url(#arrow-${graphId})`}
                data-testid="workflow-edge"
                data-from={edge.from}
                data-to={edge.to}
                data-kind={edge.kind}
              />
            );
          })}
          {layout.nodes.map((node) => {
            const row = rowOf.get(node.id);
            const place = position.get(node.id)!;
            if (row === undefined) return null;
            const status = TASK_STATUS[row.status];
            const focused = node.id === focusTask;
            return (
              <g
                key={node.id}
                transform={`translate(${place.x},${place.y})`}
                data-testid="workflow-node"
                data-task-id={node.id}
                data-status={row.status}
                data-level={node.level}
                data-cyclic={node.cyclic}
              >
                <title>{`${row.title} · ${row.agentId} · ${t(status.labelKey)}`}</title>
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  rx={4}
                  className={cx(
                    'fill-panel',
                    STROKE[status.tone],
                    node.cyclic && '[stroke-dasharray:2_2]',
                  )}
                  strokeWidth={focused ? 2.5 : 1.25}
                />
                <text x={10} y={20} className="fill-fg text-xs font-medium">
                  {clip(row.title, 26)}
                </text>
                <text x={10} y={36} className="fill-fg-secondary font-mono text-2xs">
                  {clip(row.agentId, 30)}
                </text>
                <text x={10} y={50} className="fill-fg-muted text-2xs">
                  {node.cyclic ? t('graph.workflow.cyclic') : t(status.labelKey)}
                  {(issues.get(node.id)?.length ?? 0) > 0
                    ? ` · ${t('graph.issue.count', { n: issues.get(node.id)!.length })}`
                    : ''}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="flex flex-wrap gap-x-4 text-xs text-fg-muted" data-testid="workflow-legend">
        <span>{t('graph.workflow.edge.dependency')}</span>
        <span>{t('graph.workflow.edge.data_scope')}</span>
      </p>
      <Section title={t('graph.workflow.list')} count={rows.length}>
        <ol className="flex flex-col gap-1.5" data-testid="workflow-list">
          {layout.nodes.map((node) => {
            const row = rowOf.get(node.id);
            return row === undefined ? null : (
              <WorkflowItem
                key={node.id}
                row={row}
                titleOf={titleOf}
                cyclic={node.cyclic}
                edges={layout.edges}
              />
            );
          })}
        </ol>
      </Section>
    </div>
  );
}

function WorkflowItem({
  row,
  titleOf,
  cyclic,
  edges,
}: {
  row: TaskRow;
  titleOf: (taskId: string) => string;
  cyclic: boolean;
  edges: ReturnType<typeof layoutGraph>['edges'];
}) {
  const status = TASK_STATUS[row.status];
  const deps = edges.filter((edge) => edge.to === row.id && edge.kind === 'dependency');
  const scoped = edges.filter((edge) => edge.to === row.id && edge.kind === 'data_scope');
  return (
    <li
      className="flex min-w-0 flex-col gap-0.5 text-sm"
      data-testid="workflow-item"
      data-task-id={row.id}
    >
      <span className="flex flex-wrap items-center gap-x-2">
        <span className="font-medium break-words text-fg">{row.title}</span>
        <StatusIndicator tone={status.tone} label={t(status.labelKey)} />
        {cyclic ? <span className="text-xs text-failure">{t('graph.workflow.cyclic')}</span> : null}
      </span>
      <span className="text-xs break-words text-fg-secondary">
        {deps.length === 0
          ? t('graph.workflow.noDeps')
          : t('graph.workflow.dependsOn', {
              tasks: deps.map((edge) => titleOf(edge.from)).join(', '),
            })}
        {scoped.length === 0
          ? ''
          : ` · ${t('graph.workflow.after', { tasks: scoped.map((edge) => titleOf(edge.from)).join(', ') })}`}
      </span>
    </li>
  );
}
