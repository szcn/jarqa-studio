import type { HTMLAttributes, Ref } from 'react';
import { cx } from '../lib/cx';
import { pillClass, pillTones, type Tone } from './Badge';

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
  /** Pill is the Badge pill with a (pulsing) dot (K-449); plain is dot + text. */
  variant?: 'plain' | 'pill';
  /** The label is read out but not drawn (a collapsed rail): the dot alone takes the room. */
  labelHidden?: boolean;
  ref?: Ref<HTMLSpanElement>;
}

export function StatusIndicator({
  tone,
  label,
  pulse,
  variant = 'plain',
  labelHidden = false,
  className,
  ...rest
}: StatusIndicatorProps) {
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center text-xs whitespace-nowrap',
        labelHidden ? 'gap-0' : 'gap-1.5',
        variant === 'pill' ? cx(pillClass, pillTones[tone], 'px-2') : 'text-fg-secondary',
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
      {labelHidden ? <span className="sr-only">{label}</span> : label}
    </span>
  );
}
