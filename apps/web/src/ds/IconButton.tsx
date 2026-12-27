import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { cx } from '../lib/cx';
import { Spinner } from './Spinner';
import { Tooltip } from './Tooltip';

export interface IconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-label'
> {
  /** Accessible name; also shown as the tooltip. */
  label: string;
  shortcut?: string;
  size?: 'sm' | 'md';
  variant?: 'ghost' | 'outline';
  /** Marks a toggle button as on. */
  pressed?: boolean;
  loading?: boolean;
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left';
  /** Set false when the surrounding UI already shows the label. */
  tooltip?: boolean;
  children: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export function IconButton({
  label,
  shortcut,
  size = 'md',
  variant = 'ghost',
  pressed,
  loading = false,
  tooltipSide = 'bottom',
  tooltip = true,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: IconButtonProps) {
  const button = (
    <button
      type={type}
      aria-label={label}
      aria-pressed={pressed}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-sm border text-fg-secondary transition-colors motion-fast',
        'hover:bg-hover hover:text-fg active:bg-raised',
        'disabled:cursor-not-allowed disabled:text-line-strong',
        'aria-pressed:bg-raised aria-pressed:text-fg',
        variant === 'outline'
          ? 'border-line bg-panel hover:border-line-strong'
          : 'border-transparent',
        size === 'sm' ? 'size-7 [&_svg]:size-3.5' : 'size-8 [&_svg]:size-4',
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner /> : children}
    </button>
  );
  if (!tooltip) return button;
  return (
    <Tooltip content={label} shortcut={shortcut} side={tooltipSide}>
      {button}
    </Tooltip>
  );
}
