import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { t } from '../i18n';
import { mod } from '../lib/format';
import { useWatchedFocus } from '../chat/agentWatch';
import type { FocusSuggestion } from '../viewmodel';
import {
  createInteractionTracker,
  INTERACTION_IDLE_MS,
  type FollowMode,
  type InteractionTracker,
} from './follow';
import type { WorkspaceStoreApi } from './store';
import { useQuestionGrace } from './questionGrace';
import { useWorkspaceView } from './viewSuggestion';

/** The part of the workspace a suggestion would replace: typing, scrolling and focus in it hold. */
export const WORKSPACE_BODY_ATTRIBUTE = 'data-workspace-body';
const BODY_SELECTOR = `[${WORKSPACE_BODY_ATTRIBUTE}]`;

/** Follow shortcuts, with Ctrl/⌘ + Shift. Shown in tooltips and listed under `follow.shortcuts`. */
export const FOLLOW_SHORTCUTS = { pin: 'L', auto: 'K', fullscreen: 'E' } as const;

const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);

const inside = (node: EventTarget | null): boolean =>
  node instanceof Element && node.closest(BODY_SELECTOR) !== null;

const CONTROL_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="slider"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="tab"]',
].join(',');

/**
 * Focus that holds a change: on a control or a field inside the panel, where the user is about
 * to act. A click on the panel's text focuses the panel container itself (it is focusable for
 * the keyboard), and a focused button that leaves the page (the "Gönder" of an answered
 * question) leaves the focus on whatever held it: neither is the user at work, and neither
 * keeps the summary of a run that just ended behind a pill.
 */
export const holdsFocus = (node: EventTarget | null): boolean =>
  inside(node) && node instanceof Element && node.matches(CONTROL_SELECTOR);

const isEditable = (node: EventTarget | null): boolean =>
  node instanceof HTMLElement &&
  (node.isContentEditable ||
    node instanceof HTMLTextAreaElement ||
    node instanceof HTMLSelectElement ||
    (node instanceof HTMLInputElement &&
      !['button', 'checkbox', 'radio', 'range', 'submit'].includes(node.type)));

/**
 * The work behind the suggestion on screen is over when the view model, which only ever
 * suggests the most important thing still going on, now suggests something less important.
 */
export function shownIsDone(
  shown: { priority: number } | null,
  suggestion: FocusSuggestion | null,
): boolean {
  return shown !== null && suggestion !== null && suggestion.priority < shown.priority;
}

/**
 * A suggestion nobody watched happen: no live event carries it (`sourceSequence` is null, it
 * was read back after a reload) and it is of a passive kind (a draft, a plan, a summary). The
 * stored layout keeps the screen; the pill offers it.
 */
export function isQuiet(suggestion: FocusSuggestion | null): boolean {
  return suggestion !== null && suggestion.sourceSequence === null && suggestion.priority <= 50;
}

/** Listens to what the user's hands are doing, for as long as the returned stop is not called. */
export function watchInteraction(tracker: InteractionTracker, onMaybeIdle: () => void): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEditable(event.target)) {
      // Outside the workspace a plain Enter sends (the composer): the typing is over, and what
      // the message sets off may take the panel at once. Inside a panel it is a new line.
      if (event.key === 'Enter' && !event.shiftKey && !inside(event.target)) {
        tracker.submitted();
        onMaybeIdle();
      } else if (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Enter') {
        tracker.typed();
        onMaybeIdle();
      }
    } else if (SCROLL_KEYS.has(event.key) && inside(event.target)) {
      tracker.scrolled();
      onMaybeIdle();
    }
  };
  const onScroll = (event: Event) => {
    if (!inside(event.target)) return;
    tracker.scrolled();
    onMaybeIdle();
  };
  const onFocus = () => {
    tracker.setFocusInside(holdsFocus(document.activeElement));
    onMaybeIdle();
  };
  const passive = { capture: true, passive: true } as const;
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('wheel', onScroll, passive);
  window.addEventListener('touchmove', onScroll, passive);
  document.addEventListener('focusin', onFocus);
  document.addEventListener('focusout', onFocus);
  return () => {
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('wheel', onScroll, passive);
    window.removeEventListener('touchmove', onScroll, passive);
    document.removeEventListener('focusin', onFocus);
    document.removeEventListener('focusout', onFocus);
  };
}

function useModShiftShortcut(key: string, handler: () => void, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== key.toLowerCase()) return;
      event.preventDefault();
      handler();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [key, handler, enabled]);
}

const ANNOUNCE = {
  auto: 'follow.announce.auto',
  manual: 'follow.announce.manual',
  pinned: 'follow.announce.pinned',
} as const satisfies Record<FollowMode, string>;

/**
 * Connects a workspace to the view model: the suggestion of the conversation on screen goes
 * through the follow machine (`follow.ts`), which decides whether it takes the panel now,
 * waits for the user's hands, or waits to be asked for. Also the follow shortcuts.
 *
 * Returns the sentence to announce (`aria-live`): set only when the mode changes by an action
 * in this conversation, never on load or when another conversation comes on screen.
 */
export function useFollowController(store: WorkspaceStoreApi, enabled: boolean): string {
  const scope = useStore(store, (state) => state.scope);
  const conversationId = enabled ? scope : null;
  // Narrowed to the agent the user follows ("bu ajanı izle"), when there is one. FAZ 8 §10: with
  // the view it belongs to, or the Workspace Agent's fresh suggestion (`viewSuggestion.ts`).
  // K-451: a question pinned above the composer is answered there; it is not suggested here.
  // Unless no card comes for it in time: then it is suggested as before (`questionGrace.ts`).
  const { inChat, released } = useQuestionGrace(conversationId);
  const suggestion = useWorkspaceView(
    store,
    conversationId,
    useWatchedFocus(conversationId, inChat, released),
  ).focus;
  const tracker = useRef<InteractionTracker | null>(null);
  // Focus is asked of the page each time: an answered question's button leaves with the focus
  // and no `focusout`, and must not keep holding the panel.
  tracker.current ??= createInteractionTracker(Date.now, INTERACTION_IDLE_MS, () =>
    holdsFocus(document.activeElement),
  );
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [announcement, setAnnouncement] = useState('');
  const active = conversationId !== null;

  // Hands: a change that waited for them is applied once they are still.
  useEffect(() => {
    if (!active) return;
    const hands = tracker.current!;
    const check = () => {
      clearTimeout(timer.current);
      timer.current = undefined;
      const { follow, dispatchFollow } = store.getState();
      if (follow.pendingReason !== 'busy') return;
      if (hands.busy() === null) {
        dispatchFollow({ type: 'idle', shownDone: shownIsDone(follow.shown, follow.pending) });
        return;
      }
      // Typing or scrolling: checked again once it counts as over. Focus alone: the next focus
      // change checks again, and so does a slow look, for a focus that left with its element
      // (removed from the page without a `focusout`).
      const wait = hands.idleIn();
      timer.current = setTimeout(check, (wait ?? INTERACTION_IDLE_MS) + 20);
    };
    const stops = [
      watchInteraction(hands, check),
      store.subscribe((state, previous) => {
        if (state.follow.pendingReason === 'busy' && previous.follow.pendingReason !== 'busy') {
          check();
        }
      }),
    ];
    return () => {
      for (const stop of stops) stop();
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [store, active]);

  useEffect(() => {
    if (conversationId === null) return;
    const { follow, dispatchFollow } = store.getState();
    dispatchFollow({
      type: 'suggest',
      suggestion,
      busy: tracker.current!.busy() !== null,
      shownDone: shownIsDone(follow.shown, suggestion),
      quiet: isQuiet(suggestion),
    });
  }, [store, conversationId, suggestion]);

  useEffect(() => {
    setAnnouncement('');
    if (!active) return;
    return store.subscribe((state, previous) => {
      if (state.scope !== previous.scope || state.follow.mode === previous.follow.mode) return;
      setAnnouncement(t(ANNOUNCE[state.follow.mode]));
    });
  }, [store, active, scope]);

  const hasPanel = useStore(store, (state) => state.layout.activePanelId !== null);
  const togglePin = useCallback(() => {
    const state = store.getState();
    state.setPinned(state.follow.mode !== 'pinned');
  }, [store]);
  const returnToAuto = useCallback(() => store.getState().returnToAuto(), [store]);
  const toggleFullscreen = useCallback(() => store.getState().toggleFullscreen(), [store]);
  useModShiftShortcut(FOLLOW_SHORTCUTS.pin, togglePin, active && hasPanel);
  useModShiftShortcut(FOLLOW_SHORTCUTS.auto, returnToAuto, active);
  useModShiftShortcut(FOLLOW_SHORTCUTS.fullscreen, toggleFullscreen, enabled && hasPanel);

  return announcement;
}

/** A Ctrl/⌘ + Shift shortcut as text for the current platform ("⌘⇧L" / "Ctrl+Shift+L"). */
export const modShift = (key: string): string =>
  mod('').startsWith('⌘') ? `⌘⇧${key}` : `Ctrl+Shift+${key}`;
