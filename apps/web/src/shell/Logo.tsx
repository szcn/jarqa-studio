import { cx } from '../lib/cx';

/**
 * JARQA mark: the original logo — a #F2404F tile (rx 5) with a white four-point spark and a
 * white block "J" (right stem, foot to the left, short stub up). Same geometry as
 * `docs/assets/logo.svg` and the MCP report logo; the glyph uses --brand-on-fill (white).
 */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cx('size-5 shrink-0', className)} aria-hidden="true">
      <rect width="24" height="24" rx="5" fill="var(--brand)" />
      <path
        d="M7.5 7C7.9 9.6 8.4 10.1 11 10.5C8.4 10.9 7.9 11.4 7.5 14C7.1 11.4 6.6 10.9 4 10.5C6.6 10.1 7.1 9.6 7.5 7Z"
        fill="var(--brand-on-fill)"
      />
      <path
        d="M16.5 4.5V19.5H7.5V17.5"
        fill="none"
        stroke="var(--brand-on-fill)"
        strokeWidth="3"
        strokeLinecap="square"
      />
    </svg>
  );
}

/** The two words are separated by a real space, so the text reads "JARQA Studio" to everyone. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cx('text-sm whitespace-nowrap', className)}>
      <span className="font-semibold tracking-wide text-fg">JARQA</span>{' '}
      <span className="text-fg-secondary">Studio</span>
    </span>
  );
}
