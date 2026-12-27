import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface ErrorStateProps {
  title: string;
  description?: ReactNode;
  /** Technical detail (message, request id) in machine type. */
  detail?: string;
  actions?: ReactNode;
  className?: string;
  /** Compact renders inline inside a panel; default is a centred block. */
  compact?: boolean;
}

export function ErrorState({
  title,
  description,
  detail,
  actions,
  className,
  compact,
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cx(
        'flex w-full gap-3',
        compact ? 'items-start' : 'max-w-md flex-col items-center text-center',
        className,
      )}
    >
      <div className="flex size-9 shrink-0 items-center justify-center rounded-md border border-line bg-failure-soft text-failure">
        <TriangleAlert className="size-4.5" aria-hidden="true" />
      </div>
      <div className={cx('flex min-w-0 flex-col gap-1.5', !compact && 'items-center')}>
        <h2 className="text-base font-semibold text-fg">{title}</h2>
        {description ? (
          <p className="text-sm text-pretty text-fg-secondary">{description}</p>
        ) : null}
        {detail ? (
          <pre className="mt-1 max-h-32 max-w-full overflow-auto rounded-sm border border-line bg-sunken px-2.5 py-1.5 text-left font-mono text-xs whitespace-pre-wrap text-fg-body">
            {detail}
          </pre>
        ) : null}
        {actions ? <div className="mt-2 flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
    </div>
  );
}
