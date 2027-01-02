import type { FocusSuggestion } from '../viewmodel';

/*
 * Follow modes of the main panel (FAZ 5), as a pure state machine.
 *
 *   auto    the panel the events suggest comes to the front by itself
 *   manual  the user chose a tab: nothing changes by itself any more
 *   pinned  the user pinned the panel on screen: no suggestion replaces it, not even a question
 *
 * In `auto` a new suggestion replaces the one on screen only when its priority is at least as
 * high, or when the work behind the one on screen is over. While the user is typing, scrolling
 * or has focus inside the panel, the change waits (`pending`) and the workspace shows a
 * "Yeni: …" pill instead; nothing moves under the user's hands. In `manual` and `pinned` every
 * suggestion waits the same way until the user asks for it or returns to `auto`.
 *
 * K-451: a question pinned above the chat's composer is never a suggestion here (`view.ts`,
 * `questionsPinnedInChat`): nothing below changes for it, it simply does not arrive.
 *
 * A panel the user closed stays closed: in `auto` a later suggestion for the same subject (the
 * same draft, run or question in the same kind of panel) waits and is offered by the pill,
 * until the user asks for it or returns to `auto`. Another subject still takes the screen.
 */

export type FollowMode = 'auto' | 'manual' | 'pinned';

/** Why a suggestion is waiting instead of being on screen. */
export type PendingReason = 'busy' | 'priority' | 'mode' | 'quiet' | 'closed';

export interface ShownSuggestion {
  key: string;
  priority: number;
  /** #441: why it came forward (the suggestion's `reason`), said in the follow bar. */
  reason?: string;
}

export interface FollowState {
  mode: FollowMode;
  /** The suggestion `auto` last brought to the front. */
  shown: ShownSuggestion | null;
  /** The newest suggestion, whatever became of it. "Otomatiğe dön" shows this one. */
  latest: FocusSuggestion | null;
  /** A suggestion that was not applied; the pill offers it. */
  pending: FocusSuggestion | null;
  pendingReason: PendingReason | null;
  /**
   * The user closed the workspace while following: suggestions keep choosing the tab, but
   * nothing opens the workspace again until the user does.
   */
  dismissed: boolean;
  /** Subjects (`panelSubject`) whose panel the user closed while following. */
  closed: readonly string[];
}

const MAX_CLOSED = 24;

/** What a panel is about, whatever step of it is on screen: its kind and its draft, question or run. */
export function panelSubject(
  panel: string,
  target: { draftId?: string; questionId?: string; runId?: string },
): string {
  return `${panel}:${target.draftId ?? target.questionId ?? target.runId ?? ''}`;
}

export const initialFollow = (mode: FollowMode = 'auto'): FollowState => ({
  mode,
  shown: null,
  latest: null,
  pending: null,
  pendingReason: null,
  dismissed: false,
  closed: [],
});

/** Two suggestions are the same thing on screen when panel kind and target agree. */
export function suggestionKey(suggestion: Pick<FocusSuggestion, 'panel' | 'target'>): string {
  const target = Object.entries(suggestion.target)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join('&');
  return `${suggestion.panel}?${target}`;
}

export type FollowAction =
  /**
   * The view model's suggestion changed. `busy`: the user is typing, scrolling or has focus in
   * the panel. `shownDone`: the work behind the suggestion on screen is over.
   */
  | {
      type: 'suggest';
      suggestion: FocusSuggestion | null;
      busy: boolean;
      shownDone: boolean;
      /**
       * The suggestion is not news: it was read back (a reload), no live event made it. It is
       * offered, but the stored layout keeps the screen.
       */
      quiet?: boolean;
    }
  /** The user stopped typing / scrolling, or focus left the panel. */
  | { type: 'idle'; shownDone: boolean }
  /** The user chose a panel (a tab, a card's "open in workspace"). */
  | { type: 'select' }
  | { type: 'pin' }
  | { type: 'unpin' }
  /** "Otomatiğe dön": the current suggestion comes at once. */
  | { type: 'auto' }
  /** The pill: show the waiting suggestion now. */
  | { type: 'show' }
  /** The user closed the panel of this subject (`panelSubject`). */
  | { type: 'closed'; subject: string }
  | { type: 'dismissed'; value: boolean };

export interface FollowResult {
  state: FollowState;
  /** The suggestion to bring to the front now, if any. */
  open: FocusSuggestion | null;
}

const wait = (
  state: FollowState,
  pending: FocusSuggestion,
  pendingReason: PendingReason,
): FollowResult => ({ state: { ...state, pending, pendingReason }, open: null });

const bring = (state: FollowState, suggestion: FocusSuggestion): FollowResult => ({
  state: {
    ...state,
    shown: {
      key: suggestionKey(suggestion),
      priority: suggestion.priority,
      ...(suggestion.reason === '' ? {} : { reason: suggestion.reason }),
    },
    pending: null,
    pendingReason: null,
  },
  open: suggestion,
});

/** Whether `auto` may replace what is on screen with `suggestion`. */
export function mayReplace(
  shown: ShownSuggestion | null,
  suggestion: FocusSuggestion,
  shownDone: boolean,
): boolean {
  return shown === null || shownDone || suggestion.priority >= shown.priority;
}

function settle(
  state: FollowState,
  busy: boolean,
  shownDone: boolean,
  quiet = false,
): FollowResult {
  const suggestion = state.latest;
  if (suggestion === null || suggestion.kind === 'none') {
    // Nothing deserves the screen: the panel stays, and whatever comes next may replace it.
    return { state: { ...state, shown: null, pending: null, pendingReason: null }, open: null };
  }
  if (state.mode !== 'auto') return wait(state, suggestion, 'mode');
  if (state.shown !== null && state.shown.key === suggestionKey(suggestion)) {
    return { state: { ...state, pending: null, pendingReason: null }, open: null };
  }
  if (state.closed.includes(panelSubject(suggestion.panel, suggestion.target))) {
    return wait(state, suggestion, 'closed');
  }
  if (quiet) return wait(state, suggestion, 'quiet');
  if (!mayReplace(state.shown, suggestion, shownDone)) return wait(state, suggestion, 'priority');
  if (busy) return wait(state, suggestion, 'busy');
  return bring(state, suggestion);
}

export function followReduce(state: FollowState, action: FollowAction): FollowResult {
  switch (action.type) {
    case 'suggest':
      return settle(
        { ...state, latest: action.suggestion },
        action.busy,
        action.shownDone,
        action.quiet === true,
      );
    case 'idle':
      // Only what waited for the user's hands moves now; a mode or a priority still holds.
      if (state.mode !== 'auto' || state.pendingReason !== 'busy') return { state, open: null };
      return settle(state, false, action.shownDone);
    case 'select':
      return {
        state: {
          ...state,
          mode: 'manual',
          shown: null,
          pending: null,
          pendingReason: null,
        },
        open: null,
      };
    case 'pin':
      return { state: { ...state, mode: 'pinned' }, open: null };
    case 'unpin':
      return state.mode === 'pinned'
        ? { state: { ...state, mode: 'manual' }, open: null }
        : { state, open: null };
    case 'auto': {
      const next: FollowState = { ...state, mode: 'auto', dismissed: false, closed: [] };
      if (next.latest === null || next.latest.kind === 'none') {
        return { state: { ...next, shown: null, pending: null, pendingReason: null }, open: null };
      }
      // Asked for by the user: neither busy hands nor a priority holds it back.
      return bring(next, next.latest);
    }
    case 'show': {
      if (state.pending === null || state.mode === 'pinned') return { state, open: null };
      const subject = panelSubject(state.pending.panel, state.pending.target);
      return bring(
        state.closed.includes(subject)
          ? { ...state, closed: state.closed.filter((item) => item !== subject) }
          : state,
        state.pending,
      );
    }
    case 'closed': {
      if (state.mode !== 'auto' || state.closed.includes(action.subject)) {
        return { state, open: null };
      }
      // What was on screen is gone; the same subject may not bring itself back.
      return {
        state: {
          ...state,
          shown: null,
          closed: [...state.closed, action.subject].slice(-MAX_CLOSED),
        },
        open: null,
      };
    }
    case 'dismissed':
      return state.dismissed === action.value
        ? { state, open: null }
        : { state: { ...state, dismissed: action.value }, open: null };
  }
}

/** The pill is for a waiting suggestion that is not what the screen already shows. */
export function pillSuggestion(state: FollowState): FocusSuggestion | null {
  if (state.pending === null) return null;
  if (state.shown !== null && state.shown.key === suggestionKey(state.pending)) return null;
  return state.pending;
}

/** A question that could not take the screen: shown as a call beside the panel, never over it. */
export function waitingQuestion(state: FollowState): FocusSuggestion | null {
  return state.pending !== null && state.pending.kind === 'question' ? state.pending : null;
}

/* ---- Is the user busy? ---- */

/** How long after the last key or scroll the user still counts as typing / scrolling. */
export const INTERACTION_IDLE_MS = 1500;

export type BusyReason = 'typing' | 'scrolling' | 'focus';

export interface InteractionTracker {
  typed(): void;
  /** The text was sent: the user is no longer typing it. */
  submitted(): void;
  scrolled(): void;
  setFocusInside(inside: boolean): void;
  busy(): BusyReason | null;
  /** Ms until typing / scrolling counts as over; null when idle or when only focus holds. */
  idleIn(): number | null;
}

/**
 * `focusProbe`: asks where the focus is now. A focused element that leaves the page (the "Gönder"
 * button of a question once it is answered) takes the focus with it without any `focusout`, so
 * the last focus event may still say "inside" long after nothing there holds the focus. With a
 * probe, `busy()` trusts the probe; without one, the last `setFocusInside`.
 */
export function createInteractionTracker(
  now: () => number = Date.now,
  idleMs = INTERACTION_IDLE_MS,
  focusProbe?: () => boolean,
): InteractionTracker {
  let typedAt = -Infinity;
  let scrolledAt = -Infinity;
  let focusInside = false;
  return {
    typed: () => void (typedAt = now()),
    submitted: () => void (typedAt = -Infinity),
    scrolled: () => void (scrolledAt = now()),
    setFocusInside: (inside) => void (focusInside = inside),
    busy() {
      const time = now();
      if (time - typedAt < idleMs) return 'typing';
      if (time - scrolledAt < idleMs) return 'scrolling';
      if (focusProbe !== undefined) focusInside = focusProbe();
      return focusInside ? 'focus' : null;
    },
    idleIn() {
      const left = Math.max(typedAt, scrolledAt) + idleMs - now();
      return left > 0 ? left : null;
    },
  };
}
