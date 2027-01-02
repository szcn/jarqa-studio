import type { HTMLAttributes } from 'react';
import { cx } from '../lib/cx';
import { listCard } from './list';
import { Skeleton } from './Skeleton';

export interface ListSkeletonProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** What is loading, for a screen reader ("Yükleniyor"). */
  label: string;
  /** How many rows to draw; the list that replaces them is usually longer. */
  rows?: number;
}

/**
 * A list that is still loading (K-467): the card of `ds/list.ts` with a few rows in the rhythm of
 * the list that replaces it (a title line and a quieter line under it), so the page does not jump
 * when the rows arrive. `role="status"`: a name on an element without a role is not allowed
 * (axe `aria-prohibited-attr`), and "loading" is a status.
 */
export function ListSkeleton({ label, rows = 6, className, ...rest }: ListSkeletonProps) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className={cx(listCard, className)}
      {...rest}
    >
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="flex flex-col gap-2 border-b border-line-subtle px-4 py-3 last:border-b-0"
        >
          <Skeleton className={index % 2 === 0 ? 'h-4 w-1/3' : 'h-4 w-1/4'} />
          <Skeleton className={index % 2 === 0 ? 'h-3.5 w-2/3' : 'h-3.5 w-1/2'} />
        </div>
      ))}
    </div>
  );
}
