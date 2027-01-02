import { runPartialPass, type TestRunListItem } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Download, FileText } from 'lucide-react';
import { useMemo } from 'react';
import { Notice } from '../../agents/parts';
import { reportExportUrl } from '../../api/reportExport';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import {
  Button,
  buttonClass,
  EmptyState,
  ErrorState,
  listCard,
  listHeadWide,
  listRowWide,
  ListSkeleton,
  listTitleWide,
  Panel,
} from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatDateTime } from '../../lib/format';
import { VerdictBadge } from '../../reports/parts';
import { describeControlFailure } from '../../runs/model';
import { ResultLabel, VerdictSourceLabel } from '../../runs/parts';
import { EMPTY_FILTER, type RunListFilter } from '../../runs/list/filters';
import { useRunList } from '../../runs/list/useRunList';
import { PageCount, PageFrame } from '../PageFrame';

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

/**
 * The columns of the list as a table (container width of 64rem and up). A report is named by
 * its run's title, a sentence: it has the first line of the row to itself, and the facts stand
 * under the head row on the second, with the environment below the title.
 */
const COLUMNS = '@5xl:grid-cols-[minmax(0,1fr)_17rem_8.5rem_5rem_14rem]';

function ReportRow({ run }: { run: TestRunListItem }) {
  const ended = run.finishedAt ?? run.startedAt ?? run.createdAt;
  const download = cx(buttonClass('ghost', 'sm'), 'pointer-coarse:h-10');
  return (
    <li
      className={cx(listRowWide, 'grid-cols-1 @5xl:gap-y-0.5', COLUMNS)}
      data-testid={`report-row-${run.id}`}
      data-verdict={run.verdict ?? 'none'}
    >
      {/* Two wrapping lines on a card; in the table their parts are cells of the row itself,
          placed by line and column (the order in the document stays: decision, then title). */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 @5xl:contents">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 @5xl:col-start-2 @5xl:row-start-2">
          <Decision run={run} />
          {/* #504: the agent's own claim is told apart from a verified result. */}
          <VerdictSourceLabel run={run} />
        </span>
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 @5xl:col-start-1 @5xl:col-end-5 @5xl:row-start-1 @5xl:flex-nowrap">
          <Link
            to="/runs/$runId/report"
            params={{ runId: run.id }}
            className={listTitleWide}
            aria-label={t('reports.openReport', { title: run.title })}
            data-testid="report-link"
          >
            {run.title}
          </Link>
          {run.jiraKey ? (
            <Link
              to="/runs"
              search={{ jira: run.jiraKey } as never}
              className="shrink-0 rounded-xs font-mono text-xs text-brand-text underline underline-offset-2"
              aria-label={t('runs.list.jiraRunsOf', { key: run.jiraKey })}
              data-testid="report-row-jira"
            >
              {run.jiraKey}
            </Link>
          ) : null}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 @5xl:contents">
        <span className="text-xs text-fg-secondary @5xl:col-start-3 @5xl:row-start-2 @5xl:text-sm">
          <span className="sr-only">{t('reports.endedAt')} </span>
          <time dateTime={ended} data-testid="report-row-ended">
            {formatDateTime(ended)}
          </time>
        </span>
        <span
          className="text-xs text-fg-secondary @5xl:col-start-4 @5xl:row-start-2 @5xl:text-sm"
          data-testid="report-row-tests"
        >
          {t('runs.testCount', { count: run.counts.total })}
        </span>
        <span className="min-w-0 text-xs text-fg-secondary @5xl:col-start-1 @5xl:row-start-2 @5xl:truncate">
          {run.environment.name}
        </span>
        <span className="ml-auto flex flex-wrap items-center gap-1 @5xl:col-start-5 @5xl:row-start-1 @5xl:row-end-3 @5xl:ml-0 @5xl:flex-nowrap @5xl:justify-self-end">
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
  // One of these is drawn. The count beside the title belongs to `list` alone (it stood below
  // the rows before): no number for a list that is loading, failed or empty.
  const view =
    !online && list.items === null
      ? 'offline'
      : list.isPending
        ? 'loading'
        : list.isError && list.items === null
          ? 'error'
          : items.length === 0
            ? 'empty'
            : 'list';

  return (
    <PageFrame
      title={t('reports.title')}
      description={t('reports.description')}
      count={
        view === 'list' ? (
          <PageCount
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
          </PageCount>
        ) : undefined
      }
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
        {view === 'offline' ? (
          <Notice tone="warning" testId="reports-offline">
            {t('runs.offline')}
          </Notice>
        ) : view === 'loading' ? (
          <ListSkeleton label={t('reports.loading')} data-testid="reports-loading" />
        ) : view === 'error' ? (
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
        ) : view === 'empty' ? (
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
            <div className={listCard} aria-busy={list.settling ? 'true' : undefined}>
              <div aria-hidden="true" className={cx(listHeadWide, COLUMNS)}>
                <span>{t('reports.column.report')}</span>
                <span>{t('runs.column.verdict')}</span>
                <span>{t('reports.column.ended')}</span>
                <span>{t('runs.column.tests')}</span>
                <span />
              </div>
              <ul data-testid="report-list" aria-label={t('reports.listLabel')}>
                {items.map((run) => (
                  <ReportRow key={run.id} run={run} />
                ))}
              </ul>
            </div>
            {list.hasMore ? (
              <div className="flex justify-center">
                <Button
                  className="pointer-coarse:h-10"
                  onClick={list.loadMore}
                  loading={list.loadingMore}
                  disabled={!online}
                  data-testid="reports-more"
                >
                  {t('runs.list.more')}
                </Button>
              </div>
            ) : null}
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
