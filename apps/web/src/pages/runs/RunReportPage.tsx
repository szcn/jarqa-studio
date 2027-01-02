import { Link, useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { ArrowLeft, ChevronDown, FileText } from 'lucide-react';
import type { RunReport } from '@studio/contracts';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Notice } from '../../agents/parts';
import { useOrganisationBrand } from '../../api/brand';
import { useTestRun } from '../../api/runQueries';
import { useGenerateNarrative, useRunNarrative, useRunReport } from '../../api/runReport';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Button, buttonClass, EmptyState, ErrorState, Skeleton } from '../../ds';
import { readFailureText } from '../../api/readFailure';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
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
import { FixStatus, SendFixButton, useReportFix } from '../../reports/fix/ReportFix';
import { ReportBrandHeader } from '../../reports/view/ReportBrandHeader';
import { ReportReader } from '../../reports/view/ReportReader';
import { RerunButton } from '../../runs/rerun';
import { useDocumentItem } from '../../shell/itemTitle';

const frame =
  'mx-auto flex w-full max-w-(--layout-report-w) flex-col gap-6 px-4 py-6 @2xl:px-8 @2xl:py-8';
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

/**
 * Whether the complete record is open. Kept in the address (`?record=open`), so a reload and
 * coming back from a page the record links to find it as it was left; opening and closing it is
 * not a step of its own in the history.
 */
function useRecordOpen(runId: string): [boolean, (open: boolean) => void] {
  const open = useRouterState({
    select: (state) => (state.location.search as { record?: unknown }).record === 'open',
  });
  const navigate = useNavigate();
  const setOpen = useCallback(
    (next: boolean) =>
      void navigate({
        to: '/runs/$runId/report',
        params: { runId },
        search: (next ? { record: 'open' } : {}) as never,
        replace: true,
      }),
    [navigate, runId],
  );
  return [open, setOpen];
}

/**
 * K-386: the complete technical record under the reader's part, closed until it is asked for:
 * versions, metrics, traceability, steps and evidence, defect drafts, exports, the narrative.
 * Nothing in it is read while it is closed. `caseId` is the test somebody asked about: the
 * record opens at its entry.
 */
function Record({
  report,
  online,
  open,
  onOpenChange,
  at,
}: {
  report: RunReport;
  online: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
  at: { caseId: string } | null;
}) {
  const box = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!open || at === null) return;
    const entry =
      box.current?.querySelector(`[data-testid="report-failure-${CSS.escape(at.caseId)}"]`) ??
      box.current?.querySelector(`[data-testid="report-case-${CSS.escape(at.caseId)}"]`);
    entry?.scrollIntoView({ block: 'start' });
  }, [open, at]);
  return (
    <section
      ref={box}
      aria-labelledby="report-record-title"
      className="flex min-w-0 flex-col gap-4"
    >
      <h2>
        <button
          type="button"
          className="flex min-h-14 w-full items-center gap-3 rounded-lg border border-line bg-panel px-4 py-2 text-left transition-colors motion-fast hover:bg-hover @xl:px-5"
          aria-expanded={open}
          aria-controls={open ? 'report-record' : undefined}
          onClick={() => onOpenChange(!open)}
          data-testid="report-record-toggle"
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span id="report-record-title" className="text-md font-semibold text-fg">
              {t('report.view.record')}
            </span>
            <span className="text-sm text-fg-secondary">{t('report.view.recordNote')}</span>
          </span>
          <ChevronDown
            className={cx(
              'size-4 shrink-0 text-fg-muted transition-transform motion-fast',
              open && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </button>
      </h2>
      {open ? (
        <div id="report-record" className="flex min-w-0 flex-col gap-4" data-testid="report-record">
          <ReportHeader report={report} />
          <ReportVerdict report={report} />
          <ReportTraceability report={report} />
          <ReportSections report={report} />
          <ReportFailures report={report} />
          <ReportExportBar report={report} />
          <Narrative runId={report.run.id} online={online} />
        </div>
      ) : null}
    </section>
  );
}

function Report({ report, online }: { report: RunReport; online: boolean }) {
  const { run } = report;
  const { final } = report.technical;
  const lookup = useMemo(() => reportLookup(report), [report]);
  const [recordOpen, setRecordOpen] = useRecordOpen(run.id);
  const [recordAt, setRecordAt] = useState<{ caseId: string } | null>(null);
  const organisation = useOrganisationBrand();
  const fix = useReportFix(report);
  const detail = useTestRun(final ? run.id : null);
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
      data-final={final ? 'true' : 'false'}
      data-kind={run.kind}
      data-verdict={report.verdict.overall}
    >
      <ReportBrandHeader organisation={organisation} />
      <BackLinks runId={run.id} />
      {online ? null : (
        <Notice tone="warning" testId="report-offline">
          {t('run.offline')}
        </Notice>
      )}

      {final ? null : (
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
          <p>
            {report.cases.length > 0 ? (
              <span data-testid="report-live-progress">
                {t('report.live.progress', {
                  done: report.cases.filter((item) => item.result !== null).length,
                  total: report.cases.length,
                })}{' '}
              </span>
            ) : null}
            {t('report.live.body')}
          </p>
        </Notice>
      )}
      <FixStatus report={report} status={fix} />
      <ReportLookupContext.Provider value={lookup}>
        <ReportEvidenceProvider
          runId={run.id}
          evidence={report.evidence}
          cases={report.cases}
          steps={report.steps}
          actions={final ? evidenceActions : undefined}
        >
          <ReportReader
            report={report}
            actions={<SendFixButton report={report} status={fix} />}
            request={detail.data?.request}
            onOpenRecord={
              final
                ? (caseId) => {
                    setRecordOpen(true);
                    setRecordAt({ caseId });
                  }
                : undefined
            }
          />
          {final ? (
            <Record
              report={report}
              online={online}
              open={recordOpen}
              onOpenChange={(open) => {
                setRecordAt(null);
                setRecordOpen(open);
              }}
              at={recordAt}
            />
          ) : null}
        </ReportEvidenceProvider>
      </ReportLookupContext.Provider>
      <p className="text-xs text-fg-muted">
        {t('run.idLabel')}: <span className="font-mono">{run.id}</span>
        {' · '}
        <span data-testid="report-generated">
          {t('report.generatedAt', { at: formatDateTime(report.generatedAt) })}
        </span>
      </p>
    </div>
  );
}

/**
 * `/runs/$runId/report`: the report of a run. Everything shown is the server's `RunReport`
 * (`api/runReport.ts`), one read. The reader's part comes first (K-386), the complete record
 * below it. Claude's narrative is a separate box at the end of the record with a read of its own,
 * and the report is complete without it. K-430: while the run is still going the reader's part
 * shows what is known so far under a line that says so, and follows the run's events; the record
 * comes when the run ends.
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
      <h1 className="text-lg font-semibold tracking-tight text-fg">{t('report.kicker')}</h1>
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
