import {
  AgentQuestion,
  AnswerQuestionResponse,
  type AnswerQuestionRequest,
} from '@studio/contracts';
import type { z } from 'zod';
import { createApiClient, DEFAULT_SEND_TIMEOUT_MS, type ApiClientOptions } from './client';
import { seg, write } from './request';

export type QuestionsApi = ReturnType<typeof createQuestionsApi>;

/** The answer of an environment approval question (`kind: 'environment'`). */
export const ENVIRONMENT_ANSWERS = ['allow', 'allow_read_only', 'deny'] as const;
export type EnvironmentAnswer = (typeof ENVIRONMENT_ANSWERS)[number];

/**
 * One answered sub-question, by its `id`:
 * - `value`: free text, the one chosen option, or an `EnvironmentAnswer`
 * - `values`: the chosen options of a multiple-choice question
 * - `secret`: a secret input. It goes to the run's in-memory vault and nowhere else; keep it
 *   out of stores, logs, query caches and error messages, and drop it once this call returns.
 * - `declined`: a secret the user does not have. No value goes with it; the agent is told that
 *   it was not given.
 */
export type QuestionAnswer = { id: string } & (
  { value: string } | { values: string[] } | { secret: string } | { declined: true }
);

/** The body as it is sent: a multiple-choice answer carries `values` and no `value`. */
export type AnswerQuestionBody = z.input<typeof AnswerQuestionRequest>;

export function toAnswerRequest(
  answers: readonly QuestionAnswer[],
  clientRequestId?: string,
): AnswerQuestionBody {
  return {
    answers: answers.map((answer) => {
      if ('values' in answer) return { id: answer.id, values: [...answer.values] };
      if ('declined' in answer) return { id: answer.id, declined: true };
      return { id: answer.id, value: 'secret' in answer ? answer.secret : answer.value };
    }),
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
  };
}

/**
 * The idempotency key of an answer (`AnswerQuestionRequest.clientRequestId`): made once per
 * answer the user gives and sent again unchanged when that same answer is sent again (a double
 * click, a retry after a lost response), so the run receives the answer exactly once and the
 * repeat gets the first response. A changed answer gets a new key (the same key with another
 * answer is refused). Only a fingerprint of the answer is kept, never the answer: it may be a
 * secret.
 */
export function createAnswerKeys(newId: () => string = () => crypto.randomUUID()) {
  let last: { questionId: string; print: string; id: string } | null = null;
  return {
    keyFor(questionId: string, answers: readonly QuestionAnswer[]): string {
      const print = fingerprint(JSON.stringify(toAnswerRequest(answers).answers));
      if (last === null || last.questionId !== questionId || last.print !== print) {
        last = { questionId, print, id: newId() };
      }
      return last.id;
    },
  };
}

/** Two 32-bit hashes and the length: enough to tell "the same answer again" from another one. */
function fingerprint(text: string): string {
  let a = 5381;
  let b = 52711;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = (Math.imul(a, 33) ^ code) >>> 0;
    b = (Math.imul(b, 31) + code) >>> 0;
  }
  return `${text.length}:${a.toString(36)}:${b.toString(36)}`;
}

export interface QuestionsApiOptions extends ApiClientOptions {
  answerTimeoutMs?: number;
}

/**
 * Structured questions an agent asked the user (`user.ask`). Every kind is answered with
 * `answer`; `secret` and `environment` questions can be answered no other way. A question of
 * `text` parts alone may still be answered by a chat message that carries `questionId`.
 */
export function createQuestionsApi(options: QuestionsApiOptions = {}) {
  const { answerTimeoutMs, ...clientOptions } = options;
  const { request } = createApiClient(clientOptions);
  const path = (id: string) => `/api/questions/${seg(id)}`;

  return {
    get: (id: string) => request(AgentQuestion, path(id)),

    /** Closes the question without an answer; `question.answered` follows with `dismissed`. */
    dismiss: (id: string) => request(AgentQuestion, `${path(id)}/dismiss`, write('POST')),

    /**
     * Answers the question and continues the conversation: the answer becomes a user message
     * (a secret appears there only as "secret input given") and the agent's next reply starts,
     * so this is a model call and uses the send deadline. A question that is no longer open
     * answers 409; the one exception is the same `clientRequestId` with the same answers,
     * which gets the first response again (see `createAnswerKeys`).
     */
    answer: (id: string, answers: readonly QuestionAnswer[], clientRequestId?: string) =>
      request(
        AnswerQuestionResponse,
        `${path(id)}/answer`,
        write(
          'POST',
          toAnswerRequest(answers, clientRequestId),
          answerTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
        ),
      ),
  };
}

export const questionsApi = createQuestionsApi();
