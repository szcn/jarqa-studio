import { AnswerQuestionRequest } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { agentQuestion } from '../test/definitions';
import { apiError, call, json, withFetch } from '../test/fetch';
import { environmentQuestion, secretQuestion } from '../test/runs';
import { createAnswerKeys, createQuestionsApi, toAnswerRequest } from './questions';

const apiWith = withFetch(createQuestionsApi);

describe('questions api', () => {
  it('reads a question', async () => {
    const question = agentQuestion('q 1');
    const { api, fetch } = apiWith(() => json(question));
    await expect(api.get('q 1')).resolves.toEqual(question);
    expect(call(fetch)).toMatchObject({ url: '/api/questions/q%201', method: 'GET' });
  });

  it('dismisses a question with a POST without a body', async () => {
    const dismissed = agentQuestion('q1', { status: 'dismissed' });
    const { api, fetch } = apiWith(() => json(dismissed));
    await expect(api.dismiss('q1')).resolves.toEqual(dismissed);
    expect(call(fetch)).toEqual({
      url: '/api/questions/q1/dismiss',
      method: 'POST',
      body: undefined,
    });
  });

  it('rejects a question that does not match the contract and surfaces not_found', async () => {
    const bad = apiWith(() => json({ ...agentQuestion(), questions: [] }));
    await expect(bad.api.get('q1')).rejects.toMatchObject({ kind: 'invalid_response' });
    const missing = apiWith(() => apiError(404, 'not_found'));
    await expect(missing.api.get('q1')).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('answers every kind of question through the answer call', async () => {
    const answered = agentQuestion('q 1', { status: 'answered', answerMessageId: 'm2' });
    const response = { question: answered, userMessageId: 'm2', assistantMessageId: 'm3' };
    const { api, fetch } = apiWith(() => json(response));
    await expect(
      api.answer('q 1', [
        { id: 'kapsam', value: 'Test' },
        { id: 'katman', values: ['UI', 'API'] },
      ]),
    ).resolves.toEqual(response);
    expect(call(fetch)).toEqual({
      url: '/api/questions/q%201/answer',
      method: 'POST',
      body: {
        answers: [
          { id: 'kapsam', value: 'Test' },
          { id: 'katman', values: ['UI', 'API'] },
        ],
      },
    });
  });

  it('sends a secret as the value and an environment decision as its word', async () => {
    const secret = secretQuestion('q-s', { status: 'answered', answerMessageId: 'm2' });
    const first = apiWith(() =>
      json({ question: secret, userMessageId: 'm2', assistantMessageId: null }),
    );
    await expect(
      first.api.answer('q-s', [{ id: 'parola', secret: 'çok-gizli' }]),
    ).resolves.toMatchObject({ assistantMessageId: null });
    expect(call(first.fetch).body).toEqual({ answers: [{ id: 'parola', value: 'çok-gizli' }] });

    expect(toAnswerRequest([{ id: 'ortam', value: 'allow_read_only' }])).toEqual({
      answers: [{ id: 'ortam', value: 'allow_read_only' }],
    });
    const approval = environmentQuestion('q-e', {}, { status: 'answered', answerMessageId: 'm2' });
    const second = apiWith(() =>
      json({ question: approval, userMessageId: 'm2', assistantMessageId: 'm3' }),
    );
    await second.api.answer('q-e', [{ id: 'ortam', value: 'deny' }]);
    expect(call(second.fetch).body).toEqual({ answers: [{ id: 'ortam', value: 'deny' }] });
  });

  it('says that the user does not have a secret with `declined` and sends no value', async () => {
    const answered = secretQuestion('q-s', { status: 'answered', answerMessageId: 'm2' });
    const { api, fetch } = apiWith(() =>
      json({ question: answered, userMessageId: 'm2', assistantMessageId: 'm3' }),
    );
    await api.answer('q-s', [
      { id: 'hesap', value: 'yok' },
      { id: 'parola', declined: true },
    ]);
    expect(call(fetch).body).toEqual({
      answers: [
        { id: 'hesap', value: 'yok' },
        { id: 'parola', declined: true },
      ],
    });
    // The contract takes it as it is sent, with an empty value.
    expect(
      AnswerQuestionRequest.parse(toAnswerRequest([{ id: 'parola', declined: true }])).answers,
    ).toEqual([{ id: 'parola', value: '', declined: true }]);
  });

  it('surfaces a question that is no longer open, without the secret in the error', async () => {
    const { api } = apiWith(() => apiError(409, 'conflict'));
    const error = await api
      .answer('q1', [{ id: 'parola', secret: 'çok-gizli' }])
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 409, code: 'conflict' });
    expect(JSON.stringify(error) + String((error as Error).message)).not.toContain('çok-gizli');
  });

  it('rejects an answer response that does not match the contract', async () => {
    const { api } = apiWith(() => json({ question: agentQuestion() }));
    await expect(api.answer('q1', [{ id: 'a', value: 'x' }])).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('sends the idempotency key with the answer when one is given', async () => {
    const answered = secretQuestion('q1', { status: 'answered', answerMessageId: 'm2' });
    const { api, fetch } = apiWith(() =>
      json({ question: answered, userMessageId: 'm2', assistantMessageId: null }),
    );
    await api.answer('q1', [{ id: 'parola', secret: 'çok-gizli' }], 'istek-1');
    expect(call(fetch).body).toEqual({
      answers: [{ id: 'parola', value: 'çok-gizli' }],
      clientRequestId: 'istek-1',
    });
  });
});

describe('createAnswerKeys', () => {
  it('gives the same key to the same answer and a new one to another answer', () => {
    let made = 0;
    const keys = createAnswerKeys(() => `k${(made += 1)}`);
    const first = keys.keyFor('q1', [{ id: 'parola', secret: 'bir' }]);
    // A retry, or the second click of a double click: the same request for the server.
    expect(keys.keyFor('q1', [{ id: 'parola', secret: 'bir' }])).toBe(first);
    // Another answer must not reuse the key (the server refuses the same key with another answer).
    const second = keys.keyFor('q1', [{ id: 'parola', secret: 'iki' }]);
    expect(second).not.toBe(first);
    expect(keys.keyFor('q2', [{ id: 'parola', secret: 'iki' }])).not.toBe(second);
    expect(made).toBe(3);
  });

  it('tells "I do not have it" from a typed value, and a retry of it is the same request', () => {
    let made = 0;
    const keys = createAnswerKeys(() => `k${(made += 1)}`);
    const typed = keys.keyFor('q1', [{ id: 'parola', secret: 'bir' }]);
    const declined = keys.keyFor('q1', [{ id: 'parola', declined: true }]);
    expect(declined).not.toBe(typed);
    expect(keys.keyFor('q1', [{ id: 'parola', declined: true }])).toBe(declined);
    expect(keys.keyFor('q1', [{ id: 'parola', secret: 'bir' }])).not.toBe(declined);
  });

  it('keeps no answer: only a fingerprint that does not contain the value', () => {
    const keys = createAnswerKeys(() => 'k');
    keys.keyFor('q1', [{ id: 'parola', secret: 'Gizli-Parola-9f3a!x' }]);
    expect(JSON.stringify(keys)).not.toContain('Gizli');
  });
});
