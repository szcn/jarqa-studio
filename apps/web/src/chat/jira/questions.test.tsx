import { ConversationJiraContext, type JiraOpenQuestion } from '@studio/contracts';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { jiraKeys } from '../../api/jiraQueries';
import { queryClient } from '../../api/queries';
import { TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { answerCounts, answersOf, QuestionAnswer } from '../../jira/QuestionAnswer';
import { resetChat, seedConversation, userMessage } from '../../test/chat';
import { jiraCriterion, jiraIssue, jiraRead } from '../../test/jira';
import { useChat } from '../store';
import { JiraDerivedCriteria } from './JiraDerivedCriteria';
import { JiraQuestionsNotice, JiraRuleQuestions } from './JiraQuestions';

const answer = (
  questionId: string,
  userMessageId: string,
  text = 'staging',
  supersededAt: string | null = null,
) => ({
  questionId,
  issueKey: 'DEMO-3',
  answer: text,
  answeredBy: 'user' as const,
  answeredAt: '2026-12-19T10:00:00.000Z',
  userMessageId,
  supersededAt,
});

const question = (
  id: string,
  origin: 'agent' | 'server',
  text: string,
  kind: JiraOpenQuestion['kind'] = 'environment',
) => ({
  id,
  kind,
  text,
  criterionId: null,
  origin,
  quotes: [],
});

const QUESTIONS = [
  question('q-env', 'agent', 'Hangi ortamda koşulsun?'),
  question('q-rule', 'server', 'Kriter eksik: beklenen sonuç yazılmamış.'),
  question('q-rule-2', 'server', 'Yorum kriterle çelişiyor.'),
];

function seedContext(answers: object[] = [], questions = QUESTIONS) {
  const read = jiraRead('jr-1', { conversationId: 'c1', issue: jiraIssue('DEMO-3') });
  queryClient.setQueryData(
    jiraKeys.conversation('c1'),
    ConversationJiraContext.parse({
      conversationId: 'c1',
      focus: { connectionId: 'jc-1', issueKey: 'DEMO-3', readId: 'jr-1', setAt: read.readAt },
      read,
      proposals: [],
      questions,
      runs: [],
      analysis: null,
      answers,
      agentQuestionsAt: read.readAt,
    }),
  );
}

const GONE = '2026-12-19T11:00:00.000Z';

beforeEach(() => {
  resetChat();
  // K-180: the history is in the context; no message is read to learn it.
  vi.spyOn(api, 'getMessage');
});
afterEach(() => {
  expect(api.getMessage).not.toHaveBeenCalled();
  resetChat();
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('answersOf (K-180)', () => {
  it('takes the answer that is not superseded as the answer and the rest as history, oldest first', () => {
    const list = [
      answer('q-env', 'm-1', 'ilk', GONE),
      answer('q-rule', 'm-2', 'başka soru'),
      answer('q-env', 'm-3', 'ikinci', '2026-12-19T12:00:00.000Z'),
      answer('q-env', 'm-4', 'geçerli'),
    ];
    const state = answersOf(list, 'q-env');
    expect(state.current?.answer).toBe('geçerli');
    expect(state.superseded.map((entry) => entry.answer)).toEqual(['ilk', 'ikinci']);
    expect(answersOf(list, 'q-yok')).toEqual({ current: undefined, superseded: [] });
    expect(answersOf(list.slice(0, 1), 'q-env').current).toBeUndefined();
  });

  it('counts a question with only superseded answers as open', () => {
    const questions = [{ id: 'q-env' }, { id: 'q-rule' }, { id: 'q-rule-2' }];
    expect(
      answerCounts(questions, [answer('q-env', 'm-1', 'x', GONE), answer('q-rule', 'm-2')]),
    ).toEqual({ open: 2, superseded: 1 });
  });
});

describe('QuestionAnswer with a superseded answer (#190, K-180)', () => {
  it('stops saying "answered", shows the history struck through and takes a new answer', async () => {
    seedConversation([]);
    const send = vi.fn(async () => ({ ok: true as const }));
    useChat.setState({ send } as never);
    const user = userEvent.setup();
    const first = [answer('q-env', 'm-old', 'staging ortamında', GONE)];
    const view = render(
      <QuestionAnswer
        conversationId="c1"
        question={{ id: 'q-env' }}
        answers={first}
        testId="jira-chat-answer"
      />,
    );
    expect(screen.queryByTestId('jira-chat-answered')).toBeNull();
    const stale = screen.getByTestId('jira-chat-answer-superseded');
    expect(stale.textContent).toContain(t('jira.chat.answerSuperseded.title'));
    expect(stale.textContent).toContain(t('jira.chat.answerSuperseded.body'));
    expect(stale.textContent).not.toContain(t('jira.questions.answer.answered'));
    const history = within(stale).getAllByTestId('jira-chat-answer-history-item');
    expect(history).toHaveLength(1);
    expect(history[0]!.querySelector('s')?.textContent).toBe('staging ortamında');
    expect(history[0]!.textContent).toContain(
      t('jira.chat.answerSuperseded.endedAt', { time: formatDateTime(GONE) }),
    );

    // The server takes a new answer now: the form is back.
    await user.type(screen.getByTestId('jira-chat-answer-input'), 'hazırlık ortamında');
    await user.click(screen.getByTestId('jira-chat-answer-submit'));
    expect(send).toHaveBeenCalledWith({
      text: 'hazırlık ortamında',
      conversationId: 'c1',
      jiraQuestionId: 'q-env',
    });
    expect(await screen.findByTestId('jira-chat-answer-sent')).toBeTruthy();

    // Kept by the server: answered, with the earlier answer one click away.
    const second = [...first, answer('q-env', 'm-new', 'hazırlık ortamında')];
    const rerender = (answers: typeof second) =>
      view.rerender(
        <QuestionAnswer
          conversationId="c1"
          question={{ id: 'q-env' }}
          answers={answers}
          testId="jira-chat-answer"
        />,
      );
    rerender(second);
    const done = screen.getByTestId('jira-chat-answered');
    expect(done.textContent).toContain('hazırlık ortamında');
    expect(screen.queryByTestId('jira-chat-answer-superseded')).toBeNull();
    expect(within(done).getByTestId('jira-chat-answer-earlier').textContent).toContain(
      t('jira.chat.answerSuperseded.earlier', { count: 1 }),
    );

    // Superseded again: "sent" of the first round does not hide the form.
    rerender(second.map((entry) => ({ ...entry, supersededAt: entry.supersededAt ?? GONE })));
    expect(screen.getAllByTestId('jira-chat-answer-history-item')).toHaveLength(2);
    expect(screen.queryByTestId('jira-chat-answer-sent')).toBeNull();
    expect(screen.getByTestId('jira-chat-answer-input')).toBeTruthy();
  });

  it('keeps "answered" for a valid answer and shows no history it does not have', () => {
    seedConversation([userMessage('m-1', 'yanıt')]);
    render(
      <QuestionAnswer
        conversationId="c1"
        question={{ id: 'q-env' }}
        answers={[answer('q-env', 'm-1'), answer('q-other', 'm-2', 'x', GONE)]}
      />,
    );
    const done = screen.getByTestId('jira-question-answered');
    expect(done.textContent).toContain(t('jira.questions.answer.answered'));
    expect(screen.queryByTestId('jira-question-answer-earlier')).toBeNull();
  });
});

describe('JiraQuestionsNotice with a superseded answer (#190, K-180)', () => {
  it('counts the question as waiting again and says its answer was superseded', () => {
    seedConversation([]);
    seedContext([answer('q-env', 'm-old', 'staging', GONE)]);
    render(
      <TooltipProvider>
        <JiraQuestionsNotice conversationId="c1" />
      </TooltipProvider>,
    );
    const notice = screen.getByTestId('jira-chat-questions');
    expect(notice.dataset.open).toBe('1');
    expect(notice.dataset.superseded).toBe('1');
    expect(screen.getByTestId('jira-chat-questions-stale').textContent).toBe(
      t('jira.chat.answerSuperseded.someSuperseded', { count: 1 }),
    );
    expect(notice.textContent).not.toContain(t('jira.questions.chat.allAnswered'));
    expect(within(notice).getByTestId('jira-chat-answer-superseded')).toBeTruthy();
    expect(within(notice).getByTestId('jira-chat-answer-input')).toBeTruthy();
  });
});

describe('JiraDerivedCriteria (K-428)', () => {
  const derived = (count: number, explicit = 0) => {
    const criterion = (index: number, kind: 'explicit' | 'ai_suggested' | 'assumption') =>
      jiraCriterion(index + 1, {
        kind,
        text: kind === 'explicit' ? 'Kayıttaki kriter' : `Çıkarım <b>${index}</b>`,
        rationale: kind === 'explicit' ? null : 'Açıklamanın ilk cümlesi',
      });
    const read = jiraRead('jr-1', {
      conversationId: 'c1',
      criteria: Array.from({ length: explicit }, (_, i) => criterion(i + 50, 'explicit')),
    });
    queryClient.setQueryData(
      jiraKeys.conversation('c1'),
      ConversationJiraContext.parse({
        conversationId: 'c1',
        focus: {
          connectionId: 'jc-1',
          issueKey: read.issueKey,
          readId: 'jr-1',
          setAt: read.readAt,
        },
        read,
        proposals: Array.from({ length: count }, (_, i) =>
          criterion(i, i === 1 ? 'assumption' : 'ai_suggested'),
        ),
        questions: [],
        runs: [],
        analysis: null,
      }),
    );
  };

  it('shows what the agent derived at once, as plain text, with nothing to approve', () => {
    derived(3);
    render(<JiraDerivedCriteria conversationId="c1" />);
    const block = screen.getByTestId('jira-derived-criteria') as HTMLDetailsElement;
    expect(block.open).toBe(true);
    expect(block.textContent).toContain(t('jira.chat.derivedCriteria.none', { count: 3 }));
    const items = within(block).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toBe('Çıkarım <b>0</b>');
    expect(items[1]!.textContent).toContain(t('jira.chat.derivedCriteria.assumption'));
    expect(within(block).queryByRole('button')).toBeNull();
  });

  it('counts the ones it does not show and never repeats the criteria of the issue', () => {
    derived(10, 2);
    render(<JiraDerivedCriteria conversationId="c1" />);
    const block = screen.getByTestId('jira-derived-criteria');
    expect(block.textContent).toContain(t('jira.chat.derivedCriteria.added', { count: 10 }));
    expect(within(block).getAllByRole('listitem')).toHaveLength(8);
    expect(block.textContent).toContain(t('jira.chat.derivedCriteria.more', { count: 2 }));
    expect(block.textContent).not.toContain('Kayıttaki kriter');
  });

  it('is absent when the agent derived nothing', () => {
    derived(0, 2);
    const { container } = render(<JiraDerivedCriteria conversationId="c1" />);
    expect(container.innerHTML).toBe('');
  });
});

describe('JiraRuleQuestions (#192)', () => {
  it("lists only the rule's questions, closed, with how many wait", () => {
    seedContext([
      answer('q-rule', 'm-0', 'eski', GONE),
      answer('q-rule-2', 'm-1', 'yorum geçerli'),
    ]);
    seedConversation([userMessage('m-1', 'yanıt')]);
    render(<JiraRuleQuestions conversationId="c1" />);
    const block = screen.getByTestId('jira-rule-questions') as HTMLDetailsElement;
    expect(block.open).toBe(false);
    expect(block.dataset.open).toBe('1');
    expect(block.dataset.superseded).toBe('1');
    // The same drawing as the agent's questions and the panel: superseded, history, form.
    expect(within(block).getByTestId('jira-rule-answer-superseded')).toBeTruthy();
    expect(within(block).getByTestId('jira-rule-answer-input')).toBeTruthy();
    const summary = block.querySelector('summary')!;
    expect(summary.textContent).toContain(t('jira.chat.ruleQuestions.title', { count: 2 }));
    expect(summary.textContent).toContain(t('jira.chat.ruleQuestions.open', { count: 1 }));
    expect(within(block).getAllByTestId('jira-rule-question')).toHaveLength(2);
    expect(block.textContent).not.toContain('Hangi ortamda koşulsun?');
    // The answered one says so from the server's record.
    expect(within(block).getByTestId('jira-rule-answered').textContent).toContain('yorum geçerli');
  });

  it('K-428: a possible conflict is measured and reported, so it waits for nobody', () => {
    const conflict = question(
      'q-c',
      'server',
      'Bir yorum bu kriterle çelişiyor olabilir.',
      'conflict',
    );
    const shown = (questions: typeof QUESTIONS) => {
      seedContext([], questions);
      const view = render(<JiraRuleQuestions conversationId="c1" />);
      const block = screen.getByTestId('jira-rule-questions');
      const seen = {
        open: block.dataset.open,
        summary: block.querySelector('summary')!.textContent,
        rows: within(block).getAllByTestId('jira-rule-answer-input').length,
      };
      view.unmount();
      return seen;
    };
    // It is still listed and can still be answered.
    expect(shown([conflict])).toEqual({
      open: '0',
      summary: t('jira.chat.ruleQuestions.conflicts', { count: 1 }),
      rows: 1,
    });
    expect(shown([...QUESTIONS, conflict])).toEqual({
      open: '2',
      summary:
        t('jira.chat.ruleQuestions.title', { count: 3 }) +
        t('jira.chat.ruleQuestions.open', { count: 2 }),
      rows: 3,
    });
  });

  it("answers a rule question with the panel's control: the user's message, tied to the question", async () => {
    seedContext();
    seedConversation([]);
    const send = vi.fn(async () => ({ ok: true as const }));
    useChat.setState({ send } as never);
    const user = userEvent.setup();
    render(<JiraRuleQuestions conversationId="c1" />);
    const block = screen.getByTestId('jira-rule-questions');
    await user.click(block.querySelector('summary')!);
    const first = within(block).getAllByTestId('jira-rule-question')[0]!;
    await user.type(within(first).getByTestId('jira-rule-answer-input'), 'Beklenen: 200 döner');
    await user.dblClick(within(first).getByTestId('jira-rule-answer-submit'));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      text: 'Beklenen: 200 döner',
      conversationId: 'c1',
      jiraQuestionId: 'q-rule',
    });
    // Sent is not answered.
    expect(await within(first).findByTestId('jira-rule-answer-sent')).toBeTruthy();
  });

  it('is absent when the rule found nothing or the conversation has no focus issue', () => {
    const { container } = render(<JiraRuleQuestions conversationId="c1" />);
    expect(container.innerHTML).toBe('');
  });
});
