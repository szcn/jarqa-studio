import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface EmptyStateProps {
  icon?: ReactNode;
  kicker?: ReactNode;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  /** Heading level for the title, to fit the surrounding outline. */
  headingLevel?: 1 | 2 | 3;
  align?: 'center' | 'start';
  className?: string;
  children?: ReactNode;
}

/** A designed "nothing here yet" state: says what will appear and why it is empty now. */
export function EmptyState({
  icon,
  kicker,
  title,
  description,
  actions,
  headingLevel = 2,
  align = 'center',
  className,
  children,
}: EmptyStateProps) {
  const Heading = `h${headingLevel}` as const;
  return (
    <div
      className={cx(
        'flex w-full max-w-md flex-col gap-3',
        align === 'center' ? 'items-center text-center' : 'items-start text-left',
        className,
      )}
    >
      {icon ? (
        <div className="flex size-9 items-center justify-center rounded-sm border border-line bg-panel text-fg-secondary [&_svg]:size-4.5">
          {icon}
        </div>
      ) : null}
      <div className={cx('flex flex-col gap-1.5', align === 'center' && 'items-center')}>
        {kicker ? <div className="flex items-center gap-2">{kicker}</div> : null}
        <Heading className="text-base font-semibold text-fg">{title}</Heading>
        {description ? (
          <p className="text-sm text-pretty text-fg-secondary">{description}</p>
        ) : null}
      </div>
      {children}
      {actions ? <div className="mt-1 flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
