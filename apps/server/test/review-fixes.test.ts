import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CancelResponse, ProviderStatus, ProviderTestResult } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { AnthropicApiProvider } from '../src/providers/anthropic-api.ts';
import {
  classifyFailure,
  claudeEnvironment,
  ClaudeCodeProvider,
  isSupportedVersion,
} from '../src/providers/claude-code.ts';
import type { RuntimeEvent, TurnHistoryItem, TurnInput } from '../src/providers/types.ts';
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
} from './chat-helpers.ts';
import {
  CONNECTED,
  deferred,
  heldEcho,
  MemoryCredentialStore,
  ScriptedProvider,
  stall,
  untilAborted,
} from './fake-provider.ts';
import type { Script } from './fake-provider.ts';
import { onCleanup, tempDir, waitFor } from './helpers.ts';

/**
 * Pins the behaviours introduced by the review fixes (commits dc6ccab and cae7a03). Every test
 * here fails on the code before those commits.
 */

const base = '/api/conversations';
const KIND = 'claude-local';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Freezes only the clock (`Date`); timers keep running for real. */
function freezeClock(): { advance(ms: number): void } {
  vi.useFakeTimers({ toFake: ['Date'] });
  return { advance: (ms) => void vi.setSystemTime(Date.now() + ms) };
}

const session = (app: FastifyInstance, id: string): string | null | undefined =>
  app.studio.stores.conversations.getConversation(id)?.providerSessionId;

const activeId = (app: FastifyInstance, id: string): string | null | undefined =>
  app.studio.stores.conversations.getConversation(id)?.conversation.activeMessageId;

const rewindPoint = (app: FastifyInstance, id: string, messageId: string): string | null =>
  app.studio.stores.conversations.getMessage(id, messageId)!.providerMessageId;

const texts = (history: TurnHistoryItem[]): string[] => history.map((h) => h.text);

/** Script: the provider answers with an error at once, without ever reporting a session. */
const failAtOnce: Script = async function* () {
  yield {
    type: 'error',
    error: { code: 'internal', message: 'Sağlayıcı yanıt üretemedi.', retryable: true },
  };
};

function retry(app: FastifyInstance, id: string, messageId: string) {
  return post(app, `${base}/${id}/messages/${messageId}/retry`, { clientRequestId: rid() });
}

function edit(app: FastifyInstance, id: string, messageId: string, text: string) {
  return post(app, `${base}/${id}/messages/${messageId}/edit`, { text, clientRequestId: rid() });
}

/* ---- 1. Which provider session a turn continues ---- */

describe('engine session rule', () => {
  it('rebuilds from history, partial text included, when the last answer was cancelled', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    provider.script = stall(['yarı'], 's1');
    const two = await send(app, id, 'iki');
    await waitFor(() => provider.running === 1);
    await post(app, `${base}/${id}/cancel`);
    expect((await getMessage(app, id, two.assistantMessage.id)).status).toBe('cancelled');

    provider.script = undefined;
    const three = await sendDone(app, id, 'üç');
    // The provider's own session ends with a turn Studio shows as stopped: it is not resumed.
    expect(provider.calls[2]).toMatchObject({
      prompt: 'üç',
      session: { id: null, resumeAt: null },
    });
    expect(provider.calls[2]!.history).toEqual([
      { role: 'user', text: 'bir' },
      { role: 'assistant', text: 'yanıt: bir' },
      { role: 'user', text: 'iki' },
      { role: 'assistant', text: 'yarı' },
    ]);
    expect((await getMessage(app, id, three.assistantMessage.id)).sessionMode).toBe(
      'reconstructed',
    );
  });

  it('resumes natively, at the last answer, only after a completed answer of this session', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    await sendDone(app, id, 'iki');
    expect(provider.calls[1]!.session).toEqual({ id: 's1', resumeAt: 's1:1' });
    await sendDone(app, id, 'üç');
    expect(provider.calls[2]!.session).toEqual({ id: 's1', resumeAt: 's1:2' });
  });

  it('does not resume the old session after an edit whose answer failed', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const two = await sendDone(app, id, 'iki');
    expect(session(app, id)).toBe('s1');

    provider.script = failAtOnce;
    const edited = accepted(await edit(app, id, two.userMessage.id, 'iki (düzeltildi)'));
    await idle(app, id);
    // The edit itself rewinds the session to the answer before the edited message.
    expect(provider.calls[2]).toMatchObject({
      prompt: 'iki (düzeltildi)',
      session: { id: 's1', resumeAt: 's1:1' },
    });
    expect((await getMessage(app, id, edited.assistantMessage.id)).status).toBe('failed');

    provider.script = undefined;
    const three = await sendDone(app, id, 'üç');
    // Session s1 still holds the superseded "iki" turn; continuing it would show the model
    // messages the user no longer sees.
    expect(provider.calls[3]).toMatchObject({
      prompt: 'üç',
      session: { id: null, resumeAt: null },
    });
    expect(texts(provider.calls[3]!.history)).toEqual(['bir', 'yanıt: bir', 'iki (düzeltildi)']);
    expect(texts(provider.calls[3]!.history)).not.toContain('iki');
    expect(texts(provider.calls[3]!.history)).not.toContain('yanıt: iki');
    expect((await getMessage(app, id, three.assistantMessage.id)).sessionMode).toBe(
      'reconstructed',
    );
    expect(session(app, id)).toBe('s2');
  });

  it('forgets the rewind points of a session that a rebuilt turn replaced', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    const two = await sendDone(app, id, 'iki');
    expect(rewindPoint(app, id, one.assistantMessage.id)).toBe('s1:1');
    expect(rewindPoint(app, id, two.assistantMessage.id)).toBe('s1:2');

    provider.script = stall(['yarı'], 's1');
    await send(app, id, 'üç');
    await waitFor(() => provider.running === 1);
    await post(app, `${base}/${id}/cancel`);
    // The same session reported again: its rewind points are still valid.
    expect(rewindPoint(app, id, one.assistantMessage.id)).toBe('s1:1');

    provider.script = undefined;
    const four = await sendDone(app, id, 'dört');
    expect(provider.calls[3]!.session).toEqual({ id: null, resumeAt: null });
    expect(session(app, id)).toBe('s2');
    expect(rewindPoint(app, id, one.assistantMessage.id)).toBeNull();
    expect(rewindPoint(app, id, two.assistantMessage.id)).toBeNull();
    expect(rewindPoint(app, id, four.assistantMessage.id)).toBe('s2:4');

    // The new session is continued natively from its own answer…
    await sendDone(app, id, 'beş');
    expect(provider.calls[4]!.session).toEqual({ id: 's2', resumeAt: 's2:4' });

    // …but an edit anchored on an answer of the OLD session has no rewind point in the new one.
    const calls = provider.calls.length;
    accepted(await edit(app, id, two.userMessage.id, 'iki (yeni)'));
    await idle(app, id);
    expect(provider.calls[calls]).toMatchObject({
      prompt: 'iki (yeni)',
      session: { id: null, resumeAt: null },
    });
    expect(texts(provider.calls[calls]!.history)).toEqual(['bir', 'yanıt: bir']);
    for (const call of provider.calls)
      if (call.session.id === 's2') expect(call.session.resumeAt).not.toMatch(/^s1:/);
  });

  it('drops the stored provider session when a rebuilding turn fails before reporting one', async () => {
    const { app, provider } = await chat();
    const one = await createDone(app, 'bir');
    const id = one.conversation.id;
    provider.script = failAtOnce;
    // A natively resumed turn that fails keeps the session: nothing was rebuilt.
    await sendDone(app, id, 'iki');
    expect(provider.calls[1]!.session).toEqual({ id: 's1', resumeAt: 's1:1' });
    expect(session(app, id)).toBe('s1');

    // The next turn follows a failed answer, so it rebuilds; it fails before any session event.
    const three = await sendDone(app, id, 'üç');
    expect(provider.calls[2]!.session).toEqual({ id: null, resumeAt: null });
    expect((await getMessage(app, id, three.assistantMessage.id)).status).toBe('failed');
    expect(session(app, id)).toBeNull();
    expect(count(app, 'conversations', 'provider_session_id IS NOT NULL')).toBe(0);
  });
});

/* ---- 2. The lock is held until the provider has let go ---- */

describe('unlocking after the provider has released', () => {
  const liveText = (app: FastifyInstance, id: string, messageId: string): string =>
    textOf(app.studio.engine.live(app.studio.stores.conversations.getMessage(id, messageId)!));

  it('keeps the conversation locked while a stopped provider is still cleaning up', async () => {
    const { app, provider } = await chat();
    let released = 0;
    provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'yarım' };
      try {
        await untilAborted(input.signal);
      } finally {
        // Like a child process that takes a moment to exit.
        await sleep(300);
        released += 1;
      }
    };
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    const answerId = first.assistantMessage.id;
    await waitFor(() => liveText(app, id, answerId) === 'yarım');

    const cancelling = post(app, `${base}/${id}/cancel`);
    await waitFor(() => provider.calls[0]!.signal.aborted);
    await sleep(100);
    // Stopped, but the provider has not finished: still one call, still locked.
    expect(released).toBe(0);
    expect(provider.running).toBe(1);
    expect(activeId(app, id)).toBe(answerId);
    expectApiError(await retry(app, id, answerId), 409, 'conversation_busy');

    const cancelRes = await cancelling;
    expect(cancelRes.statusCode, cancelRes.body).toBe(200);
    const cancelled = CancelResponse.parse(cancelRes.json());
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.conversation.activeMessageId).toBeNull();
    expect(released).toBe(1);
    expect(provider.running).toBe(0);

    // A retry sent the moment cancel returns never runs next to the call it replaces.
    provider.script = undefined;
    const retried = accepted(await retry(app, id, answerId));
    await idle(app, id);
    expect(provider.calls).toHaveLength(2);
    expect(provider.maxRunning).toBe(1);
    expect(await getMessage(app, id, answerId)).toMatchObject({ status: 'cancelled' });
    expect(textOf(await getMessage(app, id, retried.assistantMessage.id))).toBe('yanıt: soru');
  });

  it('unlocks after a bounded wait when the provider never finishes cleaning up', async () => {
    const { app, provider } = await chat();
    provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'yarım' };
      try {
        await untilAborted(input.signal);
      } finally {
        await new Promise<never>(() => {});
      }
    };
    const first = await create(app, 'soru');
    const id = first.conversation.id;
    const answerId = first.assistantMessage.id;
    await waitFor(() => liveText(app, id, answerId) === 'yarım');

    const started = Date.now();
    const res = await post(app, `${base}/${id}/cancel`);
    const elapsed = Date.now() - started;
    expect(res.statusCode, res.body).toBe(200);
    const cancelled = CancelResponse.parse(res.json());
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.conversation.activeMessageId).toBeNull();
    // Waited for the provider (4 s bound), but not for ever.
    expect(elapsed).toBeGreaterThanOrEqual(3500);
    expect(elapsed).toBeLessThan(8000);
    const answer = await getMessage(app, id, answerId);
    expect(answer.status).toBe('cancelled');
    expect(textOf(answer)).toBe('yarım');
    expect(app.studio.engine.activeCount).toBe(0);

    provider.script = undefined;
    const next = await sendDone(app, id, 'iki');
    expect((await getMessage(app, id, next.assistantMessage.id)).status).toBe('completed');
  }, 14_000);
});

/* ---- 3. A lock nobody holds ---- */

describe('self-healing of a conversation locked without a running turn', () => {
  /** What a failed write at the end of a turn leaves behind: busy in SQLite, idle in memory. */
  async function stuck(text = 'bir') {
    const ctx = await chat();
    const first = await createDone(ctx.app, text);
    const id = first.conversation.id;
    const answerId = first.assistantMessage.id;
    const sqlite = ctx.app.studio.database.sqlite;
    sqlite
      .prepare("UPDATE messages SET status = 'streaming', completed_at = NULL WHERE id = ?")
      .run(answerId);
    sqlite.prepare('UPDATE conversations SET active_message_id = ? WHERE id = ?').run(answerId, id);
    expect(activeId(ctx.app, id)).toBe(answerId);
    expect(ctx.app.studio.engine.activeCount).toBe(0);
    return { ...ctx, id, answerId };
  }

  it('repairs it on the next send: the stale answer is closed as interrupted', async () => {
    const { app, provider, events, id, answerId } = await stuck();
    const res = await post(app, `${base}/${id}/messages`, { text: 'iki', clientRequestId: rid() });
    const next = accepted(res);
    await idle(app, id);

    const stale = await getMessage(app, id, answerId);
    expect(stale.status).toBe('interrupted');
    expect(textOf(stale)).toBe('yanıt: bir');
    expect(stale.completedAt).not.toBeNull();
    expect(
      ofType(events, 'message.cancelled')
        .map((e) => e.payload)
        .filter((p) => p.messageId === answerId),
    ).toEqual([
      {
        conversationId: id,
        messageId: answerId,
        agentId: null,
        agentRunId: null,
        reason: 'shutdown',
      },
    ]);

    expect(await getMessage(app, id, next.assistantMessage.id)).toMatchObject({
      status: 'completed',
    });
    // The interrupted answer is not a point the provider session can be continued from.
    expect(provider.calls[1]!.session).toEqual({ id: null, resumeAt: null });
    expect(texts(provider.calls[1]!.history)).toEqual(['bir', 'yanıt: bir']);
    expect((await detail(app, id)).conversation.activeMessageId).toBeNull();
  });

  it('repairs it on cancel and reports that something was stopped', async () => {
    const { app, id, answerId } = await stuck();
    const res = await post(app, `${base}/${id}/cancel`);
    expect(res.statusCode, res.body).toBe(200);
    const body = CancelResponse.parse(res.json());
    expect(body.cancelled).toBe(true);
    expect(body.conversation.activeMessageId).toBeNull();
    expect((await getMessage(app, id, answerId)).status).toBe('interrupted');
    expect(activeId(app, id)).toBeNull();

    // Nothing left to stop.
    const again = CancelResponse.parse((await post(app, `${base}/${id}/cancel`)).json());
    expect(again.cancelled).toBe(false);
  });

  it('lets it be deleted', async () => {
    const { app, events, id } = await stuck();
    const res = await app.inject({ method: 'DELETE', url: `${base}/${id}` });
    expect(res.statusCode, res.body).toBe(204);
    expect(count(app, 'conversations')).toBe(0);
    expect(count(app, 'messages')).toBe(0);
    expect(ofType(events, 'conversation.deleted').map((e) => e.payload)).toEqual([
      { conversationId: id },
    ]);
  });
});

/* ---- 4. No user text in the event log ---- */

describe('conversation.created', () => {
  it('carries only the conversation id; neither title nor text reaches the events table', async () => {
    const { app, events } = await chat();
    const titleLine = 'BASLIK-SATIRI-91c2 ilk satır başlık olur';
    const bodyLine = 'GOVDE-METNI-55d0 ikinci satır';
    const first = await createDone(app, `${titleLine}\n${bodyLine}`);
    const id = first.conversation.id;
    expect(first.conversation.title).toBe(titleLine);

    const created = ofType(events, 'conversation.created');
    expect(created).toHaveLength(1);
    expect(created[0]!.payload).toEqual({ conversationId: id });

    const rows = app.studio.database.sqlite
      .prepare('SELECT type, event_json FROM events ORDER BY sequence')
      .all() as Array<{ type: string; event_json: string }>;
    const stored = rows.filter((r) => r.type === 'conversation.created');
    expect(stored).toHaveLength(1);
    expect((JSON.parse(stored[0]!.event_json) as { payload: unknown }).payload).toEqual({
      conversationId: id,
    });
    expect(rows.map((r) => r.type)).toContain('message.completed');
    for (const row of rows) {
      expect(row.event_json, row.type).not.toContain('BASLIK-SATIRI-91c2');
      expect(row.event_json, row.type).not.toContain('GOVDE-METNI-55d0');
      expect(row.event_json, row.type).not.toContain('title');
    }
  });
});

/* ---- 5. The provider's own transcript goes with the conversation ---- */

describe('DELETE /api/conversations/:id and the provider transcript', () => {
  it("asks the provider to forget the conversation's session", async () => {
    const { app, provider } = await chat();
    const keep = await createDone(app, 'kalacak');
    const gone = await createDone(app, 'silinecek');
    expect(session(app, keep.conversation.id)).toBe('s1');
    expect(session(app, gone.conversation.id)).toBe('s2');

    const res = await app.inject({ method: 'DELETE', url: `${base}/${gone.conversation.id}` });
    expect(res.statusCode, res.body).toBe(204);
    await waitFor(() => provider.forgotten.length > 0);
    expect(provider.forgotten).toEqual(['s2']);
    expect(count(app, 'conversations')).toBe(1);
  });

  it('has nothing to forget for a conversation without a provider session', async () => {
    const provider = new ScriptedProvider();
    provider.nativeResume = false;
    const { app } = await chat({ provider });
    const first = await createDone(app, 'oturumsuz');
    expect(session(app, first.conversation.id)).toBeNull();
    const res = await app.inject({ method: 'DELETE', url: `${base}/${first.conversation.id}` });
    expect(res.statusCode, res.body).toBe(204);
    await sleep(30);
    expect(provider.forgotten).toEqual([]);
  });

  it('still deletes when the provider cannot remove its transcript', async () => {
    const { app, provider, events } = await chat();
    const first = await createDone(app, 'silinecek');
    const id = first.conversation.id;
    provider.forgetError = new Error('transcript is locked');

    const res = await app.inject({ method: 'DELETE', url: `${base}/${id}` });
    expect(res.statusCode, res.body).toBe(204);
    expect(res.body).toBe('');
    await waitFor(() => provider.forgotten.length > 0);
    expect(provider.forgotten).toEqual(['s1']);
    expect(count(app, 'conversations')).toBe(0);
    expect(count(app, 'messages')).toBe(0);
    expect(ofType(events, 'conversation.deleted').map((e) => e.payload)).toEqual([
      { conversationId: id },
    ]);
    expectApiError(await app.inject({ method: 'GET', url: `${base}/${id}` }), 404, 'not_found');
  });
});

/* ---- 6. Provider registry ---- */

describe('provider registry: how long an observation is believed', () => {
  const SIGNED_OUT = {
    ...CONNECTED,
    state: 'authentication_required',
    authenticated: false,
    remedy: 'login',
    detail: 'Giriş gerekli.',
  } as const;

  it('looks again at a blocking state only once it is older than maxAge', async () => {
    const clock = freezeClock();
    const provider = new ScriptedProvider();
    provider.discovery = { ...SIGNED_OUT };
    const { app } = await chat({ provider });
    const registry = app.studio.providers;
    await registry.check(KIND);
    const seen = provider.discoverCount;

    expect((await registry.current(KIND, 5000)).state).toBe('authentication_required');
    clock.advance(5000);
    await registry.current(KIND, 5000);
    expect(provider.discoverCount).toBe(seen);

    clock.advance(1);
    await registry.current(KIND, 5000);
    expect(provider.discoverCount).toBe(seen + 1);
    // That look is fresh again.
    await registry.current(KIND, 5000);
    clock.advance(4000);
    await registry.current(KIND, 5000);
    expect(provider.discoverCount).toBe(seen + 1);
    // The age is the caller's choice.
    await registry.current(KIND, 3000);
    expect(provider.discoverCount).toBe(seen + 2);
  });

  it('counts the age from a failure noted after the last check', async () => {
    const clock = freezeClock();
    const { app, provider } = await chat();
    const registry = app.studio.providers;
    expect((await registry.check(KIND)).state).toBe('connected');
    const seen = provider.discoverCount;

    clock.advance(60_000);
    registry.noteFailure(KIND, {
      code: 'authentication_required',
      message: 'Oturum süresi doldu.',
      retryable: false,
    });
    // The check is a minute old, the failure is new: the failure is what is believed.
    const status = await registry.current(KIND, 5000);
    expect(status).toMatchObject({ state: 'authentication_required', remedy: 'login' });
    clock.advance(5000);
    expect((await registry.current(KIND, 5000)).state).toBe('authentication_required');
    expect(provider.discoverCount).toBe(seen);

    clock.advance(1);
    expect((await registry.current(KIND, 5000)).state).toBe('connected');
    expect(provider.discoverCount).toBe(seen + 1);
  });

  it('never re-discovers for a state that does not block calls', async () => {
    const clock = freezeClock();
    const { app, provider } = await chat();
    const registry = app.studio.providers;
    await registry.check(KIND);
    const seen = provider.discoverCount;
    clock.advance(3_600_000);
    expect((await registry.current(KIND, 5000)).state).toBe('connected');

    registry.noteRateLimit(KIND, {
      status: 'rejected',
      type: 'five_hour',
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    clock.advance(60_000);
    expect((await registry.current(KIND, 5000)).state).toBe('rate_limited');
    expect(provider.discoverCount).toBe(seen);
  });

  it('accepts a send once the user has fixed the provider, without an explicit check', async () => {
    const clock = freezeClock();
    const { app, provider } = await chat();
    const { conversation } = await createDone(app, 'bir');
    const url = `${base}/${conversation.id}/messages`;
    provider.discovery = { ...SIGNED_OUT };
    expect((await post(app, `/api/providers/${KIND}/check`)).statusCode).toBe(200);
    expectApiError(
      await post(app, url, { text: 'iki', clientRequestId: rid() }),
      503,
      'provider_unavailable',
    );

    // The user signs in. Nobody presses "check".
    provider.discovery = { ...CONNECTED };
    const seen = provider.discoverCount;
    // Within maxAge the last look is still believed (no discovery per refused request).
    expectApiError(
      await post(app, url, { text: 'iki', clientRequestId: rid() }),
      503,
      'provider_unavailable',
    );
    expect(provider.discoverCount).toBe(seen);

    clock.advance(5001);
    const sent = await sendDone(app, conversation.id, 'iki');
    expect(provider.discoverCount).toBe(seen + 1);
    expect(provider.calls).toHaveLength(2);
    expect(textOf(await getMessage(app, conversation.id, sent.assistantMessage.id))).toBe(
      'yanıt: iki',
    );
    expect(app.studio.providers.status(KIND)!.state).toBe('connected');
  });

  it('accepts a new conversation the same way after the provider is fixed', async () => {
    const clock = freezeClock();
    const provider = new ScriptedProvider();
    provider.discovery = { ...SIGNED_OUT };
    const { app } = await chat({ provider });
    expectApiError(
      await post(app, base, { text: 'merhaba', clientRequestId: rid() }),
      503,
      'provider_unavailable',
    );
    provider.discovery = { ...CONNECTED };
    clock.advance(5001);
    await createDone(app, 'merhaba');
    expect(provider.calls).toHaveLength(1);
  });

  it('stops believing a rejected limit without a reset time after five minutes', async () => {
    const clock = freezeClock();
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield { type: 'rate_limit', status: 'rejected', limitType: 'five_hour', resetsAt: null };
      yield {
        type: 'error',
        error: { code: 'rate_limited', message: 'Kullanım sınırı doldu.', retryable: true },
      };
    };
    const turn = await create(app, 'soru');
    await idle(app, turn.conversation.id);
    const registry = app.studio.providers;
    expect(registry.status(KIND)).toMatchObject({
      state: 'rate_limited',
      rateLimit: { status: 'rejected', resetsAt: null },
    });

    expect((await registry.check(KIND)).state).toBe('rate_limited');
    clock.advance(5 * 60_000 - 1000);
    expect((await registry.check(KIND)).state).toBe('rate_limited');
    clock.advance(1000);
    expect((await registry.check(KIND)).state).toBe('connected');
  });

  it('clears a rejected limit when a call succeeds, but keeps a warning', async () => {
    const { app } = await chat();
    const registry = app.studio.providers;
    await registry.check(KIND);
    registry.noteRateLimit(KIND, {
      status: 'rejected',
      type: 'five_hour',
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(registry.status(KIND)!.state).toBe('rate_limited');

    registry.noteSuccess(KIND);
    expect(registry.status(KIND)).toMatchObject({ state: 'connected', rateLimit: null });
    // Gone for good: a discovery does not bring the limit back.
    expect((await registry.check(KIND)).state).toBe('connected');

    registry.noteRateLimit(KIND, { status: 'warning', type: 'weekly', resetsAt: null });
    registry.noteSuccess(KIND);
    expect(registry.status(KIND)).toMatchObject({
      state: 'connected',
      rateLimit: { status: 'warning', type: 'weekly' },
    });
  });
});

describe('POST /api/providers/:kind/test (review fixes)', () => {
  it('shares one model call between two concurrent requests', async () => {
    const { app, provider } = await chat();
    const gate = deferred();
    provider.script = heldEcho(provider, gate.promise);
    const url = `/api/providers/${KIND}/test`;
    const both = [post(app, url), post(app, url)];
    await waitFor(() => provider.calls.length > 0);
    await sleep(60);
    expect(provider.calls).toHaveLength(1);
    expect(provider.running).toBe(1);
    gate.resolve();

    const results = await Promise.all(both);
    for (const res of results) {
      expect(res.statusCode, res.body).toBe(200);
      expect(ProviderTestResult.parse(res.json())).toMatchObject({ ok: true, kind: KIND });
    }
    expect(provider.calls).toHaveLength(1);
    expect(provider.maxRunning).toBe(1);
    expect(provider.calls[0]!.ephemeral).toBe(true);

    // Not a cache: a later request makes its own call.
    expect((await post(app, url)).statusCode).toBe(200);
    expect(provider.calls).toHaveLength(2);
  });

  it('reports a stream that just ends as an interrupted answer, not as a timeout', async () => {
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield { type: 'text', text: 'yarım' };
    };
    const res = await post(app, `/api/providers/${KIND}/test`);
    expect(res.statusCode, res.body).toBe(200);
    const result = ProviderTestResult.parse(res.json());
    expect(result.ok).toBe(false);
    expect(provider.calls[0]!.signal.aborted).toBe(false);
    expect(result.detail).toBe('Yanıt tamamlanmadan akış kesildi.');
    expect(result.detail).not.toMatch(/saniye/);
    // provider_unavailable says something about the connection; a timeout would not.
    expect(ProviderStatus.parse(result.status)).toMatchObject({
      state: 'disconnected',
      runtimeReachable: false,
      remedy: 'retry',
      detail: result.detail,
    });
  });
});

/* ---- 7. Claude Code provider: environment, version, failure texts ---- */

describe('claudeEnvironment (review fixes)', () => {
  it('strips everything that would switch account, endpoint or model, and Studio settings', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/x',
      CLAUDE_CONFIG_DIR: '/home/x/.claude-work',
      HTTPS_PROXY: 'http://proxy.invalid:3128',
      HTTP_PROXY: 'http://proxy.invalid:3128',
      NO_PROXY: 'localhost,127.0.0.1',
      https_proxy: 'http://proxy.invalid:3128',
      ANTHROPIC_BASE_URL: 'https://elsewhere.invalid',
      ANTHROPIC_MODEL: 'some-other-model',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-must-not-pass',
      CLAUDECODE: '1',
      STUDIO_PORT: '8901',
      STUDIO_DATA_DIR: '/tmp/studio',
    };
    const out = claudeEnvironment(env, '1.2.3');
    for (const key of [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_MODEL',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDECODE',
      'STUDIO_PORT',
      'STUDIO_DATA_DIR',
    ])
      expect(key in out, key).toBe(false);
    expect(out).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/x',
      CLAUDE_CONFIG_DIR: '/home/x/.claude-work',
      HTTPS_PROXY: 'http://proxy.invalid:3128',
      HTTP_PROXY: 'http://proxy.invalid:3128',
      NO_PROXY: 'localhost,127.0.0.1',
      https_proxy: 'http://proxy.invalid:3128',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'jarqa-studio/1.2.3',
    });
    // The caller's environment is left as it was.
    expect(env.ANTHROPIC_BASE_URL).toBe('https://elsewhere.invalid');
  });
});

describe('Claude Code version support', () => {
  it.each([
    ['2.1.247', false],
    ['2.1.248', true],
    ['2.1.249', true],
    ['2.2.0', true],
    ['3.0.0', true],
    ['1.9.999', false],
    ['2.0.999', false],
  ] as const)('isSupportedVersion(%s) is %s', (version, supported) => {
    expect(isSupportedVersion(version)).toBe(supported);
  });

  it('reports an old Claude Code as unsupported, to be updated, without asking it more', async () => {
    // A shell script standing in for `claude`; the real one is never started.
    const dir = tempDir('studio-old-claude-');
    const log = path.join(dir, 'invocations.log');
    const executable = path.join(dir, 'claude');
    writeFileSync(
      executable,
      [
        '#!/bin/sh',
        `echo "$*" >> '${log}'`,
        'if [ "$1" = "--version" ]; then echo "2.1.100 (Claude Code)"; exit 0; fi',
        'echo \'{"loggedIn":true,"authMethod":"claude.ai"}\'',
        'exit 0',
        '',
      ].join('\n'),
    );
    chmodSync(executable, 0o755);
    const provider = new ClaudeCodeProvider({
      workDir: path.join(tempDir('studio-claude-work-'), 'chat'),
      appVersion: '0.0.0-test',
      env: { PATH: '/usr/bin:/bin' },
      executablePath: executable,
    });
    const found = await provider.discover();
    expect(found).toMatchObject({
      state: 'unsupported',
      installed: true,
      remedy: 'update',
      version: '2.1.100',
      models: [],
      defaultModel: null,
    });
    expect(found.detail).toContain('2.1.100');
    expect(found.detail).toContain('2.1.248');
    // Neither the sign-in status nor the runtime is asked of a version that cannot be used.
    expect(existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).toEqual([
      '--version',
    ]);
    await provider.dispose();
  });
});

describe('classifyFailure', () => {
  it('does not read digits inside other numbers or ids as an HTTP status', () => {
    for (const text of [
      'used 14030 tokens',
      'request id req_403abc',
      'request id req_401abc failed',
      'took 4010 ms',
    ])
      expect(classifyFailure(text).code, text).not.toBe('authentication_required');
    expect(classifyFailure('used 14030 tokens')).toEqual({
      code: 'provider_unavailable',
      retryable: true,
    });
    expect(classifyFailure('used 14290 tokens').code).not.toBe('rate_limited');
  });

  it('still recognises a real sign-in failure', () => {
    for (const text of ['Not logged in · Please run /login', 'HTTP 401', 'API Error: 401 {}'])
      expect(classifyFailure(text), text).toEqual({
        code: 'authentication_required',
        retryable: false,
      });
  });
});

/* ---- 8. Anthropic API provider against a local stand-in (test-only, loopback) ---- */

const KEY = 'sk-ant-api03-TESTONLY-0123456789abcdefABCDEF_xyz';

interface FakeApi {
  url: string;
  requests: Array<{
    method: string;
    url: string;
    /** The credential the request carried, however the SDK chose to send it. */
    key: string | undefined;
    headers: IncomingHttpHeaders;
    body: unknown;
  }>;
}

/** The SDK sends the key as `x-api-key` or as a Bearer token, depending on its version. */
function credentialOf(headers: Headers | IncomingHttpHeaders): string | undefined {
  const get = (name: string): string | undefined => {
    const value = headers instanceof Headers ? headers.get(name) : headers[name];
    return typeof value === 'string' ? value : undefined;
  };
  return get('x-api-key') ?? get('authorization')?.replace(/^Bearer\s+/i, '');
}

const model = (id: string, maxTokens: number | null) => ({
  type: 'model',
  id,
  display_name: id,
  created_at: '2026-01-01T00:00:00Z',
  max_tokens: maxTokens,
});
const API_MODELS = [
  model('claude-test-small', 8192),
  model('claude-test-big', 128_000),
  model('claude-test-exact', 64_000),
  model('claude-test-unknown-limit', null),
];

function sse(res: ServerResponse, event: Record<string, unknown> & { type: string }): void {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

async function fakeAnthropic(): Promise<FakeApi> {
  const api: FakeApi = { url: '', requests: [] };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const body: unknown = raw === '' ? null : JSON.parse(raw);
      const given = credentialOf(req.headers);
      api.requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        key: given,
        headers: req.headers,
        body,
      });
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_test' });
        res.end(JSON.stringify(payload));
      };
      if (given !== KEY)
        return json(401, {
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
        });
      if (req.method === 'GET' && req.url?.startsWith('/v1/models'))
        return json(200, {
          data: API_MODELS,
          has_more: false,
          first_id: API_MODELS[0]!.id,
          last_id: API_MODELS.at(-1)!.id,
        });
      if (req.method === 'POST' && req.url?.startsWith('/v1/messages')) {
        const request = body as { model: string };
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_test' });
        sse(res, {
          type: 'message_start',
          message: {
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: request.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        });
        sse(res, {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        sse(res, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'tamam' },
        });
        sse(res, { type: 'content_block_stop', index: 0 });
        sse(res, {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 2 },
        });
        sse(res, { type: 'message_stop' });
        res.end();
        return;
      }
      json(404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onCleanup(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  api.url = `http://127.0.0.1:${address.port}`;
  return api;
}

function turn(overrides: Partial<TurnInput> = {}): TurnInput {
  return {
    conversationId: 'review-fixes',
    prompt: 'soru',
    model: 'claude-test-small',
    session: { id: null, resumeAt: null },
    history: [],
    ephemeral: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

async function apiProvider() {
  const api = await fakeAnthropic();
  const credentials = new MemoryCredentialStore();
  credentials.value = KEY;
  const provider = new AnthropicApiProvider({ credentials, baseURL: api.url });
  onCleanup(() => provider.dispose());
  const messageBodies = (): Array<{
    model: string;
    max_tokens: number;
    messages: Array<{ role: string; content: string }>;
  }> =>
    api.requests
      .filter((r) => r.method === 'POST')
      .map((r) => r.body as ReturnType<typeof messageBodies>[number]);
  return { api, provider, credentials, messageBodies };
}

describe('AnthropicApiProvider (review fixes)', () => {
  it("caps max_tokens at 64000 and never asks for more than the model's own limit", async () => {
    const { provider, messageBodies } = await apiProvider();
    expect((await provider.discover()).state).toBe('connected');
    for (const id of [
      'claude-test-small',
      'claude-test-big',
      'claude-test-exact',
      'claude-test-unknown-limit',
      'claude-not-in-the-list',
    ]) {
      const events = await collect(provider.stream(turn({ model: id })));
      expect(events.at(-1), id).toMatchObject({ type: 'done', stopReason: 'end_turn' });
    }
    expect(messageBodies().map((b) => [b.model, b.max_tokens])).toEqual([
      ['claude-test-small', 8192],
      ['claude-test-big', 64_000],
      ['claude-test-exact', 64_000],
      ['claude-test-unknown-limit', 16_000],
      ['claude-not-in-the-list', 16_000],
    ]);
  });

  it('uses the fallback limit when no model list was ever read', async () => {
    const { provider, messageBodies } = await apiProvider();
    await collect(provider.stream(turn({ model: 'claude-test-big' })));
    expect(messageBodies().map((b) => b.max_tokens)).toEqual([16_000]);
  });

  it('ignores ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN when no endpoint is configured', async () => {
    // The environment points at a local stand-in. The provider must still address the real
    // endpoint, so `fetch` itself is replaced: nothing in this test reaches any network.
    const decoy = await fakeAnthropic();
    vi.stubEnv('ANTHROPIC_BASE_URL', decoy.url);
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'env-token-must-not-be-used');
    const seen: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: input instanceof Request ? input.url : String(input),
        headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : {})),
      });
      return new Response(
        JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const credentials = new MemoryCredentialStore();
    credentials.value = KEY;
    const provider = new AnthropicApiProvider({ credentials });
    const found = await provider.discover();
    await provider.dispose();

    expect(found.state).toBe('connected');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models\b/);
    expect(credentialOf(seen[0]!.headers)).toBe(KEY);
    expect(JSON.stringify([...seen[0]!.headers])).not.toContain('env-token-must-not-be-used');
    expect(decoy.requests).toEqual([]);
  });

  it('does not add the environment bearer token to requests for a configured endpoint', async () => {
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'env-token-must-not-be-used');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:9/never-used');
    const { api, provider } = await apiProvider();
    expect((await provider.discover()).state).toBe('connected');
    await collect(provider.stream(turn()));
    expect(api.requests).toHaveLength(2);
    for (const request of api.requests) {
      expect(request.key).toBe(KEY);
      expect(JSON.stringify(request.headers)).not.toContain('env-token-must-not-be-used');
    }
  });

  it('starts with a user turn when the trimmed history begins with an answer', async () => {
    const { provider, messageBodies } = await apiProvider();
    const history: TurnHistoryItem[] = [
      // Too long to fit: dropped, which leaves its answer at the front.
      { role: 'user', text: 'x'.repeat(400_000) },
      { role: 'assistant', text: 'eski yanıt' },
      { role: 'user', text: 'iki' },
      { role: 'assistant', text: 'yanıt: iki' },
    ];
    const events = await collect(provider.stream(turn({ prompt: 'üç', history })));
    expect(events.at(-1)).toMatchObject({ type: 'done' });
    expect(messageBodies()[0]!.messages).toEqual([
      { role: 'user', content: 'iki' },
      { role: 'assistant', content: 'yanıt: iki' },
      { role: 'user', content: 'üç' },
    ]);
  });

  it("reports a continued turn as 'native': resending history is how this API continues", async () => {
    const { provider } = await apiProvider();
    const first = await collect(provider.stream(turn()));
    expect(first[0]).toEqual({ type: 'session', sessionId: null, mode: 'new' });
    const second = await collect(
      provider.stream(
        turn({
          prompt: 'iki',
          history: [
            { role: 'user', text: 'soru' },
            { role: 'assistant', text: 'tamam' },
          ],
        }),
      ),
    );
    expect(second[0]).toEqual({ type: 'session', sessionId: null, mode: 'native' });
  });

  it("stores 'native' as the session mode of a continued conversation", async () => {
    const api = await fakeAnthropic();
    const credentials = new MemoryCredentialStore();
    credentials.value = KEY;
    const remote = new AnthropicApiProvider({ credentials, baseURL: api.url });
    const { app, events } = await chat({ credentials, providers: [remote] });
    const first = await createDone(app, 'bir', {
      providerKind: 'anthropic-api',
      model: 'claude-test-small',
    });
    const id = first.conversation.id;
    const second = await sendDone(app, id, 'iki');
    expect((await getMessage(app, id, first.assistantMessage.id)).sessionMode).toBe('new');
    expect(await getMessage(app, id, second.assistantMessage.id)).toMatchObject({
      status: 'completed',
      sessionMode: 'native',
    });
    expect(
      ofType(events, 'session.resumed').filter((e) => e.payload.mode === 'reconstructed'),
    ).toEqual([]);
  });
});
