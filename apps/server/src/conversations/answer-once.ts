import { createHash } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import type {
  AgentQuestion,
  AnswerQuestionRequest,
  AnswerQuestionResponse,
} from '@studio/contracts';
import { ConflictError } from '../errors.ts';

/** The part of the agent runtime this needs. */
export interface QuestionAnswerer {
  /** 404 when unknown. */
  question(id: string): AgentQuestion;
  answerQuestionDirect(
    questionId: string,
    answers: AnswerQuestionRequest['answers'],
  ): Promise<AnswerQuestionResponse>;
}

interface StoredAnswer {
  client_request_id: string;
  fingerprint: string;
  user_message_id: string;
  assistant_message_id: string | null;
}

interface InFlight {
  clientRequestId: string;
  fingerprint: string;
  response: Promise<AnswerQuestionResponse>;
}

/**
 * What makes two answer requests "the same": the items and their values, in question order.
 * The value of a `secret` item is left out on purpose: a secret is never stored, not even as a
 * hash (a low-entropy secret could be guessed from one); only whether the user has it counts.
 * The text of the other items reaches the conversation as a user message anyway.
 */
function fingerprintOf(question: AgentQuestion, answers: AnswerQuestionRequest['answers']): string {
  const kinds = new Map(question.questions.map((item) => [item.id, item.kind]));
  const canonical = answers
    .map((answer) => {
      if (kinds.get(answer.id) === 'secret')
        return [answer.id, answer.declined === true ? 'declined' : 'secret'];
      const value = answer.values !== undefined ? answer.values.join(', ') : answer.value;
      return [answer.id, value.trim()];
    })
    .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

/**
 * `POST /api/questions/:id/answer` with a client idempotency key (`clientRequestId`).
 *
 * The runtime already answers a question at most once (a closed question is a 409). This adds
 * the retry rule on top, the same one message sending has: a repeated request with the same
 * key AND the same answers gets the first response back, whether the first one is still in
 * flight (double click, parallel retry) or finished long ago (lost response, page reload).
 * It never reaches the runtime again, so the run receives the answer exactly once. Anything
 * else aimed at an answered question (no key, another key, the same key with other answers)
 * is the 409 it always was. A request without a key behaves exactly as before.
 */
export class AnswerOnce {
  readonly #runtime: QuestionAnswerer;
  readonly #get: BetterSqlite3.Statement;
  readonly #insert: BetterSqlite3.Statement;
  readonly #inFlight = new Map<string, InFlight>();

  constructor(sqlite: BetterSqlite3.Database, runtime: QuestionAnswerer) {
    this.#runtime = runtime;
    this.#get = sqlite.prepare('SELECT * FROM question_answers WHERE question_id = ?');
    this.#insert = sqlite.prepare(
      `INSERT OR IGNORE INTO question_answers
         (question_id, client_request_id, fingerprint, user_message_id, assistant_message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
  }

  async answer(questionId: string, body: AnswerQuestionRequest): Promise<AnswerQuestionResponse> {
    const clientRequestId = body.clientRequestId;
    if (clientRequestId === undefined)
      return this.#runtime.answerQuestionDirect(questionId, body.answers);

    const question = this.#runtime.question(questionId);
    const fingerprint = fingerprintOf(question, body.answers);
    const same = (other: { clientRequestId: string; fingerprint: string }): boolean =>
      other.clientRequestId === clientRequestId && other.fingerprint === fingerprint;

    const stored = this.#get.get(questionId) as StoredAnswer | undefined;
    if (stored) {
      if (!same({ clientRequestId: stored.client_request_id, fingerprint: stored.fingerprint }))
        throw new ConflictError('Bu soru zaten kapatılmış');
      return {
        question: this.#runtime.question(questionId),
        // FAZ 8 (K-246): a graph task's answer carries no message; stored as ''.
        userMessageId: stored.user_message_id === '' ? null : stored.user_message_id,
        assistantMessageId: stored.assistant_message_id,
      };
    }

    // Everything from the lookup above to `set` below is synchronous: two duplicates cannot
    // both get past it.
    const flying = this.#inFlight.get(questionId);
    if (flying) {
      if (!same(flying)) throw new ConflictError('Bu soru şu an yanıtlanıyor');
      return flying.response;
    }

    const response = this.#runtime
      .answerQuestionDirect(questionId, body.answers)
      .then((answered) => {
        this.#insert.run(
          questionId,
          clientRequestId,
          fingerprint,
          answered.userMessageId ?? '',
          answered.assistantMessageId,
          new Date().toISOString(),
        );
        return answered;
      })
      .finally(() => this.#inFlight.delete(questionId));
    this.#inFlight.set(questionId, { clientRequestId, fingerprint, response });
    return response;
  }
}
