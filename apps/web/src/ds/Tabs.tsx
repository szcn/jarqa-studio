import { Tabs as Base } from '@base-ui/react/tabs';
import type { ComponentProps } from 'react';
import { cx } from '../lib/cx';

/** Tabs: arrow keys move between tabs, Home/End jump, the active panel is the next tab stop. */
export const Tabs = Base.Root;

export function TabList({ className, ...rest }: ComponentProps<typeof Base.List>) {
  return (
    <Base.List
      className={cx('relative flex min-w-0 items-stretch gap-0.5', className as string)}
      {...rest}
    />
  );
}

export function Tab({ className, ...rest }: ComponentProps<typeof Base.Tab>) {
  return (
    <Base.Tab
      className={cx(
        'relative inline-flex h-full shrink-0 items-center gap-1.5 px-2.5 text-sm whitespace-nowrap text-fg-secondary select-none',
        'transition-colors motion-fast hover:text-fg data-active:text-fg',
        'data-disabled:cursor-not-allowed data-disabled:text-fg-muted',
        // Active marker is a bottom rule plus weight/colour change: not colour alone.
        'after:absolute after:inset-x-2 after:bottom-0 after:h-px after:bg-transparent data-active:after:bg-fg',
        'focus-visible:-outline-offset-2',
        className as string,
      )}
      {...rest}
    />
  );
}

export function TabPanel({ className, ...rest }: ComponentProps<typeof Base.Panel>) {
  return (
    <Base.Panel
      className={cx('min-h-0 focus-visible:-outline-offset-2', className as string)}
      {...rest}
    />
  );
}
