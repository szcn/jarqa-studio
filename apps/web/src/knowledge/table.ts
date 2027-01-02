/*
 * K-467: a real `<table>` drawn in the language of `ds/list.ts` (a 36 px line of column names in
 * the mono kicker, rows on the panel's own 16 px edge, a surface under the pointer), for the
 * tables of /knowledge that stand in a panel without padding.
 *
 * Below the breakpoint the head is not drawn and a row stacks its cells as a card, so the table
 * never scrolls sideways on a phone. A cell then says its column by itself: the name comes from
 * `data-label` and is drawn by CSS, so it is not in the document twice (the `<th>` keeps it for
 * a screen reader and for the tests). A card has two columns of cells, four from the container
 * width of 42rem on. Two breakpoints, because a table of eight columns needs far more room than
 * one of five.
 */

const table = 'block w-full border-collapse text-left text-sm';
const row =
  'grid grid-cols-2 gap-x-4 gap-y-2.5 @2xl:grid-cols-4 border-b border-line-subtle px-4 py-3 transition-colors motion-fast last:border-b-0 hover:bg-hover';
const cell = 'block min-w-0';
const label = 'before:kicker before:mb-1 before:block before:content-[attr(data-label)]';

const shared = {
  headRow: 'border-b border-line',
  headCell: 'kicker h-9 px-3 font-normal whitespace-nowrap first:pl-4 last:pr-4',
  /** A stacked cell that takes the whole card's width (the name, an address, the actions). */
  full: 'col-span-full',
};

/** Stacks below the container width of 48rem. */
export const stackAt3xl = {
  ...shared,
  table: `${table} @3xl:table`,
  head: 'hidden @3xl:table-header-group',
  body: 'block @3xl:table-row-group',
  row: `${row} @3xl:table-row @3xl:h-11`,
  cell: `${cell} @3xl:table-cell @3xl:px-3 @3xl:py-2.5 @3xl:align-top @3xl:first:pl-4 @3xl:last:pr-4`,
  label: `${label} @3xl:before:hidden`,
};

/** Stacks below the container width of 64rem (a table of nine narrow columns). */
export const stackAt5xl = {
  ...shared,
  table: `${table} @5xl:table`,
  head: 'hidden @5xl:table-header-group',
  body: 'block @5xl:table-row-group',
  row: `${row} @5xl:table-row @5xl:h-11`,
  cell: `${cell} @5xl:table-cell @5xl:px-3 @5xl:py-2.5 @5xl:align-top @5xl:first:pl-4 @5xl:last:pr-4`,
  label: `${label} @5xl:before:hidden`,
};

/** Stacks below the container width of 72rem. */
export const stackAt6xl = {
  ...shared,
  table: `${table} @6xl:table`,
  head: 'hidden @6xl:table-header-group',
  body: 'block @6xl:table-row-group',
  row: `${row} @6xl:table-row @6xl:h-11`,
  cell: `${cell} @6xl:table-cell @6xl:px-3 @6xl:py-2.5 @6xl:align-top @6xl:first:pl-4 @6xl:last:pr-4`,
  label: `${label} @6xl:before:hidden`,
};
