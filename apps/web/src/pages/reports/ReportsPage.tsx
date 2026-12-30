import { runPartialPass, type TestRunListItem } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Download, FileText } from 'lucide-react';
import { useMemo } from 'react';
import { Notice } from '../../agents/parts';
import { reportExportUrl } from '../../api/reportExport';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Button, buttonClass, EmptyState, ErrorState, Panel, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { VerdictBadge } from '../../reports/parts';
import { describeControlFailure } from '../../runs/model';
import { ResultLabel, VerdictSourceLabel } from '../../runs/parts';
import { EMPTY_FILTER, type RunListFilter } from '../../runs/list/filters';
import { useRunList } from '../../runs/list/useRunList';
import { PageFrame } from '../PageFrame';

/**
 * FAZ 7.1 (B71-01, K-171): the reports index. A report belongs to a run and is complete once
 * the run has ended, so this page is the server's run list narrowed to ended runs
 * (`phase=ended`), newest first, page by page, with the same verdict the report opens with.
 * Nothing is counted or filtered here; the rows and the total are the server's. Each row
 * opens the report and offers the two exports the report page offers (JSON, HTML), as plain
 * same-origin downloads.
 */
export const REPORTS_FILTER: RunListFilter = { ...EMPTY_FILTER, phase: 'ended' };

function Decision({ run }: { run: TestRunListItem }) {
  const partialPass = runPartialPass(run);
  if (run.verdict === undefined)
    return <ResultLabel result={run.result} partialPass={partialPass} />;
  return (
    <span
      className="inline-flex"
      data-testid="report-row-verdict"
      data-verdict={run.verdict}
      title={run.verdictReason ?? undefined}
    >
      <VerdictBadge verdict={run.verdict} partialPass={partialPass} />
    </span>
  );
}

function ReportRow({ run }: { run: TestRunListItem }) {
  const ended = run.finishedAt ?? run.startedAt ?? run.createdAt;
  const download = buttonClass('ghost', 'sm');
  return (
    <li
      className="flex flex-col gap-2 border-b border-line-subtle px-4 py-3.5 last:border-b-0"
      data-testid={`report-row-${run.id}`}
      data-verdict={run.verdict ?? 'none'}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Decision run={run} />
        {/* #504: the agent's own claim is told apart from a verified result. */}
        <VerdictSourceLabel run={run} />
        <Link
          to="/runs/$runId/report"
          params={{ runId: run.id }}
          className="min-w-0 rounded-xs text-sm font-semibold text-pretty text-fg underline-offset-2 hover:underline"
          aria-label={t('reports.openReport', { title: run.title })}
          data-testid="report-link"
        >
          {run.title}
        </Link>
        {run.jiraKey ? (
          <Link
            to="/runs"
            search={{ jira: run.jiraKey } as never}
            className="rounded-xs font-mono text-xs text-brand-text underline underline-offset-2"
            aria-label={t('runs.list.jiraRunsOf', { key: run.jiraKey })}
            data-testid="report-row-jira"
          >
            {run.jiraKey}
          </Link>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="text-xs text-fg-secondary">
          <span className="sr-only">{t('reports.endedAt')} </span>
          <time dateTime={ended} data-testid="report-row-ended">
            {formatDateTime(ended)}
          </time>
        </span>
        <span className="text-xs text-fg-secondary" data-testid="report-row-tests">
          {t('runs.testCount', { count: run.counts.total })}
        </span>
        <span className="text-xs text-fg-secondary">{run.environment.name}</span>
        <span className="ml-auto flex flex-wrap items-center gap-1">
          {/* Same origin; the server names the file (`Content-Disposition: attachment`). */}
          <a
            href={reportExportUrl(run.id, 'json', { download: true })}
            download
            className={download}
            aria-label={t('reports.exportJson', { title: run.title })}
            data-testid="report-row-json"
          >
            <Download className="size-3.5" aria-hidden="true" />
            {t('report.export.json')}
          </a>
          <a
            href={reportExportUrl(run.id, 'html', { download: true })}
            download
            className={download}
            aria-label={t('reports.exportHtml', { title: run.title })}
            data-testid="report-row-html"
          >
            <Download className="size-3.5" aria-hidden="true" />
            {t('report.export.html')}
          </a>
        </span>
      </div>
    </li>
  );
}

export default function ReportsPage() {
  const online = useConnection(isOnline);
  const filter = useMemo(() => REPORTS_FILTER, []);
  const list = useRunList(filter);
  const items = list.items ?? [];

  return (
    <PageFrame
      title={t('reports.title')}
      description={t('reports.description')}
      meta={
        <Link
          to="/runs"
          search={{ phase: 'ended' } as never}
          className="rounded-xs text-sm text-brand-text underline underline-offset-2"
          data-testid="reports-runs-link"
        >
          {t('reports.inRuns')}
        </Link>
      }
    >
      <div className="flex flex-col gap-4" data-testid="reports-page">
        {!online && list.items === null ? (
          <Notice tone="warning" testId="reports-offline">
            {t('runs.offline')}
          </Notice>
        ) : list.isPending ? (
          <Panel flush aria-busy="true" data-testid="reports-loading">
            <div
              className="flex flex-col gap-3 p-4"
              role="status"
              aria-label={t('reports.loading')}
            >
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3 w-80 max-w-full" />
              <Skeleton className="h-3 w-64 max-w-full" />
            </div>
          </Panel>
        ) : list.isError && list.items === null ? (
          <Panel data-testid="reports-error">
            <ErrorState
              compact
              title={t('reports.loadError')}
              detail={describeControlFailure(list.error).detail ?? undefined}
              actions={
                <Button size="sm" onClick={() => void list.refetch()}>
                  {t('common.retry')}
                </Button>
              }
            />
          </Panel>
        ) : items.length === 0 ? (
          <div
            className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
            data-testid="reports-empty"
          >
            <EmptyState
              icon={<FileText aria-hidden="true" />}
              title={t('reports.emptyTitle')}
              description={t('reports.emptyBody')}
              actions={
                <Link to="/" className="text-sm text-brand-text underline underline-offset-2">
                  {t('common.backToSkillMode')}
                </Link>
              }
            />
          </div>
        ) : (
          <>
            {online ? null : (
              <Notice tone="warning" testId="reports-offline">
                {t('runs.list.offlineStale')}
              </Notice>
            )}
            <Panel flush aria-busy={list.settling ? 'true' : undefined}>
              <ul data-testid="report-list" aria-label={t('reports.listLabel')}>
                {items.map((run) => (
                  <ReportRow key={run.id} run={run} />
                ))}
              </ul>
            </Panel>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <p
                className="text-xs text-fg-secondary"
                role="status"
                data-testid="reports-shown"
                data-shown={items.length}
                data-total={list.total ?? ''}
              >
                {list.total === null
                  ? t(list.hasMore ? 'reports.shownMore' : 'reports.shown', {
                      count: items.length,
                    })
                  : t('reports.shownOf', { count: items.length, total: list.total })}
              </p>
              {list.hasMore ? (
                <Button
                  size="sm"
                  onClick={list.loadMore}
                  loading={list.loadingMore}
                  disabled={!online}
                  data-testid="reports-more"
                >
                  {t('runs.list.more')}
                </Button>
              ) : null}
            </div>
            {list.moreFailed ? (
              <Notice tone="failure" testId="reports-more-error">
                {t('runs.list.moreError')}
              </Notice>
            ) : null}
          </>
        )}
      </div>
    </PageFrame>
  );
}
