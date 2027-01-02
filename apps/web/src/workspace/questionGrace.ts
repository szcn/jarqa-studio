import { useEffect, useRef } from 'react';
import { releaseQuestion, usePinnedQuestions } from '../chat/questionDockContext';
import { useOpenQuestionIds } from '../viewmodel';
import { questionsPinnedInChat } from './view';

/**
 * K-451: how long an open question may be without its card on the chat page before the panel
 * gets it. The card comes from a message part, and the part reaches the page by a read of its
 * own AFTER the event that told of the question, so for a moment every question looks as if it
 * had none: the panel must not jump for that moment (a part 300 ms late is ordinary). A question
 * asked while no reply is being written (a graph task's, `scheduler.ts`: no live sink) never
 * gets a part, and must not stay unseen: 1.5 s is long past any such read and still short for
 * somebody who waits for the question.
 */
export const QUESTION_DOCK_GRACE_MS = 1500;

/** The open questions the grace counts for: no card on the page, not given to the panel yet. */
export const questionsAwaitingCard = (
  open: readonly string[],
  docked: readonly string[],
  released: readonly string[],
): string[] => open.filter((id) => !docked.includes(id) && !released.includes(id));

/**
 * One clock per waiting question. `update` is told who waits now: a question that waits for the
 * whole grace is released (once); one that stops waiting (its card came, it was answered, the
 * page was left) has its clock thrown away, and starts from zero if it waits again.
 */
export function createQuestionGrace(
  release: (questionId: string) => void,
  graceMs: number = QUESTION_DOCK_GRACE_MS,
): { update(waiting: readonly string[]): void; stop(): void } {
  const clocks = new Map<string, ReturnType<typeof setTimeout>>();
  const update = (waiting: readonly string[]) => {
    for (const [questionId, clock] of clocks) {
      if (waiting.includes(questionId)) continue;
      clearTimeout(clock);
      clocks.delete(questionId);
    }
    for (const questionId of waiting) {
      if (clocks.has(questionId)) continue;
      clocks.set(
        questionId,
        setTimeout(() => {
          clocks.delete(questionId);
          release(questionId);
        }, graceMs),
      );
    }
  };
  return { update, stop: () => update([]) };
}

/**
 * K-451, for the follow controller: are the questions of the conversation the workspace follows
 * answered in the chat (`questionsPinnedInChat`), and which of them are not after all
 * (`released`). While the chat page is on screen and read, every open question of the
 * conversation that has no card there is given the grace; when it runs out the question is
 * released for good (`usePinnedQuestions`), and the focus suggests it like anywhere else.
 */
export function useQuestionGrace(conversationId: string | null): {
  inChat: boolean;
  released: readonly string[];
} {
  const pinned = usePinnedQuestions();
  const inChat = questionsPinnedInChat(pinned.conversationId, conversationId);
  const open = useOpenQuestionIds(inChat ? conversationId : null);
  const grace = useRef<ReturnType<typeof createQuestionGrace> | null>(null);
  grace.current ??= createQuestionGrace(releaseQuestion);
  // By content: the lists are new arrays whenever anything in the store changes.
  const waiting = (
    inChat && pinned.ready ? questionsAwaitingCard(open, pinned.docked, pinned.released) : []
  ).join('\n');
  useEffect(() => {
    grace.current!.update(waiting === '' ? [] : waiting.split('\n'));
  }, [waiting]);
  useEffect(() => () => grace.current!.stop(), []);
  return { inChat, released: pinned.released };
}
