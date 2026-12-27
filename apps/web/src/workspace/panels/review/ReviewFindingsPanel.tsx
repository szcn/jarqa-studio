import {
  deriveReviewedResult,
  REVIEW_MAX_REVERIFY_CASES,
  REVIEW_MAX_ROUNDS,
  ReviewCheck,
  type CaseReview,
  type CaseReviewVerdict,
  type ReviewCoverage,
  type ReviewFinding,
  type ReviewReport,
  type ReviewReverify,
  type ReviewSeverity,
  type ReviewStatus,
  type ReviewVerdict,
  type TestResult,
} from '@studio/contracts';
import { SearchCheck } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ApiClientError } from '../../../api/client';
import { conflictKind } from '../../../api/conflict';
import { readFailureText } from '../../../api/readFailure';
import { applyStartedReview, reviewsApi, useReview, type ReviewsApi } from '../../../api/reviews';
import { useTestRun } from '../../../api/runQueries';
import { Badge, Button, StatusIndicator, type Tone } from '../../../ds';
import { t } from '../../../i18n';
import { formatDateTime, formatNumber } from '../../../lib/format';
import { REPRODUCIBILITY, resultInfo } from '../../../runs/status';
import type { WorkspacePanelProps } from '../../registry';
import { Muted, PanelError, PanelLoading, PanelMessage, Section } from '../parts';

/*
 * `review_findings` panel (FAZ 8 §12, W6). Target: `reviewId`, or `runId` (its newest review),
 * optionally `caseId` (one test in focus); with only `conversationId` it follows the newest run
 * of the conversation.
 *
 * Everything is the server's: the verdict (`deriveReviewVerdict`), the coverage counts and each
 * case's reviewed result. The engine's result is shown beside the reviewed one and is never
 * replaced. The reviewed result is checked once more against the contract's rule
 * (`deriveReviewedResult`): a failed test stays failed and a test without evidence never shows
 * as passed, even if a record said otherwise.
 */

const STATUS: Record<ReviewStatus, Tone> = {
  running: 'running',
  submitted: 'neutral',
  failed: 'failure',
  cancelled: 'neutral',
};

const VERDICT: Record<ReviewVerdict, Tone> = {
  accepted: 'success',
  accepted_with_findings: 'warning',
  rejected: 'failure',
  inconclusive: 'warning',
};

const SEVERITY_ORDER: readonly ReviewSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
const SEVERITY: Record<ReviewSeverity, Tone> = {
  critical: 'failure',
  high: 'failure',
  medium: 'warning',
  low: 'neutral',
  info: 'neutral',
};

const FINDING_STATUS: Record<ReviewFinding['status'], Tone> = {
  open: 'warning',
  reverify_requested: 'running',
  confirmed_by_reverify: 'failure',
  refuted_by_reverify: 'neutral',
  dismissed: 'neutral',
};

const CASE_VERDICT: Record<CaseReviewVerdict, Tone> = {
  confirmed: 'success',
  disputed: 'failure',
  inconclusive: 'warning',
};

const CRITERION: Record<ReviewCoverage['criteria'][number]['status'], Tone> = {
  covered: 'success',
  partial: 'warning',
  uncovered: 'failure',
};

const REVERIFY_STATUS: Record<ReviewReverify['status'], Tone> = {
  requested: 'running',
  running: 'running',
  done: 'neutral',
  refused: 'warning',
  interrupted: 'warning',
};

const card = 'flex min-w-0 flex-col gap-1.5 rounded-sm border border-line bg-panel px-3 py-2.5';

function ResultBadge({ result }: { result: TestResult | null }) {
  const info = resultInfo(result);
  return <StatusIndicator tone={info.tone} label={t(info.labelKey)} />;
}

function Ids({ label, ids }: { label: string; ids: readonly string[] }) {
  if (ids.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <dt className="text-xs text-fg-secondary">{label}:</dt>
      <dd className="min-w-0 font-mono text-xs break-all text-fg-body">{ids.join(', ')}</dd>
    </div>
  );
}

/**
 * I-UX #435: a test is named by its title where the run gave one (the id otherwise), as in the
 * case list below; a bare id is not something a reader can find on the run screen.
 */
const caseNames = (ids: readonly string[], titles: ReadonlyMap<string, string>): string[] =>
  ids.map((id) => titles.get(id) ?? id);

function Header({ report }: { report: ReviewReport }) {
  return (
    <header className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold text-fg">{t('review.title')}</h3>
        <Badge>{t('review.round', { round: report.round, max: REVIEW_MAX_ROUNDS })}</Badge>
        <span data-testid="review-status" data-status={report.status}>
          <StatusIndicator
            tone={STATUS[report.status]}
            label={t(`review.status.${report.status}`)}
            pulse={report.status === 'running'}
          />
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2" data-testid="review-verdict">
        <span className="text-xs text-fg-secondary">{t('review.verdict.label')}:</span>
        <span data-verdict={report.verdict ?? 'none'}>
          {report.verdict === null ? (
            <Badge>{t('review.verdict.none')}</Badge>
          ) : (
            <Badge tone={VERDICT[report.verdict]}>{t(`review.verdict.${report.verdict}`)}</Badge>
          )}
        </span>
      </div>
      <p className="flex flex-wrap gap-x-3 text-xs text-fg-muted">
        <span>{t('review.reviewer', { agent: report.reviewerAgentId })}</span>
        {report.submittedAt === null ? null : (
          <span>{t('review.submittedAt', { at: formatDateTime(report.submittedAt) })}</span>
        )}
        <span className="font-mono break-all">{report.testRunId}</span>
      </p>
      {report.status === 'running' ? (
        <p className="text-sm text-fg-body" role="status">
          {t('review.running')}
        </p>
      ) : null}
      <p
        data-testid="review-engine-note"
        className="rounded-sm border border-line bg-panel px-3 py-2 text-sm text-fg-body"
      >
        {t('review.engineNote')}
      </p>
    </header>
  );
}

/** All nine §12 checks: a check the report does not list was not checked. */
function Checks({ report }: { report: ReviewReport }) {
  const byCheck = new Map(report.checks.map((check) => [check.check, check]));
  return (
    <Section title={t('review.check.title')} count={ReviewCheck.options.length}>
      <ul className="flex flex-col gap-1" data-testid="review-checks">
        {ReviewCheck.options.map((check) => {
          const entry = byCheck.get(check);
          const checked = entry?.status === 'checked';
          return (
            <li
              key={check}
              data-check={check}
              data-status={checked ? 'checked' : 'not_checked'}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm text-fg-body"
            >
              <span className="min-w-0 break-words">{t(`review.check.${check}`)}</span>
              <span className="flex items-center gap-2">
                {entry === undefined || entry.findingCount === 0 ? null : (
                  <span className="text-xs text-fg-muted">
                    {t('review.check.findings', { n: formatNumber(entry.findingCount) })}
                  </span>
                )}
                <Badge tone={checked ? 'neutral' : 'warning'}>
                  {t(checked ? 'review.check.checked' : 'review.check.notChecked')}
                </Badge>
              </span>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function Coverage({
  coverage,
  titles,
}: {
  coverage: ReviewCoverage | null;
  titles: ReadonlyMap<string, string>;
}) {
  if (coverage === null) {
    return (
      <Section title={t('review.coverage.title')}>
        <Muted>{t('review.coverage.none')}</Muted>
      </Section>
    );
  }
  const { criteriaCounts: c, regression, uiApi } = coverage;
  return (
    <Section title={t('review.coverage.title')}>
      <div className="flex flex-col gap-1 text-sm text-fg-body" data-testid="review-coverage">
        <p data-testid="review-coverage-criteria">
          {t('review.coverage.criteria', {
            covered: formatNumber(c.covered),
            partial: formatNumber(c.partial),
            uncovered: formatNumber(c.uncovered),
            total: formatNumber(c.total),
          })}
        </p>
        <p data-testid="review-coverage-regression">
          {t('review.coverage.regression', {
            candidates: formatNumber(regression.candidates),
            covered: formatNumber(regression.covered),
          })}
        </p>
        <p data-testid="review-coverage-ui-api">
          {t('review.coverage.uiApi', {
            pairs: formatNumber(uiApi.pairs),
            consistent: formatNumber(uiApi.consistent),
            inconsistent: formatNumber(uiApi.inconsistent),
            unchecked: formatNumber(uiApi.unchecked),
          })}
        </p>
      </div>
      {coverage.criteria.length === 0 ? null : (
        <ul className="flex flex-col gap-1" data-testid="review-criteria">
          {coverage.criteria.map((criterion) => (
            <li
              key={criterion.requirementId}
              data-requirement={criterion.requirementId}
              data-status={criterion.status}
              className="flex min-w-0 flex-wrap items-center gap-2 text-sm"
            >
              <span className="font-mono text-xs text-fg-muted">{criterion.requirementId}</span>
              <Badge tone={CRITERION[criterion.status]}>
                {t(`review.coverage.${criterion.status}`)}
              </Badge>
              <span className="min-w-0 font-mono text-xs break-all text-fg-body">
                {criterion.caseIds.length === 0
                  ? t('review.coverage.noCases')
                  : caseNames(criterion.caseIds, titles).join(', ')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Finding({
  finding,
  titles,
}: {
  finding: ReviewFinding;
  titles: ReadonlyMap<string, string>;
}) {
  return (
    <li
      className={card}
      data-testid="review-finding"
      data-finding={finding.id}
      data-severity={finding.severity}
      data-status={finding.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-muted">{finding.id}</span>
        <Badge tone={SEVERITY[finding.severity]}>{t(`review.severity.${finding.severity}`)}</Badge>
        <Badge>{t(`review.check.${finding.check}`)}</Badge>
        <Badge tone={FINDING_STATUS[finding.status]}>
          {t(`review.findingStatus.${finding.status}`)}
        </Badge>
      </div>
      <p className="text-sm font-medium break-words text-fg">{finding.title}</p>
      {finding.detail === '' ? null : (
        <p className="text-sm break-words whitespace-pre-wrap text-fg-body">{finding.detail}</p>
      )}
      <dl className="flex flex-col gap-0.5">
        <Ids label={t('review.findings.cases')} ids={caseNames(finding.caseIds, titles)} />
        <Ids label={t('review.findings.assertions')} ids={finding.assertionIds} />
        <Ids label={t('review.findings.evidence')} ids={finding.evidenceIds} />
        <Ids label={t('review.findings.requirements')} ids={finding.requirementIds} />
        <Ids label={t('review.findings.knowledge')} ids={finding.knowledgeRefs} />
      </dl>
      {finding.recommendation === null ? null : (
        <p className="text-sm break-words text-fg-body">
          <span className="text-fg-secondary">{t('review.findings.recommendation')}: </span>
          {finding.recommendation}
        </p>
      )}
    </li>
  );
}

function Findings({
  findings,
  titles,
}: {
  findings: readonly ReviewFinding[];
  titles: ReadonlyMap<string, string>;
}) {
  const ordered = [...findings].sort(
    (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity),
  );
  return (
    <Section title={t('review.findings.title')} count={findings.length}>
      {ordered.length === 0 ? (
        <Muted>{t('review.findings.none')}</Muted>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="review-findings">
          {ordered.map((finding) => (
            <Finding key={finding.id} finding={finding} titles={titles} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function CaseRow({ review, title }: { review: CaseReview; title: string | undefined }) {
  // The contract's rule, applied again: the panel never shows a pass the rule does not allow.
  const shown = deriveReviewedResult(review.engineResult, review.verdict, review.evidenceCount);
  const mismatch = review.reviewedResult !== shown;
  return (
    <li
      className={card}
      data-testid="review-case"
      data-case={review.caseId}
      data-engine={review.engineResult ?? 'none'}
      data-verdict={review.verdict}
      data-reviewed={shown ?? 'none'}
      data-mismatch={mismatch ? 'true' : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-2">
        <span className="min-w-0 text-sm font-medium break-words text-fg">
          {title ?? review.caseId}
        </span>
        {title === undefined ? null : (
          <span className="font-mono text-xs break-all text-fg-muted">{review.caseId}</span>
        )}
      </div>
      <dl className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1 text-sm">
        <dt className="text-xs text-fg-secondary">{t('review.cases.engine')}</dt>
        <dd data-testid="review-case-engine">
          <ResultBadge result={review.engineResult} />
        </dd>
        <dt className="text-xs text-fg-secondary">{t('review.cases.verdict')}</dt>
        <dd>
          <Badge tone={CASE_VERDICT[review.verdict]}>
            {t(`review.caseVerdict.${review.verdict}`)}
          </Badge>
        </dd>
        <dt className="text-xs text-fg-secondary">{t('review.cases.reviewed')}</dt>
        <dd data-testid="review-case-reviewed">
          <ResultBadge result={shown} />
        </dd>
        <dt className="text-xs text-fg-secondary">{t('review.cases.evidence')}</dt>
        <dd className="text-xs text-fg-body">
          {review.evidenceCount > 0
            ? t('review.cases.evidenceCount', { n: formatNumber(review.evidenceCount) })
            : t('review.cases.noEvidence')}
        </dd>
      </dl>
      {review.reason === '' ? null : (
        <p className="text-sm break-words text-fg-body">{review.reason}</p>
      )}
      {review.suggestRetract ? (
        <p className="text-xs text-warning" data-testid="review-case-retract">
          {t('review.cases.retract')}
        </p>
      ) : null}
      {mismatch ? (
        <p className="text-xs text-warning" data-testid="review-case-mismatch">
          {t('review.cases.mismatch', {
            server: review.reviewedResult ?? t('run.result.none'),
          })}
        </p>
      ) : null}
    </li>
  );
}

function Cases({
  cases,
  titles,
}: {
  cases: readonly CaseReview[];
  titles: ReadonlyMap<string, string>;
}) {
  return (
    <Section title={t('review.cases.title')} count={cases.length}>
      {cases.length === 0 ? (
        <Muted>{t('review.cases.none')}</Muted>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="review-cases">
          {cases.map((review) => (
            <CaseRow key={review.caseId} review={review} title={titles.get(review.caseId)} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function Reverify({ rounds }: { rounds: readonly ReviewReverify[] }) {
  return (
    <Section title={t('review.reverify.title')} count={rounds.length}>
      {rounds.length === 0 ? <Muted>{t('review.reverify.none')}</Muted> : null}
      {rounds.length === 0 ? null : (
        <ul className="flex flex-col gap-2" data-testid="review-reverify">
          {rounds.map((round) => (
            <li
              key={round.id}
              className={card}
              data-testid="review-reverify-round"
              data-round={round.round}
              data-status={round.status}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-fg">
                  {t('review.reverify.round', { round: round.round })}
                </span>
                <Badge tone={REVERIFY_STATUS[round.status]}>
                  {t(`review.reverify.status.${round.status}`)}
                </Badge>
                {round.requestedBy === 'server' ? (
                  <span data-testid="review-reverify-by-server">
                    <Badge tone="neutral">{t('review.reverify.byServer')}</Badge>
                  </span>
                ) : null}
              </div>
              {round.refusedCode === null ? null : (
                <p
                  className="text-sm text-warning"
                  data-testid="review-reverify-refused"
                  data-code={round.refusedCode}
                >
                  {t(`review.reverify.refused.${round.refusedCode}`)}
                </p>
              )}
              {round.reason === '' ? null : (
                <p className="text-sm break-words text-fg-body">{round.reason}</p>
              )}
              <p className="font-mono text-xs break-all text-fg-secondary">
                {t('review.reverify.cases', { ids: round.caseIds.join(', ') })}
                {round.findingIds.length === 0
                  ? null
                  : ` · ${t('review.reverify.findings', { ids: round.findingIds.join(', ') })}`}
              </p>
              {round.results.length === 0 ? null : (
                <ul className="flex flex-col gap-1">
                  {round.results.map((result) => (
                    <li
                      key={result.caseId}
                      data-case={result.caseId}
                      data-reproducibility={result.reproducibility}
                      className="flex flex-wrap items-center gap-2 text-xs"
                    >
                      <span className="font-mono text-fg-muted">{result.caseId}</span>
                      <Badge>{t(REPRODUCIBILITY[result.reproducibility])}</Badge>
                      <span className="text-fg-secondary">
                        {t('review.reverify.attempts', { n: formatNumber(result.attempts) })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="flex flex-wrap gap-x-3 text-xs text-fg-muted">
                <span>
                  {t('review.reverify.requestedAt', { at: formatDateTime(round.requestedAt) })}
                </span>
                {round.finishedAt === null ? null : (
                  <span>
                    {t('review.reverify.finishedAt', { at: formatDateTime(round.finishedAt) })}
                  </span>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-fg-muted">
        {t('review.reverify.limits', {
          rounds: REVIEW_MAX_ROUNDS,
          cases: REVIEW_MAX_REVERIFY_CASES,
        })}
      </p>
    </Section>
  );
}

/**
 * "İncelemeyi başlat" (paket F): `POST /api/test-runs/:id/reviews`. The server decides whether
 * a review can start (the run has ended, rounds are left, the agent is a reviewer) and the
 * refusal is shown in words with the server's own text. One request key per attempt: a retry
 * after a lost answer is the same review, not a second one.
 */
export function StartReview({
  runId,
  again = false,
  api = reviewsApi,
}: {
  runId: string;
  again?: boolean;
  api?: Pick<ReviewsApi, 'start'>;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ summary: string; detail: string | null } | null>(null);
  const key = useRef<string | null>(null);

  async function start() {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    key.current ??= crypto.randomUUID();
    try {
      applyStartedReview(await api.start(runId, { clientRequestId: key.current }));
      key.current = null;
    } catch (error) {
      const { summary, detail } = readFailureText(error);
      // A refusal is final for this request: the next click is a new one.
      if (error instanceof ApiClientError && !error.isUnreachable) key.current = null;
      const kind = conflictKind(error);
      setFailure({
        summary:
          kind === 'review_round_limit'
            ? t('review.start.roundLimit', { max: REVIEW_MAX_ROUNDS })
            : error instanceof ApiClientError && error.status === 400
              ? t('review.start.notReviewer')
              : kind !== null
                ? t('review.start.conflict')
                : `${t('review.start.failed')} ${summary}`,
        detail,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="review-start-area">
      <div>
        <Button
          size="sm"
          variant={again ? 'secondary' : 'primary'}
          loading={busy}
          disabled={busy}
          onClick={() => void start()}
          data-testid="review-start"
        >
          {busy
            ? t('review.start.starting')
            : t(again ? 'review.start.again' : 'review.start.action')}
        </Button>
      </div>
      {failure === null ? null : (
        <div
          role="alert"
          data-testid="review-start-error"
          className="flex flex-col gap-1 rounded-sm border border-line bg-panel px-3 py-2"
        >
          <p className="text-sm text-fg">{failure.summary}</p>
          {failure.detail === null ? null : (
            <p className="font-mono text-xs break-words whitespace-pre-wrap text-fg-muted">
              {failure.detail}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function ReviewReportView({
  report,
  caseId = null,
  caseTitles = new Map(),
}: {
  report: ReviewReport;
  caseId?: string | null;
  caseTitles?: ReadonlyMap<string, string>;
}) {
  const findings =
    caseId === null
      ? report.findings
      : report.findings.filter((finding) => finding.caseIds.includes(caseId));
  const cases =
    caseId === null ? report.cases : report.cases.filter((review) => review.caseId === caseId);
  return (
    <article
      className="flex min-w-0 flex-col gap-5 p-4"
      data-testid="review-findings-panel"
      data-review-id={report.id}
      data-run-id={report.testRunId}
    >
      <Header report={report} />
      {report.status === 'running' || report.round >= REVIEW_MAX_ROUNDS ? null : (
        <StartReview runId={report.testRunId} again />
      )}
      {caseId === null ? null : (
        <p className="text-xs text-fg-secondary" data-testid="review-case-focus">
          {t('review.caseFocus', { caseId: caseTitles.get(caseId) ?? caseId })}
        </p>
      )}
      {report.summary === null || report.summary === '' ? null : (
        <Section title={t('review.summary')}>
          <p className="text-sm break-words whitespace-pre-wrap text-fg-body">{report.summary}</p>
        </Section>
      )}
      <Checks report={report} />
      <Coverage coverage={report.coverage} titles={caseTitles} />
      <Findings findings={findings} titles={caseTitles} />
      <Cases cases={cases} titles={caseTitles} />
      <Reverify rounds={report.reverify} />
    </article>
  );
}

export default function ReviewFindingsPanel({ panel }: WorkspacePanelProps) {
  const { reviewId, runId, caseId, conversationId } = panel.target;
  const review = useReview({ reviewId, runId, conversationId });
  // The run's tests give the case ids their titles; the review is complete without them.
  const run = useTestRun(review.report?.testRunId ?? null);
  const caseTitles = useMemo(
    () => new Map((run.data?.cases ?? []).map((item) => [item.id, item.title])),
    [run.data],
  );
  const icon = <SearchCheck aria-hidden="true" />;

  if (review.source === 'none' && !review.loading && review.error === null) {
    return (
      <PanelMessage icon={icon} title={t('review.noTarget')} body={t('review.noTargetBody')} />
    );
  }
  if (review.report === null) {
    if (review.missing) return <PanelMessage icon={icon} title={t('review.notFound')} />;
    if (review.error !== null) return <PanelError error={review.error} onRetry={review.refetch} />;
    if (review.loading) return <PanelLoading />;
    return (
      <div className="flex flex-col gap-3">
        <PanelMessage icon={icon} title={t('review.none')} body={t('review.noneBody')} />
        {review.runId === null ? null : (
          <div className="flex justify-center px-4 pb-4">
            <StartReview runId={review.runId} />
          </div>
        )}
      </div>
    );
  }
  return (
    <ReviewReportView report={review.report} caseId={caseId ?? null} caseTitles={caseTitles} />
  );
}
