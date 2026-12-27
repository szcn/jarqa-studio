import { useEffect, useSyncExternalStore } from 'react';

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** Matches the `md` and `lg` breakpoints in theme.css. */
export const MEDIA_MD = '(min-width: 48rem)';
export const MEDIA_LG = '(min-width: 64rem)';
/** Mouse or trackpad as the primary pointer (as opposed to touch). */
export const MEDIA_FINE_POINTER = '(pointer: fine)';

/**
 * Global Ctrl/⌘ + key shortcut. Fires even while a text field has focus. While `enabled` is
 * false the key is left alone, so the browser keeps its own meaning for it.
 */
export function useModShortcut(key: string, handler: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== key.toLowerCase()) return;
      event.preventDefault();
      handler();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [key, handler, enabled]);
}

/** Popups that own Esc while they are open. Tooltips are not among them: they are hints. */
const ESC_OWNERS = '[role="dialog"],[role="menu"],[role="listbox"]';

/**
 * Esc for a surface that covers the page (workspace layer, fullscreen panel). One press closes
 * it even while a tooltip is showing: the listener runs in the capture phase because the
 * tooltip's own dismissal stops the event before it would bubble up to `window`. An open
 * dialog, menu or listbox keeps Esc for itself, and so does a text field that has content.
 */
export function useEscapeKey(handler: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector(ESC_OWNERS)) return;
      const target = event.target;
      if (
        (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
        target.value !== ''
      )
        return;
      event.preventDefault();
      handler();
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handler, enabled]);
}
