import {
  agentResultBeside,
  countReportStatuses,
  groupByPlatform,
  inFailureSummary,
  reportPartialPass,
  reportPlatformFacts,
  reportScreenshots,
  type ReportCase,
  type ReportCaseStatus,
  type ReportPlatformGroup,
  type RunReport,
  type RunRequestResult,
} from '@studio/contracts';
import { Download } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Notice } from '../../agents/parts';
import { reportExportUrl } from '../../api/reportExport';
import { Badge, buttonClass } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatDateTime, formatDuration } from '../../lib/format';
import { RequestResult } from '../../runs/RequestResult';
import { ReportSources } from '../ReportSources';
import { CaseList } from './CaseList';
import { CopySummary } from './CopySummary';
import { CASE_STATUS, EVERY_CASE, platformLabel, statusLabel, type CaseFilter } from './model';
import { Shots } from './Shots';

const statusWord = (status: ReportCaseStatus, final: boolean) =>
  statusLabel(status, final).toLocaleLowerCase('tr-TR');

/** One platform's results as a bar; read out as "Web: 5 geçti, 2 başarısız". */
function Bar({ group, final }: { group: ReportPlatformGroup<ReportCase>; final: boolean }) {
  return (
    <div
      role="img"
      aria-label={`${platformLabel(group.platform)}: ${group.counts
        .map((item) => `${item.count} ${statusWord(item.status, final)}`)
        .join(', ')}`}
      className="flex h-3 min-w-0 flex-1 gap-px overflow-hidden rounded-full bg-raised"
      data-testid={`report-bar-${group.platform ?? 'none'}`}
    >
      {group.counts.map((item) => (
        <span
          key={item.status}
          className={cx('min-w-1', CASE_STATUS[item.status].fill)}
          style={{ flexGrow: item.count }}
          title={`${statusLabel(item.status, final)} ${item.count} / ${group.cases.length}`}
        />
      ))}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-xs font-medium text-fg-secondary">{label}</dt>
      <dd className="text-base font-semibold break-words text-fg">{children}</dd>
    </div>
  );
}

/**
 * The reader's part of the report, in the order of the exported file: how the run went per
 * platform, what was tested where, then the tests themselves. The counts are of the report's own
 * tests; the verdict and its reasons are the server's. K-430: the report of a run that is still
 * going is the same page with what is known so far; what only a finished report can give (the
 * file, the failure summary, the record) is not offered yet.
 */
export function ReportReader({
  report,
  actions,
  request,
  onOpenRecord,
}: {
  report: RunReport;
  /** Beside the report's own buttons, once the run has ended. */
  actions?: ReactNode;
  /** K-462: what the request the run was opened for came to, where the run says something else. */
  request?: RunRequestResult | null | undefined;
  /** Not given while the run is going: there is no complete record to open yet. */
  onOpenRecord?: ((caseId: string) => void) | undefined;
}) {
  const [filter, setFilter] = useState<CaseFilter>(EVERY_CASE);
  const { run, snapshot, verdict, cases } = report;
  const { final } = report.technical;
  // K-390 (item 12): "Kısmen geçti" is the run's one name; no other result is put beside it.
  const partialPass = reportPartialPass(report);
  const byAgent = partialPass ? null : agentResultBeside(verdict);
  const groups = groupByPlatform(cases);
  const nameless = groups.length === 1 && groups[0]!.platform === null;
  const looseShots = reportScreenshots(report.evidence, null);

  return (
    <>
      {/* K-396: one environment cause is said once, by the server, above everything else. */}
      {report.environmentIssue !== null ? (
        <Notice tone="warning" testId="report-environment-issue">
          <p className="font-medium text-fg">{report.environmentIssue.text}</p>
        </Notice>
      ) : null}
      <section
        aria-labelledby="report-title"
        className="flex min-w-0 flex-col gap-5 rounded-lg border border-line bg-panel p-5 @2xl:p-7"
        data-testid="report-overview"
      >
        <div className="flex min-w-0 flex-wrap items-start gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
            <p className="kicker flex items-center gap-2">
              {t('report.kicker')}
              {run.jiraKey !== null ? <Badge>{run.jiraKey}</Badge> : null}
            </p>
            <h1
              id="report-title"
              className="text-xl font-semibold tracking-tight text-pretty break-words text-fg"
              data-testid="report-title"
            >
              {run.title}
            </h1>
            <p
              className="text-base break-words text-fg-secondary"
              data-testid="report-outcome"
              data-partial-pass={partialPass ? 'true' : undefined}
            >
              <span className="font-semibold text-fg">
                {t(
                  partialPass
                    ? 'run.result.partialPass'
                    : `report.verdict.overall.${verdict.overall}`,
                )}
              </span>
              {verdict.reasons.map((reason) => ` · ${reason.message}`).join('')}
              {byAgent === null
                ? null
                : ` · ${t('report.view.agentResult', { result: t(CASE_STATUS[byAgent].labelKey) })}`}
            </p>
            <RequestResult request={request} className="text-base" />
          </div>
          {final ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {report.failureSummaryText !== undefined && cases.some(inFailureSummary) ? (
                <CopySummary text={report.failureSummaryText} />
              ) : null}
              {actions}
              <a
                href={reportExportUrl(run.id, 'html', { download: true })}
                download
                className={buttonClass('secondary')}
                data-testid="report-download"
              >
                <Download className="size-3.5" aria-hidden="true" />
                {t('report.view.download')}
              </a>
            </div>
          ) : null}
        </div>

        {groups.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-3">
            <ul
              className="flex min-w-0 flex-col gap-2"
              aria-label={t('report.view.bars')}
              data-testid="report-bars"
            >
              {groups.map((group) => (
                <li key={group.platform ?? 'none'} className="flex min-w-0 items-center gap-4">
                  {nameless ? null : (
                    <span className="w-20 shrink-0 text-base font-medium break-words text-fg @xl:w-24">
                      {platformLabel(group.platform)}
                    </span>
                  )}
                  <Bar group={group} final={final} />
                </li>
              ))}
            </ul>
            <div className="flex min-w-0 flex-wrap gap-x-5 gap-y-1">
              {countReportStatuses(cases).map(({ status, count }) => (
                <button
                  key={status}
                  type="button"
                  aria-pressed={filter.status === status}
                  onClick={() =>
                    setFilter({ ...filter, status: filter.status === status ? undefined : status })
                  }
                  className="inline-flex h-7 items-center gap-2 rounded-xs text-base font-medium text-fg-secondary transition-colors motion-fast hover:text-fg aria-pressed:text-fg aria-pressed:underline aria-pressed:underline-offset-4 pointer-coarse:h-10"
                  data-testid={`report-legend-${status}`}
                  data-count={count}
                >
                  <span
                    className={cx('size-2.5 rounded-xs', CASE_STATUS[status].fill)}
                    aria-hidden="true"
                  />
                  <span>
                    <span className="font-semibold text-fg tabular-nums">{count}</span>{' '}
                    {statusWord(status, final)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <dl
          className="flex min-w-0 flex-wrap gap-x-8 gap-y-3 border-t border-line pt-4"
          data-testid="report-facts"
        >
          <Fact label={t('report.view.environment')}>
            {snapshot.environment.name}
            <span className="block font-mono text-xs font-normal break-all text-fg-secondary">
              {snapshot.environment.baseUrl}
            </span>
          </Fact>
          {reportPlatformFacts(run, platformLabel).map((item) => (
            <Fact key={item.platform} label={item.label}>
              {item.text}
            </Fact>
          ))}
          <Fact label={t('report.view.date')}>
            {formatDateTime(run.startedAt ?? run.createdAt)}
          </Fact>
          {run.durationMs !== null ? (
            <Fact label={t('report.view.duration')}>{formatDuration(run.durationMs)}</Fact>
          ) : null}
        </dl>
      </section>

      <CaseList report={report} filter={filter} onFilter={setFilter} onOpenRecord={onOpenRecord} />

      <ReportSources sources={run.sources ?? []} notes={run.sourceNotes ?? []} />

      {looseShots.length > 0 ? (
        <section
          aria-labelledby="report-loose-shots-title"
          className="flex min-w-0 flex-col gap-3 rounded-lg border border-line bg-panel p-5"
          data-testid="report-loose-shots"
        >
          <header className="flex flex-col gap-0.5">
            <h2 id="report-loose-shots-title" className="text-md font-semibold text-fg">
              {t('report.view.looseShots')}
            </h2>
            <p className="text-sm text-fg-secondary">{t('report.view.looseShotsNote')}</p>
          </header>
          <Shots items={looseShots} narrow={false} />
        </section>
      ) : null}
    </>
  );
}
