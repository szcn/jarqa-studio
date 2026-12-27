import type { HTMLAttributes, Ref } from 'react';
import { cx } from '../lib/cx';
import type { Tone } from './Badge';

const dot: Record<Tone, string> = {
  neutral: 'bg-neutral',
  running: 'bg-running',
  success: 'bg-success',
  warning: 'bg-warning',
  failure: 'bg-failure',
  ai: 'bg-ai',
  brand: 'bg-brand',
};

export interface StatusIndicatorProps extends HTMLAttributes<HTMLSpanElement> {
  tone: Tone;
  /** The label is mandatory: status is never colour alone. */
  label: string;
  /** Pulses the dot for in-progress states. */
  pulse?: boolean;
  /** Pill adds a bordered container; plain is dot + text. */
  variant?: 'plain' | 'pill';
  ref?: Ref<HTMLSpanElement>;
}

export function StatusIndicator({
  tone,
  label,
  pulse,
  variant = 'plain',
  className,
  ...rest
}: StatusIndicatorProps) {
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-fg-secondary',
        variant === 'pill' && 'h-6 rounded-full border border-line bg-panel pr-2.5 pl-2',
        className,
      )}
      {...rest}
    >
      <span
        aria-hidden="true"
        className={cx(
          'size-1.5 shrink-0 rounded-full',
          dot[tone],
          pulse && 'animate-[ds-pulse_1.4s_ease-in-out_infinite]',
        )}
      />
      {label}
    </span>
  );
}
