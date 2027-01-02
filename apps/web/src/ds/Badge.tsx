import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export type Tone = 'neutral' | 'running' | 'success' | 'warning' | 'failure' | 'ai' | 'brand';

/**
 * K-449: soft status background with the status foreground, no border. Each pair is the one
 * the squared badge already used (AA on its own soft surface).
 */
export const pillTones: Record<Tone, string> = {
  neutral: 'bg-neutral-soft text-fg-secondary',
  running: 'bg-running-soft text-running',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  failure: 'bg-failure-soft text-failure',
  ai: 'bg-ai-soft text-ai',
  brand: 'bg-brand-soft text-brand-text',
};

/** The pill's box and type: 12 px / 600, fully rounded, 20 px tall on the 13 px UI scale. */
export const pillClass =
  'h-5 shrink-0 rounded-full text-xs leading-5 font-semibold whitespace-nowrap';

/**
 * A machine identifier (`ui_test`, `form-validation`, `favori-ui@3`): lower-case ASCII parts
 * joined by `_ - . @ / :`. Upper-cased under the page's Turkish rules its "i" would become "İ"
 * ("Uİ_TEST", #436); as English it stays as written. A Turkish word has no such joiner.
 */
export const MACHINE_ID = /^[a-z0-9]+(?:[._@/:-][a-z0-9]+)+$/;

/** A label written in lower case ("gizli girdi"): two lower-case letters at its start. */
const LOWER_START = /^\p{Ll}{2}/u;

/**
 * Pill label (K-449, JARQA dokusu): status, kind, tag or count.
 *
 * A badge that is given a `tone` names a state and carries the 6 px tone dot. A badge without
 * one is a plain label (a kind, a tag, a version, an HTTP verb) and has no dot. `dot` overrides
 * either way, for a toned count or a plain label that is a state.
 */
export function Badge({
  tone,
  dot,
  children,
  className,
}: {
  tone?: Tone;
  /** The tone dot. Default: shown when `tone` is given. */
  dot?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const machine = typeof children === 'string' && MACHINE_ID.test(children);
  const withDot = dot ?? tone !== undefined;
  return (
    <span
      data-dot={withDot ? 'true' : 'false'}
      className={cx(
        'inline-block',
        pillClass,
        withDot ? 'pill-dot pr-2' : 'px-2',
        // Labels were written in lower case for the old upper-cased badge; the pill is
        // sentence case. A machine identifier and a mixed-case name ("iOS") stay as written.
        typeof children === 'string' && !machine && LOWER_START.test(children)
          ? 'first-letter:uppercase'
          : null,
        pillTones[tone ?? 'neutral'],
        className,
      )}
    >
      {machine ? <span lang="en">{children}</span> : children}
    </span>
  );
}
