/*
 * K-467: a list drawn as a table. One look for every list of the product (skills, agents, runs,
 * reports, documents), taken from the table of `/chats` (K-450): a card with a hairline
 * between rows, a line of column names in the mono kicker, the row's name as the link, and a
 * surface under the pointer.
 *
 * The rows keep the markup they have (a list stays a list): the columns are a CSS grid that the
 * page names once and gives to the head and to every row (for example
 * `@3xl:grid-cols-[minmax(0,1fr)_7rem_9rem_2.5rem]`). Below the container width of 48rem the
 * head is not drawn and a row stacks its cells, so each cell must say what it is by itself there
 * (a label for a screen reader is not enough on a card: see `listCellLabel`).
 *
 * A list of five or more columns does not fit 48rem: its name column is left with a few
 * characters. Such a list takes the `…Wide` recipes and names its columns with `@5xl:`: it is a
 * table from 64rem on and stacks below that.
 */

/** The card around the head and the rows. */
export const listCard = 'overflow-clip rounded-md border border-line bg-panel';

/** The line of column names. Not drawn below 48rem. Add the grid columns. */
export const listHead =
  'hidden h-9 items-center gap-x-4 border-b border-line px-4 @3xl:grid [&>*]:kicker [&>*]:truncate';

/** One row. Add the grid columns. */
export const listRow =
  'group/row relative grid gap-x-4 gap-y-1.5 border-b border-line-subtle px-4 py-3 transition-colors motion-fast last:border-b-0 hover:bg-hover @3xl:min-h-11 @3xl:items-center @3xl:py-2';

/** The row's name: the link that opens it. */
export const listTitle =
  'min-w-0 truncate rounded-xs font-medium text-fg underline decoration-line-strong underline-offset-3 hover:decoration-fg-secondary';

/**
 * `listTitle` for a list of five or more columns (K-467, K-469): it wraps where the row is a card
 * and is cut to one line only in the table. Cut in the card too, two runs of one issue would read
 * the same and a long name could not be read on a phone at all.
 */
export const listTitleWide =
  'min-w-0 rounded-xs font-medium text-pretty text-fg underline decoration-line-strong underline-offset-3 hover:decoration-fg-secondary @5xl:truncate';

/** A cell of plain text beside the name. */
export const listText = 'min-w-0 truncate text-sm text-fg-secondary';

/** A cell of machine text: a key, a version, an id. */
export const listMono = 'min-w-0 truncate font-mono text-xs text-fg-secondary';

/** The column's name in front of a cell, where the head is not drawn. */
export const listCellLabel = 'kicker mr-3 inline-block w-20 shrink-0 @3xl:hidden';

/** `listHead` for a list of five or more columns: drawn from 64rem on. */
export const listHeadWide =
  'hidden h-9 items-center gap-x-4 border-b border-line px-4 @5xl:grid [&>*]:kicker [&>*]:truncate';

/** `listRow` for a list of five or more columns: one line from 64rem on. */
export const listRowWide =
  'group/row relative grid gap-x-4 gap-y-1.5 border-b border-line-subtle px-4 py-3 transition-colors motion-fast last:border-b-0 hover:bg-hover @5xl:min-h-11 @5xl:items-center @5xl:py-2';

/** `listCellLabel` for a list of five or more columns. */
export const listCellLabelWide = 'kicker mr-3 inline-block w-20 shrink-0 @5xl:hidden';
