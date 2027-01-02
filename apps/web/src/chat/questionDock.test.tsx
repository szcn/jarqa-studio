import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { definitionKeys } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import { questionsApi } from '../api/questions';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../test/chat';
import { agentQuestion, agentSummary } from '../test/definitions';
import { environmentQuestion, secretQuestion } from '../test/runs';
import { useWorkspace } from '../workspace/store';
import { MessageList } from './MessageList';
import { QuestionDock, QuestionDockProvider } from './questionDock';
import { DOCK_MAX_HEIGHT, usePinnedQuestions } from './questionDockContext';

/*
 * K-451: an OPEN question stands above the composer; where it was asked a single line is left.
 * Answered or closed, the card is back in the flow. The connection is not up in these tests:
 * the cache holds what the server would have answered.
 */
const seedQuestion = (question: ReturnType<typeof agentQuestion>) =>
  queryClient.setQueryData(definitionKeys.question(question.id), question);
const seedAgents = () =>
  queryClient.setQueryData(definitionKeys.agentList(null), {
    items: [agentSummary('ornek-ajan', { name: 'Örnek ajan' })],
    tools: [],
    defaultAgentId: 'ornek-ajan',
  });

const u1 = userMessage('u1', 'Girişi test et');
const reply = assistantMessage('a1', 'Bir sorum var', {
  parts: [
    { type: 'text', text: 'Bir sorum var' },
    { type: 'question', questionId: 'q1' },
  ],
});

/** The page's order: the conversation, then the dock, then the composer. */
function mount(enabled = true) {
  render(
    <TooltipProvider>
      <QuestionDockProvider enabled={enabled}>
        <MessageList conversationId="c1" onRetryPending={() => {}} onDiscardPending={() => {}} />
        <QuestionDock />
        <textarea id="composer-input" data-testid="composer-input" />
      </QuestionDockProvider>
    </TooltipProvider>,
  );
  return { user: userEvent.setup() };
}
const flow = () => within(screen.getByTestId('message-list'));
const dock = () => within(screen.getByTestId('question-dock'));

afterEach(() => {
  resetChat();
  queryClient.clear();
  useWorkspace.getState().reset();
  usePinnedQuestions.setState({ conversationId: null, ready: false, docked: [], released: [] });
  vi.restoreAllMocks();
});

describe('the open question above the composer (K-451)', () => {
  it('open: the card is in the dock, before the composer; the flow holds one line, not the question', () => {
    seedAgents();
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    mount();
    const card = dock().getByTestId('question');
    expect(card.getAttribute('data-status')).toBe('open');
    expect(card.getAttribute('data-placement')).toBe('dock');
    expect(card.className).toContain('bg-ai-surface');
    expect(card.textContent).toContain('Hangi ortam test edilecek?');
    expect(dock().getByTestId('question-answer')).toBeTruthy();
    // One card on the page; in the flow a line that names who asked and where the card is.
    expect(screen.getAllByTestId('question')).toHaveLength(1);
    const line = flow().getByTestId('question-line');
    expect(line.textContent).toContain(t('questions.docked', { agent: 'Örnek ajan' }));
    expect(line.textContent).not.toContain('Hangi ortam test edilecek?');
    expect(flow().queryByTestId('question-answer')).toBeNull();
    // Focus order follows the document: the line, the card, then the composer.
    const order = (a: Element, b: Element) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(order(line, card)).toBe(true);
    expect(order(card, screen.getByTestId('composer-input'))).toBe(true);
  });

  it('"Soruya git" moves the keyboard into the card', async () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    const { user } = mount();
    await user.click(flow().getByTestId('question-line-go'));
    expect(screen.getByTestId('question-dock').contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(screen.getByTestId('question-dock'));
  });

  /** Two open questions of one reply: q1 of text and choices, q2 a hidden input. */
  function seedTwo() {
    seedQuestion(agentQuestion('q1'));
    seedQuestion(secretQuestion('q2', { testRunId: null }));
    seedConversation([
      u1,
      assistantMessage('a1', 'İki sorum var', {
        parts: [
          { type: 'question', questionId: 'q1' },
          { type: 'question', questionId: 'q2' },
        ],
      }),
    ]);
  }
  const cardOf = (questionId: string) =>
    document.querySelector<HTMLElement>(
      `[data-testid="question"][data-question-id="${questionId}"]`,
    )!;
  const lineGo = (questionId: string) =>
    within(
      document.querySelector<HTMLElement>(
        `[data-testid="question-line"][data-question-id="${questionId}"]`,
      )!,
    ).getByTestId('question-line-go');

  it('G1: with two open questions "Soruya git" puts the keyboard into the card of ITS question, in both directions', async () => {
    seedTwo();
    const { user } = mount();
    // The line of the hidden input: the password field, never the text field of the other card.
    await user.click(lineGo('q2'));
    expect(cardOf('q2').contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(within(cardOf('q2')).getByTestId('secret-input'));
    await user.keyboard('Gizli-1!');
    expect((within(cardOf('q2')).getByTestId('secret-input') as HTMLInputElement).value).toBe(
      'Gizli-1!',
    );
    expect((within(cardOf('q1')).getByTestId('question-free') as HTMLTextAreaElement).value).toBe(
      '',
    );
    // And the line of the text question: its own card, not the password field.
    await user.click(lineGo('q1'));
    expect(cardOf('q1').contains(document.activeElement)).toBe(true);
    expect(cardOf('q2').contains(document.activeElement)).toBe(false);
  });

  it('G3: answered while another question is open: the keyboard goes to that question’s card, not to the composer', async () => {
    seedTwo();
    mount();
    act(() => {
      seedQuestion(agentQuestion('q1', { status: 'answered', answerMessageId: 'u2' }));
    });
    await waitFor(() => expect(cardOf('q1').getAttribute('data-placement')).toBe('flow'));
    expect(cardOf('q2').contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(screen.getByTestId('composer-input'));
  });

  /** Open questions of one reply, docked in this order. */
  function seedOpen(...questions: ReturnType<typeof agentQuestion>[]) {
    for (const question of questions) seedQuestion(question);
    seedConversation([
      u1,
      assistantMessage('a1', 'Sorularım var', {
        parts: questions.map((question) => ({
          type: 'question' as const,
          questionId: question.id,
        })),
      }),
    ]);
  }
  const hidden = (id: string, status: 'open' | 'answered' = 'open') =>
    secretQuestion(id, { testRunId: null, status });
  const plain = (id: string, status: 'open' | 'answered' = 'open') =>
    agentQuestion(id, status === 'open' ? {} : { status, answerMessageId: 'u2' });
  const answer = async (question: ReturnType<typeof agentQuestion>) => {
    act(() => {
      seedQuestion(question);
    });
    await waitFor(() => expect(cardOf(question.id).getAttribute('data-placement')).toBe('flow'));
  };
  const freeText = (questionId: string) =>
    within(cardOf(questionId)).getByTestId('question-free') as HTMLTextAreaElement;

  it('K5: a hidden input answered while a question of text waits: the keyboard stays on the answered card, the rest of the password does not land in the other question', async () => {
    seedOpen(plain('q1'), hidden('q2'));
    const { user } = mount();
    await answer(hidden('q2', 'answered'));
    expect(document.activeElement).toBe(cardOf('q2'));
    expect(cardOf('q1').contains(document.activeElement)).toBe(false);
    // Whoever was still typing the value types it nowhere.
    await user.keyboard('Gizli-1!');
    expect(freeText('q1').value).toBe('');
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('');
    expect(document.body.innerHTML).not.toContain('Gizli-1!');
  });

  it('K5: a hidden input answered while another hidden input waits: the keyboard goes into that one’s masked field', async () => {
    seedOpen(hidden('q1'), hidden('q2'));
    mount();
    await answer(hidden('q1', 'answered'));
    const field = within(cardOf('q2')).getByTestId('secret-input') as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    expect(field.type).toBe('password');
  });

  it('K5: a hidden input answered, a question of text first and a hidden one after it: it stays; no card is skipped', async () => {
    seedOpen(hidden('q0'), plain('q1'), hidden('q2'));
    mount();
    await answer(hidden('q0', 'answered'));
    expect(document.activeElement).toBe(cardOf('q0'));
    expect(cardOf('q1').contains(document.activeElement)).toBe(false);
    expect(cardOf('q2').contains(document.activeElement)).toBe(false);
  });

  it('K5: a question of text answered while a hidden input waits: the keyboard goes into its masked field (as before)', async () => {
    seedOpen(plain('q1'), hidden('q2'));
    mount();
    await answer(plain('q1', 'answered'));
    expect(document.activeElement).toBe(within(cardOf('q2')).getByTestId('secret-input'));
  });

  it('K5: a question of text answered while another question of text waits: that question’s card (as before)', async () => {
    seedOpen(plain('q1'), plain('q2'));
    mount();
    await answer(plain('q1', 'answered'));
    expect(cardOf('q2').contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(screen.getByTestId('composer-input'));
  });

  it('K5: every card says whether it asks for a hidden input, without saying anything about a value', () => {
    seedOpen(plain('q1'), hidden('q2'));
    mount();
    expect(cardOf('q1').hasAttribute('data-secret')).toBe(false);
    expect(cardOf('q2').getAttribute('data-secret')).toBe('true');
  });

  it('G3: a hidden input answered from the dock leaves the keyboard on its own card, so the next keys cannot land in the chat', async () => {
    seedQuestion(secretQuestion('q1', { testRunId: null }));
    seedConversation([u1, reply]);
    const { user } = mount();
    act(() => {
      seedQuestion(secretQuestion('q1', { testRunId: null, status: 'answered' }));
    });
    await waitFor(() => expect(cardOf('q1').getAttribute('data-placement')).toBe('flow'));
    expect(document.activeElement).toBe(cardOf('q1'));
    // Its ring (the design system's, for whoever uses the keyboard) is drawn inside the card's
    // edge, where neither the dock nor the conversation can cut it off.
    expect(cardOf('q1').className).toContain('focus-visible:-outline-offset-2');
    await user.keyboard('Gizli-1!');
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('');
  });

  it('G3: a question of text answered from the dock, nothing else open: the composer, as before', async () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    mount();
    act(() => {
      seedQuestion(agentQuestion('q1', { status: 'answered', answerMessageId: 'u2' }));
    });
    await waitFor(() => expect(cardOf('q1').getAttribute('data-placement')).toBe('flow'));
    expect(document.activeElement).toBe(screen.getByTestId('composer-input'));
  });

  it('G5: a card in the dock with something typed in it does not leave for the panel; the value stays in its field', async () => {
    seedQuestion(secretQuestion('q1', { testRunId: null }));
    // Released earlier (no card came in time), and the person closed the panel's tab since.
    usePinnedQuestions.setState({ released: ['q1'] });
    seedConversation([u1, reply]);
    const { user } = mount();
    await user.type(dock().getByTestId('secret-input'), 'Gizli-1!');
    // The question's tab is opened again (the follow machine, or the person).
    act(
      () =>
        void useWorkspace
          .getState()
          .addPanel('user_input_request', { questionId: 'q1' }, undefined, { by: 'auto' }),
    );
    expect(flow().queryByTestId('question-in-panel')).toBeNull();
    expect((dock().getByTestId('secret-input') as HTMLInputElement).value).toBe('Gizli-1!');
    // The value is the field's own and nowhere else: not in the markup, not in the small store.
    expect(document.body.innerHTML).not.toContain('Gizli-1!');
    expect(JSON.stringify(usePinnedQuestions.getState())).not.toContain('Gizli-1!');
  });

  it('G5: with nothing typed the card does leave for the panel (one form on the page)', () => {
    seedQuestion(secretQuestion('q1', { testRunId: null }));
    usePinnedQuestions.setState({ released: ['q1'] });
    seedConversation([u1, reply]);
    mount();
    expect(dock().getByTestId('secret-input')).toBeTruthy();
    act(
      () =>
        void useWorkspace
          .getState()
          .addPanel('user_input_request', { questionId: 'q1' }, undefined, { by: 'auto' }),
    );
    expect(flow().getByTestId('question-in-panel')).toBeTruthy();
    expect(screen.queryByTestId('secret-input')).toBeNull();
  });

  it('answered: the dock lets go and the card is back where it was asked', async () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    mount();
    expect(flow().getByTestId('question-line')).toBeTruthy();
    // What the server says once the answer was taken (`question.answered` re-reads it).
    act(() => {
      seedQuestion(agentQuestion('q1', { status: 'answered', answerMessageId: 'u2' }));
    });
    await waitFor(() =>
      expect(flow().getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    expect(flow().getByTestId('question').getAttribute('data-placement')).toBe('flow');
    expect(flow().queryByTestId('question-line')).toBeNull();
    expect(screen.getAllByTestId('question')).toHaveLength(1);
    expect(screen.getByTestId('question-dock').children).toHaveLength(0);
  });

  it('closed from the dock without an answer: back in the flow as well', async () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    const dismiss = vi
      .spyOn(questionsApi, 'dismiss')
      .mockResolvedValue(agentQuestion('q1', { status: 'dismissed' }));
    const { user } = mount();
    await user.click(dock().getByTestId('question-dismiss'));
    await waitFor(() =>
      expect(flow().getByTestId('question').getAttribute('data-status')).toBe('dismissed'),
    );
    expect(dismiss).toHaveBeenCalledWith('q1');
    expect(flow().queryByTestId('question-line')).toBeNull();
    expect(screen.getByTestId('question-dock').children).toHaveLength(0);
  });

  it('without a composer (somebody else’s conversation) the question stays a card in the flow', () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    render(
      <TooltipProvider>
        <QuestionDockProvider enabled={false}>
          <MessageList conversationId="c1" onRetryPending={() => {}} onDiscardPending={() => {}} />
        </QuestionDockProvider>
      </TooltipProvider>,
    );
    expect(flow().getByTestId('question').getAttribute('data-status')).toBe('open');
    expect(flow().queryByTestId('question-line')).toBeNull();
  });

  it('a conversation without a question: the dock is an empty box that takes no room', () => {
    seedConversation([u1, assistantMessage('a0', 'Merhaba')]);
    mount();
    const box = screen.getByTestId('question-dock');
    expect(box.children).toHaveLength(0);
    expect(box.className).toContain('empty:hidden');
  });

  /** Every kind of card the dock can hold, with a button of its action row. */
  const KINDS = [
    {
      name: 'a question of text and choices',
      question: agentQuestion('q1'),
      button: 'question-answer',
    },
    {
      name: 'a hidden input',
      question: secretQuestion('q1', { testRunId: null }),
      button: 'question-answer',
    },
    {
      name: 'an environment approval',
      question: environmentQuestion('q1'),
      button: 'environment-deny',
    },
    {
      name: 'a save approval',
      question: agentQuestion('q1', {
        questions: [
          {
            id: 'onay',
            text: 'Taslağı kaydedeyim mi?',
            options: ['Kaydet', 'Kaydetme'],
            multiple: false,
            kind: 'text',
            approval: { kind: 'skill', draftId: 'draft-skill', name: 'ornek-skill', iteration: 2 },
          },
        ],
      }),
      button: 'save-approval-decline',
    },
  ] as const;

  it.each(KINDS)(
    'the action row is not in the part that scrolls: $name',
    async ({ question, button }) => {
      seedQuestion(question);
      seedConversation([u1, reply]);
      mount();
      const card = dock().getByTestId('question');
      // The card is never taller than the dock, so its foot is on screen without scrolling.
      expect(screen.getByTestId('question-dock').className).toContain(DOCK_MAX_HEIGHT);
      expect(card.className).toContain(DOCK_MAX_HEIGHT);
      expect(card.className).toContain('group/question');
      const body = within(card).getByTestId('question-body');
      const actions = within(card).getByTestId('question-actions');
      // Long content scrolls inside the card; the buttons are below it and do not shrink.
      expect(body.className).toContain('group-data-[placement=dock]/question:overflow-y-auto');
      expect(body.contains(actions)).toBe(false);
      expect(actions.className).toContain('shrink-0');
      expect(actions.contains(await within(card).findByTestId(button))).toBe(true);
      expect(body.querySelector('button[type="submit"]')).toBeNull();
      // The two are the only parts of the card's own column, in this order.
      expect(body.parentElement).toBe(actions.parentElement);
      expect([...body.parentElement!.children]).toEqual([body, actions]);
    },
  );

  it('with several open questions each card is at most as tall as the dock: the first one’s buttons are on screen', () => {
    seedQuestion(agentQuestion('q1'));
    seedQuestion(secretQuestion('q2', { testRunId: null }));
    seedConversation([
      u1,
      assistantMessage('a1', 'İki sorum var', {
        parts: [
          { type: 'question', questionId: 'q1' },
          { type: 'question', questionId: 'q2' },
        ],
      }),
    ]);
    mount();
    const cards = dock().getAllByTestId('question');
    expect(cards.map((card) => card.getAttribute('data-question-id'))).toEqual(['q1', 'q2']);
    for (const card of cards) {
      expect(card.className).toContain(DOCK_MAX_HEIGHT);
      expect(card.className).toContain('shrink-0');
      expect(within(card).getAllByTestId('question-actions')).toHaveLength(1);
    }
  });

  it('says which conversation’s questions are pinned, for as long as its dock is there (the workspace asks)', () => {
    const page = (enabled: boolean, conversationId: string | null) => (
      <QuestionDockProvider enabled={enabled} conversationId={conversationId}>
        <QuestionDock />
      </QuestionDockProvider>
    );
    const pinned = () => usePinnedQuestions.getState().conversationId;
    expect(pinned()).toBeNull();
    const { rerender, unmount } = render(page(true, 'c1'));
    expect(pinned()).toBe('c1');
    rerender(page(true, 'c2'));
    expect(pinned()).toBe('c2');
    // No composer (somebody else's conversation): nothing is pinned.
    rerender(page(false, 'c2'));
    expect(pinned()).toBeNull();
    rerender(page(true, 'c2'));
    expect(pinned()).toBe('c2');
    // Another page: the chat page is gone, and so is the pin.
    unmount();
    expect(pinned()).toBeNull();
  });

  it('tells the workspace which questions have a card on the page, for as long as they have', () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    const docked = () => usePinnedQuestions.getState().docked;
    expect(docked()).toEqual([]);
    const { unmount } = render(
      <TooltipProvider>
        <QuestionDockProvider enabled conversationId="c1">
          <MessageList conversationId="c1" onRetryPending={() => {}} onDiscardPending={() => {}} />
          <QuestionDock />
        </QuestionDockProvider>
      </TooltipProvider>,
    );
    expect(docked()).toEqual(['q1']);
    expect(usePinnedQuestions.getState()).toMatchObject({ conversationId: 'c1', ready: true });
    unmount();
    expect(docked()).toEqual([]);
  });

  it('a card that arrives after the panel was given the question: the form is not drawn a second time', async () => {
    seedAgents();
    seedQuestion(agentQuestion('q1'));
    // The grace ran out before the card came (`workspace/questionGrace.ts`) and the panel has
    // the question's tab.
    usePinnedQuestions.setState({ released: ['q1'] });
    const panelId = useWorkspace
      .getState()
      .addPanel('user_input_request', { questionId: 'q1' }, undefined, { by: 'auto' })!;
    seedConversation([u1, reply]);
    const { user } = mount();
    // No card, no field, nothing above the composer: one line that says where the question is.
    expect(screen.queryByTestId('question')).toBeNull();
    expect(screen.queryByTestId('question-answer')).toBeNull();
    expect(screen.getByTestId('question-dock').childElementCount).toBe(0);
    const line = flow().getByTestId('question-in-panel');
    expect(line.textContent).toContain(t('questions.inPanel', { agent: 'Örnek ajan' }));
    // Another tab came in front meanwhile: the line's button brings the question's tab back.
    useWorkspace.getState().addPanel('test_plan', { draftId: 'd1' }, undefined, { by: 'user' });
    expect(useWorkspace.getState().layout.activePanelId).not.toBe(panelId);
    await user.click(within(line).getByTestId('question-in-panel-go'));
    expect(useWorkspace.getState().layout.activePanelId).toBe(panelId);
    expect(
      useWorkspace.getState().layout.panels.filter((panel) => panel.kind === 'user_input_request'),
    ).toHaveLength(1);
    // The person closes that tab: the card stands above the composer like any other.
    act(() => useWorkspace.getState().closePanel(panelId));
    expect(flow().queryByTestId('question-in-panel')).toBeNull();
    expect(dock().getByTestId('question-answer')).toBeTruthy();
    expect(screen.getAllByTestId('question')).toHaveLength(1);
  });

  it('the card is moved, not drawn again: what was typed in the dock is still in it afterwards', async () => {
    seedAgents();
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    const { user } = mount();
    const card = dock().getByTestId('question');
    await user.type(dock().getByTestId('question-free'), 'Kayıt akışı kapsam dışı');
    // The server says the question is still open after a re-read: nothing moves, nothing is lost.
    act(() => {
      seedQuestion({ ...agentQuestion('q1') });
    });
    expect((dock().getByTestId('question-free') as HTMLTextAreaElement).value).toBe(
      'Kayıt akışı kapsam dışı',
    );
    act(() => {
      seedQuestion(agentQuestion('q1', { status: 'dismissed' }));
    });
    await waitFor(() => expect(flow().getByTestId('question')).toBe(card));
    expect(card.getAttribute('data-status')).toBe('dismissed');
  });
});
