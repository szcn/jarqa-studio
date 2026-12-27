import {
  JIRA_QUESTION_ANSWER_MAX,
  type JiraOpenQuestion,
  type JiraQuestionAnswer,
} from '@studio/contracts';
import { CheckCircle2, History } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { jiraKeys } from '../api/jiraQueries';
import { queryClient } from '../api/queries';
import { selectSendBlock, useChat } from '../chat/store';
import { Button, Textarea } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';

export interface QuestionAnswers {
  /** The answer that answers the question now (`supersededAt: null`); at most one (K-180). */
  current: JiraQuestionAnswer | undefined;
  /** The answers whose message was edited and sent again, oldest first: history only. */
  superseded: readonly JiraQuestionAnswer[];
}

/**
 * One question's answers out of `ConversationJiraContext.answers` (K-180). The list carries the
 * superseded ones too, oldest first; a question is answered only by an answer that is not
 * superseded. Nothing else is asked of the server.
 */
export function answersOf(
  answers: readonly JiraQuestionAnswer[],
  questionId: string,
): QuestionAnswers {
  const mine = answers.filter((answer) => answer.questionId === questionId);
  return {
    current: mine.findLast((answer) => answer.supersededAt === null),
    superseded: mine.filter((answer) => answer.supersededAt !== null),
  };
}

/** How many of `questions` have a valid answer, and how many only superseded ones. */
export function answerCounts(
  questions: readonly Pick<JiraOpenQuestion, 'id'>[],
  answers: readonly JiraQuestionAnswer[],
): { open: number; superseded: number } {
  const states = questions.map((question) => answersOf(answers, question.id));
  return {
    open: states.filter((state) => state.current === undefined).length,
    superseded: states.filter((state) => state.current === undefined && state.superseded.length > 0)
      .length,
  };
}

/** The answers that no longer count, struck through, each with when it was given and ended. */
function AnswerHistory({
  answers,
  testId,
}: {
  answers: readonly JiraQuestionAnswer[];
  testId: string;
}) {
  return (
    <ol className="flex min-w-0 flex-col gap-1" data-testid={testId} data-count={answers.length}>
      {answers.map((answer) => (
        <li
          key={answer.userMessageId}
          className="min-w-0 text-xs break-words whitespace-pre-wrap text-fg-muted"
          data-testid={`${testId}-item`}
          data-message-id={answer.userMessageId}
        >
          {t('jira.chat.answerSuperseded.previous', { time: formatDateTime(answer.answeredAt) })}{' '}
          <s>{answer.answer}</s>
          {answer.supersededAt === null ? null : (
            <>
              {' · '}
              {t('jira.chat.answerSuperseded.endedAt', {
                time: formatDateTime(answer.supersededAt),
              })}
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

/**
 * E-02 (K-150, K-180): the answer to one open question of a conversation's Jira issue, drawn
 * the same in the Jira panel and in the conversation's cards. Everything shown is the server's
 * record (`ConversationJiraContext.answers`):
 * - a valid answer: "Yanıtlandı" with who and when (and, closed, the earlier answers);
 * - only superseded answers (their message was edited and sent again): "Yanıt geçersiz kaldı",
 *   the history struck through, and the form again, since the server takes a new answer;
 * - none: the form.
 * The form sends the user's answer as the user's message in that conversation
 * (`SendMessageRequest.jiraQuestionId`): the server words the message that names the question
 * and the agent gets it as the user's instruction, not as tool data. Sent is not answered.
 */
export function QuestionAnswer({
  conversationId,
  question,
  answers,
  testId = 'jira-question-answer',
}: {
  /** The conversation whose focus issue the question belongs to; null: it cannot be answered here. */
  conversationId: string | null;
  question: Pick<JiraOpenQuestion, 'id'>;
  /** The conversation's answers, as the server lists them (any question, superseded included). */
  answers: readonly JiraQuestionAnswer[];
  testId?: string;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // How many answers the question had when the form was sent: "sent" holds only until the
  // server's list moves on (the answer was kept, or a later edit superseded it again).
  const [sentAt, setSentAt] = useState<number | null>(null);
  // A ref, not the state: two clicks in one tick both see the old `sending`.
  const lock = useRef(false);
  const hintId = useId();
  const blocked = useChat(selectSendBlock(conversationId));
  const { current, superseded } = answersOf(answers, question.id);
  const total = superseded.length + (current === undefined ? 0 : 1);
  const sent = sentAt !== null && sentAt === total;

  if (current !== undefined) {
    return (
      <div
        className="flex min-w-0 flex-col gap-1 border-t border-line-subtle pt-2 text-sm"
        data-testid={`${testId}ed`}
        data-question-id={question.id}
      >
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-secondary">
          <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <span className="font-medium text-fg">{t('jira.questions.answer.answered')}</span>
          <span>{t('jira.questions.answer.by', { time: formatDateTime(current.answeredAt) })}</span>
        </p>
        <p className="min-w-0 break-words whitespace-pre-wrap text-fg-body">{current.answer}</p>
        {superseded.length === 0 ? null : (
          <details className="min-w-0" data-testid={`${testId}-earlier`}>
            <summary className="cursor-pointer rounded-xs py-0.5 text-xs text-fg-secondary select-none hover:text-fg">
              {t('jira.chat.answerSuperseded.earlier', { count: superseded.length })}
            </summary>
            <div className="mt-1">
              <AnswerHistory answers={superseded} testId={`${testId}-history`} />
            </div>
          </details>
        )}
      </div>
    );
  }

  const stale =
    superseded.length === 0 ? null : (
      <div
        className="flex min-w-0 flex-col gap-1 border-t border-line-subtle pt-2 text-sm"
        data-testid={`${testId}-superseded`}
        data-question-id={question.id}
      >
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-secondary">
          <History className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span className="font-medium text-fg">{t('jira.chat.answerSuperseded.title')}</span>
        </p>
        <p className="text-xs text-pretty text-fg-secondary">
          {t('jira.chat.answerSuperseded.body')}
        </p>
        <AnswerHistory answers={superseded} testId={`${testId}-history`} />
      </div>
    );

  if (conversationId === null) {
    return (
      <>
        {stale}
        <p className="text-xs text-fg-muted" data-testid={`${testId}-unavailable`}>
          {t('jira.questions.answer.noConversation')}
        </p>
      </>
    );
  }

  async function submit() {
    if (lock.current || conversationId === null) return;
    const value = text.trim();
    if (value === '') return setError(t('jira.questions.answer.empty'));
    if (value.length > JIRA_QUESTION_ANSWER_MAX)
      return setError(t('jira.questions.answer.tooLong', { max: JIRA_QUESTION_ANSWER_MAX }));
    lock.current = true;
    setError(null);
    setSending(true);
    const result = await useChat.getState().send({
      text: value,
      conversationId,
      jiraQuestionId: question.id,
    });
    lock.current = false;
    setSending(false);
    if (result.ok) {
      setSentAt(total);
      setText('');
      // `jira.context.changed` says the same; this spares the wait for it.
      void queryClient.invalidateQueries({ queryKey: jiraKeys.conversation(conversationId) });
    } else {
      // The server's reason too: "already answered", "no such question".
      setError(
        [t(result.error.key, result.error.params), result.error.detail].filter(Boolean).join(' '),
      );
    }
  }

  if (sent) {
    return (
      <>
        {stale}
        <p
          role="status"
          className="border-t border-line-subtle pt-2 text-xs text-fg-secondary"
          data-testid={`${testId}-sent`}
        >
          {t('jira.questions.answer.sent')}
        </p>
      </>
    );
  }

  return (
    <>
      {stale}
      <form
        className="flex min-w-0 flex-col gap-2 border-t border-line-subtle pt-2"
        data-testid={testId}
        data-question-id={question.id}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Textarea
          label={t(
            stale === null ? 'jira.questions.answer.label' : 'jira.chat.answerSuperseded.again',
          )}
          value={text}
          rows={2}
          maxHeight={160}
          maxLength={JIRA_QUESTION_ANSWER_MAX}
          placeholder={t('questions.freePlaceholder')}
          aria-describedby={hintId}
          disabled={sending}
          onChange={(event) => {
            setError(null);
            setText(event.target.value);
          }}
          data-testid={`${testId}-input`}
        />
        <p id={hintId} className="text-xs text-pretty text-fg-secondary">
          {t('jira.questions.answer.hint')}
        </p>
        {error ? (
          <p className="text-xs text-failure" role="alert" data-testid={`${testId}-error`}>
            {error}
          </p>
        ) : blocked === 'busy' ? (
          <p className="text-xs text-fg-muted" role="status" data-testid={`${testId}-busy`}>
            {t('questions.busy')}
          </p>
        ) : null}
        <div>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            loading={sending}
            disabled={sending || blocked !== null || text.trim() === ''}
            data-testid={`${testId}-submit`}
          >
            {t('jira.questions.answer.submit')}
          </Button>
        </div>
      </form>
    </>
  );
}
