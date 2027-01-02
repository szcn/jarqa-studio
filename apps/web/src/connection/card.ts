/*
 * K-467: the inner layout every card of the Connections page shares, so that the page reads as
 * made by one hand: an icon in its own column, the name (or the state) beside it with the status
 * at the right, and below them every block (text, buttons, facts, forms) starting at one left
 * edge, under the name. Class lists only; each panel keeps its own markup.
 */

/** Every block of a card but its head starts under the name, past the icon (32 px + 16 px). */
export const cardBlocks = '@2xl:[&>*:not(:first-child)]:ml-12';

/** One card of a list of connections. */
export const card = `flex flex-col gap-4 border-b border-line-subtle px-4 py-5 last:border-b-0 ${cardBlocks}`;

/** The head row: icon, name and text, status. */
export const cardHead = 'flex flex-wrap items-start gap-x-4 gap-y-2';

/** The icon's tile. Neutral: violet stays with the model providers (AI affordances only). */
export const cardIcon =
  'flex size-8 shrink-0 items-center justify-center rounded-sm border border-line bg-sunken text-fg-secondary [&>svg]:size-4';

/**
 * A card without a name of its own (one connection in its panel): the sentence about its state
 * stands where the name would, the status at the right. The status comes first in the markup
 * (a screen reader hears it first) and is moved by `order`.
 */
export const cardState = 'flex min-w-0 flex-1 basis-56 flex-wrap items-start gap-x-4 gap-y-2';
export const cardStateText =
  'order-1 min-w-0 flex-1 basis-56 pt-1.5 text-sm text-pretty text-fg-body';
export const cardStatePill = 'order-2 mt-1';

/** A row of the head that takes a line of its own, at the blocks' left edge (the buttons). */
export const cardHeadRow = 'flex basis-full flex-wrap items-center gap-2 @2xl:pl-12';

/** A section below a card (its own heading, a hairline above) at the same left edge. */
export const cardSection = 'border-t border-line-subtle px-4 py-4 @2xl:pl-16';

/**
 * Facts as the boxed two-column grid of the provider cards (`FactList` of the page frame, with
 * wrapping values: an address or a path is never cut here). Hairlines are the grid gap, so an
 * odd last cell takes the whole row.
 */
export const facts =
  'grid grid-cols-1 gap-px overflow-hidden rounded-sm border border-line-subtle bg-line-subtle @2xl:grid-cols-2';
export const fact = 'flex min-w-0 flex-col gap-0.5 bg-panel px-4 py-3 @2xl:last:odd:col-span-2';
export const factLabel = 'text-xs text-fg-muted';
export const factValue = 'min-w-0 text-sm leading-5 break-words text-fg';
