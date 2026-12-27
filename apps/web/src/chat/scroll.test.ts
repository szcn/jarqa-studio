import { describe, expect, it } from 'vitest';
import {
  distanceFromBottom,
  INITIAL_SCROLL_LOCK,
  isJumpToEndKey,
  isNearBottom,
  listChange,
  readingAnchor,
  scrollLockReducer,
  scrollTopAfterPrepend,
  scrollTopKeepingAnchor,
  type ScrollLock,
} from './scroll';

const key = (over: Partial<Parameters<typeof isJumpToEndKey>[0]>) => ({
  key: 'End',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...over,
});

describe('scroll lock', () => {
  it('counts as at the bottom within 80px, and not one pixel further', () => {
    const at = (scrollTop: number) => ({ scrollTop, scrollHeight: 2000, clientHeight: 600 });
    expect(distanceFromBottom(at(1400))).toBe(0);
    expect(isNearBottom(at(1400))).toBe(true);
    expect(isNearBottom(at(1320))).toBe(true);
    expect(isNearBottom(at(1319))).toBe(false);
    // Rubber-band overscroll past the end is still the bottom.
    expect(distanceFromBottom(at(1450))).toBe(0);
  });

  it('follows new messages while pinned and counts nothing', () => {
    const next = scrollLockReducer(INITIAL_SCROLL_LOCK, { type: 'appended', count: 2, own: false });
    expect(next).toBe(INITIAL_SCROLL_LOCK);
  });

  it('locks when the reader scrolls up and counts what arrives meanwhile', () => {
    let state: ScrollLock = scrollLockReducer(INITIAL_SCROLL_LOCK, {
      type: 'viewport',
      nearBottom: false,
    });
    expect(state).toEqual({ pinned: false, unseen: 0 });
    state = scrollLockReducer(state, { type: 'appended', count: 1, own: false });
    state = scrollLockReducer(state, { type: 'appended', count: 2, own: false });
    expect(state).toEqual({ pinned: false, unseen: 3 });
    // Scrolling further up changes nothing.
    expect(scrollLockReducer(state, { type: 'viewport', nearBottom: false })).toBe(state);
  });

  it('unlocks and clears the count on return to the bottom, by scrolling or by jumping', () => {
    const locked: ScrollLock = { pinned: false, unseen: 4 };
    expect(scrollLockReducer(locked, { type: 'viewport', nearBottom: true })).toEqual(
      INITIAL_SCROLL_LOCK,
    );
    expect(scrollLockReducer(locked, { type: 'jump' })).toEqual(INITIAL_SCROLL_LOCK);
  });

  it("brings the view down for the reader's own message even while locked", () => {
    const locked: ScrollLock = { pinned: false, unseen: 1 };
    expect(scrollLockReducer(locked, { type: 'appended', count: 1, own: true })).toEqual(
      INITIAL_SCROLL_LOCK,
    );
  });

  it('tells appended messages from an older page that was prepended', () => {
    expect(listChange(['b', 'c'], ['b', 'c', 'd', 'e'])).toEqual({ appended: 2, prepended: 0 });
    expect(listChange(['b', 'c'], ['a', 'b', 'c'])).toEqual({ appended: 0, prepended: 1 });
    expect(listChange([], ['a', 'b'])).toEqual({ appended: 0, prepended: 0 });
    // A retry replaced the last message: its successor is not counted twice or lost.
    expect(listChange(['u1', 'a1'], ['u1', 'a2'])).toEqual({ appended: 0, prepended: 0 });
    expect(listChange(['u1', 'a1'], ['u1', 'a1'])).toEqual({ appended: 0, prepended: 0 });
  });

  it('keeps the same content in view after an older page is loaded', () => {
    expect(scrollTopAfterPrepend(0, 1000, 1600)).toBe(600);
    expect(scrollTopAfterPrepend(120, 1000, 1000)).toBe(120);
  });

  it('jumps on End, Ctrl+End and ⌘↓, but leaves the caret keys of a filled field alone', () => {
    expect(isJumpToEndKey(key({}), false)).toBe(true);
    expect(isJumpToEndKey(key({ ctrlKey: true }), false)).toBe(true);
    expect(isJumpToEndKey(key({ key: 'ArrowDown', metaKey: true }), false)).toBe(true);
    expect(isJumpToEndKey(key({ key: 'ArrowDown' }), false)).toBe(false);
    expect(isJumpToEndKey(key({ shiftKey: true }), false)).toBe(false);
    expect(isJumpToEndKey(key({}), true)).toBe(false);
    expect(isJumpToEndKey(key({ key: 'ArrowDown', metaKey: true }), true)).toBe(false);
  });
});

describe('#155 reading anchor', () => {
  it('is the first item still showing at the top of the view, with its distance from it', () => {
    const items = [
      { id: 'a', top: -300, bottom: -100 },
      { id: 'b', top: -100, bottom: 40 },
      { id: 'c', top: 40, bottom: 200 },
    ];
    expect(readingAnchor(items, 0, (item) => item)).toEqual({ item: items[1], offset: -100 });
    expect(readingAnchor(items, 500, (item) => item)).toBeNull();
    expect(readingAnchor([], 0, () => ({ top: 0, bottom: 0 }))).toBeNull();
  });

  it('moves the view by as much as the reflow moved the anchor, never above the top', () => {
    // The column got narrower: the text wrapped, the anchor went 120px down.
    expect(scrollTopKeepingAnchor(800, -100, 20)).toBe(920);
    expect(scrollTopKeepingAnchor(800, 20, -100)).toBe(680);
    expect(scrollTopKeepingAnchor(10, 0, -50)).toBe(0);
  });
});
