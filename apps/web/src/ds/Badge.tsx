import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export type Tone = 'neutral' | 'running' | 'success' | 'warning' | 'failure' | 'ai' | 'brand';

const tones: Record<Tone, string> = {
  neutral: 'border-line bg-neutral-soft text-fg-secondary',
  running: 'border-transparent bg-running-soft text-running',
  success: 'border-transparent bg-success-soft text-success',
  warning: 'border-transparent bg-warning-soft text-warning',
  failure: 'border-transparent bg-failure-soft text-failure',
  ai: 'border-ai-line bg-ai-soft text-ai',
  brand: 'border-transparent bg-brand-soft text-brand-text',
};

/**
 * A machine identifier (`ui_test`, `form-validation`, `favori-ui@3`): lower-case ASCII parts
 * joined by `_ - . @ / :`. Upper-cased under the page's Turkish rules its "i" would become "İ"
 * ("Uİ_TEST", #436); as English it stays "UI_TEST". A Turkish word has no such joiner.
 */
export const MACHINE_ID = /^[a-z0-9]+(?:[._@/:-][a-z0-9]+)+$/;

/** Small machine-type label: phase tags, counts, kinds. One per row at most. */
export function Badge({
  tone = 'neutral',
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cx(
        'inline-flex h-4.5 shrink-0 items-center rounded-xs border px-1.5 font-mono text-2xs tracking-wide whitespace-nowrap uppercase',
        tones[tone],
        className,
      )}
    >
      {typeof children === 'string' && MACHINE_ID.test(children) ? (
        <span lang="en">{children}</span>
      ) : (
        children
      )}
    </span>
  );
}
