import type { AgentQuestion, MessagePart } from '@studio/contracts';
import { MessageCircleQuestion } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { InlineConfirm } from '../../agents/parts';
import { ApiClientError } from '../../api/client';
import { definitionKeys, useQuestion } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { createAnswerKeys, questionsApi } from '../../api/questions';
import { Button, Skeleton, StatusIndicator, Textarea, type Tone } from '../../ds';
import { t } from '../../i18n';
import { useAgentName } from '../agentNames';
import { chatErrorText } from '../errorText';
import { questionCardFor } from '../questions';
import {
  answerGraphQuestion,
  answersDirectly,
  isGraphQuestion,
  isWaitingQuestion,
  toGraphAnswers,
} from '../questions/graph';
import { GraphQuestionNote } from '../questions/GraphQuestionNote';
import { selectSendBlock, useChat } from '../store';
import { partCardClass } from './DraftRefPart';

type Item = AgentQuestion['questions'][number];
/** Chosen options of a choice question, or the text of a free one, by question item id. */
export type Answers = Record<string, string[] | string>;

/** `answered` says an answer was given, not that anything passed: neutral, never green. */
const STATUS_TONE: Record<AgentQuestion['status'], Tone> = {
  open: 'ai',
  answered: 'neutral',
  dismissed: 'neutral',
};

const answerOf = (item: Item, answers: Answers): string => {
  const value = answers[item.id];
  if (value === undefined) return '';
  return typeof value === 'string' ? value.trim() : value.join(', ');
};

export const isComplete = (question: AgentQuestion, answers: Answers) =>
  question.questions.every((item) => answerOf(item, answers) !== '');

/**
 * The user message that answers a question. One question: the answer alone. Several: each
 * answer under its question, so the message reads on its own and the agent can tell which
 * answer belongs to which question.
 */
export function answerText(question: AgentQuestion, answers: Answers): string {
  const items = question.questions;
  if (items.length === 1) return answerOf(items[0]!, answers);
  return items
    .map(
      (item) =>
        `${t('questions.answerQuestion', { text: item.text })}\n${t('questions.answerValue', {
          text: answerOf(item, answers),
        })}`,
    )
    .join('\n\n');
}

function Choice({
  item,
  value,
  disabled,
  onChange,
}: {
  item: Item;
  value: string[];
  disabled: boolean;
  onChange(next: string[]): void;
}) {
  const name = useId();
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={disabled}>
      <legend className="mb-1.5 text-sm text-fg">{item.text}</legend>
      {item.multiple ? (
        <p className="text-xs text-fg-muted">{t('questions.multipleHint')}</p>
      ) : null}
      <div className="flex flex-col gap-1">
        {item.options.map((option) => {
          const checked = value.includes(option);
          return (
            <label
              key={option}
              className="flex min-h-8 cursor-pointer items-center gap-2.5 rounded-sm border border-line-subtle px-2.5 py-1 text-sm text-fg-body transition-colors motion-fast hover:border-line-strong hover:bg-hover has-checked:border-line-strong has-checked:bg-raised has-checked:text-fg has-disabled:cursor-not-allowed pointer-coarse:min-h-10"
            >
              <input
                type={item.multiple ? 'checkbox' : 'radio'}
                name={name}
                value={option}
                checked={checked}
                onChange={() =>
                  onChange(
                    item.multiple
                      ? checked
                        ? value.filter((entry) => entry !== option)
                        : [...value, option]
                      : [option],
                  )
                }
                className="size-3.5 shrink-0 accent-ai"
                data-testid="question-option"
              />
              <span className="min-w-0 break-words">{option}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function OpenQuestion({ question }: { question: AgentQuestion }) {
  // A graph task's question is answered by this card alone and starts no reply: the
  // conversation's busy state does not hold it back.
  const graphQuestion = isGraphQuestion(question);
  const sendBlock = useChat(selectSendBlock(question.conversationId));
  // K-352: so is the question of a run that waits for the answer inside its tool call.
  const waitingQuestion = isWaitingQuestion(question);
  const direct = answersDirectly(question);
  const blocked = direct ? null : sendBlock;
  const keys = useRef(createAnswerKeys());
  const [answers, setAnswers] = useState<Answers>({});
  const [sending, setSending] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = sending || dismissing;
  // A ref, not the state: two clicks in one tick both see the old `sending`.
  const lock = useRef(false);

  async function answer() {
    if (busy || lock.current) return;
    if (!isComplete(question, answers)) return setError(t('questions.incomplete'));
    setError(null);
    setSending(true);
    lock.current = true;
    if (direct) {
      // Never a chat message (that would be refused with 409): the answer endpoint, once per
      // answer given (a repeat of the same answer is the same request).
      const failure = await answerGraphQuestion(
        question,
        answers,
        keys.current.keyFor(question.id, toGraphAnswers(question, answers)),
      );
      lock.current = false;
      setSending(false);
      if (failure !== null) setError(failure);
      return;
    }
    const result = await useChat.getState().send({
      text: answerText(question, answers),
      conversationId: question.conversationId,
      questionId: question.id,
    });
    lock.current = false;
    setSending(false);
    if (result.ok) {
      // `question.answered` says the same; this spares the wait for it.
      void queryClient.invalidateQueries({ queryKey: definitionKeys.question(question.id) });
    } else {
      // A send that was dispatched and failed stays in the list as a pending message with
      // its own retry; anything refused before that is explained here.
      setError(chatErrorText(result.error));
    }
  }

  async function dismiss() {
    if (busy) return;
    setError(null);
    setDismissing(true);
    try {
      const dismissed = await questionsApi.dismiss(question.id);
      queryClient.setQueryData(definitionKeys.question(question.id), dismissed);
      void queryClient.invalidateQueries({ queryKey: definitionKeys.question(question.id) });
    } catch (cause) {
      const detail = cause instanceof ApiClientError && cause.kind === 'api' ? cause.message : '';
      setError([t('questions.dismissFailed'), detail].filter(Boolean).join(' '));
    } finally {
      setDismissing(false);
      setConfirming(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-3"
      data-graph-question={graphQuestion ? 'true' : undefined}
      data-waiting-question={waitingQuestion ? 'true' : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void answer();
      }}
    >
      {graphQuestion ? <GraphQuestionNote question={question} /> : null}
      {waitingQuestion ? (
        <p className="text-xs text-fg-muted" data-testid="question-waiting-note">
          {t('questions.waiting.note')}
        </p>
      ) : null}
      {question.questions.map((item) =>
        item.options.length > 0 ? (
          <Choice
            key={item.id}
            item={item}
            disabled={busy}
            value={(answers[item.id] as string[] | undefined) ?? []}
            onChange={(next) => {
              setError(null);
              setAnswers((current) => ({ ...current, [item.id]: next }));
            }}
          />
        ) : (
          <Textarea
            key={item.id}
            label={item.text}
            value={(answers[item.id] as string | undefined) ?? ''}
            placeholder={t('questions.freePlaceholder')}
            maxHeight={200}
            rows={2}
            disabled={busy}
            onChange={(event) => {
              setError(null);
              setAnswers((current) => ({ ...current, [item.id]: event.target.value }));
            }}
            data-testid="question-free"
          />
        ),
      )}
      {error ? (
        <p className="text-xs text-failure" role="alert" data-testid="question-error">
          {error}
        </p>
      ) : blocked === 'busy' ? (
        <p className="text-xs text-fg-muted" role="status" data-testid="question-busy">
          {t('questions.busy')}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          loading={sending}
          disabled={blocked !== null || dismissing}
          data-testid="question-answer"
          className="pointer-coarse:h-10"
        >
          {t('questions.answer')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          loading={dismissing && !confirming}
          disabled={sending || confirming}
          onClick={() => {
            // Closing the question of a waiting run ends that run: asked first.
            if (question.testRunId !== null) setConfirming(true);
            else void dismiss();
          }}
          data-testid="question-dismiss"
          className="pointer-coarse:h-10"
        >
          {t('questions.dismiss')}
        </Button>
      </div>
      {confirming ? (
        <InlineConfirm
          testId="question-dismiss-confirm"
          danger
          busy={dismissing}
          title={t('questions.dismissConfirm.title')}
          body={t('questions.dismissConfirm.body')}
          confirmLabel={t('questions.dismissConfirm.accept')}
          onConfirm={() => void dismiss()}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </form>
  );
}

/**
 * A structured question the agent asked (`user.ask`). While it is open it can be answered
 * here (the answer is sent as the next user message, tied to the question) or closed without
 * an answer. Afterwards the card stays as a record of what was asked: the state comes from
 * the server, so it reads the same after a reload.
 */
export function QuestionPart({ part }: { part: Extract<MessagePart, { type: 'question' }> }) {
  const { data: question, isError, error } = useQuestion(part.questionId);
  const asker = useAgentName(question?.agentId ?? '');
  const gone = error instanceof ApiClientError && error.status === 404;
  // A secret input or an environment approval: its own card, open or closed.
  const Card = question ? questionCardFor(question) : null;

  return (
    <section
      className={partCardClass}
      aria-label={t('questions.title')}
      data-testid="question"
      data-question-id={part.questionId}
      data-status={question?.status}
    >
      <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <MessageCircleQuestion className="size-4 shrink-0 text-ai" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg-secondary">
          {question ? t('questions.titleFrom', { agent: asker }) : t('questions.title')}
        </span>
        {question ? (
          <StatusIndicator
            tone={STATUS_TONE[question.status]}
            label={t(`questions.status.${question.status}`)}
            data-testid="question-status"
          />
        ) : null}
      </header>
      {question === undefined ? (
        isError ? (
          <p className="text-fg-secondary" role="status">
            {gone ? t('questions.missing') : t('questions.loadError')}
          </p>
        ) : (
          <div role="status" aria-label={t('questions.loading')} className="flex flex-col gap-2">
            <Skeleton className="h-3 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        )
      ) : Card ? (
        <Card question={question} />
      ) : question.status === 'open' ? (
        <OpenQuestion question={question} />
      ) : (
        <>
          <ul className="flex flex-col gap-1.5">
            {question.questions.map((item) => (
              <li key={item.id} className="flex flex-col gap-0.5">
                <span className="text-fg-body">{item.text}</span>
                {item.options.length > 0 ? (
                  <span className="text-xs text-fg-muted">{item.options.join(' · ')}</span>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="text-xs text-fg-muted">
            {question.status === 'answered'
              ? isGraphQuestion(question)
                ? t('questions.graph.answeredNote')
                : question.answerMessageId === null
                  ? t('questions.waiting.answeredNote')
                  : t('questions.answeredNote')
              : t('questions.dismissedNote')}
          </p>
        </>
      )}
    </section>
  );
}
