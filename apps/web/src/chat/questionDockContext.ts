import { createContext, useContext } from 'react';
import { create } from 'zustand';

/**
 * K-451: where the open question of the conversation on screen stands. Its own module: the
 * dock is drawn by the page, and a question card asks this.
 */
export interface QuestionDockState {
  /**
   * The dock's box, right above the composer; null where there is none (no composer: somebody
   * else's conversation; or outside the chat page). An open question's card is put into it.
   */
  slot: HTMLElement | null;
  /** The dock gives its box (a callback ref). */
  setSlot(slot: HTMLElement | null): void;
  /**
   * Moves the keyboard into the docked card of THAT question ("Soruya git"), and only into it:
   * with several cards in the dock a key must never land in another question's field (a
   * password typed into a plain answer goes to the chat). No card for it: its panel is opened.
   */
  focus(questionId: string): void;
}

/**
 * The card of a question under `root`: the element that carries its id and is not one of the
 * lines left in the conversation for a card that stands somewhere else.
 */
export function questionCardIn(root: ParentNode, questionId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    `[data-question-id="${CSS.escape(questionId)}"]:not([data-testid="question-line"], [data-testid="question-in-panel"])`,
  );
}

/** Puts the keyboard on the first control of a question's card; on the card itself without one. */
export function focusQuestionCard(card: HTMLElement): void {
  const control = card.querySelector<HTMLElement>(
    'input:not(:disabled), textarea:not(:disabled), button:not(:disabled)',
  );
  if (control !== null) {
    control.focus({ preventScroll: true });
    return;
  }
  card.tabIndex = -1;
  card.focus({ preventScroll: true });
}

/**
 * How tall the dock may be, and each card in it: a card never taller than the dock has its foot
 * (its action row) on screen without scrolling the dock; what is longer scrolls inside the card
 * (`questions/layout.tsx`). With several open questions the dock scrolls from card to card.
 */
export const DOCK_MAX_HEIGHT = 'max-h-[45vh]';

/**
 * The conversation whose open questions are pinned above its composer right now; null when no
 * chat page with a composer is on screen. The workspace asks this (`workspace/view.ts`): a
 * question that is answered in the chat does not bring its panel by itself.
 */
export const usePinnedQuestions = create<PinnedQuestions>(() => ({
  conversationId: null,
  ready: false,
  docked: [],
  released: [],
}));

export interface PinnedQuestions {
  conversationId: string | null;
  /** The conversation on that page has been read: the cards it has are on the page. */
  ready: boolean;
  /**
   * The questions that have a card on that page (`QuestionPart` says so for as long as it is
   * there): an open one of them stands in the dock. A question asked with no part in the
   * conversation (a graph task's, with no reply being written) is never among them.
   */
  docked: readonly string[];
  /**
   * The questions whose card did not come in time (`workspace/questionGrace.ts`): the panel got
   * them, for good. A card that arrives later does not take such a question back.
   */
  released: readonly string[];
}

/** Released ids remembered; the oldest is forgotten beyond this (its question is long closed). */
const MAX_RELEASED = 100;

/** A card of that question is on the chat page; the returned function takes the word back. */
export function dockQuestion(questionId: string): () => void {
  usePinnedQuestions.setState((state) => ({ docked: [...state.docked, questionId] }));
  return () =>
    usePinnedQuestions.setState((state) => {
      const at = state.docked.indexOf(questionId);
      return at === -1 ? state : { docked: state.docked.filter((_, index) => index !== at) };
    });
}

/** The question's card did not come in time: from now on the panel has it. */
export function releaseQuestion(questionId: string): void {
  usePinnedQuestions.setState((state) =>
    state.released.includes(questionId)
      ? state
      : { released: [...state.released, questionId].slice(-MAX_RELEASED) },
  );
}

export const NO_DOCK: QuestionDockState = { slot: null, setSlot: () => {}, focus: () => {} };
export const QuestionDockContext = createContext<QuestionDockState>(NO_DOCK);
export const useQuestionDock = () => useContext(QuestionDockContext);
