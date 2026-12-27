import type { Evidence, ReportEvidence } from '@studio/contracts';
import { Download, PanelRightOpen } from 'lucide-react';
import type { ReactNode } from 'react';
import { ApiClientError } from '../../api/client';
import { evidenceContentUrl } from '../../api/evidence';
import { useEvidence } from '../../api/runQueries';
import { Badge, buttonClass, Drawer } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { EvidenceBody } from '../../workspace/panels/evidence/EvidenceViewerPanel';
import { ContentError, formatBytes, GoneNotice } from '../../workspace/panels/evidence/shared';
import { useReportEvidence } from './context';
import { RunEvidenceLink } from './RunEvidenceLink';
import type { ReportEvidenceTarget } from './target';

function Message({ children, testId }: { children: ReactNode; testId: string }) {
  return (
    <p role="status" className="text-sm text-fg-secondary" data-testid={testId}>
      {children}
    </p>
  );
}

/**
 * The file, as far as it may be drawn. The rules are the run screen's own (`EvidenceBody`):
 * a file that is gone says so (the report's `missing`, the record's `missing`, or HTTP 410 on
 * the read), a sensitive file is neither requested nor drawn before the user asks, a long text
 * is read a slice at a time. Nothing of the file is requested for a missing record.
 */
function Body({
  record,
  full,
  error,
  retry,
  runId,
}: {
  record: ReportEvidence;
  full: Evidence | undefined;
  error: unknown;
  retry(): void;
  runId: string;
}) {
  if (record.missing) return <GoneNotice />;
  if (full === undefined) {
    if (error === null)
      return <Message testId="report-evidence-loading">{t('report.evidence.metaLoading')}</Message>;
    if (error instanceof ApiClientError && error.status === 404) {
      return <Message testId="report-evidence-not-found">{t('evidence.notFound')}</Message>;
    }
    return <ContentError error={error} onRetry={retry} />;
  }
  // The record must be this run's: an id that points elsewhere is never drawn here.
  if (full.runId !== runId) {
    return <Message testId="report-evidence-other-run">{t('report.evidence.otherRun')}</Message>;
  }
  return (
    <>
      <EvidenceBody key={full.id} evidence={full} />
      {full.missing ? null : (
        <p className="text-xs text-pretty text-fg-muted" data-testid="report-evidence-masked-note">
          {t('report.evidence.maskedNote')}
        </p>
      )}
    </>
  );
}

function Id({ label, value, name }: { label: string; value: string | null; name: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <dt className="text-xs text-fg-secondary">{label}:</dt>
      <dd
        className="min-w-0 font-mono text-xs break-all text-fg-body"
        data-testid={`report-evidence-id-${name}`}
        lang={value === null ? undefined : 'en'}
      >
        {value ?? t('report.evidence.noId')}
      </dd>
    </div>
  );
}

function Content({ target }: { target: ReportEvidenceTarget }) {
  const context = useReportEvidence()!;
  const record = context.record(target.evidenceId);
  // Metadata only (`GET /api/evidence/:id`); the file itself is read by the preview.
  const query = useEvidence(record === undefined || record.missing ? null : target.evidenceId);
  if (record === undefined) {
    return (
      <Message testId="report-evidence-not-in-report">{t('report.evidence.notInReport')}</Message>
    );
  }
  const testCase = context.caseOf(target.caseId);
  const step = context.stepOf(target.stepId);
  const downloadable = !record.missing && query.data?.missing !== true;
  return (
    <article
      data-testid="report-evidence-preview"
      data-run-id={target.runId}
      data-evidence-id={target.evidenceId}
      data-case-id={target.caseId ?? ''}
      data-step-id={target.stepId ?? ''}
      data-type={record.type}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
    >
      <header className="flex flex-col gap-1.5">
        <h3 className="text-sm font-semibold break-words text-fg">{record.title}</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge>{t(`evidence.type.${record.type}`)}</Badge>
          {record.sensitive ? <Badge tone="warning">{t('evidence.sensitive.badge')}</Badge> : null}
          {record.missing ? <Badge>{t('evidence.goneBadge')}</Badge> : null}
          <span className="text-xs text-fg-secondary">
            {formatBytes(record.sizeBytes)} · {formatDateTime(record.createdAt)}
          </span>
        </div>
        {testCase || step ? (
          <p className="text-xs break-words text-fg-secondary">
            {testCase
              ? t('report.evidence.caseNamed', { n: testCase.index + 1, title: testCase.title })
              : null}
            {testCase && step ? ' · ' : null}
            {step ? t('report.evidence.stepNamed', { n: step.index + 1, title: step.title }) : null}
          </p>
        ) : null}
      </header>

      <div className="flex flex-wrap items-center gap-2" data-testid="report-evidence-actions">
        <RunEvidenceLink
          target={target}
          className={buttonClass('secondary', 'sm')}
          label={t('report.evidence.openInRunNamed', { title: record.title })}
          onNavigate={context.close}
        >
          <PanelRightOpen className="size-3.5" aria-hidden="true" />
          {t('report.evidence.openInRun')}
        </RunEvidenceLink>
        {downloadable ? (
          <a
            href={evidenceContentUrl(record.id, { download: true })}
            download
            data-testid="report-evidence-download"
            aria-label={t('evidence.downloadNamed', { title: record.title })}
            className={buttonClass('secondary', 'sm')}
          >
            <Download className="size-3.5" aria-hidden="true" />
            {t('evidence.download')}
          </a>
        ) : null}
        {context.actions?.(target)}
      </div>

      <Body
        record={record}
        full={query.data}
        error={query.isError ? query.error : null}
        retry={() => void query.refetch()}
        runId={target.runId}
      />

      <dl
        className="flex flex-col gap-1 border-t border-line-subtle pt-3"
        aria-label={t('report.evidence.ids')}
      >
        <Id label={t('report.evidence.runId')} value={target.runId} name="run" />
        <Id label={t('report.evidence.evidenceId')} value={target.evidenceId} name="evidence" />
        <Id label={t('report.evidence.caseId')} value={target.caseId} name="case" />
        <Id label={t('report.evidence.stepId')} value={target.stepId} name="step" />
        <div className="flex flex-wrap items-baseline gap-x-2">
          <dt className="text-xs text-fg-secondary">{t('report.evidence.exportMode')}:</dt>
          <dd className="text-xs text-fg-body" data-testid="report-evidence-export-mode">
            {t(`report.export.modeShort.${record.export}`)}
          </dd>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-2">
          <dt className="text-xs text-fg-secondary">{t('evidence.sha256')}:</dt>
          <dd className="min-w-0 font-mono text-xs break-all text-fg-body" lang="en">
            {record.sha256}
          </dd>
        </div>
      </dl>
    </article>
  );
}

/**
 * The evidence preview of a report: a sheet over the report page, so following a failure to
 * its screenshot never leaves the report. Drawn by `ReportEvidenceProvider`.
 */
export function ReportEvidenceDrawer() {
  const context = useReportEvidence();
  if (context === null) return null;
  const { current } = context;
  return (
    <Drawer
      open={current !== null}
      onOpenChange={(open) => {
        if (!open) context.close();
      }}
      side="right"
      title={t('report.evidence.drawerTitle')}
      closeLabel={t('common.close')}
      className="w-[min(46rem,calc(100vw-1rem))]!"
    >
      {current === null ? null : <Content key={current.evidenceId} target={current} />}
    </Drawer>
  );
}
