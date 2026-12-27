import { Link, useParams } from '@tanstack/react-router';
import { ArrowLeft, FileText } from 'lucide-react';
import type { RunReport } from '@studio/contracts';
import { useCallback, useMemo } from 'react';
import { Notice } from '../../agents/parts';
import { useGenerateNarrative, useRunNarrative, useRunReport } from '../../api/runReport';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Button, buttonClass, EmptyState, ErrorState, Skeleton } from '../../ds';
import { readFailureText } from '../../api/readFailure';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import {
  ReportEvidenceProvider,
  type ReportEvidenceTarget,
} from '../../reports/evidence/ReportEvidenceLink';
import { ReportExportBar } from '../../reports/export/ReportExportBar';
import { ReportLookupContext, reportLookup } from '../../reports/lookup';
import { ReportFailures } from '../../reports/ReportFailures';
import { ReportHeader } from '../../reports/ReportHeader';
import { ReportNarrative } from '../../reports/ReportNarrative';
import { ReportSections } from '../../reports/ReportSections';
import { ReportTraceability } from '../../reports/ReportTraceability';
import { ReportVerdict } from '../../reports/ReportVerdict';
import { RerunButton } from '../../runs/rerun';
import { useDocumentItem } from '../../shell/itemTitle';

const frame =
  'mx-auto flex w-full max-w-(--layout-page-w) flex-col gap-4 px-4 py-6 @2xl:px-8 @2xl:py-8';
const back =
  'inline-flex items-center gap-1.5 rounded-xs text-sm text-fg-secondary underline-offset-2 hover:text-fg hover:underline';

function BackLinks({ runId }: { runId: string | null }) {
  return (
    <nav aria-label={t('report.nav')} className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <Link to="/runs" className={back} data-testid="report-back-runs">
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        {t('run.backToRuns')}
      </Link>
      {runId !== null ? (
        <Link to="/runs/$runId" params={{ runId }} className={back} data-testid="report-open-run">
          {t('report.openRun')}
        </Link>
      ) : null}
    </nav>
  );
}

/** The narrative box with its own read and its own request; the report never waits for it. */
function Narrative({ runId, online }: { runId: string; online: boolean }) {
  const narrative = useRunNarrative(runId);
  const generate = useGenerateNarrative(runId);
  return (
    <ReportNarrative
      narrative={{
        data: narrative.data,
        isError: narrative.isError,
        error: narrative.error,
        refetch: () => void narrative.refetch(),
      }}
      request={{
        generate: () => generate.mutate({}),
        isPending: generate.isPending,
        error: generate.error,
      }}
      online={online}
    />
  );
}

function Report({ report, online }: { report: RunReport; online: boolean }) {
  const { run } = report;
  const lookup = useMemo(() => reportLookup(report), [report]);
  // From a piece of evidence straight to a rerun of the test it belongs to (kabul 6). Evidence
  // that is not tied to a test offers no rerun here.
  const evidenceActions = useCallback(
    (target: ReportEvidenceTarget) =>
      target.caseId === null ? null : (
        <RerunButton runId={target.runId} caseIds={[target.caseId]} from="report" />
      ),
    [],
  );

  return (
    <div
      className={frame}
      data-testid="report-page"
      data-run-id={run.id}
      data-final={report.technical.final ? 'true' : 'false'}
      data-kind={run.kind}
      data-verdict={report.verdict.overall}
    >
      <BackLinks runId={run.id} />
      <header className="flex min-w-0 flex-col gap-1">
        <p className="kicker">{t('report.kicker')}</p>
        <h1
          className="text-xl font-semibold text-pretty break-words text-fg"
          data-testid="report-title"
        >
          {run.title}
        </h1>
        <p className="text-xs text-fg-muted">
          {t('run.idLabel')}: <span className="font-mono">{run.id}</span>
          {' · '}
          <span data-testid="report-generated">
            {t('report.generatedAt', { at: formatDateTime(report.generatedAt) })}
          </span>
        </p>
      </header>
      {online ? null : (
        <Notice tone="warning" testId="report-offline">
          {t('run.offline')}
        </Notice>
      )}

      {report.technical.final ? (
        <ReportLookupContext.Provider value={lookup}>
          <ReportEvidenceProvider
            runId={run.id}
            evidence={report.evidence}
            cases={report.cases}
            steps={report.steps}
            actions={evidenceActions}
          >
            <ReportHeader report={report} />
            <ReportVerdict report={report} />
            <ReportTraceability report={report} />
            <ReportSections report={report} />
            <ReportFailures report={report} />
            <ReportExportBar report={report} />
            <Narrative runId={run.id} online={online} />
          </ReportEvidenceProvider>
        </ReportLookupContext.Provider>
      ) : (
        <Notice
          testId="report-live"
          title={t('report.live.title')}
          actions={
            <Link
              to="/runs/$runId"
              params={{ runId: run.id }}
              className={buttonClass('primary', 'sm')}
              data-testid="report-live-open"
            >
              {t('report.live.open')}
            </Link>
          }
        >
          <p>{t('report.live.body')}</p>
        </Notice>
      )}
    </div>
  );
}

/**
 * `/runs/$runId/report`: the report of a finished run. Everything shown is the server's
 * `RunReport` (`api/runReport.ts`), one read; Claude's narrative is a separate box at the end
 * with a read of its own, and the report is complete without it. A run that is still live has no report yet: the
 * page says so and links to its workspace.
 */
export default function RunReportPage() {
  const { runId } = useParams({ strict: false });
  const id = runId ?? null;
  const online = useConnection(isOnline);
  const query = useRunReport(id);
  useDocumentItem(query.report?.run.title);

  if (query.report !== null) {
    return <Report key={query.report.run.id} report={query.report} online={online} />;
  }

  return (
    <div className={frame} data-testid="report-page">
      <BackLinks runId={query.missing ? null : id} />
      <h1 className="sr-only">{t('report.kicker')}</h1>
      {!online ? (
        <Notice tone="warning" testId="report-offline">
          {t('report.offlineNoData')}
        </Notice>
      ) : query.missing ? (
        <div
          className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
          data-testid="report-missing"
        >
          <EmptyState
            icon={<FileText aria-hidden="true" />}
            title={t('run.missingTitle')}
            description={t('run.missingBody', { id: id ?? '' })}
          />
        </div>
      ) : query.error !== null ? (
        <div className="rounded-md border border-line bg-panel p-4" data-testid="report-error">
          <ErrorState
            compact
            title={t('report.loadError')}
            description={readFailureText(query.error).summary}
            detail={readFailureText(query.error).detail ?? undefined}
            actions={
              <Button size="sm" onClick={query.refetch}>
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : (
        <div
          className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
          aria-busy="true"
          role="status"
          aria-label={t('report.loading')}
          data-testid="report-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-80 max-w-full" />
          <Skeleton className="h-3 w-64 max-w-full" />
        </div>
      )}
    </div>
  );
}
