import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface PanelProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title?: ReactNode;
  /** Mono kicker above/beside the title. */
  kicker?: ReactNode;
  actions?: ReactNode;
  /** Remove body padding (for lists and tables that draw their own rows). */
  flush?: boolean;
}

/** Bordered surface. Elevation is the 1px border; there is no shadow. */
export function Panel({ title, kicker, actions, flush, className, children, ...rest }: PanelProps) {
  return (
    <section className={cx('min-w-0 rounded-md border border-line bg-panel', className)} {...rest}>
      {title || actions ? (
        <header className="flex min-h-10 items-center gap-3 border-b border-line-subtle px-4 py-1.5">
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            {title ? <h2 className="truncate text-sm font-semibold text-fg">{title}</h2> : null}
            {kicker ? <span className="kicker">{kicker}</span> : null}
          </div>
          {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
        </header>
      ) : null}
      <div className={flush ? undefined : 'p-4'}>{children}</div>
    </section>
  );
}
