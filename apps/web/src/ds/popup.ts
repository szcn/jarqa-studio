/**
 * Shared surface for floating popups (menu, select). A list longer than the room it has (many
 * agents or models) scrolls inside the popup instead of running off the viewport.
 */
export const popupClass =
  'rounded-md border border-line-strong bg-raised p-1 shadow-popup outline-none ' +
  'max-h-(--available-height) overflow-y-auto overscroll-contain ' +
  'origin-(--transform-origin) transition-[opacity,scale] motion-fast ' +
  'data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:scale-[0.98] data-ending-style:opacity-0';
