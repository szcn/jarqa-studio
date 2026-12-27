import type { AgentQuestion } from '@studio/contracts';
import { useId, useRef, useState } from 'react';
import { InlineConfirm } from '../../agents/parts';
import { definitionKeys, useQuestion } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { createAnswerKeys, questionsApi } from '../../api/questions';
import { questionCardFor } from '../../chat/questions';
import { GraphQuestionNote } from '../../chat/questions/GraphQuestionNote';
import {
  answerGraphQuestion,
  answersDirectly,
  isGraphQuestion,
  isWaitingQuestion,
  toGraphAnswers,
  type CardAnswers,
} from '../../chat/questions/graph';
import { useAgentName } from '../../chat/agentNames';
import { useChat } from '../../chat/store';
import { Badge, Button, Textarea } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { useConversationDrafts } from '../draftsStore';
import type { WorkspacePanelProps } from '../registry';
import { errorText, PanelError, PanelLoading, PanelMessage } from './parts';

type Answers = Record<string, { chosen: string[]; text: string }>;
const NO_ANSWER = { chosen: [], text: '' };

const answered = (answer: { chosen: string[]; text: string } | undefined) =>
  answer !== undefined && (answer.chosen.length > 0 || answer.text.trim() !== '');

/** A graph task's answers (FAZ 8): each item on its own, a multiple choice as a list. */
function cardAnswers(question: AgentQuestion, answers: Answers): CardAnswers {
  const out: CardAnswers = {};
  for (const item of question.questions) {
    const answer = answers[item.id] ?? NO_ANSWER;
    const given = [...answer.chosen, answer.text.trim()].filter((value) => value !== '');
    out[item.id] = item.multiple ? given : given.join(', ');
  }
  return out;
}

/**
 * The answer as the message that is sent: for one question just the answer, for several each
 * question with its answer on its own line, so the agent can tell them apart.
 */
export function answerText(question: AgentQuestion, answers: Answers): string {
  const parts = question.questions.map((item) => {
    const answer = answers[item.id] ?? NO_ANSWER;
    return [...answer.chosen, answer.text.trim()].filter((value) => value !== '').join(', ');
  });
  if (question.questions.length === 1) return parts[0] ?? '';
  return question.questions
    .map((item, index) => (parts[index] ? `${item.text}\n${parts[index]}` : null))
    .filter((line) => line !== null)
    .join('\n\n');
}

const STATUS_KEY: Record<AgentQuestion['status'], MessageKey> = {
  open: 'panels.user_input_request.status.open',
  answered: 'panels.user_input_request.status.answered',
  dismissed: 'panels.user_input_request.status.dismissed',
};

/**
 * A structured question an agent asked (`user.ask`). `target.questionId`, or without one the
 * newest open question of the open conversation. The answer is sent as the next user message
 * of the conversation with `questionId`, through the chat store.
 */
export default function QuestionPanel({ panel }: WorkspacePanelProps) {
  const activeId = useChat((state) => state.activeId);
  const explicit = panel.target.questionId ?? null;
  const conversationId = explicit === null ? (panel.target.conversationId ?? activeId) : null;
  const list = useConversationDrafts(conversationId);
  const fallback =
    explicit === null
      ? (list.questions
          .filter((question) => question.status === 'open')
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null)
      : null;
  const query = useQuestion(explicit);
  const question = explicit === null ? fallback : (query.data ?? null);

  if (question === null) {
    if (explicit !== null) {
      if (query.isError) {
        return <PanelError error={query.error} onRetry={() => void query.refetch()} />;
      }
      return <PanelLoading />;
    }
    if (list.error) return <PanelError error={list.error} />;
    if (conversationId !== null && !list.loaded) return <PanelLoading />;
    return (
      <PanelMessage
        title={t('panels.user_input_request.none.title')}
        body={t('panels.user_input_request.none.body')}
      />
    );
  }
  // A secret input or an environment approval is answered by its own card, never by a message.
  const Card = questionCardFor(question);
  if (Card) {
    return (
      <section
        data-testid="question-panel"
        data-question-id={question.id}
        data-status={question.status}
        className="flex min-w-0 flex-col gap-4 p-4"
      >
        <QuestionHeader question={question} />
        <Card key={question.id} question={question} />
      </section>
    );
  }
  return <QuestionForm key={question.id} question={question} />;
}

function QuestionHeader({ question }: { question: AgentQuestion }) {
  // #439: the asker by its name, not its id.
  const asker = useAgentName(question.agentId);
  return (
    <header className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold text-fg">
          {t('panels.user_input_request.heading')}
        </h3>
        <Badge tone={question.status === 'open' ? 'ai' : 'neutral'}>
          {t(STATUS_KEY[question.status])}
        </Badge>
      </div>
      <p className="text-xs text-fg-muted">
        {t('panels.user_input_request.askedBy', { agent: asker })}
      </p>
    </header>
  );
}

function QuestionForm({ question }: { question: AgentQuestion }) {
  const formId = useId();
  const [answers, setAnswers] = useState<Answers>({});
  const [busy, setBusy] = useState<'send' | 'dismiss' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = question.status === 'open';
  const complete = question.questions.every((item) => answered(answers[item.id]));

  const update = (id: string, change: Partial<{ chosen: string[]; text: string }>) =>
    setAnswers((current) => ({ ...current, [id]: { ...(current[id] ?? NO_ANSWER), ...change } }));

  const refresh = (next?: AgentQuestion) => {
    if (next) queryClient.setQueryData(definitionKeys.question(next.id), next);
    else void queryClient.invalidateQueries({ queryKey: definitionKeys.question(question.id) });
    void queryClient.invalidateQueries({
      queryKey: definitionKeys.conversationWorkspace(question.conversationId),
    });
  };

  // A ref, not the state: two clicks in one tick both see the old `busy`.
  const lock = useRef(false);
  const keys = useRef(createAnswerKeys());

  async function send() {
    if (!complete || busy !== null || lock.current) return;
    lock.current = true;
    setBusy('send');
    setError(null);
    // K-352: a question whose run waits in its tool call is answered the same way.
    if (answersDirectly(question)) {
      // FAZ 8 (K-246): only the answer endpoint; a chat message would be refused (409).
      const given = cardAnswers(question, answers);
      const failure = await answerGraphQuestion(
        question,
        given,
        keys.current.keyFor(question.id, toGraphAnswers(question, given)),
      );
      lock.current = false;
      setBusy(null);
      if (failure !== null) setError(failure);
      return;
    }
    const result = await useChat.getState().send({
      text: answerText(question, answers),
      conversationId: question.conversationId,
      questionId: question.id,
    });
    lock.current = false;
    setBusy(null);
    if (result.ok) refresh();
    else setError(result.error.detail ?? t(result.error.key, result.error.params));
  }

  async function dismiss() {
    setBusy('dismiss');
    setError(null);
    try {
      refresh(await questionsApi.dismiss(question.id));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  }

  return (
    <form
      data-testid="question-panel"
      data-question-id={question.id}
      data-status={question.status}
      className="flex min-w-0 flex-col gap-4 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <QuestionHeader question={question} />
      {isGraphQuestion(question) ? <GraphQuestionNote question={question} /> : null}

      {question.questions.map((item, index) => {
        const answer = answers[item.id] ?? NO_ANSWER;
        const name = `${formId}-${item.id}`;
        return (
          <fieldset
            key={item.id}
            disabled={!open || busy !== null}
            data-question={item.id}
            className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2.5"
          >
            <legend className="float-left w-full text-sm font-medium break-words text-fg">
              {question.questions.length > 1 ? `${index + 1}. ` : ''}
              {item.text}
            </legend>
            {item.options.length > 0 ? (
              <>
                {item.multiple ? (
                  <p className="text-xs text-fg-muted">{t('panels.user_input_request.multiple')}</p>
                ) : null}
                <ul className="flex flex-col gap-1">
                  {item.options.map((option) => {
                    const checked = answer.chosen.includes(option);
                    return (
                      <li key={option}>
                        <label className="flex min-h-6 items-start gap-2 text-sm break-words text-fg-body">
                          <input
                            type={item.multiple ? 'checkbox' : 'radio'}
                            name={name}
                            value={option}
                            checked={checked}
                            className="mt-1 shrink-0"
                            onChange={() =>
                              update(item.id, {
                                chosen: item.multiple
                                  ? checked
                                    ? answer.chosen.filter((value) => value !== option)
                                    : [...answer.chosen, option]
                                  : [option],
                              })
                            }
                          />
                          <span className="min-w-0">{option}</span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}
            {open ? (
              <Textarea
                label={
                  item.options.length > 0
                    ? t('panels.user_input_request.other')
                    : t('panels.user_input_request.answer')
                }
                value={answer.text}
                onChange={(event) => update(item.id, { text: event.target.value })}
                rows={item.options.length > 0 ? 1 : 3}
                maxLength={2000}
              />
            ) : null}
          </fieldset>
        );
      })}

      {error ? (
        <p role="alert" data-testid="question-error" className="text-sm text-failure">
          {error}
        </p>
      ) : null}

      {open ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              variant="primary"
              disabled={!complete || busy !== null}
              loading={busy === 'send'}
            >
              {t('panels.user_input_request.send')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy !== null || confirming}
              loading={busy === 'dismiss' && !confirming}
              onClick={() => {
                // Closing the question of a waiting run ends that run: asked first.
                if (question.testRunId !== null) setConfirming(true);
                else void dismiss();
              }}
              data-testid="question-panel-dismiss"
            >
              {t('panels.user_input_request.dismiss')}
            </Button>
          </div>
          {confirming ? (
            <InlineConfirm
              testId="question-dismiss-confirm"
              danger
              busy={busy === 'dismiss'}
              title={t('questions.dismissConfirm.title')}
              body={t('questions.dismissConfirm.body')}
              confirmLabel={t('questions.dismissConfirm.accept')}
              onConfirm={() => void dismiss()}
              onCancel={() => setConfirming(false)}
            />
          ) : null}
          <p className="text-xs text-fg-muted">
            {!complete
              ? t('panels.user_input_request.incomplete')
              : isGraphQuestion(question)
                ? t('questions.graph.answeredHint')
                : isWaitingQuestion(question)
                  ? t('questions.waiting.note')
                  : t('panels.user_input_request.sendHint')}
          </p>
        </div>
      ) : (
        <p role="status" className="text-sm text-fg-secondary">
          {t(
            question.status === 'answered'
              ? isGraphQuestion(question)
                ? 'questions.graph.answeredNote'
                : question.answerMessageId === null
                  ? 'questions.waiting.answeredNote'
                  : 'panels.user_input_request.answeredNote'
              : 'panels.user_input_request.dismissedNote',
          )}
        </p>
      )}
    </form>
  );
}
