import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface PageFrameProps {
  title: string;
  /** One or two sentences under the title. */
  description?: ReactNode;
  /** Small element under the title, for example a muted phase kicker. */
  meta?: ReactNode;
  /**
   * The page draws its own visible title (a detail page): the h1 is only read out, at every
   * width, and takes no room.
   */
  titleHidden?: boolean;
  children: ReactNode;
}

/**
 * Shared frame for secondary pages: a constrained column with an intro block.
 *
 * On desktop the top bar already names the page, so the `<h1>` is kept for the document
 * outline and assistive technology but not drawn a second time. Below the `md` breakpoint
 * the top bar has no title, and the heading is shown.
 */
export function PageFrame({ title, description, meta, titleHidden, children }: PageFrameProps) {
  // B71-16: a header with nothing visible in it is out of the flow, so it adds no gap above the
  // content (the agent page started 24 px lower than the other detail pages).
  const bare = !description && !meta;
  return (
    <div className="mx-auto flex w-full max-w-(--layout-page-w) flex-col gap-6 px-4 py-8 @2xl:px-8 @2xl:py-10">
      {titleHidden ? (
        <h1 className="sr-only">{title}</h1>
      ) : (
        <header className={cx('flex flex-col gap-2', bare && 'md:absolute')}>
          <h1 className="text-lg font-semibold tracking-tight text-fg md:sr-only">{title}</h1>
          {meta ? <div className="flex flex-wrap items-center gap-2">{meta}</div> : null}
          {description ? (
            <p className="max-w-[64ch] text-base text-pretty text-fg-secondary">{description}</p>
          ) : null}
        </header>
      )}
      {children}
    </div>
  );
}

/** A labelled row inside a Panel: text on the left, a control or value on the right. */
export function SettingRow({
  title,
  description,
  control,
  titleId,
}: {
  title: string;
  description?: ReactNode;
  control: ReactNode;
  titleId?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-line-subtle px-4 py-3.5 last:border-b-0">
      <div className="min-w-0 flex-1 basis-64">
        <h3 id={titleId} className="text-sm font-medium text-fg">
          {title}
        </h3>
        {description ? (
          <p className="mt-0.5 text-sm text-pretty text-fg-secondary">{description}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">{control}</div>
    </div>
  );
}

/**
 * Key/value grid for machine facts (versions, ids, times). Cells are separated by hairlines
 * drawn with the grid gap, so pass an even number of facts.
 */
export function FactList({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-b-md bg-line-subtle @2xl:grid-cols-2">
      {children}
    </dl>
  );
}

export function Fact({
  label,
  children,
  mono,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 bg-panel px-4 py-3">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd
        className={
          mono
            ? 'truncate font-mono text-xs leading-5 text-fg'
            : 'truncate text-sm leading-5 text-fg'
        }
      >
        {children}
      </dd>
    </div>
  );
}
