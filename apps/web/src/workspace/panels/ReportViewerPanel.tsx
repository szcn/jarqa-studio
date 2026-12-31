import type { RunReport } from '@studio/contracts';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { FileText } from 'lucide-react';
import { queryClient } from '../../api/queries';
import { useRunReport } from '../../api/runReport';
import { isRetryableRead, runKeys } from '../../api/runQueries';
import { testRunsApi } from '../../api/testRuns';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { buttonClass } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { ReportExportBar } from '../../reports/export/ReportExportBar';
import { ReportVerdict } from '../../reports/ReportVerdict';
import type { WorkspacePanelProps } from '../registry';
import { PanelError, PanelLoading, PanelMessage } from './parts';

/*
 * `report_viewer` panel (FAZ 8 §10: the first panel of the `completed` view). Target: `runId`,
 * or `conversationId` (the conversation's newest run). The run's report as the server derived
 * it (`GET /api/test-runs/:id/report`, the same read as the report page): the verdict and the
 * case counts, the downloads, and links to the full report and to the run. The HTML report is
 * a download, never shown in a frame (earlier decision); every text is plain text.
 */

/** The newest run of a conversation, when the panel names no run. */
function useNewestRun(conversationId: string | null) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: conversationId === null ? ['runs', 'none'] : runKeys.list(conversationId, 1),
      queryFn: ({ signal }) =>
        testRunsApi.list({ conversationId: conversationId!, limit: 1 }, { signal }),
      enabled: online && conversationId !== null,
      retry: (failures, error) => failures < 2 && isRetryableRead(error),
      staleTime: 0,
    },
    queryClient,
  );
}

export default function ReportViewerPanel({ panel }: WorkspacePanelProps) {
  const named = panel.target.runId ?? null;
  const conversationId = named === null ? (panel.target.conversationId ?? null) : null;
  const newest = useNewestRun(conversationId);
  const runId = named ?? newest.data?.items[0]?.id ?? null;
  const query = useRunReport(runId);
  const icon = <FileText aria-hidden="true" />;

  if (runId === null) {
    if (conversationId !== null && newest.isError)
      return <PanelError error={newest.error} onRetry={() => void newest.refetch()} />;
    if (conversationId !== null && newest.data === undefined) return <PanelLoading />;
    return (
      <PanelMessage
        icon={icon}
        title={t('reportViewer.noRunTitle')}
        body={t('reportViewer.noRunBody')}
      />
    );
  }
  if (query.report !== null) return <ReportView report={query.report} />;
  if (query.missing) return <PanelMessage icon={icon} title={t('reportViewer.missing')} />;
  if (query.error !== null) return <PanelError error={query.error} onRetry={query.refetch} />;
  return <PanelLoading />;
}

export function ReportView({ report }: { report: RunReport }) {
  const { run } = report;
  return (
    <article
      className="@container flex min-w-0 flex-col gap-4 p-4"
      data-testid="report-viewer"
      data-run-id={run.id}
      data-final={report.technical.final ? 'true' : 'false'}
      data-verdict={report.verdict.overall}
    >
      <header className="flex min-w-0 flex-col gap-1">
        <p className="kicker">{t('report.kicker')}</p>
        <h3
          className="text-base font-semibold break-words text-fg"
          data-testid="report-viewer-title"
        >
          {run.title}
        </h3>
        <p className="text-xs text-fg-muted">
          {t('run.idLabel')}: <span className="font-mono">{run.id}</span>
          {' · '}
          {t('report.generatedAt', { at: formatDateTime(report.generatedAt) })}
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Link
            to="/runs/$runId/report"
            params={{ runId: run.id }}
            className={buttonClass('secondary', 'sm')}
            data-testid="report-viewer-open-report"
          >
            {t('reportViewer.openReport')}
          </Link>
          <Link
            to="/runs/$runId"
            params={{ runId: run.id }}
            className={buttonClass('ghost', 'sm')}
            data-testid="report-viewer-open-run"
          >
            {t('report.openRun')}
          </Link>
        </div>
      </header>
      {report.technical.final ? (
        <>
          <ReportVerdict report={report} />
          <ReportExportBar report={report} />
        </>
      ) : (
        <p className="text-sm text-fg-secondary" data-testid="report-viewer-live">
          {t('report.live.panel')}
        </p>
      )}
    </article>
  );
}
