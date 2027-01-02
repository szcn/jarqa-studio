import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode, Ref } from 'react';
import { cx } from '../lib/cx';

/** A row of filter chips; `label` names the group for a screen reader. */
export function ChipGroup({
  label,
  className,
  children,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, 'aria-label'> & { label: string }) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cx('flex flex-wrap gap-1.5', className)}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-pressed'> {
  /** The chip is the chosen one (or one of the chosen). */
  pressed: boolean;
  /** A number beside the name, already formatted; read out through `countLabel`. */
  count?: string;
  countLabel?: string;
  countTestId?: string;
  children: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * A filter chip (K-467; first drawn for `/chats`, K-450): a pill that is pressed or not. The
 * state is carried by `aria-pressed`, the raised surface and the stronger border, never by
 * colour alone.
 */
export function Chip({
  pressed,
  count,
  countLabel,
  countTestId,
  className,
  children,
  type = 'button',
  ...rest
}: ChipProps) {
  return (
    <button
      type={type}
      aria-pressed={pressed}
      className={cx(
        'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-semibold whitespace-nowrap transition-colors motion-fast pointer-coarse:h-9',
        pressed
          ? 'border-line-strong bg-raised text-fg'
          : 'border-line text-fg-secondary hover:bg-hover hover:text-fg',
        className,
      )}
      {...rest}
    >
      {children}
      {count !== undefined ? (
        <>
          <span
            aria-hidden="true"
            data-testid={countTestId}
            className="font-mono text-2xs font-normal text-fg-secondary"
          >
            {count}
          </span>
          {countLabel !== undefined ? <span className="sr-only">, {countLabel}</span> : null}
        </>
      ) : null}
    </button>
  );
}
