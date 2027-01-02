import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWatchedFocus } from '../chat/agentWatch';
import { dockQuestion, usePinnedQuestions } from '../chat/questionDockContext';
import { viewEvent } from '../test/viewmodel';
import { dispatchViewModel, resetViewModel } from '../viewmodel/store';
import { QUESTION_DOCK_GRACE_MS, useQuestionGrace } from './questionGrace';

/*
 * K-451: a question pinned above the composer is not suggested for the panel. A question that
 * has no card in the conversation (asked by a graph task while no reply is being written) cannot
 * be pinned: once the grace is over the panel gets it, as it did before. The view model and the
 * small store of the dock are the real ones; only the clock is the test's.
 */

/** What the follow controller does: the grace, then the focus it asks the view model for. */
function Probe({ conversationId = 'c1' }: { conversationId?: string | null }) {
  const grace = useQuestionGrace(conversationId);
  const focus = useWatchedFocus(conversationId, grace.inChat, grace.released);
  return <output data-testid="focus">{focus?.target.questionId ?? focus?.kind ?? 'none'}</output>;
}
const suggested = () => screen.getByTestId('focus').textContent;

function ask(questionId: string, sequence: number): void {
  act(() => {
    dispatchViewModel({
      type: 'event',
      event: viewEvent(sequence, {
        type: 'question.asked',
        sessionId: 'c1',
        runId: `agent-run-${questionId}`,
        agentId: 'ornek-ui-ajani',
        payload: { questionId, conversationId: 'c1', messageId: 'a1', testRunId: null },
      }),
    });
  });
}
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
/** The chat page of c1 is on screen, with a composer, and has been read. */
const openChat = (ready = true) =>
  act(() => usePinnedQuestions.setState({ conversationId: 'c1', ready }));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetViewModel();
  usePinnedQuestions.setState({ conversationId: null, ready: false, docked: [], released: [] });
});

describe('the grace of a question that is not pinned in the chat (K-451)', () => {
  it('an open question with no card in the conversation is suggested for the panel again once the grace is over', () => {
    render(<Probe />);
    openChat();
    ask('q1', 1);
    // Its card may still be on its way: the panel does not jump yet.
    expect(suggested()).toBe('none');
    pass(QUESTION_DOCK_GRACE_MS - 1);
    expect(suggested()).toBe('none');
    pass(1);
    expect(suggested()).toBe('q1');
    expect(usePinnedQuestions.getState().released).toEqual(['q1']);
  });

  it('a question whose card arrives 300 ms late is answered in the chat: the panel does not switch', () => {
    render(<Probe />);
    openChat();
    ask('q1', 1);
    pass(300);
    let undock = () => {};
    act(() => {
      undock = dockQuestion('q1');
    });
    pass(10 * QUESTION_DOCK_GRACE_MS);
    expect(suggested()).toBe('none');
    expect(usePinnedQuestions.getState().released).toEqual([]);
    // The card leaves the page (the list was drawn again): the grace starts over, from zero.
    act(() => undock());
    pass(QUESTION_DOCK_GRACE_MS - 1);
    expect(suggested()).toBe('none');
  });

  it('a card that arrives after the grace does not take the question back: the panel keeps it', () => {
    render(<Probe />);
    openChat();
    ask('q1', 1);
    pass(QUESTION_DOCK_GRACE_MS);
    expect(suggested()).toBe('q1');
    act(() => void dockQuestion('q1'));
    pass(10 * QUESTION_DOCK_GRACE_MS);
    expect(suggested()).toBe('q1');
  });

  it('only the question without a card is released; the one pinned beside it stays in the chat', () => {
    render(<Probe />);
    openChat();
    act(() => void dockQuestion('q1'));
    ask('q1', 1);
    ask('q2', 2);
    pass(QUESTION_DOCK_GRACE_MS);
    // q1 was asked first and would come first in the table: it is pinned, so q2 is suggested.
    expect(suggested()).toBe('q2');
    expect(usePinnedQuestions.getState().released).toEqual(['q2']);
  });

  it('does not count while the conversation is still being read', () => {
    render(<Probe />);
    openChat(false);
    ask('q1', 1);
    pass(10 * QUESTION_DOCK_GRACE_MS);
    expect(suggested()).toBe('none');
    // Read: the cards it has are on the page now; the grace starts here.
    openChat();
    pass(QUESTION_DOCK_GRACE_MS - 1);
    expect(suggested()).toBe('none');
    pass(1);
    expect(suggested()).toBe('q1');
  });

  it('without a chat page nothing is pinned: the question is suggested at once, and nothing is released', () => {
    render(<Probe />);
    ask('q1', 1);
    expect(suggested()).toBe('q1');
    expect(usePinnedQuestions.getState().released).toEqual([]);
  });
});
