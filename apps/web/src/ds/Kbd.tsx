import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

/** Keyboard shortcut in machine type. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cx(
        'inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-xs border border-line bg-canvas px-1 font-mono text-2xs text-fg-secondary',
        className,
      )}
    >
      {children}
    </kbd>
  );
}
