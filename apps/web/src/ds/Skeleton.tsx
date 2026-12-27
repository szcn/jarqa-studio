import { cx } from '../lib/cx';

/** Placeholder for content that is loading. Size it with width/height utilities. */
export function Skeleton({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'block rounded-xs bg-hover animate-[ds-shimmer_1.6s_ease-in-out_infinite]',
        className,
      )}
    />
  );
}
