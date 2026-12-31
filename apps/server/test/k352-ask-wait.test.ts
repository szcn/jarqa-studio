import { describe, expect, it } from 'vitest';
import { AgentQuestion, AnswerQuestionResponse, ConversationWorkspace } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { AskWaiters, answeredText } from '../src/agents/ask-wait.ts';
import { loadConfig } from '../src/config.ts';
import { agentChat, byAgent, resultsOf } from './agent-helpers.ts';
import { create, createDone, detail, expectApiError, idle, post, rid } from './chat-helpers.ts';
import { agentScript } from './fake-provider.ts';
import { agentRig, ask, START } from './faz5-helpers.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('K-352: AskWaiters', () => {
  it('answer, dismissal, timeout and stop each end the wait once', async () => {
    const waiters = new AskWaiters();
    const signal = new AbortController().signal;
    const answered = waiters.wait('a', 5000, signal);
    expect(waiters.has('a')).toBe(true);
    const claim = waiters.claim('a')!;
    expect(waiters.claim('a')).toBeNull(); // one answer at a time
    claim.deliver({ kind: 'answered', lines: ['x'] });
    expect(await answered).toEqual({ kind: 'answered', lines: ['x'] });
    expect(waiters.has('a')).toBe(false);
    expect(waiters.claim('a')).toBeNull();

    const dismissed = waiters.wait('b', 5000, signal);
    expect(waiters.settle('b', { kind: 'dismissed' })).toBe(true);
    expect(waiters.settle('b', { kind: 'dismissed' })).toBe(false);
    expect(await dismissed).toEqual({ kind: 'dismissed' });

    expect(await waiters.wait('c', 20, signal)).toEqual({ kind: 'timeout' });
    const stop = new AbortController();
    const stopped = waiters.wait('d', 5000, stop.signal);
    stop.abort();
    expect(await stopped).toEqual({ kind: 'aborted' });
    expect(await waiters.wait('e', 5000, stop.signal)).toEqual({ kind: 'aborted' });
  });

  it('a claimed wait does not time out; a refused answer lets it go on (or end)', async () => {
    const waiters = new AskWaiters();
    const signal = new AbortController().signal;
    let outcome: unknown = null;
    void waiters.wait('a', 40, signal).then((o) => (outcome = o));
    const claim = waiters.claim('a')!;
    await sleep(80);
    expect(outcome).toBeNull(); // past its time, but an answer is being applied
    claim.release();
    await sleep(10);
    expect(outcome).toEqual({ kind: 'timeout' });
    expect(answeredText(['ALICI'])).toContain('ALICI');
  });

  it('the wait time: 600 s by default, 0 turns it off', () => {
    expect(loadConfig({}).askWaitMs).toBe(600_000);
    expect(loadConfig({ STUDIO_ASK_WAIT_SECONDS: '0' }).askWaitMs).toBe(0);
    expect(loadConfig({ STUDIO_ASK_WAIT_SECONDS: '90' }).askWaitMs).toBe(90_000);
    expect(() => loadConfig({ STUDIO_ASK_WAIT_SECONDS: '-1' })).toThrow();
    // K-418: on unless told otherwise.
    expect(loadConfig({}).askWaitChat).toBe(true);
    expect(loadConfig({ STUDIO_ASK_WAIT_CHAT: '0' }).askWaitChat).toBeUndefined();
    expect(loadConfig({ STUDIO_ASK_WAIT_CHAT: '1' }).askWaitChat).toBe(true);
  });
});

describe('K-352: `user.ask` waits in its call (skill mode)', () => {
  async function asking(config: { guards?: 'off'; askWaitMs?: number; askWaitChat?: boolean }) {
    const built = await agentChat({ config, skillModePlaywright: () => null });
    built.provider.script = byAgent(built.provider, {
      'qa-orchestrator': (input) =>
        input.prompt.includes('sor')
          ? [
              {
                tool: 'user.ask',
                args: { questions: [{ text: 'Hangi hesap?', options: ['ALICI', 'SATICI'] }] },
              },
              { text: 'SORU-SONRASI' },
            ]
          : [{ text: 'teşekkürler' }],
    });
    return built;
  }
  const openQuestion = async (app: FastifyInstance, conversationId: string) => {
    for (let i = 0; i < 250; i += 1) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}/workspace`,
      });
      const found = ConversationWorkspace.parse(res.json()).questions[0];
      if (found !== undefined) return found;
      await sleep(20);
    }
    throw new Error('no question was asked');
  };

  it('the answer comes back as the tool result while the turn is still running', async () => {
    const { app, provider } = await asking({
      guards: 'off',
      askWaitMs: 10_000,
      askWaitChat: true,
    });
    const sent = await create(app, 'sor bakalım');
    const id = sent.conversation.id;
    const question = await openQuestion(app, id);
    expect(question).toMatchObject({ status: 'open', waiting: true });
    expect(
      AgentQuestion.parse(
        (await app.inject({ method: 'GET', url: `/api/questions/${question.id}` })).json(),
      ).waiting,
    ).toBe(true);
    // The turn has not ended: the tool call is open.
    expect(resultsOf(provider, 'user.ask')).toHaveLength(0);
    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const answered = AnswerQuestionResponse.parse(res.json());
    expect(answered).toMatchObject({ userMessageId: null, assistantMessageId: null });
    expect(answered.question.status).toBe('answered');
    expect(answered.question.waiting).toBeUndefined();
    await idle(app, id);
    const result = resultsOf(provider, 'user.ask')[0]!;
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain('Kullanıcı yanıtladı');
    expect(result.text).toContain('ALICI');
    // One turn: the same assistant message went on after the answer; no message was added.
    const messages = (await detail(app, id)).messages;
    expect(messages).toHaveLength(2);
    expect(JSON.stringify(messages.at(-1))).toContain('SORU-SONRASI');
    const again = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: 'q1', value: 'SATICI' }],
    });
    expectApiError(again, 409, 'conflict');
  });

  it('a secret the user does not have: the waiting call says so and does not tell the agent to use it', async () => {
    const built = await agentRig({
      config: { guards: 'off', askWaitMs: 10_000, askWaitChat: true },
      skillModePlaywright: () => null,
    });
    const { app, provider, fake } = built;
    const secret = (secretName: string) => ({ text: secretName, kind: 'secret', secretName });
    provider.script = agentScript(provider, [
      START,
      ask([secret('KURUMSAL'), secret('BIREYSEL')]),
      { text: 'SORU-SONRASI' },
    ]);
    const sent = await create(app, 'başla', { agentId: 'ui-test-expert' });
    const id = sent.conversation.id;
    const question = await openQuestion(app, id);
    expect(question).toMatchObject({ status: 'open', waiting: true });
    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [
        { id: 'q1', declined: true },
        { id: 'q2', value: 'Synth-Parola-352' },
      ],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    await idle(app, id);
    expect(fake.resumed.at(-1)!.answers).toEqual([
      { id: 'q2', kind: 'secret', value: 'Synth-Parola-352', secretName: 'BIREYSEL' },
    ]);
    expect(
      AnswerQuestionResponse.parse(res.json()).question.questions.map((item) => item.declined),
    ).toEqual([true, undefined]);
    const result = resultsOf(provider, 'user.ask')[0]!;
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain('Gizli girdi verilmedi: KURUMSAL');
    expect(result.text).toContain('{{secret:BIREYSEL}}');
    expect(result.text).not.toContain('{{secret:KURUMSAL}}');
    expect(JSON.stringify((await detail(app, id)).messages)).toContain('SORU-SONRASI');
  });

  it('no answer in time: the turn ends with the open question, answered as before', async () => {
    const { app, provider } = await asking({ guards: 'off', askWaitMs: 120, askWaitChat: true });
    const sent = await createDone(app, 'sor bakalım');
    const id = sent.conversation.id;
    const question = await openQuestion(app, id);
    expect(question.status).toBe('open');
    expect(question.waiting).toBeUndefined();
    expect(resultsOf(provider, 'user.ask')[0]!.text).toContain('gelmedi');
    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(AnswerQuestionResponse.parse(res.json()).userMessageId).not.toBeNull();
    await idle(app, id);
  });

  it('a dismissal ends the wait; a stop ends it too', async () => {
    const { app, provider } = await asking({
      guards: 'off',
      askWaitMs: 10_000,
      askWaitChat: true,
    });
    const sent = await create(app, 'sor bakalım');
    const question = await openQuestion(app, sent.conversation.id);
    const res = await post(app, `/api/questions/${question.id}/dismiss`);
    expect(res.statusCode, res.body).toBe(200);
    await idle(app, sent.conversation.id);
    expect(resultsOf(provider, 'user.ask')[0]).toMatchObject({ isError: true });
    expect(resultsOf(provider, 'user.ask')[0]!.text).toContain('kapattı');
  });

  it('guards on, no wait time, or the chat switch off: unchanged (the turn ends at once)', async () => {
    for (const config of [
      {},
      { askWaitMs: 10_000, askWaitChat: true }, // guards on
      { guards: 'off' as const },
      { guards: 'off' as const, askWaitMs: 0, askWaitChat: true },
      // The wait time alone is the graph tasks'; `user.ask` needs STUDIO_ASK_WAIT_CHAT too.
      { guards: 'off' as const, askWaitMs: 10_000 },
    ]) {
      const { app, provider } = await asking(config);
      const sent = await createDone(app, 'sor bakalım');
      const question = await openQuestion(app, sent.conversation.id);
      expect(question.waiting).toBeUndefined();
      expect(resultsOf(provider, 'user.ask')[0]!.text).toContain('Şimdi DUR');
      expect(resultsOf(provider, 'user.ask')[0]!.text).not.toContain('gelmedi');
    }
  });
});
