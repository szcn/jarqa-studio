import type { JiraRegressionCandidate } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useConversationJira, useJiraRegressionCandidates } from '../../api/jiraQueries';
import { Badge, Button } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { VERDICT } from '../../reports/labels';
import { RerunButton } from '../../runs/rerun';
import { candidatesOfContext, orderedCandidates, REGRESSION_SHOWN } from './model';

export interface RegressionCandidatesProps {
  /** The issue whose finished runs are offered for a rerun. */
  issueKey: string;
  /** Narrows the runs to one Jira connection (the same key may exist on two sites). */
  connectionId?: string | null;
  /**
   * The conversation showing the issue. When its Jira focus is this issue, the list the
   * conversation's context already carries is used and no second request is made.
   */
  conversationId?: string | null;
  /**
   * `false` where the list sits under no heading of its own level (the chat card): the title is
   * then a plain line, so the page's heading outline skips no level. Default: an `h4`, as a
   * section of the Jira panel.
   */
  heading?: boolean;
}

function Candidate({ candidate }: { candidate: JiraRegressionCandidate }) {
  const verdict = VERDICT[candidate.verdict];
  return (
    <li
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-line-subtle py-1.5 first:border-t-0"
      data-testid="regression-candidate"
      data-run-id={candidate.runId}
      data-relation={candidate.relation}
      data-verdict={candidate.verdict}
    >
      <Badge tone={verdict.tone}>{t(verdict.labelKey)}</Badge>
      <span className="font-mono text-xs text-fg">{candidate.key}</span>
      <span className="text-xs text-fg-secondary">
        {t(`jira.regression.relation.${candidate.relation}`)}
      </span>
      <span className="min-w-0 text-xs text-fg-muted">
        {t('jira.regression.finishedAt', { at: formatDateTime(candidate.finishedAt) })}
      </span>
      <span className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
        <Link
          to="/runs/$runId/report"
          params={{ runId: candidate.runId }}
          className="rounded-xs text-xs text-brand-text underline underline-offset-2"
          aria-label={t('jira.regression.openReportOf', {
            key: candidate.key,
            id: candidate.runId,
          })}
          data-testid="regression-report-link"
        >
          {t('jira.regression.openReport')}
        </Link>
        <RerunButton
          runId={candidate.runId}
          from="report"
          label={t('jira.regression.rerun')}
          ariaLabel={t('jira.regression.rerunOf', { key: candidate.key, id: candidate.runId })}
        />
      </span>
    </li>
  );
}

/**
 * Regression candidates of a Jira issue: the finished runs linked to the issue or to an issue
 * it links to, each with its FAZ 6 verdict, its report and the FAZ 6 rerun dialog. Opening the
 * dialog starts nothing; the dialog itself asks before a run is opened. The rows are Studio's
 * own records (run ids, validated keys, verdicts): no Jira text is shown here.
 */
export function RegressionCandidates({
  issueKey,
  connectionId = null,
  conversationId = null,
  heading = true,
}: RegressionCandidatesProps) {
  const Title = heading ? 'h4' : 'p';
  const [all, setAll] = useState(false);
  const context = useConversationJira(conversationId);
  const fromContext = candidatesOfContext(context.data, issueKey, connectionId);
  // The context is asked first; the issue's own route only when it does not cover this issue.
  const waitingForContext = conversationId !== null && context.isPending && !context.isError;
  const direct = useJiraRegressionCandidates(
    issueKey,
    connectionId,
    fromContext === null && !waitingForContext,
  );
  const items = fromContext ?? direct.data?.items;
  const failed = items === undefined && direct.isError;
  const ordered = items === undefined ? [] : orderedCandidates(items);
  const shown = all ? ordered : ordered.slice(0, REGRESSION_SHOWN);

  return (
    // A group, not a landmark: the card and the panel can both show it on one page.
    <div
      role="group"
      className="flex min-w-0 flex-col gap-1.5"
      aria-label={t('jira.regression.title')}
      data-testid="regression-candidates"
      data-issue={issueKey}
      data-source={fromContext !== null ? 'conversation' : 'issue'}
      data-state={failed ? 'error' : items === undefined ? 'loading' : 'ready'}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <Title className="kicker">{t('jira.regression.title')}</Title>
        {ordered.length > 0 ? (
          <span className="text-xs text-fg-muted" data-testid="regression-count">
            {t('jira.regression.count', { count: ordered.length })}
          </span>
        ) : null}
      </div>
      {failed ? (
        <p className="text-sm text-fg-muted" role="alert" data-testid="regression-error">
          {t('jira.regression.failed')}{' '}
          <button
            type="button"
            className="rounded-xs text-brand-text underline underline-offset-2"
            onClick={() => void direct.refetch()}
            data-testid="regression-retry"
          >
            {t('common.retry')}
          </button>
        </p>
      ) : items === undefined ? (
        <p className="text-xs text-fg-muted" role="status" data-testid="regression-loading">
          {t('jira.regression.loading')}
        </p>
      ) : ordered.length === 0 ? (
        <p className="text-xs text-pretty text-fg-muted" data-testid="regression-empty">
          {t('jira.regression.empty')}
        </p>
      ) : (
        <>
          <p className="text-xs text-pretty text-fg-muted">{t('jira.regression.note')}</p>
          <ul className="flex min-w-0 flex-col">
            {shown.map((candidate) => (
              <Candidate key={candidate.runId} candidate={candidate} />
            ))}
          </ul>
          {ordered.length > REGRESSION_SHOWN ? (
            <div>
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={all}
                onClick={() => setAll((value) => !value)}
                data-testid="regression-toggle"
              >
                {all
                  ? t('jira.regression.showLess')
                  : t('jira.regression.showAll', { count: ordered.length })}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
