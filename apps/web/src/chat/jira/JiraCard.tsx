import type { JiraIssueRead } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Crosshair, PanelRightOpen, RotateCcw, ShieldAlert, Ticket, X } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { ApiClientError } from '../../api/client';
import { jiraApi } from '../../api/jira';
import {
  jiraKeys,
  useConversationJira,
  useJiraConnections,
  useJiraRead,
} from '../../api/jiraQueries';
import { queryClient } from '../../api/queries';
import { RegressionCandidates } from '../../defects/regression';
import { Button, IconButton, Skeleton, Spinner } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { JiraText } from '../../jira/JiraText';
import { formatDateTime } from '../../lib/format';
import { RiskLevel } from '../../workspace/panels/jira/analysis';
import { analysisFor, contextFor, descriptionText } from '../../workspace/panels/jira/model';
import { partCardClass } from '../parts/DraftRefPart';
import { jiraFailureView } from './failure';
import { JiraDerivedCriteria } from './JiraDerivedCriteria';
import { JiraRuleQuestions } from './JiraQuestions';
import { openJiraPanel } from './panel';
import { claimJiraFocus, useJiraChat, type JiraAttempt, type JiraFocusNotice } from './store';
import { useCountdown } from './useCountdown';
import { brandCase } from '../../lib/brandCase';

// The same renderer as the replies: raw HTML stays text, only http(s) links survive.

/** The card of a read the user just asked for takes the focus (`claimJiraFocus`). */
function useClaimFocus(
  card: RefObject<HTMLElement | null>,
  attemptId: string | null,
  final: boolean,
): void {
  useEffect(() => {
    if (attemptId !== null && claimJiraFocus(attemptId, final)) card.current?.focus();
  }, [card, attemptId, final]);
}

/**
 * Text that came from Jira, always inside this frame and under this label. It is data somebody
 * wrote into an issue: it may look like an instruction ("ignore the rules", "approve this"), and
 * the frame is what tells the reader that neither Studio nor the agent takes it as one.
 */
function FromJira({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <figure
      data-testid={testId ?? 'jira-untrusted'}
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-dashed border-line-strong bg-sunken px-3 py-2"
    >
      <figcaption className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-fg-muted">
        <span className="kicker">{brandCase(t('jira.chat.card.untrusted'))}</span>
        <span>{t('jira.chat.card.untrustedHint')}</span>
      </figcaption>
      {children}
    </figure>
  );
}

function ReadBody({
  read,
  focus,
  at,
}: {
  read: JiraIssueRead;
  focus: boolean;
  at: number | undefined;
}) {
  const [limit, setLimit] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState(false);
  const [cleared, setCleared] = useState(false);
  const clearedNote = useRef<HTMLParagraphElement>(null);
  const { issue } = read;
  const description = descriptionText(issue);
  // The connection's own setting; nothing is said while it is not known.
  const connections = useJiraConnections();
  const localOnly =
    connections.data?.items.find((item) => item.id === read.connectionId)?.contentPolicy ===
    'local_only';
  // Scope and risk exist only for the conversation's focus read; other cards ask for nothing.
  const context = useConversationJira(focus ? read.conversationId : null);
  const analysis = analysisFor(contextFor(context.data, read), read);

  async function clearFocus() {
    if (read.conversationId === null || clearing) return;
    setClearing(true);
    setClearError(false);
    try {
      await jiraApi.conversation.clearFocus(read.conversationId);
      // The card stays, to say what happened, also when only the focus had put it on screen.
      useJiraChat.getState().keepRead(at === undefined ? read : { ...read, at });
      setCleared(true);
      await queryClient.invalidateQueries({ queryKey: jiraKeys.conversation(read.conversationId) });
    } catch {
      setClearError(true);
    } finally {
      setClearing(false);
    }
  }

  // The control that was pressed is gone: the focus goes to what it did, not to nowhere.
  useEffect(() => {
    if (!cleared) return;
    const active = document.activeElement;
    if (active === null || active === document.body) clearedNote.current?.focus();
  }, [cleared]);

  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <Ticket className="size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 basis-40 flex-col">
          <span className="text-xs font-medium text-fg-secondary">{t('jira.chat.card.title')}</span>
          <span className="font-mono font-medium text-fg" data-testid="jira-card-key">
            {read.issueKey}
          </span>
        </div>
        <Button
          size="sm"
          className="shrink-0 pointer-coarse:h-10"
          icon={<PanelRightOpen className="size-3.5" aria-hidden="true" />}
          onClick={() => setLimit(openJiraPanel(read) === null)}
          aria-label={t('jira.chat.card.openPanelNamed', { key: read.issueKey })}
          data-testid="jira-card-open"
        >
          {t('jira.chat.card.openPanel')}
        </Button>
      </div>

      <FromJira>
        <p className="font-medium break-words text-fg" data-testid="jira-card-summary">
          {issue.summary === '' ? t('jira.chat.card.noSummary') : issue.summary}
        </p>
        <dl className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-fg-secondary">
          <div className="flex min-w-0 gap-1.5">
            <dt className="text-fg-muted">{t('jira.chat.card.status')}</dt>
            <dd className="min-w-0 break-words text-fg-body" data-testid="jira-card-status">
              {issue.status ?? t('jira.chat.card.noStatus')}
            </dd>
          </div>
          {issue.issueType ? (
            <div className="flex min-w-0 gap-1.5">
              <dt className="text-fg-muted">{t('jira.chat.card.type')}</dt>
              <dd className="min-w-0 break-words text-fg-body">{issue.issueType}</dd>
            </div>
          ) : null}
          {issue.project === null ? null : (
            <div className="flex min-w-0 gap-1.5">
              <dt className="text-fg-muted">{t('jira.chat.card.project')}</dt>
              <dd className="min-w-0 break-words text-fg-body" data-testid="jira-card-project">
                {issue.project.name}
              </dd>
            </div>
          )}
          {issue.resolution === null ? null : (
            <div className="flex min-w-0 gap-1.5">
              <dt className="text-fg-muted">{t('jira.chat.card.resolution')}</dt>
              <dd className="min-w-0 break-words text-fg-body" data-testid="jira-card-resolution">
                {issue.resolution.name}
              </dd>
            </div>
          )}
          {issue.parent === null ? null : (
            <div className="flex min-w-0 gap-1.5">
              <dt className="text-fg-muted">
                {t(issue.parent.isEpic ? 'jira.chat.card.epic' : 'jira.chat.card.parent')}
              </dt>
              <dd className="min-w-0 break-words text-fg-body" data-testid="jira-card-parent">
                <span className="font-mono">{issue.parent.key}</span>
                {issue.parent.summary ? <> {issue.parent.summary}</> : null}
              </dd>
            </div>
          )}
        </dl>
        {description === '' ? null : (
          <details className="group/desc min-w-0" data-testid="jira-card-description">
            <summary className="cursor-pointer py-1 text-xs text-fg-secondary hover:text-fg">
              {t('jira.chat.card.description')}
            </summary>
            <div className="mt-1.5 min-w-0 border-l-2 border-line pl-3 text-sm">
              {/* Jira's text is plain text: no Markdown, no links (`jira/JiraText`). */}
              <JiraText text={description} className="text-fg-body" />
            </div>
          </details>
        )}
        {issue.customFields.length === 0 ? null : (
          <details className="min-w-0" data-testid="jira-card-custom-fields">
            <summary className="cursor-pointer py-1 text-xs text-fg-secondary hover:text-fg">
              {t('jira.chat.card.customFields', { count: issue.customFields.length })}
            </summary>
            <dl className="mt-1.5 flex min-w-0 flex-col gap-1.5 border-l-2 border-line pl-3 text-sm">
              {issue.customFields.map((field) => (
                <div key={field.id} className="flex min-w-0 flex-col">
                  <dt className="text-xs break-words text-fg-muted">{field.name}</dt>
                  <dd className="min-w-0">
                    <JiraText text={field.text} className="text-fg-body" />
                  </dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </FromJira>

      <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-muted">
        <span data-testid="jira-card-read-at">
          {t('jira.chat.card.readAt', { time: formatDateTime(read.readAt) })}
        </span>
        <span>
          {read.criteria.length === 0
            ? t('jira.chat.card.noCriteria')
            : t('jira.chat.card.criteria', { count: read.criteria.length })}
        </span>
        {read.questions.length > 0 ? (
          <span>{t('jira.chat.card.questions', { count: read.questions.length })}</span>
        ) : null}
        {read.changedSincePrevious ? (
          <span className="text-warning">{t('jira.chat.card.changed')}</span>
        ) : null}
        {issue.redactions > 0 ? (
          <span data-testid="jira-card-redactions">
            {t('jira.chat.card.redactions', { count: issue.redactions })}
          </span>
        ) : null}
        {issue.truncated ? <span>{t('jira.chat.card.truncated')}</span> : null}
      </p>

      {analysis.state !== 'ready' ? null : (
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-secondary"
          data-testid="jira-card-analysis"
        >
          <span className="text-fg-muted">{t('jira.chat.card.risk')}</span>
          <RiskLevel risk={analysis.analysis.risk} />
          <span data-testid="jira-card-scope">
            {t('jira.chat.card.scope', {
              inScope: analysis.analysis.scope.inScope.length,
              outOfScope: analysis.analysis.scope.outOfScope.length,
            })}
          </span>
        </div>
      )}
      {/* Only the issue the conversation is on offers its earlier runs; older cards ask nothing. */}
      {focus && !cleared ? (
        <RegressionCandidates
          issueKey={read.issueKey}
          connectionId={read.connectionId}
          conversationId={read.conversationId}
          heading={false}
        />
      ) : null}
      {/* K-428: what the agent derived; #192: the rule's open questions are answered here too. */}
      {focus && !cleared && read.conversationId !== null ? (
        <>
          <JiraDerivedCriteria conversationId={read.conversationId} />
          <JiraRuleQuestions conversationId={read.conversationId} />
        </>
      ) : null}
      {localOnly ? (
        <p className="text-xs text-fg-secondary" role="note" data-testid="jira-card-local-only">
          {t('jira.contentPolicy.localOnlyNote')}
        </p>
      ) : null}

      {cleared ? (
        <p
          ref={clearedNote}
          tabIndex={-1}
          role="status"
          className="border-t border-line-subtle pt-2 text-xs text-fg-secondary"
          data-testid="jira-focus-cleared"
        >
          {t('jira.chat.focus.cleared', { key: read.issueKey })}
        </p>
      ) : focus ? (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line-subtle pt-2 text-xs text-fg-secondary"
          data-testid="jira-focus"
          data-key={read.issueKey}
        >
          <Crosshair className="size-3.5 shrink-0 text-running" aria-hidden="true" />
          <span className="min-w-0 flex-1 basis-48">
            {t('jira.chat.focus.current', { key: read.issueKey })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0 pointer-coarse:h-10"
            loading={clearing}
            onClick={() => void clearFocus()}
            data-testid="jira-focus-clear"
          >
            {t('jira.chat.focus.clear')}
          </Button>
          {clearError ? (
            <span className="basis-full text-failure" role="alert">
              {t('jira.chat.focus.clearFailed')}
            </span>
          ) : null}
        </div>
      ) : null}
      {limit ? (
        <p className="text-xs text-warning" role="alert">
          {t('chat.parts.panelLimit')}
        </p>
      ) : null}
    </>
  );
}

/**
 * A read of the conversation: the issue's title, state and when it was read, from the server.
 * `attemptId`: the user's own read from the composer that made it; `at`: where it stands in the
 * conversation (kept when the focus is removed, so the card does not move).
 */
export function JiraReadCard({
  readId,
  focus,
  attemptId = null,
  at,
}: {
  readId: string;
  focus: boolean;
  attemptId?: string | null;
  at?: number;
}) {
  const { data: read, isError, error, refetch, isFetching } = useJiraRead(readId);
  const gone = error instanceof ApiClientError && error.status === 404;
  const card = useRef<HTMLElement>(null);
  useClaimFocus(card, attemptId, true);
  return (
    <section
      ref={card}
      tabIndex={-1}
      className={partCardClass}
      aria-label={
        read ? t('jira.chat.card.label', { key: read.issueKey }) : t('jira.chat.card.title')
      }
      data-testid="jira-card"
      data-read-id={readId}
      data-key={read?.issueKey}
      data-focus={focus ? 'true' : 'false'}
    >
      {read ? (
        <ReadBody read={read} focus={focus} at={at} />
      ) : isError ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <p
            className="min-w-0 flex-1 basis-48 text-xs text-fg-secondary"
            role="status"
            data-testid="jira-card-error"
          >
            {t(gone ? 'jira.chat.card.missing' : 'jira.chat.card.loadError')}
          </p>
          {/* #154: a read that could not be shown is asked for again; a deleted one is not. */}
          {gone ? null : (
            <Button
              size="sm"
              className="shrink-0 pointer-coarse:h-10"
              icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
              loading={isFetching}
              onClick={() => void refetch()}
              data-testid="jira-card-retry"
            >
              {t('common.retry')}
            </Button>
          )}
        </div>
      ) : (
        <span role="status" aria-label={t('common.loading')} className="flex flex-col gap-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-3 w-3/5" />
        </span>
      )}
    </section>
  );
}

/** A read the user asked for that has no result (yet): in flight, cancelled, or failed and why. */
export function JiraAttemptCard({ attempt }: { attempt: JiraAttempt }) {
  const { retry, cancel, dismiss } = useJiraChat.getState();
  const view = attempt.failure ? jiraFailureView(attempt.failure) : null;
  const retryAfterSec = attempt.failure?.retryAfterSec ?? null;
  const waitUntil =
    retryAfterSec !== null && attempt.failedAt !== null
      ? attempt.failedAt + retryAfterSec * 1000
      : null;
  const wait = useCountdown(attempt.status === 'failed' ? waitUntil : null);
  const card = useRef<HTMLElement>(null);
  useClaimFocus(card, attempt.id, attempt.status !== 'reading');

  return (
    <section
      ref={card}
      tabIndex={-1}
      className={cx(
        partCardClass,
        view?.tone === 'failure' && 'border-line bg-failure-soft',
        view?.tone === 'warning' && 'border-line bg-warning-soft',
      )}
      aria-label={t('jira.chat.card.label', { key: attempt.issueKey })}
      data-testid="jira-attempt"
      data-key={attempt.issueKey}
      data-status={attempt.status}
      data-kind={view?.kind}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        {attempt.status === 'reading' ? (
          <Spinner className="size-4 shrink-0" />
        ) : view ? (
          <ShieldAlert
            className={cx(
              'size-4 shrink-0',
              view.tone === 'failure' ? 'text-failure' : 'text-warning',
            )}
            aria-hidden="true"
          />
        ) : (
          <Ticket className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
        )}
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
          {attempt.status === 'reading' ? (
            <span role="status" className="text-fg-secondary">
              {t('jira.chat.card.reading', { key: attempt.issueKey })}
            </span>
          ) : attempt.status === 'cancelled' ? (
            <span role="status" className="text-fg-secondary">
              {t('jira.chat.card.cancelled', { key: attempt.issueKey })}
            </span>
          ) : view ? (
            <div role="alert" className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium text-fg" data-testid="jira-attempt-title">
                <span className="font-mono">{attempt.issueKey}</span> · {t(view.title)}
              </span>
              <span className="break-words text-fg-body" data-testid="jira-attempt-body">
                {t(view.body)}
                {view.reason ? <> {t(view.reason)}</> : null}
              </span>
              {view.code ? (
                <span className="font-mono text-xs text-fg-secondary">
                  {t('jira.chat.error.code', { code: view.code })}
                </span>
              ) : null}
              {view.kind === 'rate_limited' && waitUntil !== null ? (
                <span
                  className="text-xs text-fg-secondary"
                  data-testid="jira-attempt-wait"
                  data-seconds={wait}
                >
                  {wait > 0
                    ? t('jira.chat.error.retryIn', { seconds: wait })
                    : t('jira.chat.error.retryNow')}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <span className="flex shrink-0 items-center gap-1">
          {attempt.status === 'reading' ? (
            <Button
              size="sm"
              className="pointer-coarse:h-10"
              onClick={() => cancel(attempt.id)}
              data-testid="jira-attempt-cancel"
            >
              {t('jira.chat.card.cancel')}
            </Button>
          ) : (
            <>
              {view?.connections ? (
                <Link
                  to="/connections"
                  className="px-1 text-xs text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
                >
                  {t('common.openConnections')}
                </Link>
              ) : null}
              {attempt.status === 'cancelled' || view?.canRetry ? (
                <Button
                  size="sm"
                  className="pointer-coarse:h-10"
                  icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
                  // Jira said how long to wait; asking earlier would only be refused again.
                  disabled={wait > 0}
                  onClick={() => retry(attempt.id)}
                  data-testid="jira-attempt-retry"
                >
                  {t('common.retry')}
                </Button>
              ) : null}
              <IconButton
                size="sm"
                label={t('jira.chat.card.close')}
                className="pointer-coarse:size-10"
                onClick={() => dismiss(attempt.id)}
                data-testid="jira-attempt-dismiss"
              >
                <X aria-hidden="true" />
              </IconButton>
            </>
          )}
        </span>
      </div>
    </section>
  );
}

/** Said out loud, never silently: the issue the next runs are linked to has changed. */
export function JiraFocusChange({ notice }: { notice: JiraFocusNotice }) {
  return (
    <div
      role="status"
      data-testid="jira-focus-changed"
      data-from={notice.from}
      data-to={notice.to}
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-line bg-running-soft px-3 py-2 text-sm"
    >
      <Crosshair className="size-4 shrink-0 text-running" aria-hidden="true" />
      <span className="min-w-0 flex-1 basis-48 break-words text-fg">
        {t('jira.chat.focus.changed', { from: notice.from, to: notice.to })}
      </span>
    </div>
  );
}
