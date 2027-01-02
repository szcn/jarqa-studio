import type { AgentRunStatus, AgentStatus, DefinitionIssue } from '@studio/contracts';
import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { RUN_TONE, STATUS_TONE, type WriteFailure } from './model';

const RESTORE_TRIES = 20;
const RESTORE_STEP_MS = 50;

/**
 * B71-05 (K-173): puts focus back where the user was once an inline confirmation is gone. Only
 * when focus was lost with it (it is on `body`): a flow that moved focus on purpose keeps its
 * choice. The opener is the element that had focus when the confirmation was rendered; when
 * the opener was replaced by the confirmation (it is no longer in the document) its successor
 * is found by the same `data-testid`. A trigger that is disabled while the confirmation is
 * open gets focus as soon as it is enabled again (a few short tries, then nothing).
 */
export function restoreFocus(opener: HTMLElement | null, testId: string | null): void {
  let tries = 0;
  const attempt = () => {
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected) return;
    const target =
      opener?.isConnected === true
        ? opener
        : testId !== null
          ? document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(testId)}"]`)
          : null;
    if (target !== null && !target.matches(':disabled')) {
      target.focus();
      return;
    }
    tries += 1;
    if (tries < RESTORE_TRIES) setTimeout(attempt, RESTORE_STEP_MS);
  };
  setTimeout(attempt, 0);
}

/** The element focused at the first render (before the confirmation's own DOM is committed). */
function useOpener(): { opener: HTMLElement | null; testId: string | null } {
  const [found] = useState(() => {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    const opener = active instanceof HTMLElement && active !== document.body ? active : null;
    return { opener, testId: opener?.dataset.testid ?? null };
  });
  return found;
}

/**
 * Inline, non-modal confirmation. Esc cancels; focus starts on the safe choice and, when the
 * confirmation closes (cancel, Esc or confirm), goes back to the trigger (`restoreFocus`).
 */
export function InlineConfirm({
  title,
  body,
  confirmLabel,
  danger,
  busy,
  onConfirm,
  onCancel,
  testId,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm(): void;
  onCancel(): void;
  testId: string;
}) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { opener, testId: openerTestId } = useOpener();
  useEffect(() => {
    cancelRef.current?.focus();
    return () => restoreFocus(opener, openerTestId);
  }, [opener, openerTestId]);
  return (
    <div
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      data-testid={testId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCancel();
        }
      }}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-sm border border-line bg-warning-soft px-3 py-2.5"
    >
      <div className="min-w-0 flex-1 basis-64">
        {/* Not a heading: it names the alertdialog (aria-labelledby) wherever the confirmation sits,
            so it cannot break the heading order of the page around it. */}
        <p id={titleId} className="text-sm font-medium text-fg">
          {title}
        </p>
        <p id={bodyId} className="text-sm text-pretty text-fg-body">
          {body}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button ref={cancelRef} size="sm" onClick={onCancel} data-testid={`${testId}-cancel`}>
          {t('common.cancel')}
        </Button>
        <Button
          size="sm"
          variant={danger ? 'danger' : 'primary'}
          loading={busy}
          onClick={onConfirm}
          data-testid={`${testId}-accept`}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

const noticeTone = {
  info: { box: 'border-line bg-panel', icon: 'text-fg-secondary', Icon: Info },
  warning: { box: 'border-line bg-warning-soft', icon: 'text-warning', Icon: TriangleAlert },
  failure: { box: 'border-line bg-failure-soft', icon: 'text-failure', Icon: CircleAlert },
} as const;

/** A bordered message with an icon; `failure` and `warning` are announced. */
export function Notice({
  tone = 'info',
  title,
  children,
  actions,
  testId,
}: {
  tone?: keyof typeof noticeTone;
  title?: string;
  children?: ReactNode;
  actions?: ReactNode;
  testId?: string;
}) {
  const { box, icon, Icon } = noticeTone[tone];
  return (
    <div
      role={tone === 'info' ? 'note' : 'alert'}
      data-testid={testId}
      data-tone={tone}
      className={cx(
        'flex flex-wrap items-start gap-x-3 gap-y-2 rounded-sm border px-3 py-2.5',
        box,
      )}
    >
      <Icon className={cx('mt-0.5 size-4 shrink-0', icon)} aria-hidden="true" />
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1 text-sm text-pretty text-fg-body">
        {title ? <p className="font-medium text-fg">{title}</p> : null}
        {children}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** A failed write: the reason in a sentence, the server's own words underneath. */
export function FailureNotice({
  failure,
  actions,
  testId,
}: {
  failure: WriteFailure;
  actions?: ReactNode;
  testId: string;
}) {
  return (
    <div data-conflict={failure.conflict ?? undefined} data-testid={testId}>
      <Notice tone="failure" title={failure.message} actions={actions}>
        {failure.detail ? (
          <pre className="max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap text-fg-body">
            {failure.detail}
          </pre>
        ) : null}
      </Notice>
    </div>
  );
}

/** Validation issues exactly as the server reports them: severity, text, code, line. */
export function IssueList({
  issues,
  testId,
}: {
  issues: readonly DefinitionIssue[];
  testId: string;
}) {
  if (issues.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5" data-testid={testId}>
      {issues.map((issue, index) => (
        <li
          key={`${issue.code}-${index}`}
          data-severity={issue.severity}
          className="flex items-start gap-2 text-sm text-fg-body"
        >
          {issue.severity === 'error' ? (
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-failure" aria-hidden="true" />
          ) : (
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 text-pretty">
            <span className="font-medium text-fg">
              {t(issue.severity === 'error' ? 'agents.issues.error' : 'agents.issues.warning')}
              {': '}
            </span>
            {issue.message}{' '}
            <span className="font-mono text-xs break-all text-fg-muted">
              {issue.code}
              {issue.line === undefined
                ? ''
                : ` · ${t('agents.issues.line', { line: issue.line })}`}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function AgentStatusLabel({ status }: { status: AgentStatus }) {
  return (
    <StatusIndicator
      tone={STATUS_TONE[status]}
      label={t(`agents.status.${status}`)}
      data-testid="agent-status"
      data-status={status}
    />
  );
}

export function RunStatusLabel({ status }: { status: AgentRunStatus }) {
  return (
    <StatusIndicator
      tone={RUN_TONE[status]}
      pulse={status === 'running'}
      label={t(`agents.run.status.${status}`)}
      data-testid="run-status"
      data-status={status}
    />
  );
}

/**
 * A titled group inside a tab. The page is as wide as the window (K-467): from the container
 * width of 64rem the title and its description stand in a column of their own beside the
 * content, so a form keeps a reading width without leaving the rest of the page empty. The
 * content column takes up to the page's reading width first and the title column what is left,
 * so every section's content starts on the same line. Below 64rem the title is above the
 * content. A section that follows another is set off by a hairline.
 */
export function Section({
  title,
  description,
  measure = 'fields',
  children,
}: {
  title: string;
  description?: string;
  /**
   * How far the content runs.
   * - `fields` (default): short inputs. A one-line value is hard to read in a long box, so
   *   they stop at the width of a line of text.
   * - `column`: a list, or a long monospaced editor: the whole content column.
   * - `page`: a table of long lines (a diff): under the title, page-wide.
   */
  measure?: 'fields' | 'column' | 'page';
  children: ReactNode;
}) {
  return (
    <section
      className={cx(
        'grid grid-cols-1 gap-x-8 gap-y-3 border-t border-line-subtle pt-6 first:border-t-0 first:pt-0',
        measure !== 'page' && '@5xl:grid-cols-[minmax(15rem,1fr)_minmax(0,var(--layout-page-w))]',
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        {description ? (
          <p className="max-w-[80ch] text-sm text-pretty text-fg-secondary">{description}</p>
        ) : null}
      </div>
      <div
        className={cx(
          'flex min-w-0 flex-col gap-3',
          measure === 'fields' && 'max-w-(--layout-content-w)',
        )}
      >
        {children}
      </div>
    </section>
  );
}
