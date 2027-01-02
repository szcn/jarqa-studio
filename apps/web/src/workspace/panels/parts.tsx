import type { DefinitionIssue } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import type { ZodType } from 'zod';
import { ApiClientError } from '../../api/client';
import { Badge, Button, EmptyState, ErrorState, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { brandCase } from '../../lib/brandCase';

/** Pieces the workspace panels share: empty, loading and error bodies, sections, issue lists. */

export function PanelMessage({
  icon,
  title,
  body,
  actions,
}: {
  icon?: ReactNode;
  title: string;
  body?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-64 items-center justify-center p-6">
      <EmptyState headingLevel={3} icon={icon} title={title} description={body} actions={actions} />
    </div>
  );
}

/**
 * A link from a panel to a definition's page in the library. A router link: the app moves
 * there without loading the page again (the open conversation and its stream are kept).
 */
export function LibraryLink({
  kind,
  id,
  children,
}: {
  kind: 'skill' | 'agent';
  id: string;
  children: ReactNode;
}) {
  const className = 'text-brand-text underline underline-offset-2';
  return kind === 'skill' ? (
    <Link to="/skills/$name" params={{ name: id }} className={className}>
      {children}
    </Link>
  ) : (
    <Link to="/agents/$agentId" params={{ agentId: id }} className={className}>
      {children}
    </Link>
  );
}

export function PanelLoading() {
  return (
    <div className="flex flex-col gap-3 p-6" role="status" aria-label={t('common.loading')}>
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-3 w-full max-w-sm" />
      <Skeleton className="h-3 w-full max-w-xs" />
    </div>
  );
}

/** What went wrong, in words: the server's own message when it sent one. */
export function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.isUnreachable) return t('drafts.errors.unreachable');
    if (error.status === 404 || error.code === 'not_found') return t('drafts.errors.notFound');
    if (error.kind === 'api' && error.message !== '') return error.message;
  }
  return t('drafts.errors.failed');
}

export function PanelError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="flex h-full min-h-64 items-center justify-center p-6">
      <ErrorState
        title={t('drafts.errors.loadTitle')}
        description={errorText(error)}
        actions={onRetry ? <Button onClick={onRetry}>{t('errors.tryAgain')}</Button> : undefined}
      />
    </div>
  );
}

export function Section({
  title,
  count,
  children,
  className,
  level = 4,
}: {
  title: string;
  count?: number;
  children: ReactNode;
  className?: string;
  /** The heading level: 4 under a panel title (h3), 3 in a panel without one (#100). */
  level?: 3 | 4;
}) {
  const Heading = `h${level}` as const;
  return (
    <section className={cx('flex min-w-0 flex-col gap-2', className)}>
      <Heading className="kicker flex items-center gap-2">
        {brandCase(title)}
        {count === undefined ? null : <span className="font-mono text-fg-muted">{count}</span>}
      </Heading>
      {children}
    </section>
  );
}

/** A plain bulleted list of short texts; nothing when the list is empty. */
export function TextList({ items, label }: { items: readonly string[]; label?: string }) {
  if (items.length === 0) return null;
  return (
    <ul aria-label={label} className="flex list-disc flex-col gap-1 pl-5 text-sm text-fg-body">
      {items.map((item, index) => (
        <li key={`${index}:${item}`} className="break-words">
          {item}
        </li>
      ))}
    </ul>
  );
}

export function Muted({ children }: { children: ReactNode }) {
  return <p className="text-sm text-fg-muted">{children}</p>;
}

export function issueCounts(issues: readonly DefinitionIssue[]) {
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  return { errors, warnings: issues.length - errors };
}

/** Validation issues as the server reported them: severity, message, line, machine code. */
export function IssueList({ issues }: { issues: readonly DefinitionIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul
      aria-label={t('drafts.issues.label')}
      data-testid="draft-issues"
      className="flex flex-col rounded-sm border border-line bg-panel"
    >
      {issues.map((issue, index) => (
        <li
          key={`${index}:${issue.code}`}
          data-severity={issue.severity}
          className="flex flex-col gap-1 border-b border-line-subtle px-3 py-2 last:border-b-0"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={issue.severity === 'error' ? 'failure' : 'warning'}>
              {t(issue.severity === 'error' ? 'drafts.issues.error' : 'drafts.issues.warning')}
            </Badge>
            {issue.line === undefined ? null : (
              <span className="font-mono text-xs text-fg-muted">
                {t('drafts.issues.line', { line: issue.line })}
              </span>
            )}
            <span className="font-mono text-xs break-all text-fg-muted">{issue.code}</span>
          </div>
          <p className="text-sm break-words text-fg-body">{issue.message}</p>
        </li>
      ))}
    </ul>
  );
}

export type ParsedContent<T> = { ok: true; value: T } | { ok: false };

/** A plan or selection draft's JSON text, checked against its contract schema. */
export function parseDraftJson<T>(schema: ZodType<T>, content: string): ParsedContent<T> {
  try {
    const parsed = schema.safeParse(JSON.parse(content));
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
  } catch {
    return { ok: false };
  }
}
