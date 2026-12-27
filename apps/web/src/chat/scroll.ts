/**
 * Scroll-lock rules of the message list, as pure functions. The list follows new content
 * while the reader is at the bottom; scrolling up locks it in place and counts what arrives
 * meanwhile, until the reader returns to the bottom.
 */

/** Within this distance of the bottom the list counts as "at the bottom" and keeps following. */
export const STICK_THRESHOLD_PX = 80;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop);
}

export function isNearBottom(metrics: ScrollMetrics, threshold = STICK_THRESHOLD_PX): boolean {
  return distanceFromBottom(metrics) <= threshold;
}

export interface ScrollLock {
  /** True: the view follows new content. False: the reader scrolled up and the view stays. */
  pinned: boolean;
  /** Messages that arrived while locked. */
  unseen: number;
}

export const INITIAL_SCROLL_LOCK: ScrollLock = { pinned: true, unseen: 0 };

export type ScrollLockEvent =
  /** The bottom came into, or left, the threshold zone. */
  | { type: 'viewport'; nearBottom: boolean }
  /** Messages were appended. `own`: the reader sent one, which always brings the view down. */
  | { type: 'appended'; count: number; own: boolean }
  /** "Back to the latest message", End, or another conversation was opened. */
  | { type: 'jump' };

export function scrollLockReducer(state: ScrollLock, event: ScrollLockEvent): ScrollLock {
  switch (event.type) {
    case 'viewport':
      if (event.nearBottom) return state.pinned && state.unseen === 0 ? state : INITIAL_SCROLL_LOCK;
      return state.pinned ? { pinned: false, unseen: state.unseen } : state;
    case 'appended':
      if (event.own) return state.pinned && state.unseen === 0 ? state : INITIAL_SCROLL_LOCK;
      if (state.pinned || event.count <= 0) return state;
      return { pinned: false, unseen: state.unseen + event.count };
    case 'jump':
      return state.pinned && state.unseen === 0 ? state : INITIAL_SCROLL_LOCK;
  }
}

export interface ListChange {
  /** Messages added after the previously last one. */
  appended: number;
  /** Messages added before the previously first one (an older page was loaded). */
  prepended: number;
}

/** What changed between two versions of the message id list. */
export function listChange(previous: readonly string[], next: readonly string[]): ListChange {
  if (previous.length === 0 || next.length === 0) return { appended: 0, prepended: 0 };
  const first = next.indexOf(previous[0]!);
  const last = next.lastIndexOf(previous.at(-1)!);
  return {
    prepended: first > 0 ? first : 0,
    // The last message was replaced (retry, edit): what follows its old place is new.
    appended: last === -1 ? 0 : next.length - 1 - last,
  };
}

/** Scroll position that keeps the same content in view after an older page grew the list. */
export function scrollTopAfterPrepend(
  previousTop: number,
  previousHeight: number,
  nextHeight: number,
): number {
  return previousTop + Math.max(0, nextHeight - previousHeight);
}

/**
 * Keys that bring the list to its end: End, Ctrl+End and ⌘↓. Inside a text field that holds
 * text they keep their own meaning (moving the caret).
 */
export function isJumpToEndKey(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  inFilledTextField: boolean,
): boolean {
  if (event.altKey || event.shiftKey || inFilledTextField) return false;
  if (event.key === 'End') return !event.metaKey;
  return event.key === 'ArrowDown' && event.metaKey && !event.ctrlKey;
}

/**
 * #155: the item the reader is looking at, as its distance from the top of the scroll view.
 * The first item whose bottom is below the view's top; null when none is.
 */
export function readingAnchor<T>(
  items: readonly T[],
  viewTop: number,
  rect: (item: T) => { top: number; bottom: number },
): { item: T; offset: number } | null {
  for (const item of items) {
    const box = rect(item);
    if (box.bottom > viewTop) return { item, offset: box.top - viewTop };
  }
  return null;
}

/**
 * #155: scroll position that keeps the anchored item where it was after the content reflowed
 * (the column got narrower or wider when a side panel opened or closed).
 */
export function scrollTopKeepingAnchor(
  currentTop: number,
  offsetBefore: number,
  offsetNow: number,
): number {
  return Math.max(0, currentTop + (offsetNow - offsetBefore));
}
