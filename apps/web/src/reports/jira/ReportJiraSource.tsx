import type { JiraRunLink } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Notice } from '../../agents/parts';
import { describeJiraFailure, jiraApi, type JiraFailure } from '../../api/jira';
import { jiraKeys, useRunJiraLink } from '../../api/jiraQueries';
import { queryClient } from '../../api/queries';
import { readFailureText } from '../../api/readFailure';
import { Badge, Button, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { Fact, reportLink } from '../parts';
import { JiraText as PlainJiraText } from '../../jira/JiraText';
import { diffSummary, jiraInstant, recheckState, safeHttpUrl } from './model';

/** Text that came from Jira: framed and labelled as such, plain text, never rendered. */
export function JiraText({ children, testId }: { children: string; testId?: string }) {
  // The words themselves go through the one shared helper: plain text, no links.
  return (
    <span className="flex min-w-0 flex-col gap-0.5 border-l-2 border-line pl-2.5">
      <span className="text-xs text-fg-muted">{t('jira.report.fromJira')}</span>
      <PlainJiraText as="span" text={children} className="text-fg-body" testId={testId} />
    </span>
  );
}

function Recheck({ runId, link }: { runId: string; link: JiraRunLink }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<JiraFailure | null>(null);
  const state = recheckState(link);
  const summary = link.diff === null ? null : diffSummary(link.diff);

  async function recheck() {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await jiraApi.runs.recheck(runId);
    } catch (error) {
      setFailure(describeJiraFailure(error));
    } finally {
      // The answer is read from the run's link, where the server keeps `latest` + `diff`.
      await queryClient.invalidateQueries({ queryKey: jiraKeys.run(runId) });
      setBusy(false);
    }
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      data-testid="report-jira-recheck"
      data-state={state}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          size="sm"
          loading={busy}
          onClick={() => void recheck()}
          data-testid="report-jira-recheck-button"
        >
          {t('jira.report.recheck.action')}
        </Button>
        <span className="text-xs text-pretty text-fg-muted">{t('jira.report.recheck.note')}</span>
      </div>
      {failure !== null ? (
        <Notice
          tone="warning"
          title={t('jira.report.recheck.failed')}
          testId="report-jira-recheck-failed"
        >
          <p className="break-words">{failure.message}</p>
          {failure.code !== null ? (
            <p className="font-mono text-xs text-fg-secondary">{failure.code}</p>
          ) : null}
          {failure.retryAfterSec !== null ? (
            <p>{t('jira.report.recheck.retryAfter', { seconds: failure.retryAfterSec })}</p>
          ) : null}
        </Notice>
      ) : null}
      {link.latest === null ? (
        <p className="text-xs text-fg-muted" data-testid="report-jira-latest-none">
          {t('jira.report.recheck.never')}
        </p>
      ) : (
        <div className="flex min-w-0 flex-col gap-1 text-sm" data-testid="report-jira-latest">
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Badge tone={state === 'changed' ? 'warning' : 'neutral'}>
              {t(`jira.report.recheck.state.${state}`)}
            </Badge>
            <span className="text-xs text-fg-secondary">
              {t('jira.report.recheck.latestAt', { at: formatDateTime(link.latest.readAt) })}
            </span>
          </p>
          {state === 'changed' && summary !== null ? (
            <div
              className="flex min-w-0 flex-col gap-0.5 text-xs text-fg-body"
              data-testid="report-jira-diff"
            >
              {summary.fields.length > 0 ? (
                <p>
                  {t('jira.report.recheck.fields')}:{' '}
                  <span className="font-mono break-all">{summary.fields.join(', ')}</span>
                </p>
              ) : null}
              <p data-added={summary.added} data-removed={summary.removed}>
                {t('jira.report.recheck.criteria', {
                  added: summary.added,
                  removed: summary.removed,
                })}
              </p>
              <p className="text-fg-muted">{t('jira.report.recheck.copyKept')}</p>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * The Jira issue a run is linked to, in the report's header: the issue key and summary, the
 * site, WHEN the copy the run used was read, and a recheck that reads the issue again without
 * touching that copy. Rendered only for a run that carries a Jira key (`report.run.jiraKey`):
 * a run without one has no Jira source and the header says nothing about Jira.
 */
export function ReportJiraSource({ runId, jiraKey }: { runId: string; jiraKey: string | null }) {
  const query = useRunJiraLink(jiraKey === null ? null : runId);
  if (jiraKey === null) return null;
  const link = query.data ?? null;
  const filterLink = (
    <Link
      to="/runs"
      search={{ jira: jiraKey } as never}
      className={`${reportLink} text-xs`}
      data-testid="report-jira-runs"
    >
      {t('jira.report.runsOfIssue')}
    </Link>
  );

  return (
    <Fact label={t('jira.report.source')} testId="report-jira" wide>
      <div className="flex min-w-0 flex-col gap-2" data-issue={jiraKey}>
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-mono text-sm font-semibold text-fg" data-testid="report-jira-key">
            {jiraKey}
          </span>
          {link?.snapshot.issue.status ? <Badge>{link.snapshot.issue.status}</Badge> : null}
          {filterLink}
        </p>
        {query.isError ? (
          <Notice
            tone="warning"
            testId="report-jira-error"
            actions={
              <Button size="sm" onClick={() => void query.refetch()}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('jira.report.loadFailed')} {readFailureText(query.error).summary}
          </Notice>
        ) : query.data === undefined ? (
          <Skeleton className="h-10 w-full" />
        ) : link === null ? (
          <p className="text-sm text-fg-muted" data-testid="report-jira-unlinked">
            {t('jira.report.linkMissing')}
          </p>
        ) : (
          <Linked runId={runId} link={link} />
        )}
      </div>
    </Fact>
  );
}

function Linked({ runId, link }: { runId: string; link: JiraRunLink }) {
  const { issue } = link.snapshot;
  const updated = jiraInstant(link.snapshot.jiraUpdated);
  const href = safeHttpUrl(issue.url);
  return (
    <>
      <JiraText testId="report-jira-summary">{issue.summary}</JiraText>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('jira.report.issueAddress')}</dt>
        <dd className="min-w-0 font-mono text-xs break-all" data-testid="report-jira-url">
          {href === null ? (
            issue.url
          ) : (
            <a href={href} target="_blank" rel="noopener noreferrer" className={reportLink}>
              {issue.url}
            </a>
          )}
        </dd>
        <dt className="text-fg-muted">{t('jira.report.readAt')}</dt>
        <dd data-testid="report-jira-read-at">
          <time dateTime={link.snapshot.readAt}>{formatDateTime(link.snapshot.readAt)}</time>
        </dd>
        <dt className="text-fg-muted">{t('jira.report.jiraUpdated')}</dt>
        <dd className="min-w-0 break-words" data-testid="report-jira-updated">
          {updated.iso === null ? updated.text : <time dateTime={updated.iso}>{updated.text}</time>}
        </dd>
        <dt className="text-fg-muted">{t('jira.report.criteria')}</dt>
        <dd data-testid="report-jira-criteria-count">
          {t('jira.report.criteriaCount', { count: link.criteria.length })}
        </dd>
      </dl>
      <p className="text-xs text-pretty text-fg-muted">
        {t('jira.report.snapshotNote')}
        {issue.redactions > 0
          ? ` ${t('jira.report.redactions', { count: issue.redactions })}`
          : null}
      </p>
      <Recheck runId={runId} link={link} />
    </>
  );
}
