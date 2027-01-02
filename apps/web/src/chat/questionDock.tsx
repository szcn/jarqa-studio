import { useCallback, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { openQuestionPanel } from '../workspace/draftsStore';
import {
  DOCK_MAX_HEIGHT,
  focusQuestionCard,
  NO_DOCK,
  QuestionDockContext,
  questionCardIn,
  usePinnedQuestions,
  useQuestionDock,
} from './questionDockContext';

/**
 * K-451: the OPEN agent question stands right above the composer (design 11), not somewhere up
 * in the conversation. The card is the one the conversation draws (`QuestionPart`): while its
 * question is open it is put into the dock and a single line is left in its place; once it is
 * answered or closed it is back where it was asked.
 */

/**
 * Wraps the conversation (the message list and the dock). `enabled` is false where there is no
 * composer to stand above (somebody else's conversation, read-only): the flow keeps its cards.
 * `conversationId`: whose questions are pinned while it is enabled (`usePinnedQuestions`);
 * `ready`: that conversation has been read, so the cards it has are on the page (a question
 * without one is given to the panel after a grace, `workspace/questionGrace.ts`).
 */
export function QuestionDockProvider({
  enabled,
  conversationId = null,
  ready = true,
  children,
}: {
  enabled: boolean;
  conversationId?: string | null;
  ready?: boolean;
  children: ReactNode;
}) {
  // Before anything is painted and before the workspace passes on a suggestion (an effect): a
  // question of this conversation must not take the panel for the moment in between.
  useLayoutEffect(() => {
    if (!enabled || conversationId === null) return;
    usePinnedQuestions.setState({ conversationId, ready });
    return () => {
      if (usePinnedQuestions.getState().conversationId === conversationId) {
        usePinnedQuestions.setState({ conversationId: null, ready: false });
      }
    };
  }, [enabled, conversationId, ready]);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const focus = useCallback(
    (questionId: string) => {
      const card = slot === null ? null : questionCardIn(slot, questionId);
      if (card === null) {
        // The person asked for the question: where there is no card, its panel has the form.
        openQuestionPanel(questionId);
        return;
      }
      card.scrollIntoView?.({ block: 'nearest' });
      focusQuestionCard(card);
    },
    [slot],
  );
  const state = useMemo(
    () => (enabled ? { slot, setSlot, focus } : NO_DOCK),
    [enabled, slot, focus],
  );
  return <QuestionDockContext.Provider value={state}>{children}</QuestionDockContext.Provider>;
}

/**
 * The dock: right above the composer, and before it in the focus order. It is an empty box
 * until an open question's card is put into it, and takes no room while it is empty.
 */
export function QuestionDock() {
  const { setSlot } = useQuestionDock();
  return (
    <section
      ref={setSlot}
      tabIndex={-1}
      aria-label={t('questions.dockLabel')}
      data-testid="question-dock"
      // A long question scrolls inside its card, whose buttons stay on screen; several open
      // questions scroll here, card by card. The composer stays put either way.
      className={cx(
        'flex flex-col gap-2 overflow-y-auto outline-none empty:hidden [&:not(:empty)]:mb-2',
        DOCK_MAX_HEIGHT,
      )}
    />
  );
}
