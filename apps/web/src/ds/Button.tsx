import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { cx } from '../lib/cx';
import { Spinner } from './Spinner';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

const base =
  'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-sm border text-sm font-semibold whitespace-nowrap select-none ' +
  'transition-colors motion-fast ' +
  'disabled:cursor-not-allowed disabled:border-line-subtle disabled:bg-hover disabled:text-fg-muted ' +
  'aria-disabled:cursor-not-allowed aria-disabled:border-line-subtle aria-disabled:bg-hover aria-disabled:text-fg-muted';

const variants: Record<ButtonVariant, string> = {
  // White on --brand-fill is 5.12:1 (hover 5.66, pressed 6.27). Never white on --brand.
  primary:
    'border-transparent bg-brand-fill text-on-brand hover:bg-brand-fill-hover active:bg-brand-fill-active',
  secondary:
    'border-line bg-panel text-fg hover:border-line-strong hover:bg-hover active:bg-raised',
  ghost:
    'border-transparent bg-transparent text-fg-secondary hover:bg-hover hover:text-fg active:bg-raised',
  danger:
    'border-line bg-panel text-failure hover:border-failure hover:bg-failure-soft active:bg-failure-soft',
};

const sizes: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5',
  md: 'h-8 px-3',
};

/** Class recipe, exported so router links can look like buttons without nesting interactives. */
export function buttonClass(
  variant: ButtonVariant = 'secondary',
  size: ButtonSize = 'md',
  className?: string,
): string {
  return cx(base, variants[variant], sizes[size], className);
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(base, variants[variant], sizes[size], className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner /> : icon}
      {children}
    </button>
  );
}
