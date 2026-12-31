import { describe, expect, it, vi } from 'vitest';
import { AgentQuestion, AnswerQuestionResponse } from '@studio/contracts';
import { byAgent } from './agent-helpers.ts';
import { count, createDone, expectApiError, idle, ofType, post, rid } from './chat-helpers.ts';
import { agentRig, ask, get, lastQuestion, START } from './faz5-helpers.ts';
import type { AgentRig } from './faz5-helpers.ts';
import { AppError } from '../src/errors.ts';
import { deferred } from './fake-provider.ts';

const SECRET = 'Pazar123!-çok-gizli';

/** A conversation whose agent started a run and asked; the run waits for the answer. */
async function waiting(questions: unknown[] = [{ text: 'Hangi hesap?' }]) {
  const built = await agentRig();
  built.provider.script = byAgent(built.provider, {
    'ui-test-expert': (input) =>
      input.prompt.includes('başla')
        ? [START, ask(questions), { text: 'Yanıtınızı bekliyorum.' }]
        : [{ text: 'sürdürdüm' }],
  });
  const first = await createDone(built.app, 'başla', { agentId: 'ui-test-expert' });
  const conversationId = first.conversation.id;
  const question = await lastQuestion(built.app, conversationId);
  expect(question.status).toBe('open');
  expect([...built.fake.runs.values()][0]!.state).toBe('waiting_for_input');
  return { ...built, conversationId, question };
}

const answerUrl = (id: string): string => `/api/questions/${id}/answer`;
const text = (value: string, clientRequestId?: string) => ({
  answers: [{ id: 'q1', value }],
  ...(clientRequestId !== undefined ? { clientRequestId } : {}),
});

function turnsStarted(built: AgentRig): number {
  return built.provider.calls.length;
}

describe('POST /api/questions/:id/answer: exactly once', () => {
  it('a second answer is a 409; the question is not reopened and the run hears one answer', async () => {
    const built = await waiting();
    const { app, fake, events, question, conversationId } = built;
    const calls = turnsStarted(built);

    const first = await post(app, answerUrl(question.id), text('ayse'));
    expect(first.statusCode, first.body).toBe(200);
    const answered = AnswerQuestionResponse.parse(first.json());
    expect(answered.question).toMatchObject({
      status: 'answered',
      answerMessageId: answered.userMessageId,
    });
    await idle(app, conversationId);

    for (const body of [text('ayse'), text('mehmet'), text('ayse', rid())])
      expectApiError(await post(app, answerUrl(question.id), body), 409, 'conflict');
    await idle(app, conversationId);

    expect(fake.resumed).toEqual([
      { questionId: question.id, answers: [{ id: 'q1', kind: 'text', value: 'ayse' }] },
    ]);
    // One answer: one new turn, one user message, one `question.answered`.
    expect(turnsStarted(built)).toBe(calls + 1);
    expect(count(app, 'messages', `conversation_id = '${conversationId}' AND role = 'user'`)).toBe(
      2,
    );
    expect(ofType(events, 'question.answered')).toHaveLength(1);
    expect(AgentQuestion.parse((await get(app, `/api/questions/${question.id}`)).json())).toEqual(
      answered.question,
    );
  });

  it('a retry with the same clientRequestId returns the first response and changes nothing', async () => {
    const built = await waiting();
    const { app, fake, events, question, conversationId } = built;
    const calls = turnsStarted(built);
    const key = rid();

    const first = await post(app, answerUrl(question.id), text('ayse', key));
    expect(first.statusCode, first.body).toBe(200);
    const original = AnswerQuestionResponse.parse(first.json());
    await idle(app, conversationId);
    const sequence = app.studio.bus.lastSequence;

    // The response was lost, the page reloaded, the button was pressed again: same key.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const again = await post(app, answerUrl(question.id), text('ayse', key));
      expect(again.statusCode, again.body).toBe(200);
      expect(AnswerQuestionResponse.parse(again.json())).toEqual(original);
    }
    // Whitespace the server trims anyway is still the same answer.
    expect((await post(app, answerUrl(question.id), text('  ayse ', key))).statusCode).toBe(200);

    // Nothing ran twice: no model call, no resume, no message, not even an event.
    expect(turnsStarted(built)).toBe(calls + 1);
    expect(fake.resumed).toHaveLength(1);
    expect(app.studio.bus.lastSequence).toBe(sequence);
    expect(ofType(events, 'question.answered')).toHaveLength(1);
    expect(count(app, 'messages', `conversation_id = '${conversationId}'`)).toBe(4);
    expect(count(app, 'question_answers')).toBe(1);

    // A DIFFERENT second answer is still refused: same key, other value; other key; no key.
    expectApiError(await post(app, answerUrl(question.id), text('mehmet', key)), 409, 'conflict');
    expectApiError(await post(app, answerUrl(question.id), text('ayse', rid())), 409, 'conflict');
    expectApiError(await post(app, answerUrl(question.id), text('ayse')), 409, 'conflict');
    expect(fake.resumed).toHaveLength(1);
    expect(app.studio.bus.lastSequence).toBe(sequence);
  });

  it('concurrent duplicates: one answer reaches the run, every duplicate gets the same response', async () => {
    const built = await waiting();
    const { app, fake, events, question, conversationId, provider } = built;
    const calls = turnsStarted(built);
    const key = rid();

    // The engine takes a moment to resume the run, so the duplicates really overlap.
    const gate = deferred();
    const resume = fake.resumeAfterInput.bind(fake);
    let entered = 0;
    fake.resumeAfterInput = async (...args: Parameters<typeof resume>) => {
      entered += 1;
      await gate.promise;
      return resume(...args);
    };

    const same = Array.from({ length: 6 }, () =>
      post(app, answerUrl(question.id), text('ayse', key)),
    );
    const other = post(app, answerUrl(question.id), text('mehmet', rid()));
    const keyless = post(app, answerUrl(question.id), text('ayse'));
    const sameKeyOtherValue = post(app, answerUrl(question.id), text('mehmet', key));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(entered).toBe(1);
    gate.resolve();

    const responses = await Promise.all(same);
    const bodies = responses.map((res) => {
      expect(res.statusCode, res.body).toBe(200);
      return AnswerQuestionResponse.parse(res.json());
    });
    for (const body of bodies) expect(body).toEqual(bodies[0]);
    for (const refused of [await other, await keyless, await sameKeyOtherValue])
      expectApiError(refused, 409, 'conflict');
    await idle(app, conversationId);

    expect(fake.resumed).toEqual([
      { questionId: question.id, answers: [{ id: 'q1', kind: 'text', value: 'ayse' }] },
    ]);
    expect(turnsStarted(built)).toBe(calls + 1);
    expect(provider.maxRunning).toBe(1);
    expect(ofType(events, 'question.answered')).toHaveLength(1);
    expect(count(app, 'messages', `conversation_id = '${conversationId}' AND role = 'user'`)).toBe(
      2,
    );
    expect(count(app, 'question_answers')).toBe(1);
  });

  it('a failed first attempt leaves nothing behind: the same key can try again', async () => {
    const built = await waiting();
    const { app, fake, question } = built;
    const key = rid();
    expectApiError(
      await post(app, answerUrl(question.id), {
        answers: [{ id: 'q1', value: '  ' }],
        clientRequestId: key,
      }),
      400,
      'validation_failed',
    );
    expect(fake.resumed).toHaveLength(0);
    expect(count(app, 'question_answers')).toBe(0);
    expect((await post(app, answerUrl(question.id), text('ayse', key))).statusCode).toBe(200);
    expect(fake.resumed).toHaveLength(1);
  });

  it('dismissed and answered questions are never reopened', async () => {
    // Dismissed: no answer is accepted afterwards, with or without a key.
    const dismissed = await waiting();
    const key = rid();
    expect(
      (await post(dismissed.app, `/api/questions/${dismissed.question.id}/dismiss`)).statusCode,
    ).toBe(200);
    for (const body of [text('ayse'), text('ayse', key), text('ayse', key)])
      expectApiError(
        await post(dismissed.app, answerUrl(dismissed.question.id), body),
        409,
        'conflict',
      );
    expectApiError(
      await post(dismissed.app, `/api/conversations/${dismissed.conversationId}/messages`, {
        text: 'ayse',
        clientRequestId: rid(),
        questionId: dismissed.question.id,
      }),
      409,
      'conflict',
    );
    expect((await lastQuestion(dismissed.app, dismissed.conversationId)).status).toBe('dismissed');
    expect(ofType(dismissed.events, 'question.answered').map((e) => e.payload.status)).toEqual([
      'dismissed',
    ]);
    expect(count(dismissed.app, 'question_answers')).toBe(0);
    // The run was told once that nobody will answer; never an answer.
    expect(dismissed.fake.resumed).toEqual([{ questionId: dismissed.question.id, answers: [] }]);

    // Answered: a later dismiss is a no-op, the answer stands.
    const answered = await waiting();
    expect(
      (await post(answered.app, answerUrl(answered.question.id), text('ayse', rid()))).statusCode,
    ).toBe(200);
    await idle(answered.app, answered.conversationId);
    const sequence = answered.app.studio.bus.lastSequence;
    const after = await post(answered.app, `/api/questions/${answered.question.id}/dismiss`);
    expect(AgentQuestion.parse(after.json()).status).toBe('answered');
    expect(answered.app.studio.bus.lastSequence).toBe(sequence);
    expect(answered.fake.resumed).toHaveLength(1);
    expect(ofType(answered.events, 'question.answered')).toHaveLength(1);
  });

  it('a secret answer is retried by key without the secret ever being stored', async () => {
    const built = await waiting([
      { text: 'Test hesabının parolası nedir?', kind: 'secret', secretName: 'PAROLA' },
      { text: 'Hangi kullanıcı?' },
    ]);
    const { app, fake, question, conversationId, dataDir } = built;
    const key = rid();
    const body = (secret: string, user = 'ayse') => ({
      answers: [
        { id: 'q1', value: secret },
        { id: 'q2', value: user },
      ],
      clientRequestId: key,
    });
    const first = await post(app, answerUrl(question.id), body(SECRET));
    expect(first.statusCode, first.body).toBe(200);
    await idle(app, conversationId);
    const again = await post(app, answerUrl(question.id), body(SECRET));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    // The non-secret part still has to match.
    expectApiError(
      await post(app, answerUrl(question.id), body(SECRET, 'mehmet')),
      409,
      'conflict',
    );
    expect(fake.resumed).toHaveLength(1);

    const row = app.studio.database.sqlite
      .prepare('SELECT * FROM question_answers')
      .get() as Record<string, string>;
    expect(JSON.stringify(row)).not.toContain(SECRET);
    // The fingerprint does not depend on the secret, so it cannot be used to guess it.
    const retryWithOtherSecret = await post(app, answerUrl(question.id), body('başka-bir-değer'));
    expect(retryWithOtherSecret.statusCode).toBe(200);
    expect(fake.resumed).toHaveLength(1);
    expect(JSON.stringify(again.json())).not.toContain(SECRET);
    await app.close();
    const { readFileSync } = await import('node:fs');
    const { databaseFilePath } = await import('../src/db/connection.ts');
    expect(readFileSync(databaseFilePath(dataDir)).includes(Buffer.from(SECRET))).toBe(false);
  });

  it('validates the key and still knows unknown questions', async () => {
    const built = await waiting();
    const { app, question } = built;
    expectApiError(
      await post(app, answerUrl(question.id), { ...text('ayse'), clientRequestId: 'short' }),
      400,
      'validation_failed',
    );
    expectApiError(await post(app, answerUrl('nope'), text('ayse', rid())), 404, 'not_found');
    // The answers survive a conversation's deletion no longer than the question does.
    expect((await post(app, answerUrl(question.id), text('ayse', rid()))).statusCode).toBe(200);
    await idle(app, built.conversationId);
    expect(count(app, 'question_answers')).toBe(1);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/conversations/${built.conversationId}` }))
        .statusCode,
    ).toBe(204);
    expect(count(app, 'question_answers')).toBe(0);
  });
});

describe('POST /api/questions/:id/answer: a secret the user does not have (`declined`)', () => {
  const PASSWORD = { text: 'Kurumsal hesabın parolası', kind: 'secret', secretName: 'KURUMSAL' };
  const CODE = { text: 'E-posta kodu', kind: 'secret', secretName: 'KOD', oneTime: true };
  const answer = (built: AgentRig & { question: { id: string } }, body: object) =>
    post(built.app, answerUrl(built.question.id), body);

  it('is an answer: the run goes on without the secret and the agent is told which one is missing', async () => {
    const built = await waiting([PASSWORD, CODE, { text: 'Hangi rol?' }]);
    const res = await answer(built, {
      answers: [
        { id: 'q1', value: '', declined: true },
        { id: 'q2', declined: true },
        { id: 'q3', value: 'alıcı' },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    const { question } = AnswerQuestionResponse.parse(res.json());
    expect(question.status).toBe('answered');
    // The card reads it from the stored question, after a reload too.
    expect(question.questions.map((item) => item.declined)).toEqual([true, true, undefined]);
    await idle(built.app, built.conversationId);
    const stored = await get(built.app, `/api/questions/${question.id}`);
    expect(AgentQuestion.parse(stored.json()).questions).toEqual(question.questions);
    // Neither secret item reaches the engine: nothing to store, park or resolve.
    expect(built.fake.resumed).toEqual([
      { questionId: built.question.id, answers: [{ id: 'q3', kind: 'text', value: 'alıcı' }] },
    ]);
    expect([...built.fake.runs.values()][0]!.state).toBe('running');
    const told = built.provider.calls.at(-1)!.prompt;
    expect(told).toContain('Gizli girdi verilmedi: KURUMSAL');
    // Every kind of secret starts the same way (the card's E2E looks for it).
    expect(told).toMatch(/^Gizli girdi verilmedi: KURUMSAL /m);
    expect(told).toMatch(/^Gizli girdi verilmedi: KOD /m);
    expect(told).toContain('Yeniden isteme');
    expect(told).toContain('"engelli"');
    expect(told).not.toContain('Gizli girdi verildi');
  });

  it('whoever reads the question on `question.answered` finds the mark', async () => {
    const built = await waiting([PASSWORD, { ...PASSWORD, secretName: 'BIREYSEL' }]);
    const read: unknown[] = [];
    built.app.studio.bus.subscribe((event) => {
      if (event.type !== 'question.answered') return;
      const { questions } = built.app.studio.agents.questions.get(event.payload.questionId)!;
      read.push(questions.map((item) => ('declined' in item ? item.declined : 'yok')));
    });
    const res = await answer(built, {
      answers: [
        { id: 'q1', declined: true },
        { id: 'q2', value: SECRET },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(read).toEqual([[true, 'yok']]);
    await idle(built.app, built.conversationId);
  });

  it('an answer that is taken back leaves no mark; the next answer decides on its own', async () => {
    const built = await waiting([PASSWORD]);
    const before = built.app.studio.agents.questions.get(built.question.id)!;
    vi.spyOn(built.app.studio.engine, 'send').mockRejectedValueOnce(
      new AppError('provider_unavailable', 503, 'Bu sağlayıcı kullanılamıyor'),
    );
    const failed = await answer(built, { answers: [{ id: 'q1', declined: true }] });
    expectApiError(failed, 503, 'provider_unavailable');
    expect(built.app.studio.agents.questions.get(built.question.id)).toEqual(before);
    expect(before.status).toBe('open');

    const res = await answer(built, { answers: [{ id: 'q1', value: SECRET }] });
    expect(res.statusCode, res.body).toBe(200);
    const { question } = AnswerQuestionResponse.parse(res.json());
    expect(question.status).toBe('answered');
    expect(question.questions[0]).not.toHaveProperty('declined');
    await idle(built.app, built.conversationId);
    expect(built.provider.calls.at(-1)!.prompt).not.toContain('verilmedi');
  });

  it('one secret given, the other one not: only the given one reaches the run', async () => {
    const built = await waiting([PASSWORD, { ...PASSWORD, secretName: 'BIREYSEL' }]);
    const res = await answer(built, {
      answers: [
        { id: 'q1', declined: true },
        { id: 'q2', value: SECRET },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    await idle(built.app, built.conversationId);
    expect(built.fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q2', kind: 'secret', value: SECRET, secretName: 'BIREYSEL' },
    ]);
    expect(
      AnswerQuestionResponse.parse(res.json()).question.questions.map((item) => item.declined),
    ).toEqual([true, undefined]);
    const told = built.provider.calls.at(-1)!.prompt;
    expect(told).toContain('Gizli girdi verilmedi: KURUMSAL');
    expect(told).toContain('Gizli girdi verildi: BIREYSEL');
    expect(told).not.toContain(SECRET);
  });

  it('declined with a value, on another kind of item, or an empty value alone: 400, the question stays open', async () => {
    const built = await waiting([PASSWORD, { text: 'Hangi rol?' }]);
    const role = { id: 'q2', value: 'alıcı' };
    for (const answers of [
      [{ id: 'q1', value: SECRET, declined: true }, role],
      [{ id: 'q1', values: [SECRET], declined: true }, role],
      [{ id: 'q1', value: '' }, role],
      [{ id: 'q1' }, role],
      [{ id: 'q1', value: '', declined: false }, role],
      [
        { id: 'q1', declined: true },
        { ...role, declined: true },
      ],
      [
        { id: 'q1', declined: true },
        { id: 'q2', declined: true },
      ],
    ]) {
      const res = await answer(built, { answers });
      expectApiError(res, 400, 'validation_failed');
      expect(res.body).not.toContain(SECRET);
    }
    expect(built.fake.resumed).toEqual([]);
    expect(
      AgentQuestion.parse((await get(built.app, `/api/questions/${built.question.id}`)).json())
        .status,
    ).toBe('open');
  });

  it('the idempotency key tells "do not have it" from a value', async () => {
    for (const [first, second] of [
      [{ declined: true }, { value: SECRET }],
      [{ value: SECRET }, { declined: true }],
    ]) {
      const built = await waiting([PASSWORD]);
      const clientRequestId = rid();
      const send = (item: object) =>
        answer(built, { answers: [{ id: 'q1', ...item }], clientRequestId });
      const original = await send(first!);
      expect(original.statusCode, original.body).toBe(200);
      await idle(built.app, built.conversationId);
      const again = await send(first!);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json()).toEqual(original.json());
      expectApiError(await send(second!), 409, 'conflict');
      expect(built.fake.resumed).toHaveLength(1);
    }
  });
});
