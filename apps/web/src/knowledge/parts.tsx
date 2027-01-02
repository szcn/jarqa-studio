import type { ReactNode } from 'react';

/**
 * K-467: the "nothing here" of a panel that keeps its own heading: an icon and the sentence,
 * centred, so an empty section reads as a designed state at the page's full width and not as a
 * stray line in a corner. `EmptyState` is not used because it draws a heading of its own, and
 * the panel already has one.
 */
export function QuietEmpty({
  icon,
  children,
  testId,
}: {
  icon: ReactNode;
  children: ReactNode;
  /** On the sentence itself: what the tests read is the text. */
  testId?: string;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
      <div
        aria-hidden="true"
        className="flex size-9 items-center justify-center rounded-sm border border-line bg-panel text-fg-secondary [&_svg]:size-4.5"
      >
        {icon}
      </div>
      <p className="max-w-md text-sm text-pretty text-fg-secondary" data-testid={testId}>
        {children}
      </p>
    </div>
  );
}
