import type { ReportAttempt, ReportCase, ReportFailure, RunReport } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Notice } from '../agents/parts';
import { FailureDefectDraft } from '../defects/DefectDraft';
import { Badge } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { ResultLabel, RunSection } from '../runs/parts';
import { assertionInfo, REPRODUCIBILITY } from '../runs/status';
import { JsonValue } from '../workspace/panels/evidence/shared';
import { resolved, useReportLookup } from './lookup';
import { CategoryBadge, EvidenceList, reportLink, RunPanelLink } from './parts';

/**
 * One execution of the test. Attempts are not tests: the first execution, the model-free
 * repeats of `test.verify`, and executions of the same test in a rerun (another run, linked).
 */
function Attempt({ attempt }: { attempt: ReportAttempt }) {
  return (
    <li
      className="flex min-w-0 flex-col gap-1 rounded-sm border border-line bg-canvas p-2.5"
      data-attempt={attempt.kind}
      data-ordinal={attempt.ordinal}
      data-outcome={attempt.outcome ?? ''}
      data-result={attempt.result ?? ''}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-medium text-fg">
          {attempt.kind === 'first'
            ? t('report.failure.attempt.first')
            : t(`report.failure.attempt.${attempt.kind}`, { ordinal: attempt.ordinal })}
        </span>
        {attempt.result !== null ? <ResultLabel result={attempt.result} /> : null}
        {attempt.outcome !== null ? (
          <Badge tone={attempt.outcome === 'reproduced' ? 'failure' : 'neutral'}>
            {t(`report.failure.outcome.${attempt.outcome}`)}
          </Badge>
        ) : null}
        {attempt.at !== null ? (
          <time dateTime={attempt.at} className="text-xs text-fg-muted">
            {formatDateTime(attempt.at)}
          </time>
        ) : null}
        {attempt.runId !== null ? (
          <Link
            to="/runs/$runId/report"
            params={{ runId: attempt.runId }}
            className={`${reportLink} text-xs`}
            data-testid="report-attempt-run"
          >
            {t('report.failure.attempt.openRun')}
          </Link>
        ) : null}
      </div>
      {attempt.actual !== null ? (
        <p className="text-sm break-words text-fg-body">
          <span className="text-fg-secondary">{t('report.failure.observed')}: </span>
          {attempt.actual}
        </p>
      ) : null}
      {attempt.evidenceIds.length > 0 ? <EvidenceList evidenceIds={attempt.evidenceIds} /> : null}
    </li>
  );
}

function Failure({
  failure,
  testCase,
}: {
  failure: ReportFailure;
  testCase: ReportCase | undefined;
}) {
  const lookup = useReportLookup();
  const failed = resolved(failure.failedAssertionIds, lookup.assertion);
  const headingId = `report-failure-${failure.caseId}-title`;
  const attempts = testCase?.attempts ?? [];

  return (
    <article
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-3 border-b border-line-subtle pb-4 last:border-b-0 last:pb-0"
      data-testid={`report-failure-${failure.caseId}`}
      data-category={failure.category}
      data-product-defect={failure.productDefect ? 'true' : 'false'}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
        <h3 id={headingId} className="min-w-0 text-sm font-medium break-words text-fg">
          <span className="mr-2 font-mono text-xs text-fg-muted">{failure.index + 1}</span>
          {failure.title}
        </h3>
        <CategoryBadge category={failure.category} />
        {failure.retracted ? <Badge>{t('report.sections.retracted')}</Badge> : null}
      </div>

      {/* Only what the server marked `productDefect` is ever called a product defect. */}
      {failure.productDefect ? null : (
        <Notice testId="report-failure-not-defect">
          <p>{t(`report.failure.note.${failure.category}`)}</p>
        </Notice>
      )}
      {failure.reason ? (
        <p className="text-sm break-words text-fg-body" data-testid="report-failure-reason">
          <span className="text-fg-secondary">{t('run.cases.resultReason')}: </span>
          {failure.reason}
        </p>
      ) : null}

      <div className="flex flex-col gap-1" data-testid="report-failure-repro">
        <h4 className="kicker">{t('report.failure.repro')}</h4>
        <p className="text-xs text-fg-muted">
          {t(`report.failure.reproSource.${failure.reproductionSource}`)}
        </p>
        {failure.reproduction.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('report.failure.reproNone')}</p>
        ) : (
          <ol
            className="flex list-decimal flex-col gap-0.5 pl-5 text-sm text-fg-body"
            data-source={failure.reproductionSource}
          >
            {failure.reproduction.map((step, index) => (
              <li key={index} className="break-words">
                {step}
              </li>
            ))}
          </ol>
        )}
      </div>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 @md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1" data-testid="report-failure-expected">
          <dt className="kicker">{t('report.failure.expected')}</dt>
          <dd className="text-sm break-words text-fg-body">{failure.expected}</dd>
        </div>
        <div className="flex min-w-0 flex-col gap-1" data-testid="report-failure-actual">
          <dt className="kicker">{t('report.failure.actual')}</dt>
          <dd className="text-sm break-words text-fg-body">
            {failure.actual === '' ? t('report.failure.actualNone') : failure.actual}
          </dd>
        </div>
      </dl>

      {failed.length > 0 ? (
        <div className="flex flex-col gap-1.5" data-testid="report-failure-assertions">
          <h4 className="kicker">{t('report.failure.assertions')}</h4>
          <ul className="flex flex-col gap-2">
            {failed.map((assertion) => {
              const info = assertionInfo(assertion);
              return (
                <li
                  key={assertion.id}
                  className="flex min-w-0 flex-col gap-1 rounded-sm border border-line bg-canvas p-2.5"
                  data-assertion={assertion.id}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
                    <span className="min-w-0 text-sm break-words text-fg">
                      {assertion.description}
                    </span>
                    <span className="font-mono text-xs text-fg-muted">{assertion.type}</span>
                  </div>
                  {assertion.failureReason ? (
                    <p className="text-xs break-words text-fg-secondary">
                      {assertion.failureReason}
                    </p>
                  ) : null}
                  <dl className="grid grid-cols-1 gap-2 @md:grid-cols-2">
                    <div className="min-w-0">
                      <dt className="text-xs text-fg-secondary">{t('report.failure.expected')}</dt>
                      <dd>
                        <JsonValue value={assertion.expected} />
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-fg-secondary">{t('report.failure.actual')}</dt>
                      <dd>
                        <JsonValue value={assertion.actual} />
                      </dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5" data-testid="report-failure-attempts">
        <h4 className="kicker">{t('report.failure.attempts')}</h4>
        {testCase?.firstFailure ? (
          <p className="text-sm break-words text-fg-body" data-testid="report-first-failure">
            <span className="text-fg-secondary">{t('report.failure.firstFailure')}: </span>
            {testCase.firstFailure.at === null
              ? t('report.failure.timeUnknown')
              : formatDateTime(testCase.firstFailure.at)}
            {testCase.firstFailure.reason ? ` · ${testCase.firstFailure.reason}` : null}
          </p>
        ) : null}
        <p
          className="text-sm break-words text-fg-body"
          data-testid="report-failure-repeats"
          data-count={failure.attempts?.count ?? ''}
          data-failures={failure.attempts?.failures ?? ''}
        >
          <span className="text-fg-secondary">{t('report.failure.repeat')}: </span>
          {failure.attempts === null
            ? t('report.failure.repeatNone')
            : t('report.failure.repeatOf', {
                failures: failure.attempts.failures,
                attempts: failure.attempts.count,
                reproducibility: t(REPRODUCIBILITY[failure.attempts.reproducibility]),
              })}
          {failure.attempts?.note ? (
            <span className="block text-xs text-fg-secondary">{failure.attempts.note}</span>
          ) : null}
        </p>
        {attempts.length > 0 ? (
          <ol className="flex flex-col gap-1.5" data-testid="report-attempt-list">
            {attempts.map((attempt) => (
              <Attempt key={`${attempt.kind}-${attempt.ordinal}`} attempt={attempt} />
            ))}
          </ol>
        ) : null}
        <p className="text-xs text-fg-muted">{t('report.failure.attemptsNote')}</p>
      </div>

      {testCase !== undefined && testCase.history.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="report-failure-history">
          <h4 className="kicker">{t('report.failure.history')}</h4>
          <ol className="flex flex-col gap-1 text-sm text-fg-body">
            {testCase.history.map((change) => (
              <li
                key={change.id}
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
                data-cause={change.cause}
              >
                <time dateTime={change.at} className="text-xs text-fg-muted">
                  {formatDateTime(change.at)}
                </time>
                <span>{t(`report.failure.cause.${change.cause}`)}</span>
                {change.toResult !== null && change.toResult !== change.fromResult ? (
                  <ResultLabel result={change.toResult} />
                ) : null}
                {change.toReason !== null && change.toReason !== change.fromReason ? (
                  <span className="min-w-0 text-xs break-words text-fg-secondary">
                    {change.toReason}
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      <div className="flex flex-col gap-1" data-testid="report-failure-evidence">
        <h4 className="kicker">{t('report.failure.evidence')}</h4>
        <EvidenceList evidenceIds={failure.evidenceIds} />
      </div>

      {/* FAZ 7: the LOCAL defect draft of this failure and its guarded Jira write. */}
      <FailureDefectDraft
        runId={lookup.runId}
        caseId={failure.caseId}
        eligible={
          testCase?.result === 'failed' &&
          failure.failedAssertionIds.length > 0 &&
          failure.evidenceIds.length > 0
        }
        evidence={(evidenceIds) => <EvidenceList evidenceIds={evidenceIds} />}
      />

      <p className="text-sm">
        <RunPanelLink
          runId={lookup.runId}
          kind="failure_analysis"
          target={{ caseId: failure.caseId }}
          label={t('report.failure.openAnalysisNamed', { title: failure.title })}
          testId="report-failure-open"
        >
          {t('report.failure.openAnalysis')}
        </RunPanelLink>
      </p>
    </article>
  );
}

/**
 * Every test with a failure to explain, as the server listed and classified it
 * (`RunReport.failures`): how to reproduce it, what was expected, what happened, the first
 * execution together with its repeats, and the evidence. Only a failure the server found
 * consistent across repeats is called a product defect; a technical failure and a withdrawn
 * test are named as what they are.
 */
export function ReportFailures({ report }: { report: RunReport }) {
  const lookup = useReportLookup();
  return (
    <RunSection
      title={t('report.failure.title')}
      kicker={
        report.failures.length > 0
          ? t('report.failure.count', {
              count: report.failures.length,
              total: report.counts.total,
            })
          : undefined
      }
      testId="report-failures"
    >
      {report.failures.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="report-failures-none">
          {t('report.failure.none')}
        </p>
      ) : (
        report.failures.map((failure) => (
          <Failure key={failure.caseId} failure={failure} testCase={lookup.case(failure.caseId)} />
        ))
      )}
    </RunSection>
  );
}
