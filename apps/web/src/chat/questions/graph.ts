import type { AgentQuestion } from '@studio/contracts';
import { ApiClientError } from '../../api/client';
import { questionsApi, type QuestionAnswer, type QuestionsApi } from '../../api/questions';
import { t } from '../../i18n';
import { applyQuestion, questionFailureText, rereadQuestion } from './shared';

/*
 * FAZ 8 (K-246, paket A): a question a graph task's agent asked (`task.needs_input`). It is
 * answered only through `POST /api/questions/:id/answer`: the answer goes to that task alone
 * and restarts it, it never becomes a chat message (`userMessageId` and `assistantMessageId`
 * are null), and a chat message that names the question is refused with 409. So the card
 * answers it itself and the conversation's busy state does not hold it back.
 */

/** True for a question of a graph task (`graphId` set). */
export const isGraphQuestion = (question: Pick<AgentQuestion, 'graphId'>): boolean =>
  typeof question.graphId === 'string' && question.graphId !== '';

/**
 * K-352: the asking run waits for the answer inside its tool call (skill mode). Like a graph
 * question it is answered through the answer endpoint, also while the conversation is busy (the
 * busy turn is the one that waits), and the answer does not become a chat message.
 */
export const isWaitingQuestion = (question: Pick<AgentQuestion, 'graphId' | 'waiting'>): boolean =>
  question.waiting === true && !isGraphQuestion(question);

/** True when the card itself answers (`POST /api/questions/:id/answer`) and nothing holds it. */
export const answersDirectly = (question: Pick<AgentQuestion, 'graphId' | 'waiting'>): boolean =>
  isGraphQuestion(question) || question.waiting === true;

/** Chosen options of a choice item, or the text of a free one, by item id. */
export type CardAnswers = Record<string, string[] | string>;

/** The answers as the answer endpoint takes them: a multiple choice as `values`. */
export function toGraphAnswers(question: AgentQuestion, answers: CardAnswers): QuestionAnswer[] {
  return question.questions.map((item) => {
    const given = answers[item.id];
    if (Array.isArray(given)) {
      return item.multiple
        ? { id: item.id, values: [...given] }
        : { id: item.id, value: given[0] ?? '' };
    }
    return { id: item.id, value: (given ?? '').trim() };
  });
}

/**
 * Sends a graph question's answer from its card. Resolves with null on success, with the text
 * to show on failure; a 409 (the question closed meanwhile, or the task no longer waits) reads
 * the question again so the card shows what the server says.
 */
export async function answerGraphQuestion(
  question: AgentQuestion,
  answers: CardAnswers,
  clientRequestId: string,
  api: Pick<QuestionsApi, 'answer'> = questionsApi,
): Promise<string | null> {
  try {
    const response = await api.answer(
      question.id,
      toGraphAnswers(question, answers),
      clientRequestId,
    );
    // `userMessageId: null`: the answer went to the task; nothing is added to the chat.
    applyQuestion(response.question);
    return null;
  } catch (cause) {
    if (cause instanceof ApiClientError && cause.status === 409) rereadQuestion(question);
    return questionFailureText(cause, {
      failed: t('questions.answerFailed'),
      unreachable: t('questions.secret.unreachable'),
    });
  }
}
