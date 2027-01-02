import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { cx } from '../lib/cx';
import { WorkspaceToggle } from '../shell/WorkspaceToggle';

export interface PageFrameProps {
  title: string;
  /** One or two sentences under the title. */
  description?: ReactNode;
  /** Small element under the title, for example a muted phase kicker. */
  meta?: ReactNode;
  /** A number or a short state beside the title ("21 skill"), on its baseline. */
  count?: ReactNode;
  /** The page's own actions at the right of the title; the primary one last. */
  actions?: ReactNode;
  /**
   * The page draws its own visible `h1` (a detail page whose content carries the name): the
   * frame draws no heading at all, so the page has exactly one.
   */
  ownTitle?: boolean;
  children: ReactNode;
}

/**
 * Shared frame for every page but the chat (K-467): the title stands at the same place on each
 * of them, at the left edge of the page as on `/chats`, with the page's actions at the right. A
 * list or a table below it takes the whole width; a page of panels lays them out with
 * `PageSections`.
 *
 * K-451: the top bar that named the page is gone, so the `<h1>` is drawn here, at every width:
 * one visible heading per page. A page with a workspace gets the workspace button beside it.
 */
export function PageFrame({
  title,
  description,
  meta,
  count,
  actions,
  ownTitle,
  children,
}: PageFrameProps) {
  return (
    <div className="flex w-full flex-col gap-4 px-4 py-5 @2xl:px-6" data-testid="page-frame">
      {ownTitle ? null : (
        <header className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
              <h1
                className="min-w-0 text-lg font-semibold tracking-tight break-words text-fg"
                data-testid="page-title"
              >
                {title}
              </h1>
              {count}
            </div>
            {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
            <WorkspaceToggle className="-my-1" />
          </div>
          {meta ? <div className="flex flex-wrap items-center gap-2">{meta}</div> : null}
          {description ? (
            <p className="max-w-[80ch] text-sm text-pretty text-fg-secondary">{description}</p>
          ) : null}
        </header>
      )}
      {children}
    </div>
  );
}

/** The text beside a page title that says how many there are. */
export function PageCount({
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLParagraphElement> & { 'data-testid'?: string }) {
  return (
    <p className={cx('text-sm text-fg-secondary', className)} {...rest}>
      {children}
    </p>
  );
}

/**
 * The row of controls above a list: the search box first, then chips and selects, and what
 * acts on the whole list pushed to the right end with `ml-auto`.
 */
export function PageToolbar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('flex flex-wrap items-center gap-3', className)}>{children}</div>;
}

interface PageSection {
  element: HTMLElement;
  label: string;
}

const sameSections = (a: readonly PageSection[], b: readonly PageSection[]) =>
  a.length === b.length &&
  a.every((item, at) => item.element === b[at]!.element && item.label === b[at]!.label);

function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let at = element.parentElement; at !== null; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') return at;
  }
  return null;
}

/** How far below the top of the scrolling area a section's top counts as "being read". */
const READING_LINE = 96;

/**
 * A page of panels (settings, connections): the panels in a reading column and, on a wide
 * page, the names of the sections beside them. A name brings its section into view, and the
 * section being read is marked.
 *
 * The list is what the page has drawn: every panel of the column that has a heading. A panel
 * that hides itself (a role, an installation without the feature) has no entry, and each panel
 * keeps deciding that alone; nothing about it is repeated here. Fewer than three sections need
 * no list. Below the container width of 56rem it is not drawn either: the column is the page.
 */
export function PageSections({
  label,
  children,
}: {
  /** The accessible name of the list of sections. */
  label: string;
  children: ReactNode;
}) {
  const column = useRef<HTMLDivElement>(null);
  const [sections, setSections] = useState<readonly PageSection[]>([]);
  const [current, setCurrent] = useState<HTMLElement | null>(null);
  /** A section chosen from the list stays the marked one until the person scrolls. */
  const chosen = useRef(false);

  useEffect(() => {
    const root = column.current;
    if (root === null) return;
    const read = () => {
      const found: PageSection[] = [];
      for (const element of root.querySelectorAll<HTMLElement>('section')) {
        // Top-level sections only: a panel may hold sections of its own.
        const outer = element.parentElement?.closest('section');
        if (outer && root.contains(outer)) continue;
        const name = element.querySelector('h2')?.textContent.trim() ?? '';
        if (name !== '') found.push({ element, label: name });
      }
      setSections((before) => (sameSections(before, found) ? before : found));
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const root = column.current;
    const scroller = root === null ? null : scrollerOf(root);
    if (scroller === null || sections.length === 0) return;
    const mark = () => {
      if (chosen.current) return;
      const line = scroller.getBoundingClientRect().top + READING_LINE;
      let reading = sections[0]!.element;
      for (const { element } of sections)
        if (element.getBoundingClientRect().top <= line) reading = element;
      // At the end of the page the last sections never reach the line.
      const scrollable = scroller.scrollHeight - scroller.clientHeight > 1;
      if (scrollable && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1)
        reading = sections[sections.length - 1]!.element;
      setCurrent(reading);
    };
    const byHand = () => {
      chosen.current = false;
    };
    mark();
    scroller.addEventListener('scroll', mark, { passive: true });
    scroller.addEventListener('wheel', byHand, { passive: true });
    scroller.addEventListener('touchmove', byHand, { passive: true });
    scroller.addEventListener('keydown', byHand);
    return () => {
      scroller.removeEventListener('scroll', mark);
      scroller.removeEventListener('wheel', byHand);
      scroller.removeEventListener('touchmove', byHand);
      scroller.removeEventListener('keydown', byHand);
    };
  }, [sections]);

  // Until the page has been scrolled (or where nothing scrolls), and after the marked panel
  // has gone, the first section is the one being read.
  const marked = sections.some((section) => section.element === current)
    ? current
    : (sections[0]?.element ?? null);

  const go = ({ element }: PageSection) => {
    chosen.current = true;
    setCurrent(element);
    element.scrollIntoView({ block: 'start' });
    // The keyboard goes where the eye went: the next Tab is inside the section.
    const heading = element.querySelector<HTMLElement>('h2');
    if (heading !== null) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  };

  return (
    <div className="flex items-start gap-8">
      {sections.length > 2 ? (
        <nav
          aria-label={label}
          className="sticky top-5 hidden w-44 shrink-0 flex-col gap-0.5 @4xl:flex"
          data-testid="page-sections"
        >
          {sections.map((section, index) => (
            <button
              // Two panels may carry the same heading; their place tells them apart.
              key={`${String(index)}:${section.label}`}
              type="button"
              aria-current={marked === section.element ? 'true' : undefined}
              onClick={() => go(section)}
              className={cx(
                'flex min-h-8 items-center rounded-sm px-2.5 py-1.5 text-left text-sm leading-snug transition-colors motion-fast',
                marked === section.element
                  ? 'bg-raised font-medium text-fg'
                  : 'text-fg-secondary hover:bg-hover hover:text-fg',
              )}
            >
              {/* A long name takes a second line: cut short, two names can read the same. */}
              <span className="min-w-0 text-pretty break-words">{section.label}</span>
            </button>
          ))}
        </nav>
      ) : null}
      <div
        ref={column}
        className="flex w-full max-w-(--layout-page-w) min-w-0 flex-col gap-4 [&>section]:scroll-mt-5"
      >
        {children}
      </div>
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
