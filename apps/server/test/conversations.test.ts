import { describe, expect, it } from 'vitest';
import {
  CancelResponse,
  Conversation,
  ConversationListResponse,
  MessageListResponse,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import {
  accepted,
  chat,
  count,
  create,
  createDone,
  detail,
  expectApiError,
  getMessage,
  idle,
  ofType,
  post,
  rid,
  send,
  sendDone,
  textOf,
  typesFor,
} from './chat-helpers.ts';
import { CONNECTED, deferred, heldEcho, ScriptedProvider, stall } from './fake-provider.ts';
import { captureLogger, tempDir, waitFor } from './helpers.ts';

const base = '/api/conversations';

async function list(app: FastifyInstance, query = ''): Promise<ConversationListResponse> {
  const res = await app.inject({ method: 'GET', url: `${base}${query}` });
  expect(res.statusCode, res.body).toBe(200);
  return ConversationListResponse.parse(res.json());
}

function patch(app: FastifyInstance, id: string, payload: object) {
  return app.inject({ method: 'PATCH', url: `${base}/${id}`, payload });
}

describe('POST /api/conversations', () => {
  it('accepts the first message, streams the answer and records it', async () => {
    const { app, provider, events } = await chat();
    const res = await post(app, base, { text: 'merhaba', clientRequestId: rid() });
    const body = accepted(res);

    expect(body.conversation).toMatchObject({
      title: 'merhaba',
      titleSource: 'auto',
      providerKind: 'claude-local',
      model: null,
      activeMessageId: body.assistantMessage.id,
      messageCount: 2,
      archivedAt: null,
    });
    expect(body.userMessage).toMatchObject({ role: 'user', status: 'completed', replyTo: null });
    expect(textOf(body.userMessage)).toBe('merhaba');
    expect(body.assistantMessage).toMatchObject({
      role: 'assistant',
      status: 'streaming',
      replyTo: body.userMessage.id,
      completedAt: null,
      error: null,
    });

    const id = body.conversation.id;
    await idle(app, id);
    expect(typesFor(events, id)).toEqual([
      'conversation.created',
      'message.created',
      'message.started',
      'message.completed',
    ]);
    expect(ofType(events, 'conversation.created')[0]!.payload).toEqual({
      conversationId: id,
    });
    expect(ofType(events, 'message.created')[0]!.payload).toEqual({
      conversationId: id,
      messageId: body.userMessage.id,
      role: 'user',
    });
    expect(ofType(events, 'message.started')[0]!.payload).toEqual({
      conversationId: id,
      messageId: body.assistantMessage.id,
      agentId: null,
      agentRunId: null,
      replyTo: body.userMessage.id,
      providerKind: 'claude-local',
    });
    expect(ofType(events, 'message.completed')[0]!.payload).toEqual({
      conversationId: id,
      messageId: body.assistantMessage.id,
      agentId: null,
      agentRunId: null,
      stopReason: 'end_turn',
      usage: { inputTokens: 7, outputTokens: 14 },
    });

    const answer = await getMessage(app, id, body.assistantMessage.id);
    expect(textOf(answer)).toBe('yanıt: merhaba');
    expect(answer).toMatchObject({
      status: 'completed',
      model: 'alpha',
      stopReason: 'end_turn',
      usage: { inputTokens: 7, outputTokens: 14 },
      error: null,
      supersededAt: null,
      sessionMode: 'new',
    });
    expect(answer.completedAt).not.toBeNull();
    expect(body.userMessage.sessionMode).toBeNull();
    expect(body.assistantMessage.sessionMode).toBeNull();

    const after = await detail(app, id);
    expect(after.conversation.activeMessageId).toBeNull();
    expect(after.conversation.messageCount).toBe(2);
    expect(after.messages.map((m) => m.id)).toEqual([
      body.userMessage.id,
      body.assistantMessage.id,
    ]);
    expect(after.hasMore).toBe(false);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toMatchObject({
      conversationId: id,
      prompt: 'merhaba',
      model: null,
      session: { id: null, resumeAt: null },
      history: [],
      ephemeral: false,
    });
    // The provider's own session id is server-side state and never part of a response.
    expect(app.studio.stores.conversations.getConversation(id)?.providerSessionId).toBe('s1');
    expect(JSON.stringify(after)).not.toMatch(/providerSession|providerMessage/);
  });

  it('derives the title from the first non-empty line, at most 60 characters', async () => {
    const { app } = await chat();
    const short = await createDone(app, '\n\n  İlk   satır başlık olur  \nikinci satır');
    expect(short.conversation.title).toBe('İlk satır başlık olur');

    const exact = await createDone(app, 'a'.repeat(60));
    expect(exact.conversation.title).toBe('a'.repeat(60));

    const long = await createDone(app, 'b'.repeat(61) + '\nson');
    expect(long.conversation.title).toBe('b'.repeat(59) + '…');
    expect(long.conversation.title).toHaveLength(60);

    const words = await createDone(app, 'kelime '.repeat(30));
    expect(words.conversation.title.length).toBeLessThanOrEqual(60);
    expect(words.conversation.title.endsWith('…')).toBe(true);
    expect(words.conversation.title).not.toMatch(/\s…$/);
  });

  it('never cuts a title in the middle of a surrogate pair', async () => {
    const { app } = await chat();
    // 58 letters, then an emoji whose two code units straddle the cut at 59.
    const { conversation } = await createDone(app, 'c'.repeat(58) + '😀😀😀 devamı');
    expect(conversation.title.length).toBeLessThanOrEqual(60);
    expect(conversation.title.isWellFormed()).toBe(true);
    expect(conversation.title).not.toContain('�');
    expect((await detail(app, conversation.id)).conversation.title).toBe(conversation.title);
  });

  it('validates the body', async () => {
    const { app, provider } = await chat();
    const bad = [
      {},
      { text: 'x' },
      { text: '   ', clientRequestId: rid() },
      { text: 'x', clientRequestId: 'short' },
      { text: 'x', clientRequestId: rid(), providerKind: 'gpt' },
      { text: 'x'.repeat(20_001), clientRequestId: rid() },
    ];
    for (const payload of bad)
      expectApiError(await post(app, base, payload), 400, 'validation_failed');
    expect(provider.calls).toHaveLength(0);
    expect(count(app, 'conversations')).toBe(0);
  });

  it('passes the chosen model on and rejects a model the provider does not offer', async () => {
    const { app, provider } = await chat();
    const first = await createDone(app, 'bir', { model: 'beta' });
    expect(first.conversation.model).toBe('beta');
    expect(provider.calls[0]!.model).toBe('beta');
    expect((await getMessage(app, first.conversation.id, first.assistantMessage.id)).model).toBe(
      'beta',
    );

    const res = await post(app, base, { text: 'iki', clientRequestId: rid(), model: 'gamma' });
    const error = expectApiError(res, 400, 'validation_failed');
    expect(error.details?.[0]?.path).toBe('body.model');
    expect(count(app, 'conversations')).toBe(1);
    expect(provider.calls).toHaveLength(1);
  });

  it('changes the conversation model with a send and keeps it for later turns', async () => {
    const { app, provider, events } = await chat();
    const { conversation } = await createDone(app, 'bir');
    const id = conversation.id;
    const second = await sendDone(app, id, 'iki', { model: 'beta' });
    expect(second.conversation.model).toBe('beta');
    expect(ofType(events, 'conversation.updated')).toHaveLength(1);
    await sendDone(app, id, 'üç');
    expect(provider.calls.map((c) => c.model)).toEqual([null, 'beta', 'beta']);

    expectApiError(
      await post(app, `${base}/${id}/messages`, {
        text: 'x',
        clientRequestId: rid(),
        model: 'yok',
      }),
      400,
      'validation_failed',
    );
    expect((await detail(app, id)).conversation).toMatchObject({ model: 'beta', messageCount: 6 });
  });
});

describe('idempotency (clientRequestId)', () => {
  it('returns the first result for a repeated create instead of calling the model again', async () => {
    const { app, provider, events } = await chat();
    const payload = { text: 'tek sefer', clientRequestId: rid() };
    const first = accepted(await post(app, base, payload));
    const again = accepted(await post(app, base, payload));
    expect(again.conversation.id).toBe(first.conversation.id);
    expect(again.userMessage.id).toBe(first.userMessage.id);
    expect(again.assistantMessage.id).toBe(first.assistantMessage.id);

    await idle(app, first.conversation.id);
    // After completion the replay shows the finished answer, still without a new call.
    const late = accepted(await post(app, base, payload));
    expect(late.assistantMessage.id).toBe(first.assistantMessage.id);
    expect(late.assistantMessage.status).toBe('completed');
    expect(textOf(late.assistantMessage)).toBe('yanıt: tek sefer');

    expect(provider.calls).toHaveLength(1);
    expect(count(app, 'conversations')).toBe(1);
    expect(count(app, 'messages')).toBe(2);
    expect(ofType(events, 'conversation.created')).toHaveLength(1);
    expect(ofType(events, 'message.started')).toHaveLength(1);
  });

  it('collapses concurrent identical creates into one conversation and one model call', async () => {
    const provider = new ScriptedProvider();
    // Both requests wait in the provider check, so both pass the first idempotency lookup.
    const gate = deferred();
    provider.discoverGate = gate.promise;
    const { app, events } = await chat({ provider });
    const payload = { text: 'aynı anda', clientRequestId: rid() };
    const both = Promise.all([post(app, base, payload), post(app, base, payload)]);
    await waitFor(() => provider.discoverCount >= 1);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();
    const [a, b] = (await both).map(accepted);
    expect(a!.conversation.id).toBe(b!.conversation.id);
    expect(a!.userMessage.id).toBe(b!.userMessage.id);
    expect(a!.assistantMessage.id).toBe(b!.assistantMessage.id);
    await idle(app, a!.conversation.id);
    expect(provider.calls).toHaveLength(1);
    expect(count(app, 'conversations')).toBe(1);
    expect(count(app, 'messages')).toBe(2);
    expect(count(app, 'client_requests')).toBe(1);
    expect(ofType(events, 'conversation.created')).toHaveLength(1);
  });

  it('applies to sends: sequentially and concurrently', async () => {
    const { app, provider } = await chat();
    const { conversation } = await createDone(app, 'bir');
    const url = `${base}/${conversation.id}/messages`;

    const payload = { text: 'iki', clientRequestId: rid() };
    const first = accepted(await post(app, url, payload));
    const again = accepted(await post(app, url, payload));
    expect(again.assistantMessage.id).toBe(first.assistantMessage.id);
    expect(again.userMessage.id).toBe(first.userMessage.id);
    await idle(app, conversation.id);
    expect(provider.calls).toHaveLength(2);

    const next = { text: 'üç', clientRequestId: rid() };
    const [a, b] = (await Promise.all([post(app, url, next), post(app, url, next)])).map(accepted);
    expect(a!.assistantMessage.id).toBe(b!.assistantMessage.id);
    await idle(app, conversation.id);
    expect(provider.calls).toHaveLength(3);
    expect((await detail(app, conversation.id)).conversation.messageCount).toBe(6);
  });

  it('refuses a clientRequestId that was used in another conversation', async () => {
    const { app, provider } = await chat();
    const shared = rid();
    const one = accepted(await post(app, base, { text: 'bir', clientRequestId: shared }));
    await idle(app, one.conversation.id);
    const two = await createDone(app, 'iki');

    const res = await post(app, `${base}/${two.conversation.id}/messages`, {
      text: 'üç',
      clientRequestId: shared,
    });
    expectApiError(res, 409, 'conflict');
    expect(provider.calls).toHaveLength(2);
    expect((await detail(app, two.conversation.id)).conversation.messageCount).toBe(2);
  });
});

describe('one answer at a time', () => {
  it('rejects a second send, retry or edit while an answer is streaming', async () => {
    const { app, provider } = await chat();
    const gate = deferred();
    provider.script = heldEcho(provider, gate.promise);
    const first = await create(app, 'bir');
    const id = first.conversation.id;

    expectApiError(
      await post(app, `${base}/${id}/messages`, { text: 'iki', clientRequestId: rid() }),
      409,
      'conversation_busy',
    );
    expectApiError(
      await post(app, `${base}/${id}/messages/${first.assistantMessage.id}/retry`, {
        clientRequestId: rid(),
      }),
      409,
      'conversation_busy',
    );
    expectApiError(
      await post(app, `${base}/${id}/messages/${first.userMessage.id}/edit`, {
        text: 'başka',
        clientRequestId: rid(),
      }),
      409,
      'conversation_busy',
    );
    expect(provider.calls).toHaveLength(1);
    expect(count(app, 'messages')).toBe(2);

    gate.resolve();
    await idle(app, id);
    const second = await sendDone(app, id, 'iki');
    expect(textOf(await getMessage(app, id, second.assistantMessage.id))).toBe('yanıt: iki');
    expect(provider.calls).toHaveLength(2);
  });

  it('lets only one of two concurrent, different sends through', async () => {
    const { app, provider } = await chat();
    const { conversation } = await createDone(app, 'bir');
    const gate = deferred();
    provider.script = heldEcho(provider, gate.promise);
    const url = `${base}/${conversation.id}/messages`;
    const results = await Promise.all([
      post(app, url, { text: 'A', clientRequestId: rid() }),
      post(app, url, { text: 'B', clientRequestId: rid() }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expectApiError(
      results.find((r) => r.statusCode === 409)!,
      409,
      'conversation_busy',
    );
    gate.resolve();
    await idle(app, conversation.id);
    expect(provider.calls).toHaveLength(2);
    expect((await detail(app, conversation.id)).conversation.messageCount).toBe(4);
  });

  it('does not block other conversations', async () => {
    const { app, provider } = await chat();
    const gate = deferred();
    provider.script = (input, call) =>
      input.prompt === 'bekle'
        ? heldEcho(provider, gate.promise)(input, call)
        : provider.echo(input);
    const slow = await create(app, 'bekle');
    const fast = await createDone(app, 'hızlı');
    expect(textOf(await getMessage(app, fast.conversation.id, fast.assistantMessage.id))).toBe(
      'yanıt: hızlı',
    );
    expect((await detail(app, slow.conversation.id)).conversation.activeMessageId).toBe(
      slow.assistantMessage.id,
    );
    gate.resolve();
    await idle(app, slow.conversation.id);
  });
});

describe('provider session and history', () => {
  it('continues the provider session natively and passes the earlier turns as history', async () => {
    const { app, provider, events } = await chat();
    const { conversation } = await createDone(app, 'bir');
    const id = conversation.id;
    await sendDone(app, id, 'iki');
    await sendDone(app, id, 'üç');

    expect(provider.calls[1]!.session).toEqual({ id: 's1', resumeAt: 's1:1' });
    expect(provider.calls[1]!.history).toEqual([
      { role: 'user', text: 'bir' },
      { role: 'assistant', text: 'yanıt: bir' },
    ]);
    expect(provider.calls[2]!.session).toEqual({ id: 's1', resumeAt: 's1:2' });
    expect(provider.calls[2]!.history.map((h) => h.text)).toEqual([
      'bir',
      'yanıt: bir',
      'iki',
      'yanıt: iki',
    ]);
    expect(provider.sessions.get('s1')).toEqual(['bir', 'iki', 'üç']);
    expect(
      (await detail(app, id)).messages
        .filter((m) => m.role === 'assistant')
        .map((m) => m.sessionMode),
    ).toEqual(['new', 'native', 'native']);
    // Same process, session never lost: nothing to announce.
    expect(ofType(events, 'session.resumed')).toHaveLength(0);
  });

  it('keeps conversations isolated: no shared session, no shared history', async () => {
    const { app, provider } = await chat();
    const a = await createDone(app, 'a1');
    const b = await createDone(app, 'b1');
    await sendDone(app, a.conversation.id, 'a2');
    await sendDone(app, b.conversation.id, 'b2');

    const callsA = provider.calls.filter((c) => c.conversationId === a.conversation.id);
    const callsB = provider.calls.filter((c) => c.conversationId === b.conversation.id);
    expect(callsA[1]!.session.id).toBe('s1');
    expect(callsB[1]!.session.id).toBe('s2');
    expect(callsA[1]!.history.map((h) => h.text)).toEqual(['a1', 'yanıt: a1']);
    expect(callsB[1]!.history.map((h) => h.text)).toEqual(['b1', 'yanıt: b1']);
    expect(provider.sessions.get('s1')).toEqual(['a1', 'a2']);
    expect(provider.sessions.get('s2')).toEqual(['b1', 'b2']);
    expect((await detail(app, a.conversation.id)).messages.map(textOf)).toEqual([
      'a1',
      'yanıt: a1',
      'a2',
      'yanıt: a2',
    ]);
  });
});

describe('POST /api/conversations/:id/cancel', () => {
  it('stops a running answer, keeps its partial text and unlocks the conversation', async () => {
    const { app, provider, events } = await chat();
    provider.script = stall(['yarım ', 'kalan'], 'h1');
    const first = await create(app, 'uzun soru');
    const id = first.conversation.id;
    await waitFor(() => provider.running === 1);

    const res = await post(app, `${base}/${id}/cancel`);
    expect(res.statusCode).toBe(200);
    const body = CancelResponse.parse(res.json());
    expect(body.cancelled).toBe(true);
    expect(body.conversation.activeMessageId).toBeNull();

    const message = await getMessage(app, id, first.assistantMessage.id);
    expect(message).toMatchObject({ status: 'cancelled', error: null, usage: null });
    expect(message.completedAt).not.toBeNull();
    expect(textOf(message)).toBe('yarım kalan');
    expect(ofType(events, 'message.cancelled').map((e) => e.payload)).toEqual([
      {
        conversationId: id,
        messageId: first.assistantMessage.id,
        agentId: null,
        agentRunId: null,
        reason: 'user',
      },
    ]);
    expect(ofType(events, 'message.failed')).toHaveLength(0);
    expect(provider.calls[0]!.signal.aborted).toBe(true);
    await waitFor(() => provider.running === 0);
    expect(app.studio.engine.activeCount).toBe(0);

    // Idle now: cancelling again is harmless.
    const again = CancelResponse.parse((await post(app, `${base}/${id}/cancel`)).json());
    expect(again.cancelled).toBe(false);
    expect(ofType(events, 'message.cancelled')).toHaveLength(1);

    provider.script = undefined;
    const next = await sendDone(app, id, 'devam');
    expect(textOf(await getMessage(app, id, next.assistantMessage.id))).toBe('yanıt: devam');
  });

  it('tolerates two cancels at once and a cancel of an idle or unknown conversation', async () => {
    const { app, provider, events } = await chat();
    provider.script = stall(['x']);
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await waitFor(() => provider.running === 1);
    const both = await Promise.all([
      post(app, `${base}/${id}/cancel`),
      post(app, `${base}/${id}/cancel`),
    ]);
    for (const res of both) {
      expect(res.statusCode).toBe(200);
      expect(CancelResponse.parse(res.json()).conversation.activeMessageId).toBeNull();
    }
    expect(ofType(events, 'message.cancelled')).toHaveLength(1);

    const idleRes = await post(app, `${base}/${id}/cancel`);
    expect(CancelResponse.parse(idleRes.json()).cancelled).toBe(false);
    expectApiError(
      await post(app, `${base}/00000000-0000-4000-8000-000000000000/cancel`),
      404,
      'not_found',
    );
  });
});

describe('retry', () => {
  it('replaces the last answer, reuses the user message and rewinds the provider session', async () => {
    const { app, provider, events } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const two = await sendDone(app, id, 'iki');
    const before = events.length;

    const res = await post(app, `${base}/${id}/messages/${two.assistantMessage.id}/retry`, {
      clientRequestId: rid(),
    });
    const retried = accepted(res);
    expect(retried.userMessage.id).toBe(two.userMessage.id);
    expect(retried.assistantMessage.id).not.toBe(two.assistantMessage.id);
    expect(retried.assistantMessage.replyTo).toBe(two.userMessage.id);
    expect(retried.conversation.messageCount).toBe(4);
    await idle(app, id);

    expect(typesFor(events.slice(before), id)).toEqual([
      'message.superseded',
      'message.started',
      'message.completed',
    ]);
    expect(ofType(events, 'message.superseded')[0]!.payload).toEqual({
      conversationId: id,
      messageIds: [two.assistantMessage.id],
    });
    expect(ofType(events.slice(before), 'message.started')[0]!.payload.replyTo).toBe(
      two.userMessage.id,
    );

    const after = await detail(app, id);
    expect(after.messages.map((m) => m.id)).toEqual([
      one.userMessage.id,
      one.assistantMessage.id,
      two.userMessage.id,
      retried.assistantMessage.id,
    ]);
    expect(after.conversation.messageCount).toBe(4);
    expect(count(app, 'messages', "role = 'user'")).toBe(2);
    // The replaced answer stays in the history, marked.
    const old = await getMessage(app, id, two.assistantMessage.id);
    expect(old.supersededAt).not.toBeNull();
    expect(old.status).toBe('completed');

    expect(provider.calls[2]).toMatchObject({
      prompt: 'iki',
      session: { id: 's1', resumeAt: 's1:1' },
      history: [
        { role: 'user', text: 'bir' },
        { role: 'assistant', text: 'yanıt: bir' },
      ],
    });
    expect(provider.sessions.get('s1')).toEqual(['bir', 'iki']);
  });

  it('starts a fresh session with no history when the first turn is retried', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const retried = accepted(
      await post(app, `${base}/${id}/messages/${one.assistantMessage.id}/retry`, {
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    expect(provider.calls[1]).toMatchObject({
      prompt: 'bir',
      session: { id: null, resumeAt: null },
      history: [],
    });
    expect((await detail(app, id)).messages.map((m) => m.id)).toEqual([
      one.userMessage.id,
      retried.assistantMessage.id,
    ]);
    // The next turn continues the session the retry created, not the abandoned one.
    await sendDone(app, id, 'iki');
    expect(provider.calls[2]!.session).toEqual({ id: 's2', resumeAt: 's2:1' });
  });

  it('only accepts the last assistant message', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const two = await sendDone(app, id, 'iki');
    const retry = (messageId: string) =>
      post(app, `${base}/${id}/messages/${messageId}/retry`, { clientRequestId: rid() });

    expectApiError(await retry(one.assistantMessage.id), 409, 'conflict');
    expectApiError(await retry(two.userMessage.id), 404, 'not_found');
    expectApiError(await retry('00000000-0000-4000-8000-000000000000'), 404, 'not_found');
    expectApiError(
      await post(app, `${base}/${id}/messages/${two.assistantMessage.id}/retry`, {}),
      400,
      'validation_failed',
    );
    expect(provider.calls).toHaveLength(2);
    expect((await detail(app, id)).conversation.activeMessageId).toBeNull();

    // An answer that was already replaced cannot be retried again.
    accepted(await retry(two.assistantMessage.id));
    await idle(app, id);
    expectApiError(await retry(two.assistantMessage.id), 404, 'not_found');
    expect(provider.calls).toHaveLength(3);
  });

  it('is idempotent per clientRequestId', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const url = `${base}/${id}/messages/${one.assistantMessage.id}/retry`;
    const payload = { clientRequestId: rid() };
    const first = accepted(await post(app, url, payload));
    await idle(app, id);
    const again = accepted(await post(app, url, payload));
    expect(again.assistantMessage.id).toBe(first.assistantMessage.id);
    expect(provider.calls).toHaveLength(2);
  });

  it('works for a cancelled answer and rebuilds from history when no rewind point exists', async () => {
    const { app, provider, events } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    provider.script = stall(['yarı'], 's1');
    const two = await send(app, id, 'iki');
    await waitFor(() => provider.running === 1);
    await post(app, `${base}/${id}/cancel`);
    expect((await getMessage(app, id, two.assistantMessage.id)).status).toBe('cancelled');

    provider.script = undefined;
    const retried = accepted(
      await post(app, `${base}/${id}/messages/${two.assistantMessage.id}/retry`, {
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    // The answer before the retried turn completed: the session is rewound to it.
    expect(provider.calls[2]).toMatchObject({
      prompt: 'iki',
      session: { id: 's1', resumeAt: 's1:1' },
    });
    expect(textOf(await getMessage(app, id, retried.assistantMessage.id))).toBe('yanıt: iki');

    // Third turn cancelled, then a fourth turn retried: its anchor (the cancelled answer) has
    // no provider checkpoint, so the context is rebuilt from the stored history.
    provider.script = stall(['kesik'], 's1');
    const three = await send(app, id, 'üç');
    await waitFor(() => provider.running === 1);
    await post(app, `${base}/${id}/cancel`);
    provider.script = undefined;
    const four = await sendDone(app, id, 'dört');
    const calls = provider.calls.length;
    accepted(
      await post(app, `${base}/${id}/messages/${four.assistantMessage.id}/retry`, {
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    expect(provider.calls[calls]).toMatchObject({
      prompt: 'dört',
      session: { id: null, resumeAt: null },
    });
    expect(provider.calls[calls]!.history.map((h) => h.text)).toEqual([
      'bir',
      'yanıt: bir',
      'iki',
      'yanıt: iki',
      'üç',
      'kesik',
    ]);
    expect(ofType(events, 'session.resumed').at(-1)!.payload).toEqual({
      conversationId: id,
      mode: 'reconstructed',
    });
    expect((await getMessage(app, id, three.assistantMessage.id)).status).toBe('cancelled');
  });
});

describe('edit', () => {
  it('replaces a user message and everything after it with a new turn', async () => {
    const { app, provider, events } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const two = await sendDone(app, id, 'iki');
    const three = await sendDone(app, id, 'üç');
    const before = events.length;

    const edited = accepted(
      await post(app, `${base}/${id}/messages/${two.userMessage.id}/edit`, {
        text: 'iki (düzeltilmiş)',
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    expect(edited.userMessage.id).not.toBe(two.userMessage.id);
    expect(textOf(edited.userMessage)).toBe('iki (düzeltilmiş)');

    expect(typesFor(events.slice(before), id)).toEqual([
      'message.superseded',
      'message.created',
      'message.started',
      'message.completed',
    ]);
    expect(ofType(events, 'message.superseded')[0]!.payload.messageIds).toEqual([
      two.userMessage.id,
      two.assistantMessage.id,
      three.userMessage.id,
      three.assistantMessage.id,
    ]);
    const after = await detail(app, id);
    expect(after.messages.map(textOf)).toEqual([
      'bir',
      'yanıt: bir',
      'iki (düzeltilmiş)',
      'yanıt: iki (düzeltilmiş)',
    ]);
    expect(after.conversation).toMatchObject({ messageCount: 4, title: 'bir' });
    expect(count(app, 'messages')).toBe(8);
    expect(provider.calls[3]).toMatchObject({
      prompt: 'iki (düzeltilmiş)',
      session: { id: 's1', resumeAt: 's1:1' },
    });
    expect(provider.calls[3]!.history.map((h) => h.text)).toEqual(['bir', 'yanıt: bir']);
    expect(provider.sessions.get('s1')).toEqual(['bir', 'iki (düzeltilmiş)']);
  });

  it('re-derives an automatic title when the first message is edited, with a fresh session', async () => {
    const { app, provider, events } = await chat();
    const one = await createDone(app, 'eski başlık');
    const id = one.conversation.id;
    await sendDone(app, id, 'iki');
    const edited = accepted(
      await post(app, `${base}/${id}/messages/${one.userMessage.id}/edit`, {
        text: 'yeni başlık',
        clientRequestId: rid(),
      }),
    );
    expect(edited.conversation.title).toBe('yeni başlık');
    expect(edited.conversation.titleSource).toBe('auto');
    await idle(app, id);
    expect(ofType(events, 'conversation.updated')).toHaveLength(1);
    expect(provider.calls[2]).toMatchObject({
      prompt: 'yeni başlık',
      session: { id: null, resumeAt: null },
      history: [],
    });
    expect((await detail(app, id)).messages.map(textOf)).toEqual([
      'yeni başlık',
      'yanıt: yeni başlık',
    ]);
  });

  it('keeps a title the user chose', async () => {
    const { app } = await chat();
    const one = await createDone(app, 'eski');
    const id = one.conversation.id;
    expect((await patch(app, id, { title: 'Benim adım' })).statusCode).toBe(200);
    const edited = accepted(
      await post(app, `${base}/${id}/messages/${one.userMessage.id}/edit`, {
        text: 'bambaşka',
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    expect(edited.conversation).toMatchObject({ title: 'Benim adım', titleSource: 'user' });
  });

  it('only accepts a current user message', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const edit = (messageId: string, payload: object = { text: 'x', clientRequestId: rid() }) =>
      post(app, `${base}/${id}/messages/${messageId}/edit`, payload);
    expectApiError(await edit(one.assistantMessage.id), 404, 'not_found');
    expectApiError(await edit('00000000-0000-4000-8000-000000000000'), 404, 'not_found');
    expectApiError(
      await edit(one.userMessage.id, { clientRequestId: rid() }),
      400,
      'validation_failed',
    );
    expect(provider.calls).toHaveLength(1);
    accepted(await edit(one.userMessage.id));
    await idle(app, id);
    expectApiError(await edit(one.userMessage.id), 404, 'not_found');
    expect((await detail(app, id)).conversation.activeMessageId).toBeNull();
  });
});

describe('provider failures', () => {
  it('records an error event from the provider and lets the user retry', async () => {
    const { app, provider, events } = await chat();
    provider.script = async function* () {
      yield { type: 'session', sessionId: 'e1', mode: 'new' };
      yield { type: 'text', text: 'kıs' };
      yield { type: 'error', error: { code: 'network', message: 'Ağ yok.', retryable: true } };
      yield { type: 'text', text: 'ASLA' };
    };
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await idle(app, id);

    const failed = await getMessage(app, id, first.assistantMessage.id);
    expect(failed).toMatchObject({
      status: 'failed',
      error: { code: 'network', message: 'Ağ yok.', retryable: true },
      stopReason: null,
      usage: null,
    });
    expect(textOf(failed)).toBe('kıs');
    expect(ofType(events, 'message.failed').map((e) => e.payload)).toEqual([
      {
        conversationId: id,
        messageId: first.assistantMessage.id,
        agentId: null,
        agentRunId: null,
        error: { code: 'network', message: 'Ağ yok.', retryable: true },
      },
    ]);
    expect(ofType(events, 'message.completed')).toHaveLength(0);
    await waitFor(() => provider.running === 0);

    provider.script = undefined;
    const retried = accepted(
      await post(app, `${base}/${id}/messages/${first.assistantMessage.id}/retry`, {
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    const answer = await getMessage(app, id, retried.assistantMessage.id);
    expect(answer.status).toBe('completed');
    expect(textOf(answer)).toBe('yanıt: soru');
    expect((await detail(app, id)).messages).toHaveLength(2);
  });

  it('turns a throwing provider into a generic internal failure without leaking the cause', async () => {
    const { app, provider, events } = await chat();
    provider.script = async function* () {
      yield { type: 'text', text: 'ön' };
      throw new Error('GİZLİ-NEDEN /Users/kisi/.secret token=abcdef123456');
    };
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await idle(app, id);
    const failed = await getMessage(app, id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'internal', retryable: true });
    expect(textOf(failed)).toBe('ön');
    const visible =
      JSON.stringify(await detail(app, id)) +
      JSON.stringify(events) +
      JSON.stringify(app.studio.database.sqlite.prepare('SELECT * FROM messages').all()) +
      JSON.stringify(app.studio.database.sqlite.prepare('SELECT * FROM events').all());
    expect(visible).not.toContain('GİZLİ');
    expect(visible).not.toContain('abcdef123456');
    expect((await detail(app, id)).conversation.activeMessageId).toBeNull();
    expect(app.studio.engine.activeCount).toBe(0);
  });

  it('fails the answer and unlocks the conversation when the provider cannot even start', async () => {
    const { app, provider, events } = await chat();
    provider.stream = () => {
      throw new Error('spawn EACCES token=abcdef123456');
    };
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await idle(app, id);
    const failed = await getMessage(app, id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'internal', retryable: true });
    expect(ofType(events, 'message.failed')).toHaveLength(1);
    expect(app.studio.engine.activeCount).toBe(0);
    expect(JSON.stringify(failed)).not.toContain('abcdef123456');
  });

  it('still finishes a cancel when the provider ignores the abort signal', async () => {
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield { type: 'text', text: 'inatçı' };
      await new Promise(() => {});
    };
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await waitFor(() => provider.running === 1);
    const res = await post(app, `${base}/${id}/cancel`);
    expect(CancelResponse.parse(res.json())).toMatchObject({
      cancelled: true,
      conversation: { activeMessageId: null },
    });
    const message = await getMessage(app, id, first.assistantMessage.id);
    expect(message.status).toBe('cancelled');
    expect(textOf(message)).toBe('inatçı');
    expect(app.studio.engine.activeCount).toBe(0);
  });

  it('fails the answer when the stream ends without done or error', async () => {
    const { app, provider, events } = await chat();
    provider.script = async function* () {
      yield { type: 'text', text: 'yarıda' };
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const failed = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(textOf(failed)).toBe('yarıda');
    expect(ofType(events, 'message.failed')).toHaveLength(1);
  });

  it('stores error messages exactly as bounded by the contract', async () => {
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield {
        type: 'error',
        error: { code: 'refusal', message: 'Model reddetti.', retryable: false },
      };
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    expect((await getMessage(app, first.conversation.id, first.assistantMessage.id)).error).toEqual(
      { code: 'refusal', message: 'Model reddetti.', retryable: false },
    );
    // A refusal says nothing about the connection.
    expect(app.studio.providers.status('claude-local')?.state).toBe('connected');
  });
});

describe('timeouts', () => {
  it('fails with `timeout` when the provider never produces a first event', async () => {
    const { app, provider, events } = await chat({ engineTimeouts: { firstEventMs: 40 } });
    // eslint-disable-next-line require-yield -- a provider that never says anything
    provider.script = async function* (input) {
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve()));
    };
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await idle(app, id);
    const failed = await getMessage(app, id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'timeout', retryable: true });
    expect(provider.calls[0]!.signal.aborted).toBe(true);
    await waitFor(() => provider.running === 0);
    expect(ofType(events, 'message.failed')[0]!.payload.error.code).toBe('timeout');
    expect(ofType(events, 'message.cancelled')).toHaveLength(0);
    // A timeout is not evidence that the provider is disconnected.
    expect(app.studio.providers.status('claude-local')?.state).toBe('connected');
  });

  it('fails with `timeout` on silence between events and keeps the text so far', async () => {
    const { app, provider } = await chat({ engineTimeouts: { firstEventMs: 5000, idleMs: 40 } });
    provider.script = stall(['başladı']);
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const failed = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(failed.error?.code).toBe('timeout');
    expect(textOf(failed)).toBe('başladı');
    expect(provider.calls[0]!.signal.aborted).toBe(true);
    await waitFor(() => provider.running === 0);
  });

  it('fails with `timeout` when the whole turn takes too long, however chatty', async () => {
    const { app, provider } = await chat({ engineTimeouts: { totalMs: 80 } });
    provider.script = async function* (input) {
      while (!input.signal.aborted) {
        yield { type: 'text', text: '.' };
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const failed = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error?.code).toBe('timeout');
    expect(textOf(failed)).toMatch(/^\.+$/);
    await waitFor(() => provider.running === 0);
  });

  it('K-356: an external MCP call that never returns fails the turn with `timeout` naming the tool', async () => {
    const { app, provider } = await chat({ engineTimeouts: { externalToolMs: 40 } });
    provider.script = async function* (input) {
      yield { type: 'text', text: 'başladı' };
      yield {
        type: 'tool',
        phase: 'started',
        toolUseId: 't1',
        tool: 'playwright:browser_evaluate',
        summary: '',
        external: true,
      };
      await new Promise<void>((resolve) =>
        input.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const failed = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error?.code).toBe('timeout');
    expect(failed.error?.message).toContain('playwright:browser_evaluate');
    expect(provider.calls[0]!.signal.aborted).toBe(true);
    await waitFor(() => provider.running === 0);
  });

  it('K-356: the limit counts only external MCP calls, and not one that ended', async () => {
    const { app, provider } = await chat({ engineTimeouts: { externalToolMs: 40 } });
    provider.script = async function* () {
      // Studio's own tool and a built-in one stay open past the limit; an MCP call ends in time.
      yield { type: 'tool', phase: 'started', toolUseId: 'a', tool: 'agent.run', summary: '' };
      yield {
        type: 'tool',
        phase: 'started',
        toolUseId: 'b',
        tool: 'Bash',
        summary: '',
        external: true,
      };
      yield {
        type: 'tool',
        phase: 'started',
        toolUseId: 'c',
        tool: 'playwright:browser_click',
        summary: '',
        external: true,
      };
      yield {
        type: 'tool',
        phase: 'completed',
        toolUseId: 'c',
        tool: 'playwright:browser_click',
        summary: '',
        external: true,
      };
      await new Promise((resolve) => setTimeout(resolve, 120));
      yield { type: 'tool', phase: 'completed', toolUseId: 'a', tool: 'agent.run', summary: '' };
      yield {
        type: 'tool',
        phase: 'completed',
        toolUseId: 'b',
        tool: 'Bash',
        summary: '',
        external: true,
      };
      yield { type: 'text', text: 'bitti' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const done = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(done.status).toBe('completed');
  });

  it('does not time out an answer that finishes in time', async () => {
    const { app } = await chat({ engineTimeouts: { firstEventMs: 2000, idleMs: 2000 } });
    const first = await createDone(app, 'soru');
    expect((await getMessage(app, first.conversation.id, first.assistantMessage.id)).status).toBe(
      'completed',
    );
  });
});

describe('unusable provider', () => {
  const cases = [
    { state: 'not_installed', detail: 'Claude Code bulunamadı.' },
    { state: 'authentication_required', detail: 'Giriş yapılmamış.' },
    { state: 'not_configured', detail: 'Anahtar yok.' },
  ] as const;

  for (const { state, detail: reason } of cases) {
    it(`answers 503 with the reason and creates nothing when the provider is ${state}`, async () => {
      const provider = new ScriptedProvider();
      provider.discovery = { ...CONNECTED, state, detail: reason, models: [], defaultModel: null };
      const { app, events } = await chat({ provider });
      const res = await post(app, base, { text: 'merhaba', clientRequestId: rid() });
      const error = expectApiError(res, 503, 'provider_unavailable');
      expect(error.message).toBe(reason);
      expect(provider.calls).toHaveLength(0);
      for (const table of ['conversations', 'messages', 'client_requests'])
        expect(count(app, table)).toBe(0);
      expect(ofType(events, 'conversation.created')).toHaveLength(0);
      expect(ofType(events, 'message.created')).toHaveLength(0);
      expect((await list(app)).items).toEqual([]);
    });
  }

  it('refuses a send in an existing conversation the same way, then recovers after a check', async () => {
    const { app, provider } = await chat();
    const { conversation } = await createDone(app, 'bir');
    provider.discovery = {
      ...CONNECTED,
      state: 'authentication_required',
      detail: 'Giriş gerekli.',
    };
    expect((await post(app, '/api/providers/claude-local/check')).statusCode).toBe(200);

    const res = await post(app, `${base}/${conversation.id}/messages`, {
      text: 'iki',
      clientRequestId: rid(),
    });
    expect(expectApiError(res, 503, 'provider_unavailable').message).toBe('Giriş gerekli.');
    expect(count(app, 'messages')).toBe(2);
    expect(provider.calls).toHaveLength(1);
    expect((await detail(app, conversation.id)).conversation.activeMessageId).toBeNull();

    provider.discovery = { ...CONNECTED };
    await post(app, '/api/providers/claude-local/check');
    await sendDone(app, conversation.id, 'iki');
    expect(provider.calls).toHaveLength(2);
  });

  it('answers 503 for a provider kind that is not available', async () => {
    const { app } = await chat();
    expectApiError(
      await post(app, base, { text: 'x', clientRequestId: rid(), providerKind: 'anthropic-api' }),
      503,
      'provider_unavailable',
    );
    expect(count(app, 'conversations')).toBe(0);
  });
});

describe('PATCH /api/conversations/:id', () => {
  it('renames (titleSource user), archives and unarchives', async () => {
    const { app, events } = await chat();
    const { conversation } = await createDone(app, 'ilk başlık');
    const id = conversation.id;

    const renamed = await patch(app, id, { title: '  Yeni ad  ' });
    expect(renamed.statusCode).toBe(200);
    expect(Conversation.parse(renamed.json())).toMatchObject({
      title: 'Yeni ad',
      titleSource: 'user',
      archivedAt: null,
    });
    expect(ofType(events, 'conversation.updated').at(-1)!.payload).toEqual({ conversationId: id });

    const archived = Conversation.parse((await patch(app, id, { archived: true })).json());
    expect(archived.archivedAt).not.toBeNull();
    expect((await list(app)).items).toEqual([]);
    expect((await list(app, '?archived=true')).items.map((c) => c.id)).toEqual([id]);
    // Archiving again keeps the original moment.
    const again = Conversation.parse((await patch(app, id, { archived: true })).json());
    expect(again.archivedAt).toBe(archived.archivedAt);

    const restored = Conversation.parse((await patch(app, id, { archived: false })).json());
    expect(restored.archivedAt).toBeNull();
    expect(restored.title).toBe('Yeni ad');
    expect((await list(app)).items.map((c) => c.id)).toEqual([id]);
    expect((await list(app, '?archived=true')).items).toEqual([]);
    expect(ofType(events, 'conversation.updated')).toHaveLength(4);
  });

  it('sets and clears the model, refusing one the provider does not offer', async () => {
    const { app } = await chat();
    const { conversation } = await createDone(app, 'bir');
    const id = conversation.id;
    expect(Conversation.parse((await patch(app, id, { model: 'beta' })).json()).model).toBe('beta');
    expectApiError(await patch(app, id, { model: 'gamma' }), 400, 'validation_failed');
    expect(Conversation.parse((await patch(app, id, { model: null })).json()).model).toBeNull();
  });

  it('rejects an empty body, unknown fields, bad values and unknown conversations', async () => {
    const { app, events } = await chat();
    const { conversation } = await createDone(app, 'bir');
    const id = conversation.id;
    const before = events.length;
    for (const payload of [
      {},
      { baslik: 'x' },
      { title: 'x', extra: 1 },
      { title: '   ' },
      { title: 'x'.repeat(201) },
      { archived: 'yes' },
    ])
      expectApiError(await patch(app, id, payload), 400, 'validation_failed');
    expectApiError(
      await patch(app, '00000000-0000-4000-8000-000000000000', { title: 'x' }),
      404,
      'not_found',
    );
    expect(events).toHaveLength(before);
    expect((await detail(app, id)).conversation).toMatchObject({
      title: 'bir',
      titleSource: 'auto',
    });
  });
});

describe('GET /api/conversations', () => {
  it('pages newest-first by updatedAt without duplicates or gaps', async () => {
    const { app } = await chat();
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1)
      ids.push((await createDone(app, `konuşma ${i}`)).conversation.id);

    const seen: Conversation[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const page: ConversationListResponse = await list(
        app,
        `?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      sizes.push(page.items.length);
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(sizes).toEqual([3, 3, 1]);
    expect(new Set(seen.map((c) => c.id)).size).toBe(7);
    expect(seen.map((c) => c.id).sort()).toEqual([...ids].sort());
    for (let i = 1; i < seen.length; i += 1) {
      const [a, b] = [seen[i - 1]!, seen[i]!];
      expect(a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.id > b.id)).toBe(true);
    }
    expect((await list(app)).items.map((c) => c.id)).toEqual(seen.map((c) => c.id));
    // An exact page boundary has no next page.
    expect((await list(app, '?limit=7')).nextCursor).toBeNull();
  });

  it('moves a conversation to the top when it gets a new turn', async () => {
    const { app } = await chat();
    const a = (await createDone(app, 'a')).conversation.id;
    const b = (await createDone(app, 'b')).conversation.id;
    // updatedAt has millisecond resolution; make the next turn strictly later.
    const stamp = (await detail(app, b)).conversation.updatedAt;
    await waitFor(() => new Date().toISOString() > stamp);
    await sendDone(app, a, 'yine a');
    expect((await list(app)).items.map((c) => c.id)).toEqual([a, b]);
  });

  it('rejects invalid cursors and query values', async () => {
    const { app } = await chat();
    await createDone(app, 'a');
    const notJson = Buffer.from('nope').toString('base64url');
    const wrongShape = Buffer.from(JSON.stringify(['yesterday', 'x'])).toString('base64url');
    for (const query of [
      '?cursor=%%%',
      `?cursor=${notJson}`,
      `?cursor=${wrongShape}`,
      '?limit=0',
      '?limit=101',
      '?limit=abc',
      '?archived=maybe',
    ]) {
      const res = await app.inject({ method: 'GET', url: `${base}${query}` });
      expect(res.statusCode, query).toBe(400);
    }
  });
});

describe('DELETE /api/conversations/:id', () => {
  it('removes the conversation, its messages, its draft and its request records', async () => {
    const { app, events } = await chat();
    const keep = await createDone(app, 'kalacak');
    const gone = await createDone(app, 'silinecek');
    const id = gone.conversation.id;
    await sendDone(app, id, 'iki');
    for (const draftId of [`conv-${id}`, `conv-${keep.conversation.id}`]) {
      const put = await app.inject({
        method: 'PUT',
        url: `/api/drafts/${draftId}`,
        payload: { text: 'yarım taslak' },
      });
      expect(put.statusCode).toBe(200);
    }
    expect(count(app, 'client_requests')).toBe(3);

    const res = await app.inject({ method: 'DELETE', url: `${base}/${id}` });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    expect(count(app, 'conversations')).toBe(1);
    expect(count(app, 'messages')).toBe(2);
    expect(count(app, 'client_requests')).toBe(1);
    expect(count(app, 'composer_drafts', `id = 'conv-${id}'`)).toBe(0);
    expect(count(app, 'composer_drafts', `id = 'conv-${keep.conversation.id}'`)).toBe(1);
    expect(ofType(events, 'conversation.deleted').map((e) => e.payload)).toEqual([
      { conversationId: id },
    ]);
    expectApiError(await app.inject({ method: 'GET', url: `${base}/${id}` }), 404, 'not_found');
    expectApiError(
      await app.inject({ method: 'GET', url: `${base}/${id}/messages` }),
      404,
      'not_found',
    );
    expectApiError(
      await app.inject({ method: 'GET', url: `${base}/${id}/messages/${gone.userMessage.id}` }),
      404,
      'not_found',
    );
    expect((await list(app)).items.map((c) => c.id)).toEqual([keep.conversation.id]);
    expectApiError(await app.inject({ method: 'DELETE', url: `${base}/${id}` }), 404, 'not_found');
  });

  it('stops a running answer before deleting', async () => {
    const { app, provider, events } = await chat();
    provider.script = stall(['akıyor']);
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await waitFor(() => provider.running === 1);

    const res = await app.inject({ method: 'DELETE', url: `${base}/${id}` });
    expect(res.statusCode).toBe(204);
    expect(provider.calls[0]!.signal.aborted).toBe(true);
    await waitFor(() => provider.running === 0);
    expect(app.studio.engine.activeCount).toBe(0);
    expect(count(app, 'conversations')).toBe(0);
    expect(count(app, 'messages')).toBe(0);
    expect(typesFor(events, id).slice(-2)).toEqual(['message.cancelled', 'conversation.deleted']);
  });

  it('answers 404 for an unknown conversation', async () => {
    const { app } = await chat();
    expectApiError(
      await app.inject({ method: 'DELETE', url: `${base}/00000000-0000-4000-8000-000000000000` }),
      404,
      'not_found',
    );
  });
});

describe('reading messages', () => {
  it('returns the newest messages with hasMore, and older pages with `before`', async () => {
    const { app } = await chat();
    const one = await createDone(app, 'm1');
    const id = one.conversation.id;
    await sendDone(app, id, 'm2');
    await sendDone(app, id, 'm3');
    const all = ['m1', 'yanıt: m1', 'm2', 'yanıt: m2', 'm3', 'yanıt: m3'];

    const full = await detail(app, id);
    expect(full.messages.map(textOf)).toEqual(all);
    expect(full.hasMore).toBe(false);

    const newest = await detail(app, id, '?limit=4');
    expect(newest.messages.map(textOf)).toEqual(all.slice(2));
    expect(newest.hasMore).toBe(true);
    expect((await detail(app, id, '?limit=6')).hasMore).toBe(false);

    const messages = async (query: string) => {
      const res = await app.inject({ method: 'GET', url: `${base}/${id}/messages${query}` });
      expect(res.statusCode, res.body).toBe(200);
      return MessageListResponse.parse(res.json());
    };
    const older = await messages(`?before=${newest.messages[0]!.id}&limit=4`);
    expect(older.items.map(textOf)).toEqual(all.slice(0, 2));
    expect(older.hasMore).toBe(false);

    const middle = await messages(`?before=${full.messages[5]!.id}&limit=2`);
    expect(middle.items.map(textOf)).toEqual(all.slice(3, 5));
    expect(middle.hasMore).toBe(true);
    expect((await messages(`?before=${full.messages[0]!.id}`)).items).toEqual([]);
    expect((await messages('')).items.map(textOf)).toEqual(all);

    const other = await createDone(app, 'başka');
    for (const query of [
      `?before=${other.userMessage.id}`,
      '?before=00000000-0000-4000-8000-000000000000',
    ])
      expectApiError(
        await app.inject({ method: 'GET', url: `${base}/${id}/messages${query}` }),
        404,
        'not_found',
      );
    for (const query of ['?limit=0', '?limit=201'])
      expect(
        (await app.inject({ method: 'GET', url: `${base}/${id}/messages${query}` })).statusCode,
      ).toBe(400);
    // A message is only readable through its own conversation.
    expectApiError(
      await app.inject({ method: 'GET', url: `${base}/${id}/messages/${other.userMessage.id}` }),
      404,
      'not_found',
    );
  });

  it('serves the text generated so far while the answer is streaming', async () => {
    const { app, provider } = await chat();
    provider.script = stall(['can', 'lı ', 'metin'], 'h1');
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    await waitFor(() => provider.running === 1);
    await waitFor(() =>
      app.studio.engine
        .live(app.studio.stores.conversations.getMessage(id, first.assistantMessage.id)!)
        .parts.some((p) => p.type === 'text' && p.text === 'canlı metin'),
    );

    const live = await getMessage(app, id, first.assistantMessage.id);
    expect(live.status).toBe('streaming');
    expect(textOf(live)).toBe('canlı metin');
    const view = await detail(app, id);
    expect(textOf(view.messages[1]!)).toBe('canlı metin');
    expect(view.conversation.activeMessageId).toBe(first.assistantMessage.id);
    await post(app, `${base}/${id}/cancel`);
  });
});

describe('restart recovery', () => {
  it('marks an answer interrupted by a graceful shutdown and keeps its text', async () => {
    const dataDir = tempDir();
    const one = await chat({ dataDir });
    one.provider.script = stall(['kapanmadan ', 'önce'], 'h1');
    const first = await create(one.app, 'soru');
    const id = first.conversation.id;
    await waitFor(() => one.provider.running === 1);
    await one.app.close();
    expect(one.provider.calls[0]!.signal.aborted).toBe(true);
    await waitFor(() => one.provider.running === 0);
    expect(one.provider.disposed).toBe(true);
    expect(ofType(one.events, 'message.cancelled').map((e) => e.payload)).toEqual([
      {
        conversationId: id,
        messageId: first.assistantMessage.id,
        agentId: null,
        agentRunId: null,
        reason: 'shutdown',
      },
    ]);

    const two = await chat({ dataDir });
    await two.app.ready();
    const message = await getMessage(two.app, id, first.assistantMessage.id);
    expect(message.status).toBe('interrupted');
    expect(textOf(message)).toBe('kapanmadan önce');
    expect(message.completedAt).not.toBeNull();
    expect((await detail(two.app, id)).conversation.activeMessageId).toBeNull();
    // Already recorded before the shutdown: nothing left to recover, nothing announced twice.
    expect(ofType(two.events, 'message.cancelled')).toHaveLength(0);
    const logged = two.app.studio.stores.events.readAfter(0, 1000)!;
    expect(logged.filter((e) => e.type === 'message.cancelled')).toHaveLength(1);
  });

  it('recovers an answer left streaming by a crash, then rebuilds the context from history', async () => {
    const dataDir = tempDir();
    const one = await chat({ dataDir });
    const first = await createDone(one.app, 'bir');
    const id = first.conversation.id;
    // What a killed process leaves behind: a streaming answer and a locked conversation.
    const store = one.app.studio.stores.conversations;
    const at = new Date().toISOString();
    const [userId, answerId] = [rid(), rid()];
    store.insertMessage({
      id: userId,
      conversationId: id,
      role: 'user',
      status: 'completed',
      parts: [{ type: 'text', text: 'iki' }],
      replyTo: null,
      createdAt: at,
      completedAt: at,
    });
    store.insertMessage({
      id: answerId,
      conversationId: id,
      role: 'assistant',
      status: 'streaming',
      parts: [{ type: 'text', text: 'yarım kalan' }],
      replyTo: userId,
      createdAt: at,
      completedAt: null,
    });
    store.updateConversation(id, { activeMessageId: answerId });
    await one.app.close();

    const two = await chat({ dataDir });
    await two.app.ready();
    const message = await getMessage(two.app, id, answerId);
    expect(message.status).toBe('interrupted');
    expect(textOf(message)).toBe('yarım kalan');
    expect(message.completedAt).not.toBeNull();
    expect((await detail(two.app, id)).conversation.activeMessageId).toBeNull();
    expect(ofType(two.events, 'message.cancelled').map((e) => e.payload)).toEqual([
      {
        conversationId: id,
        messageId: answerId,
        agentId: null,
        agentRunId: null,
        reason: 'shutdown',
      },
    ]);
    expect(two.events[0]!.type).toBe('system.server.started');

    // The interrupted answer is not on the provider's side: the context is rebuilt, not resumed.
    const next = await sendDone(two.app, id, 'üç');
    expect(two.provider.calls[0]!.session).toEqual({ id: null, resumeAt: null });
    expect(two.provider.calls[0]!.history).toEqual([
      { role: 'user', text: 'bir' },
      { role: 'assistant', text: 'yanıt: bir' },
      { role: 'user', text: 'iki' },
      { role: 'assistant', text: 'yarım kalan' },
    ]);
    expect(ofType(two.events, 'session.resumed').map((e) => e.payload)).toEqual([
      { conversationId: id, mode: 'reconstructed' },
    ]);
    const rebuilt = await getMessage(two.app, id, next.assistantMessage.id);
    expect(textOf(rebuilt)).toBe('yanıt: üç');
    expect(rebuilt.sessionMode).toBe('reconstructed');
  });

  it('retries an interrupted answer after the restart', async () => {
    const dataDir = tempDir();
    const one = await chat({ dataDir });
    one.provider.script = stall(['kesildi'], 'h1');
    const first = await create(one.app, 'soru');
    const id = first.conversation.id;
    await waitFor(() => one.provider.running === 1);
    await one.app.close();

    const two = await chat({ dataDir });
    const retried = accepted(
      await post(two.app, `${base}/${id}/messages/${first.assistantMessage.id}/retry`, {
        clientRequestId: rid(),
      }),
    );
    await idle(two.app, id);
    expect(retried.userMessage.id).toBe(first.userMessage.id);
    expect((await detail(two.app, id)).messages.map(textOf)).toEqual(['soru', 'yanıt: soru']);
  });

  it('announces a native resume once after a restart, not on every turn', async () => {
    const dataDir = tempDir();
    const provider = new ScriptedProvider();
    const one = await chat({ dataDir, provider });
    const first = await createDone(one.app, 'bir');
    const id = first.conversation.id;
    await sendDone(one.app, id, 'iki');
    expect(ofType(one.events, 'session.resumed')).toHaveLength(0);
    await one.app.close();

    const two = await chat({ dataDir, provider });
    await sendDone(two.app, id, 'üç');
    expect(provider.calls[2]!.session).toEqual({ id: 's1', resumeAt: 's1:2' });
    expect(ofType(two.events, 'session.resumed').map((e) => e.payload)).toEqual([
      { conversationId: id, mode: 'native' },
    ]);
    expect(typesFor(two.events, id)).toEqual([
      'message.created',
      'message.started',
      'session.resumed',
      'message.completed',
    ]);
    await sendDone(two.app, id, 'dört');
    expect(ofType(two.events, 'session.resumed')).toHaveLength(1);
    expect(provider.sessions.get('s1')).toEqual(['bir', 'iki', 'üç', 'dört']);
  });
});

describe('log hygiene', () => {
  it('never writes message text to the log', async () => {
    const { logger, lines } = await captureLogger('debug');
    const { app, provider } = await chat({ logger });
    const secret = 'sk-ant-FAKEFAKEFAKEFAKEFAKE1234';
    const prompt = `anahtarım ${secret} bunu kimseye söyleme`;
    const first = await createDone(app, prompt);
    const id = first.conversation.id;
    await sendDone(app, id, `ikinci ileti ${secret}`);
    provider.script = stall(['gizli-yarım-yanıt']);
    await send(app, id, 'üçüncü-ileti-metni');
    await waitFor(() => provider.running === 1);
    await post(app, `${base}/${id}/cancel`);
    await app.inject({
      method: 'PATCH',
      url: `${base}/${id}`,
      payload: { title: 'özel-başlık-metni' },
    });
    await app.close();

    expect(textOf(first.userMessage)).toBe(prompt);
    const log = lines.map((line) => JSON.stringify(line)).join('\n');
    expect(lines.some((line) => line.msg === 'turn finished')).toBe(true);
    for (const needle of [
      secret,
      'FAKEFAKE',
      'kimseye söyleme',
      'yanıt:',
      'ikinci ileti',
      'gizli-yarım-yanıt',
      'üçüncü-ileti-metni',
      'özel-başlık-metni',
    ])
      expect(log).not.toContain(needle);
  });

  it('does not log the raw error of a provider that throws', async () => {
    const { logger, lines } = await captureLogger('debug');
    const { app, provider } = await chat({ logger });
    provider.script = async function* () {
      yield { type: 'text', text: 'ön' };
      throw new Error(
        'boom sk-ant-SECRETSECRETSECRET99 Bearer abcdefghijklmnop password=hunter2hunter2',
      );
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const threw = lines.filter((line) => line.msg === 'provider stream threw');
    expect(threw).toHaveLength(1);
    expect(threw[0]).toMatchObject({ level: 50, conversationId: first.conversation.id });
    const log = lines.map((line) => JSON.stringify(line)).join('\n');
    expect(log).toContain('boom');
    for (const needle of ['SECRETSECRET', 'abcdefghijklmnop', 'hunter2'])
      expect(log).not.toContain(needle);
  });
});
