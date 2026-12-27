import type { GraphIssue, TaskGraph } from '@studio/contracts';
import { Badge, StatusIndicator } from '../../../ds';
import { t } from '../../../i18n';
import { formatTime } from '../../../lib/format';
import { COUNT_ORDER, GRAPH_STATUS, TASK_STATUS } from './model';

/** Pieces both graph panels show: the graph's state and counts, and its issues. */

export function GraphHeader({ graph, asOf }: { graph: TaskGraph; asOf: string | null }) {
  const status = GRAPH_STATUS[graph.status];
  const counts = COUNT_ORDER.filter(([key]) => graph.counts[key] > 0);
  return (
    <header className="flex min-w-0 flex-col gap-2" data-testid="graph-header">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="min-w-0 text-base font-semibold break-words text-fg">{graph.title}</p>
        <StatusIndicator
          variant="pill"
          tone={status.tone}
          pulse={status.live}
          label={t(status.labelKey)}
          data-testid="graph-status"
          data-status={graph.status}
        />
      </div>
      <p className="text-sm break-words text-fg-secondary">{graph.goal}</p>
      <dl
        className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-secondary"
        data-testid="graph-counts"
      >
        <div className="flex gap-1">
          <dt>{t('graph.total')}</dt>
          <dd className="font-mono text-fg">{graph.counts.total}</dd>
        </div>
        {counts.map(([key, status]) => (
          <div key={key} className="flex gap-1" data-count={key}>
            <dt>{t(TASK_STATUS[status].labelKey)}</dt>
            <dd className="font-mono text-fg">{graph.counts[key]}</dd>
          </div>
        ))}
      </dl>
      {asOf === null ? null : (
        <p className="text-xs text-fg-muted" data-testid="graph-as-of">
          <time dateTime={asOf}>{t('graph.asOf', { time: formatTime(new Date(asOf)) })}</time>
        </p>
      )}
    </header>
  );
}

/**
 * The graph's issues (shape and catalogue findings, `GraphIssue`): code in words, severity, the
 * task it is about by title, and the server's short detail as plain text.
 */
export function GraphIssueList({
  issues,
  titleOf,
}: {
  issues: readonly GraphIssue[];
  titleOf: (taskId: string) => string;
}) {
  if (issues.length === 0) return null;
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  return (
    <section
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel p-3"
      aria-label={t('graph.issue.title')}
      data-testid="graph-issues"
    >
      <h4 className="flex items-center gap-2 text-xs font-medium text-fg-secondary">
        {t('graph.issue.title')}
        <span className="font-mono text-fg-muted">{issues.length}</span>
        {errors > 0 ? <Badge tone="failure">{t('graph.issue.errors', { n: errors })}</Badge> : null}
      </h4>
      <ul className="flex flex-col gap-1.5">
        {issues.map((issue, index) => (
          <li
            key={`${issue.code}-${issue.taskId ?? ''}-${index}`}
            className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm"
            data-testid="graph-issue"
            data-code={issue.code}
            data-severity={issue.severity}
          >
            <Badge tone={issue.severity === 'error' ? 'failure' : 'warning'}>
              {t(`graph.issue.severity.${issue.severity}`)}
            </Badge>
            <span className="text-fg">{t(`graph.issue.code.${issue.code}`)}</span>
            <span className="text-xs text-fg-secondary">
              {issue.taskId === null ? t('graph.issue.general') : titleOf(issue.taskId)}
            </span>
            {issue.detail === '' ? null : (
              <span className="font-mono text-xs break-all text-fg-muted">{issue.detail}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
