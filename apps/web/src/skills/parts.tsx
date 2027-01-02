import type { DefinitionIssue } from '@studio/contracts';
import { CircleAlert, TriangleAlert } from 'lucide-react';
import { lazy, Suspense, type ReactNode } from 'react';
import { t, type MessageKey } from '../i18n';
import { cx } from '../lib/cx';
import { brandCase } from '../lib/brandCase';

// The Markdown renderer is its own chunk (shared with the chat); until it loads the source
// text is shown as written.
const Markdown = lazy(() =>
  import('../chat/Markdown').then((module) => ({ default: module.Markdown })),
);

/** A section body rendered as Markdown. The text is untrusted; the renderer keeps it inert. */
export function SectionMarkdown({ text }: { text: string }) {
  return (
    <Suspense fallback={<p className="text-sm whitespace-pre-wrap text-fg-body">{text}</p>}>
      <Markdown text={text} className="text-sm" />
    </Suspense>
  );
}

/** The kind is named next to a heading only when the heading does not already say it. */
export const sameLabel = (a: string, b: string) =>
  a.trim().toLocaleLowerCase('tr-TR') === b.toLocaleLowerCase('tr-TR');

/**
 * A titled block inside a workspace view. On the page a block can be as wide as the window
 * (K-467), so the sentence under its title stops at a reading measure; lists and tables in it
 * use the whole card.
 */
export function ViewBlock({
  title,
  kicker,
  description,
  actions,
  children,
  testId,
}: {
  title: string;
  kicker?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <section className="min-w-0 rounded-md border border-line bg-panel" data-testid={testId}>
      <header className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle px-4 py-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          {/* B71-10: the first level under the page's h1 (the skill's name). */}
          <h2 className="text-sm font-semibold break-words text-fg">{title}</h2>
          {kicker ? <span className="kicker">{brandCase(kicker)}</span> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </header>
      <div className="flex flex-col gap-3 p-4">
        {description ? (
          <p className="max-w-[80ch] text-sm text-pretty text-fg-secondary">{description}</p>
        ) : null}
        {children}
      </div>
    </section>
  );
}

/**
 * The short Turkish name of a validation code (`line.too_long` → `skills.issueCode.line_too_long`).
 * A code this build has no name for (a newer server) gets the general fallback label; the
 * server's own message and the code are always shown next to it.
 */
export function issueLabel(code: string): string {
  const key = `skills.issueCode.${code.replace(/[.-]/g, '_')}`;
  const text = t(key as MessageKey);
  return text === key ? t('skills.issues.unknownCode') : text;
}

/** Validation findings of the file, errors first. Severity is an icon and a word, not colour. */
export function IssueList({ issues }: { issues: readonly DefinitionIssue[] }) {
  if (issues.length === 0) return null;
  const sorted = [...issues].sort(
    (a, b) => Number(a.severity === 'warning') - Number(b.severity === 'warning'),
  );
  return (
    <ul
      className="flex flex-col gap-1.5"
      aria-label={t('skills.issues.listLabel')}
      data-testid="skill-issues"
    >
      {sorted.map((issue, index) => {
        const error = issue.severity === 'error';
        const Icon = error ? CircleAlert : TriangleAlert;
        return (
          <li
            key={index}
            data-severity={issue.severity}
            className={cx(
              'flex items-start gap-2 rounded-sm border border-line px-2.5 py-1.5 text-sm',
              error ? 'bg-failure-soft' : 'bg-warning-soft',
            )}
          >
            <Icon
              aria-hidden="true"
              className={cx('mt-0.5 size-3.5 shrink-0', error ? 'text-failure' : 'text-warning')}
            />
            <div className="min-w-0 flex-1">
              <span className="font-medium text-fg">
                {error ? t('skills.issues.error') : t('skills.issues.warning')}
                {' · '}
                <span data-testid="issue-label">{issueLabel(issue.code)}</span>
              </span>
              <span aria-hidden="true">{': '}</span>
              <span className="break-words text-fg-body">{issue.message}</span>{' '}
              <span className="font-mono text-xs text-fg-muted">
                {issue.code}
                {issue.line === undefined ? '' : ` · ${t('skills.issues.line', { n: issue.line })}`}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** Read-only values as small chips; machine identifiers stay in machine type. */
export function ValueChips({ values, mono }: { values: readonly string[]; mono?: boolean }) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {values.map((value) => (
        <li
          key={value}
          className={cx(
            'rounded-xs border border-line bg-canvas px-1.5 py-0.5 text-xs text-fg-body',
            mono && 'font-mono',
          )}
        >
          {value}
        </li>
      ))}
    </ul>
  );
}

/**
 * A set chosen from known options: each option is a toggle button (`aria-pressed`). Values the
 * file has but the option list does not know are kept and shown, so toggling never drops them.
 */
export function ToggleChips({
  label,
  options,
  selected,
  onChange,
  disabled,
  testId,
}: {
  label: string;
  options: readonly string[];
  selected: readonly string[];
  onChange(next: string[]): void;
  disabled?: boolean;
  testId?: string;
}) {
  const all = [...options, ...selected.filter((value) => !options.includes(value))];
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5" data-testid={testId}>
      {all.map((value) => {
        const on = selected.includes(value);
        return (
          <button
            key={value}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            onClick={() =>
              onChange(on ? selected.filter((item) => item !== value) : [...selected, value])
            }
            className={cx(
              'inline-flex min-h-6 items-center rounded-xs border px-1.5 py-0.5 font-mono text-xs transition-colors motion-fast',
              'disabled:cursor-not-allowed disabled:text-fg-muted',
              on
                ? 'border-line-strong bg-raised text-fg'
                : 'border-line bg-canvas text-fg-secondary hover:bg-hover hover:text-fg',
            )}
          >
            <span aria-hidden="true" className="mr-1 w-2 text-center">
              {on ? '✓' : '+'}
            </span>
            {value}
          </button>
        );
      })}
    </div>
  );
}
