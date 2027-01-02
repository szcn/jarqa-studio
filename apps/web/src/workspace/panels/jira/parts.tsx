import type { ReactNode } from 'react';
import { ApiClientError } from '../../../api/client';
import { describeJiraFailure } from '../../../api/jira';
import { Button } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { JiraText as PlainJiraText } from '../../../jira/JiraText';
import { formatDateTime } from '../../../lib/format';
import { JIRA_ERROR_TEXT, jiraDate } from './model';
import { brandCase } from '../../../lib/brandCase';

/*
 * Jira text is untrusted DATA. Every piece of it the panel shows sits inside `JiraFrame`, which
 * says where the text came from, and is drawn as a plain text node by the one shared helper
 * (`jira/JiraText`): no Markdown, no HTML, no links.
 * Nothing from Jira is ever used as markup, as an address the panel follows, or as a label of
 * the panel's own controls.
 */

/** The marked border around text that came from Jira. */
export function JiraFrame({
  children,
  label,
  className,
}: {
  children: ReactNode;
  /** What the framed text is (description, comment…), in the panel's own words. */
  label?: string;
  className?: string;
}) {
  return (
    <div
      data-testid="jira-content"
      data-trust="untrusted"
      className={cx(
        'flex min-w-0 flex-col gap-1.5 rounded-sm border border-dashed border-line-strong bg-sunken px-3 py-2',
        className,
      )}
    >
      <p className="kicker text-fg-muted">
        {brandCase(t('jira.panel.frame.label'))}
        {label === undefined ? null : ` · ${label}`}
      </p>
      {children}
    </div>
  );
}

/** A short Jira value (summary, criterion, status) as a plain text node; line breaks kept. */
export function JiraPlain({ text, className }: { text: string; className?: string }) {
  return <PlainJiraText as="span" text={text} className={cx('text-fg-body', className)} />;
}

/**
 * A long Jira text (description, comment). The server already turned ADF and wiki markup into
 * plain text; it is shown as that text (line breaks kept), never laid out as Markdown.
 */
export function JiraText({ text, label }: { text: string; label?: string }) {
  return (
    <JiraFrame label={label}>
      {text.trim() === '' ? (
        <p className="text-sm text-fg-muted">{t('jira.panel.frame.empty')}</p>
      ) : (
        <PlainJiraText text={text} className="text-sm text-fg-body" />
      )}
    </JiraFrame>
  );
}

/** A date from Jira: formatted when it is one, "unreadable" (never the raw value) when not. */
export function JiraDate({ value }: { value: string | null | undefined }) {
  if (value === null || value === undefined || value.trim() === '') {
    return <span className="text-fg-muted">{t('jira.panel.date.none')}</span>;
  }
  const date = jiraDate(value);
  if (date === null) {
    return (
      <span className="text-fg-muted" data-testid="jira-date-invalid">
        {t('jira.panel.date.invalid')}
      </span>
    );
  }
  return <time dateTime={date.toISOString()}>{formatDateTime(date)}</time>;
}

/** One labelled fact of the header: the label is the panel's, the value may be Jira's. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="kicker text-fg-muted">{brandCase(label)}</dt>
      <dd className="min-w-0 text-sm break-words text-fg-body">{children}</dd>
    </div>
  );
}

/** What a failed Jira request means, in one honest sentence, with the server's own reason. */
export function failureText(error: unknown): { title: string; detail: string | null } {
  const failure = describeJiraFailure(error);
  if (failure.code !== null) {
    const title =
      failure.code === 'jira_rate_limited' && failure.retryAfterSec !== null
        ? t('jira.panel.errors.rateLimitedAfter', { seconds: failure.retryAfterSec })
        : t(JIRA_ERROR_TEXT[failure.code]);
    return { title, detail: failure.message === '' ? null : failure.message };
  }
  if (error instanceof ApiClientError && error.isUnreachable)
    return { title: t('jira.panel.errors.unreachable'), detail: null };
  if (error instanceof ApiClientError && error.status === 404)
    return { title: t('jira.panel.errors.notFound'), detail: null };
  return {
    title: t('jira.panel.errors.failed'),
    detail: error instanceof ApiClientError && error.kind === 'api' ? error.message : null,
  };
}

/** A failure inside the panel: what happened, the machine code, and a way to try again. */
export function FailureNote({
  error,
  onRetry,
  testId = 'jira-failure',
}: {
  error: unknown;
  onRetry?: () => void;
  testId?: string;
}) {
  const failure = describeJiraFailure(error);
  const text = failureText(error);
  return (
    <div
      role="alert"
      data-testid={testId}
      data-code={failure.code ?? ''}
      className="flex min-w-0 flex-col gap-1.5 rounded-sm border border-failure bg-failure-soft px-3 py-2"
    >
      <p className="text-sm font-medium text-fg">{text.title}</p>
      {text.detail === null || text.detail === text.title ? null : (
        <p className="text-sm break-words text-fg-body">{text.detail}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {failure.code === null ? null : (
          <span className="font-mono text-xs text-fg-muted">{failure.code}</span>
        )}
        {failure.reason === null ? null : (
          <span className="font-mono text-xs text-fg-muted">
            {t('jira.panel.errors.reason', { reason: failure.reason })}
          </span>
        )}
        {onRetry === undefined ? null : (
          <Button size="sm" onClick={onRetry}>
            {t('errors.tryAgain')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** A quiet notice strip (what changed, what is not known); the tone is named in words too. */
export function Notice({
  tone,
  children,
  testId,
  actions,
}: {
  tone: 'warning' | 'info';
  children: ReactNode;
  testId?: string;
  actions?: ReactNode;
}) {
  return (
    <div
      role="status"
      data-testid={testId}
      className={cx(
        'flex min-w-0 flex-col gap-2 rounded-sm border px-3 py-2 text-sm text-fg-body',
        tone === 'warning' ? 'border-warning bg-warning-soft' : 'border-line bg-panel',
      )}
    >
      <div className="min-w-0 break-words">{children}</div>
      {actions === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      )}
    </div>
  );
}
