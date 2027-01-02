import type {
  Conversation,
  ConversationDetail,
  ExecutionEvent,
  Message,
  RunQueueState,
  SendAccepted,
} from '@studio/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError, type Stamped } from '../api/client';
import type { BootChange, DeltaFrame } from '../connection/monitor';
import { t } from '../i18n';
import {
  chatError,
  createChatStore,
  mergeMessage,
  placeDelta,
  selectActiveMessageId,
  selectContextRebuilt,
  selectMessage,
  selectMessageRetry,
  selectMessageText,
  selectPendingSend,
  selectRunQueue,
  selectSendBlock,
  startChat,
  toChatError,
  parseAgentChanges,
  selectAgentChanges,
  selectHandoff,
  selectSelection,
  type ChatApi,
  type ChatFailure,
  type ChatOrchestrationApi,
} from './store';

const T0 = Date.parse('2026-12-19T08:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

const stamp = <T>(data: T): Stamped<T> => ({ data, watermark: { sequence: null, bootId: null } });

function conv(id: string, over: Partial<Conversation> = {}): Conversation {
  return {
    id,
    title: `Sohbet ${id}`,
    titleSource: 'auto',
    providerKind: 'claude-local',
    model: null,
    agentId: null,
    activeMessageId: null,
    messageCount: 0,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    ...over,
  };
}

function msg(id: string, over: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: 'c1',
    role: 'assistant',
    status: 'completed',
    parts: [{ type: 'text', text: '' }],
    replyTo: null,
    model: null,
    error: null,
    stopReason: null,
    usage: null,
    supersededAt: null,
    sessionMode: null,
    agentId: null,
    agentRunId: null,
    createdAt: at(0),
    completedAt: null,
    ...over,
  };
}

const user = (id: string, text: string, seconds: number, over: Partial<Message> = {}) =>
  msg(id, { role: 'user', parts: [{ type: 'text', text }], createdAt: at(seconds), ...over });
const assistant = (id: string, text: string, seconds: number, over: Partial<Message> = {}) =>
  msg(id, { parts: [{ type: 'text', text }], createdAt: at(seconds), ...over });
const streaming = (id: string, text: string, seconds: number, over: Partial<Message> = {}) =>
  assistant(id, text, seconds, { status: 'streaming', ...over });

const detail = (
  conversation: Conversation,
  messages: Message[],
  hasMore = false,
): Stamped<ConversationDetail> => stamp({ conversation, messages, hasMore });

const delta = (offset: number, text: string, over: Partial<DeltaFrame> = {}): DeltaFrame => ({
  kind: 'delta',
  conversationId: 'c1',
  messageId: 'a1',
  partIndex: 0,
  offset,
  text,
  ...over,
});

let sequence = 0;
function event<E extends ExecutionEvent['type']>(
  type: E,
  payload: Extract<ExecutionEvent, { type: E }>['payload'],
  seconds = 0,
): ExecutionEvent {
  sequence += 1;
  return {
    v: 1,
    id: `evt-${sequence}`,
    timestamp: at(seconds),
    sequence,
    sessionId: null,
    runId: null,
    agentId: null,
    stepId: null,
    type,
    payload,
  } as ExecutionEvent;
}

const apiError = (status: number, code: string, message = 'neden') =>
  new ApiClientError('api', message, { status, code: code as never, serverCode: code });
const notFound = () => apiError(404, 'not_found');
const unreachable = () => new ApiClientError('network', 'Server unreachable');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeApi() {
  const missing = (name: string) => () => Promise.reject(new Error(`unexpected call: ${name}`));
  return {
    listConversations: vi.fn<ChatApi['listConversations']>(missing('listConversations')),
    createConversation: vi.fn<ChatApi['createConversation']>(missing('createConversation')),
    sendMessage: vi.fn<ChatApi['sendMessage']>(missing('sendMessage')),
    getConversation: vi.fn<ChatApi['getConversation']>(missing('getConversation')),
    listMessages: vi.fn<ChatApi['listMessages']>(missing('listMessages')),
    getMessage: vi.fn<ChatApi['getMessage']>(missing('getMessage')),
    updateConversation: vi.fn<ChatApi['updateConversation']>(missing('updateConversation')),
    deleteConversation: vi.fn<ChatApi['deleteConversation']>(missing('deleteConversation')),
    cancelConversation: vi.fn<ChatApi['cancelConversation']>(missing('cancelConversation')),
    editMessage: vi.fn<ChatApi['editMessage']>(missing('editMessage')),
    retryMessage: vi.fn<ChatApi['retryMessage']>(missing('retryMessage')),
  };
}

function setup() {
  const api = fakeApi();
  let n = 0;
  const store = createChatStore({
    api,
    newRequestId: () => `request-${(n += 1)}`,
    now: () => at(100),
  });
  return { api, store, state: () => store.getState() };
}

/** Lets promise chains started by the store run to completion. */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A store with conversation c1 open: one finished exchange and, optionally, a streaming reply. */
async function opened(messages: Message[], conversation: Conversation = conv('c1')) {
  const rig = setup();
  rig.api.getConversation.mockResolvedValue(detail(conversation, messages));
  await rig.store.getState().openConversation('c1');
  rig.api.getConversation.mockClear();
  return rig;
}

const u1 = user('u1', 'Merhaba', 1);
const a1Streaming = streaming('a1', 'Sel', 2, { replyTo: 'u1' });
const busy = conv('c1', { activeMessageId: 'a1' });
const textOf = (rig: ReturnType<typeof setup>, id: string) => selectMessageText(id)(rig.state());

const accepted = (
  conversation: Conversation,
  userMessage: Message,
  assistantMessage: Message,
): Stamped<SendAccepted> => stamp({ conversation, userMessage, assistantMessage });

describe('chat store: conversation list', () => {
  it('loads a page newest first and keeps the cursor of the next one', async () => {
    const { api, store, state } = setup();
    api.listConversations.mockResolvedValueOnce(
      stamp({
        items: [conv('a', { updatedAt: at(30) }), conv('b', { updatedAt: at(20) })],
        nextCursor: 'cur-1',
      }),
    );
    await store.getState().loadConversations();
    expect(api.listConversations).toHaveBeenCalledWith({ archived: false, limit: 50 });
    expect(state().list).toMatchObject({ ids: ['a', 'b'], status: 'ready', nextCursor: 'cur-1' });
  });

  it('reports a failed load and keeps the rows of a failed silent refresh', async () => {
    const { api, store, state } = setup();
    api.listConversations.mockRejectedValueOnce(unreachable());
    await store.getState().loadConversations();
    expect(state().list).toMatchObject({ status: 'error', error: { reason: 'unreachable' } });

    api.listConversations.mockResolvedValueOnce(stamp({ items: [conv('a')], nextCursor: null }));
    await store.getState().loadConversations();
    api.listConversations.mockRejectedValueOnce(unreachable());
    await store.getState().loadConversations({ silent: true });
    expect(state().list).toMatchObject({ status: 'ready', ids: ['a'] });
  });

  it('follows conversation events: created, updated, archived, deleted', async () => {
    const { api, store, state } = setup();
    api.listConversations.mockResolvedValueOnce(
      stamp({ items: [conv('a', { updatedAt: at(10) })], nextCursor: null }),
    );
    await store.getState().loadConversations();

    api.getConversation.mockResolvedValueOnce(detail(conv('b', { updatedAt: at(20) }), []));
    store.getState().handleEvent(event('conversation.created', { conversationId: 'b' }));
    await settle();
    expect(api.getConversation).toHaveBeenLastCalledWith('b', { limit: 1 });
    expect(state().list.ids).toEqual(['b', 'a']);

    api.getConversation.mockResolvedValueOnce(
      detail(conv('a', { title: 'Yeni ad', titleSource: 'user', updatedAt: at(30) }), []),
    );
    store.getState().handleEvent(event('conversation.updated', { conversationId: 'a' }));
    await settle();
    expect(state().list.ids).toEqual(['a', 'b']);
    expect(state().conversations.a?.title).toBe('Yeni ad');

    api.getConversation.mockResolvedValueOnce(
      detail(conv('b', { updatedAt: at(40), archivedAt: at(40) }), []),
    );
    store.getState().handleEvent(event('conversation.updated', { conversationId: 'b' }));
    await settle();
    expect(state().list.ids).toEqual(['a']);

    store.getState().handleEvent(event('conversation.deleted', { conversationId: 'a' }));
    expect(state().list.ids).toEqual([]);
    expect(state().conversations.a).toBeUndefined();
  });

  it('drops rows the refreshed page no longer has, but not what changed during the read', async () => {
    const { api, store, state } = setup();
    api.listConversations.mockResolvedValueOnce(
      stamp({ items: [conv('a'), conv('gone')], nextCursor: null }),
    );
    await store.getState().loadConversations();

    const page = deferred<Stamped<{ items: Conversation[]; nextCursor: string | null }>>();
    api.listConversations.mockReturnValueOnce(page.promise);
    const refresh = store.getState().loadConversations({ silent: true });
    // Created while the page was on its way: the older page must not erase it.
    api.getConversation.mockResolvedValueOnce(detail(conv('new', { updatedAt: at(50) }), []));
    store.getState().handleEvent(event('conversation.created', { conversationId: 'new' }));
    await settle();
    page.resolve(stamp({ items: [conv('a')], nextCursor: null }));
    await refresh;
    expect(state().list.ids).toEqual(['new', 'a']);
  });

  it('marks a conversation busy and free from message events, even when it is not open', async () => {
    const { api, store, state } = setup();
    api.listConversations.mockResolvedValueOnce(
      stamp({
        items: [conv('a', { updatedAt: at(10) }), conv('b', { updatedAt: at(20) })],
        nextCursor: null,
      }),
    );
    await store.getState().loadConversations();
    store
      .getState()
      .handleEvent(
        event(
          'message.started',
          { conversationId: 'a', messageId: 'm9', replyTo: null, providerKind: 'claude-local' },
          60,
        ),
      );
    expect(selectActiveMessageId('a')(state())).toBe('m9');
    expect(state().list.ids).toEqual(['a', 'b']);
    store.getState().handleEvent(
      event('message.completed', {
        conversationId: 'a',
        messageId: 'm9',
        stopReason: 'end_turn',
        usage: null,
      }),
    );
    expect(selectActiveMessageId('a')(state())).toBeNull();
    expect(api.getMessage).not.toHaveBeenCalled();
  });
});

describe('chat store: open conversation', () => {
  it('reads the conversation and lists its messages oldest first, without superseded ones', async () => {
    const rig = setup();
    rig.api.getConversation.mockResolvedValue(
      detail(
        conv('c1'),
        [
          assistant('a1', 'Selam', 2, { replyTo: 'u1' }),
          u1,
          user('old', 'eski', 0, { supersededAt: at(1) }),
        ],
        true,
      ),
    );
    await rig.store.getState().openConversation('c1');
    expect(rig.api.getConversation).toHaveBeenCalledWith('c1', { limit: 100 });
    expect(rig.state().messageIds).toEqual(['u1', 'a1']);
    expect(rig.state().detail).toMatchObject({ status: 'ready', hasMore: true });
    expect(textOf(rig, 'a1')).toBe('Selam');
  });

  it('puts a reply after its question when both carry the same timestamp', async () => {
    const rig = await opened([assistant('a1', 'x', 1, { replyTo: 'u1' }), u1]);
    expect(rig.state().messageIds).toEqual(['u1', 'a1']);
  });

  it('shows not_found for a conversation that does not exist', async () => {
    const rig = setup();
    rig.api.getConversation.mockRejectedValue(notFound());
    await rig.store.getState().openConversation('nope');
    expect(rig.state().detail.status).toBe('not_found');
  });

  it('ignores the answer of a conversation that is no longer the open one', async () => {
    const rig = setup();
    const slow = deferred<Stamped<ConversationDetail>>();
    rig.api.getConversation.mockReturnValueOnce(slow.promise);
    const first = rig.store.getState().openConversation('c1');
    rig.api.getConversation.mockResolvedValueOnce(
      detail(conv('c2'), [user('x', 'iki', 1, { conversationId: 'c2' })]),
    );
    await rig.store.getState().openConversation('c2');
    slow.resolve(detail(conv('c1'), [u1]));
    await first;
    expect(rig.state().activeId).toBe('c2');
    expect(rig.state().messageIds).toEqual(['x']);
  });

  it('pages older messages in front without duplicating', async () => {
    const rig = setup();
    rig.api.getConversation.mockResolvedValue(detail(conv('c1'), [user('u5', 'beş', 5)], true));
    await rig.store.getState().openConversation('c1');
    rig.api.listMessages.mockResolvedValue(
      stamp({ items: [user('u3', 'üç', 3), user('u5', 'beş', 5)], hasMore: false }),
    );
    await rig.store.getState().loadOlderMessages();
    expect(rig.api.listMessages).toHaveBeenCalledWith('c1', { before: 'u5', limit: 100 });
    expect(rig.state().messageIds).toEqual(['u3', 'u5']);
    expect(rig.state().detail.hasMore).toBe(false);
  });
});

describe('chat store: delta merge (offset rule)', () => {
  it('appends a delta whose offset equals the text it has', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    rig.store.getState().handleDelta(delta(3, 'am'));
    rig.store.getState().handleDelta(delta(5, ' dünya'));
    expect(textOf(rig, 'a1')).toBe('Selam dünya');
    expect(rig.api.getMessage).not.toHaveBeenCalled();
  });

  it('starts a part that does not exist yet at offset 0', async () => {
    const rig = await opened([u1, streaming('a1', '', 2, { parts: [] })], busy);
    rig.store.getState().handleDelta(delta(0, 'İlk'));
    rig.store.getState().handleDelta(delta(0, 'İkinci parça', { partIndex: 1 }));
    expect(rig.state().messages.a1?.parts).toEqual([
      { type: 'text', text: 'İlk' },
      { type: 'text', text: 'İkinci parça' },
    ]);
  });

  it('touches only the streaming message: other rows and the id list keep their identity', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    const before = rig.state();
    const listener = vi.fn();
    // What a message row does: subscribe to its own message.
    let seenUser = selectMessage('u1')(before);
    const stop = rig.store.subscribe((state) => {
      const next = selectMessage('u1')(state);
      if (next !== seenUser) listener();
      seenUser = next;
    });
    rig.store.getState().handleDelta(delta(3, 'am'));
    stop();
    expect(listener).not.toHaveBeenCalled();
    expect(rig.state().messageIds).toBe(before.messageIds);
    expect(rig.state().conversations).toBe(before.conversations);
    expect(rig.state().messages.a1).not.toBe(before.messages.a1);
  });

  it('drops a repeated delta and keeps only the new tail of an overlapping one', async () => {
    const rig = await opened([u1, streaming('a1', 'Selam', 2)], busy);
    rig.store.getState().handleDelta(delta(0, 'Sel')); // fully repeated
    rig.store.getState().handleDelta(delta(3, 'am')); // fully repeated, ends at our end
    expect(textOf(rig, 'a1')).toBe('Selam');
    rig.store.getState().handleDelta(delta(3, 'am dünya')); // overlaps by two
    expect(textOf(rig, 'a1')).toBe('Selam dünya');
    expect(rig.api.getMessage).not.toHaveBeenCalled();
  });

  it('reads the message from REST when an overlapping delta does not line up', async () => {
    const rig = await opened([u1, streaming('a1', 'Selam', 2)], busy);
    rig.api.getMessage.mockResolvedValue(stamp(streaming('a1', 'Selim bey', 2)));
    rig.store.getState().handleDelta(delta(3, 'im bey'));
    await settle();
    expect(rig.api.getMessage).toHaveBeenCalledWith('c1', 'a1');
    expect(textOf(rig, 'a1')).toBe('Selim bey');
  });

  it('drops a delta past its text, reads the message once, then goes on from the REST text', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    const read = deferred<Stamped<Message>>();
    rig.api.getMessage.mockReturnValue(read.promise);

    rig.store.getState().handleDelta(delta(6, 'dün')); // 3 < 6: text in between is missing
    expect(textOf(rig, 'a1')).toBe('Sel');
    rig.store.getState().handleDelta(delta(9, 'ya')); // still a gap: no second request
    expect(rig.api.getMessage).toHaveBeenCalledTimes(1);

    read.resolve(stamp(streaming('a1', 'Selam dü', 2))); // server text up to offset 8
    await settle();
    // REST text, then the held-back deltas placed by their offsets (6 overlaps, 9 appends).
    expect(textOf(rig, 'a1')).toBe('Selam dünya');
    rig.store.getState().handleDelta(delta(11, '!'));
    expect(textOf(rig, 'a1')).toBe('Selam dünya!');
    expect(rig.api.getMessage).toHaveBeenCalledTimes(1);
  });

  it('survives deltas arriving out of order without duplicating text', async () => {
    const rig = await opened([u1, streaming('a1', '', 2)], busy);
    rig.api.getMessage.mockResolvedValue(stamp(streaming('a1', 'abcdef', 2)));
    rig.store.getState().handleDelta(delta(3, 'def'));
    rig.store.getState().handleDelta(delta(0, 'abc'));
    expect(textOf(rig, 'a1')).toBe('abc');
    await settle();
    expect(textOf(rig, 'a1')).toBe('abcdef');
    rig.store.getState().handleDelta(delta(0, 'abc'));
    rig.store.getState().handleDelta(delta(6, 'g'));
    expect(textOf(rig, 'a1')).toBe('abcdefg');
  });

  it('does not keep asking when the REST read fails; the next delta asks again', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    rig.api.getMessage.mockRejectedValue(unreachable());
    rig.store.getState().handleDelta(delta(9, 'x'));
    await settle();
    expect(rig.api.getMessage).toHaveBeenCalledTimes(1);
    expect(textOf(rig, 'a1')).toBe('Sel');
    rig.store.getState().handleDelta(delta(10, 'y'));
    await settle();
    expect(rig.api.getMessage).toHaveBeenCalledTimes(2);
  });

  it('ignores deltas of other conversations and of finished messages', async () => {
    const rig = await opened([u1, assistant('a1', 'Bitti', 2)]);
    rig.store.getState().handleDelta(delta(5, ' ek'));
    rig.store.getState().handleDelta(delta(0, 'x', { conversationId: 'c2', messageId: 'zz' }));
    expect(textOf(rig, 'a1')).toBe('Bitti');
    expect(rig.api.getMessage).not.toHaveBeenCalled();
  });

  it('asks for a streaming message it has never seen and then places its deltas', async () => {
    const rig = await opened([u1]);
    rig.api.getMessage.mockResolvedValue(stamp(streaming('a1', 'Se', 2, { replyTo: 'u1' })));
    rig.store.getState().handleDelta(delta(2, 'lam'));
    await settle();
    expect(rig.state().messageIds).toEqual(['u1', 'a1']);
    expect(textOf(rig, 'a1')).toBe('Selam');
  });

  it('placeDelta counts offsets in UTF-16 code units, like String.length', () => {
    const message = streaming('a1', 'a😀', 2);
    expect(placeDelta(message, delta(3, 'b'))).toMatchObject({ kind: 'append' });
    expect(placeDelta(message, delta(2, 'bc'))).toEqual({ kind: 'gap' }); // does not line up
    expect(placeDelta(message, delta(4, 'b'))).toEqual({ kind: 'gap' });
    expect(placeDelta(message, delta(1, '😀'))).toEqual({ kind: 'duplicate' });
    expect(placeDelta(message, delta(0, 'x', { partIndex: 2 }))).toEqual({ kind: 'gap' });
  });
});

describe('chat store: message events', () => {
  it('shows a reply from message.started and fills it from deltas', async () => {
    const rig = await opened([u1]);
    rig.store
      .getState()
      .handleEvent(
        event(
          'message.started',
          { conversationId: 'c1', messageId: 'a1', replyTo: 'u1', providerKind: 'claude-local' },
          2,
        ),
      );
    expect(rig.state().messageIds).toEqual(['u1', 'a1']);
    expect(rig.state().messages.a1).toMatchObject({ status: 'streaming', replyTo: 'u1' });
    expect(selectSendBlock('c1')(rig.state())).toBe('busy');
    rig.store.getState().handleDelta(delta(0, 'Selam'));
    expect(textOf(rig, 'a1')).toBe('Selam');
  });

  it('completes a reply at once and then takes the final text from REST', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    const final = assistant('a1', 'Selam dünya', 2, {
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 4 },
      completedAt: at(3),
    });
    const read = deferred<Stamped<Message>>();
    rig.api.getMessage.mockReturnValue(read.promise);
    rig.store.getState().handleEvent(
      event(
        'message.completed',
        {
          conversationId: 'c1',
          messageId: 'a1',
          stopReason: 'end_turn',
          usage: { inputTokens: 3, outputTokens: 4 },
        },
        3,
      ),
    );
    expect(rig.state().messages.a1).toMatchObject({
      status: 'completed',
      stopReason: 'end_turn',
      completedAt: at(3),
    });
    expect(selectSendBlock('c1')(rig.state())).toBeNull();
    // The last delta never arrived; the read after the end event supplies it.
    expect(textOf(rig, 'a1')).toBe('Sel');
    read.resolve(stamp(final));
    await settle();
    expect(textOf(rig, 'a1')).toBe('Selam dünya');
    expect(rig.state().messageIds).toEqual(['u1', 'a1']);
  });

  it('records failure with its error and cancellation with the text so far', async () => {
    const failing = await opened([u1, a1Streaming], busy);
    failing.api.getMessage.mockRejectedValue(unreachable());
    const error = { code: 'rate_limited' as const, message: 'Kota doldu', retryable: true };
    failing.store
      .getState()
      .handleEvent(event('message.failed', { conversationId: 'c1', messageId: 'a1', error }));
    expect(failing.state().messages.a1).toMatchObject({ status: 'failed', error });
    expect(selectActiveMessageId('c1')(failing.state())).toBeNull();

    const cancelled = await opened([u1, a1Streaming], busy);
    cancelled.api.getMessage.mockRejectedValue(unreachable());
    cancelled.store
      .getState()
      .handleEvent(
        event('message.cancelled', { conversationId: 'c1', messageId: 'a1', reason: 'user' }),
      );
    expect(cancelled.state().messages.a1?.status).toBe('cancelled');
    expect(textOf(cancelled, 'a1')).toBe('Sel');
  });

  it('#653: keeps the attempt a throttled provider waits for, until the reply goes on', async () => {
    const retrying = (
      attempt: number,
      over: { conversationId?: string; messageId?: string } = {},
    ) =>
      event('message.retrying', {
        conversationId: 'c1',
        messageId: 'a1',
        agentId: null,
        agentRunId: null,
        attempt,
        maxAttempts: 10,
        delayMs: 1000,
        status: 529,
        ...over,
      });
    const waiting = (rig: Awaited<ReturnType<typeof opened>>) =>
      selectMessageRetry('a1')(rig.state());

    // The next text removes the line.
    const byText = await opened([u1, a1Streaming], busy);
    expect(waiting(byText)).toBeUndefined();
    byText.store.getState().handleEvent(retrying(1));
    expect(waiting(byText)).toEqual({ attempt: 1, maxAttempts: 10 });
    byText.store.getState().handleEvent(retrying(2));
    expect(waiting(byText)).toEqual({ attempt: 2, maxAttempts: 10 });
    byText.store.getState().handleDelta(delta(3, 'am'));
    expect(waiting(byText)).toBeUndefined();
    expect(textOf(byText, 'a1')).toBe('Selam');

    // So does a tool call of the reply.
    const byTool = await opened([u1, a1Streaming], busy);
    byTool.api.getMessage.mockResolvedValue(stamp(a1Streaming));
    byTool.store.getState().handleEvent(retrying(1));
    byTool.store.getState().handleEvent(
      event('tool.started', {
        conversationId: 'c1',
        messageId: 'a1',
        runId: null,
        toolUseId: 't1',
        tool: 'skill.read',
        summary: 'skill: x',
      } as Extract<ExecutionEvent, { type: 'tool.started' }>['payload']),
    );
    expect(waiting(byTool)).toBeUndefined();

    // So does its end; a retry replayed after the end brings nothing back.
    const byEnd = await opened([u1, a1Streaming], busy);
    byEnd.api.getMessage.mockRejectedValue(unreachable());
    byEnd.store.getState().handleEvent(retrying(3));
    const error = { code: 'rate_limited' as const, message: 'Kota doldu', retryable: true };
    byEnd.store
      .getState()
      .handleEvent(event('message.failed', { conversationId: 'c1', messageId: 'a1', error }));
    expect(waiting(byEnd)).toBeUndefined();
    byEnd.store.getState().handleEvent(retrying(4));
    expect(waiting(byEnd)).toBeUndefined();

    // Another conversation's reply, or a reply that is not running, shows nothing here.
    const other = await opened([u1, assistant('a1', 'Bitti', 2)]);
    other.store.getState().handleEvent(retrying(1));
    other.store.getState().handleEvent(retrying(1, { conversationId: 'c2', messageId: 'zz' }));
    expect(other.state().retries).toEqual({});
  });

  describe('K-466: what the test of a conversation waits for', () => {
    const place = (ahead: number, over: Partial<RunQueueState> = {}): RunQueueState => ({
      ahead,
      running: 1,
      limit: 1,
      since: at(3),
      reason: 'device',
      device: { platform: 'android', computer: 'Ayşe Mac', holder: null },
      message: `Test sırada: önünde ${ahead} test var.`,
      ...over,
    });
    const told = (queue: RunQueueState | null, conversationId = 'c1') =>
      event('run.queue', { conversationId, queue });
    const waits = (rig: ReturnType<typeof setup>, id = 'c1') => selectRunQueue(id)(rig.state());

    it('follows the events, and ends with the wait or with the reply', async () => {
      const rig = await opened([u1, a1Streaming], busy);
      expect(waits(rig)).toBeUndefined();
      rig.store.getState().handleEvent(told(place(1)));
      rig.store.getState().handleEvent(told(place(0)));
      expect(waits(rig)).toEqual(place(0));
      rig.store.getState().handleEvent(told(null));
      expect(waits(rig)).toBeUndefined();

      // A server that stops says nothing more about its line: the end of the reply ends it.
      rig.api.getMessage.mockRejectedValue(unreachable());
      rig.store.getState().handleEvent(told(place(2)));
      rig.store
        .getState()
        .handleEvent(
          event('message.cancelled', { conversationId: 'c1', messageId: 'a1', reason: 'shutdown' }),
        );
      expect(waits(rig)).toBeUndefined();
    });

    it('comes with the conversation that is opened, and goes when it no longer says so', async () => {
      const rig = setup();
      rig.api.getConversation.mockResolvedValue(
        stamp({ conversation: busy, messages: [u1, a1Streaming], hasMore: false, queue: place(1) }),
      );
      await rig.store.getState().openConversation('c1');
      expect(waits(rig)).toEqual(place(1));
      // Another conversation's place is another conversation's.
      rig.store.getState().handleEvent(told(place(0), 'c2'));
      expect(waits(rig)).toEqual(place(1));
      expect(waits(rig, 'c2')).toEqual(place(0));

      rig.api.getConversation.mockResolvedValue(detail(busy, [u1, a1Streaming]));
      rig.api.listConversations.mockResolvedValue(stamp({ items: [busy], nextCursor: null }));
      await rig.store.getState().resync();
      expect(waits(rig)).toBeUndefined();
      expect(waits(rig, 'c2')).toEqual(place(0));
    });

    it('a place told while the conversation is being read is newer than the read', async () => {
      /** Opens c1, whose read says it waits; `meanwhile` is told while that read is on its way. */
      const read = async (meanwhile: ExecutionEvent) => {
        const rig = setup();
        const answer = deferred<Stamped<ConversationDetail>>();
        rig.api.getConversation.mockReturnValue(answer.promise);
        const opening = rig.store.getState().openConversation('c1');
        rig.store.getState().handleEvent(meanwhile);
        const messages = [u1, a1Streaming];
        answer.resolve(stamp({ conversation: busy, messages, hasMore: false, queue: place(1) }));
        await opening;
        return waits(rig);
      };
      expect(await read(told(null))).toBeUndefined();
      expect(await read(told(place(0)))).toEqual(place(0));
      // Somebody else's place says nothing about this read.
      expect(await read(told(null, 'c2'))).toEqual(place(1));
    });

    it('a server that started again has no line yet; a deleted conversation waits for nothing', async () => {
      const rig = await opened([u1, a1Streaming], busy);
      rig.api.getMessage.mockRejectedValue(unreachable());
      rig.api.getConversation.mockRejectedValue(unreachable());
      rig.store.getState().handleEvent(told(place(1)));
      await rig.store.getState().handleBootChanged();
      expect(waits(rig)).toBeUndefined();

      rig.store.getState().handleEvent(told(place(1)));
      rig.store.getState().handleEvent(event('conversation.deleted', { conversationId: 'c1' }));
      expect(waits(rig)).toBeUndefined();
    });
  });

  it('shows a reply cut off by a server shutdown as interrupted', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    rig.api.getMessage.mockResolvedValue(
      stamp(assistant('a1', 'Sel', 2, { status: 'interrupted', replyTo: 'u1' })),
    );
    rig.store
      .getState()
      .handleEvent(
        event('message.cancelled', { conversationId: 'c1', messageId: 'a1', reason: 'shutdown' }),
      );
    expect(rig.state().messages.a1?.status).toBe('interrupted');
    await settle();
    expect(rig.state().messages.a1?.status).toBe('interrupted');
    expect(selectSendBlock('c1')(rig.state())).toBeNull();
  });

  it('marks a reply whose context was rebuilt from history, from the stored session mode', async () => {
    const rig = await opened([
      u1,
      assistant('a1', 'x', 2, { sessionMode: 'native' }),
      user('u2', 'iki', 3),
      assistant('a2', 'y', 4, { sessionMode: 'reconstructed' }),
    ]);
    expect(selectContextRebuilt('a1')(rig.state())).toBe(false);
    expect(selectContextRebuilt('a2')(rig.state())).toBe(true);
    // The event alone changes nothing: the note comes from the message.
    rig.store
      .getState()
      .handleEvent(event('session.resumed', { conversationId: 'c1', mode: 'reconstructed' }, 8));
    expect(selectContextRebuilt('a1')(rig.state())).toBe(false);
  });

  it('never brings a finished reply back to streaming: replayed start, late delta, old snapshot', async () => {
    const done = assistant('a1', 'Bitti', 2, { replyTo: 'u1' });
    const rig = await opened([u1, done]);
    rig.store.getState().handleEvent(
      event('message.started', {
        conversationId: 'c1',
        messageId: 'a1',
        replyTo: 'u1',
        providerKind: 'claude-local',
      }),
    );
    expect(rig.state().messages.a1?.status).toBe('completed');
    expect(selectActiveMessageId('c1')(rig.state())).toBeNull();
    expect(mergeMessage(done, streaming('a1', 'Bit', 2))).toBe(done);
  });

  it('removes superseded messages', async () => {
    const rig = await opened([u1, assistant('a1', 'eski', 2), user('u2', 'iki', 3)]);
    rig.store
      .getState()
      .handleEvent(
        event('message.superseded', { conversationId: 'c1', messageIds: ['a1', 'u2', 'nope'] }),
      );
    expect(rig.state().messageIds).toEqual(['u1']);
    expect(rig.state().messages.a1).toBeUndefined();
  });

  it('reads a user message announced by message.created and never lists it twice', async () => {
    const rig = await opened([u1]);
    rig.api.getMessage.mockResolvedValue(stamp(user('u2', 'başka sekmeden', 5)));
    const created = event('message.created', {
      conversationId: 'c1',
      messageId: 'u2',
      role: 'user',
    });
    rig.store.getState().handleEvent(created);
    rig.store.getState().handleEvent(created);
    await settle();
    expect(rig.api.getMessage).toHaveBeenCalledTimes(1);
    expect(rig.state().messageIds).toEqual(['u1', 'u2']);
    rig.store.getState().handleEvent(created);
    await settle();
    expect(rig.api.getMessage).toHaveBeenCalledTimes(1);
  });
});

describe('chat store: disconnect and REST reconciliation', () => {
  it('re-reads the open conversation on sync and merges by message id', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    rig.store.getState().handleDelta(delta(3, 'am'));
    // While the stream was down the reply finished and another exchange happened.
    rig.api.listConversations.mockResolvedValue(
      stamp({ items: [conv('c1', { updatedAt: at(9) })], nextCursor: null }),
    );
    rig.api.getConversation.mockResolvedValue(
      detail(conv('c1', { updatedAt: at(9) }), [
        u1,
        assistant('a1', 'Selam dünya', 2, { replyTo: 'u1' }),
        user('u2', 'Nasılsın', 5),
        assistant('a2', 'İyiyim', 6, { replyTo: 'u2' }),
      ]),
    );
    await rig.store.getState().resync();
    expect(rig.state().messageIds).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(rig.state().messages.a1?.status).toBe('completed');
    expect(textOf(rig, 'a1')).toBe('Selam dünya');
    expect(selectSendBlock('c1')(rig.state())).toBeNull();
    expect(rig.state().detail.status).toBe('ready');
  });

  it('keeps text it received through deltas when the snapshot of a streaming reply is behind', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    rig.store.getState().handleDelta(delta(3, 'am dünya'));
    rig.api.listConversations.mockResolvedValue(stamp({ items: [busy], nextCursor: null }));
    rig.api.getConversation.mockResolvedValue(
      detail(busy, [u1, streaming('a1', 'Selam', 2, { replyTo: 'u1' })]),
    );
    await rig.store.getState().resync();
    expect(textOf(rig, 'a1')).toBe('Selam dünya');
    rig.store.getState().handleDelta(delta(11, '!'));
    expect(textOf(rig, 'a1')).toBe('Selam dünya!');
  });

  it('drops a message the snapshot no longer lists, keeps older pages and newer arrivals', async () => {
    const rig = setup();
    rig.api.getConversation.mockResolvedValue(
      detail(conv('c1'), [user('u5', 'beş', 5), assistant('a5', 'eski yanıt', 6)], true),
    );
    await rig.store.getState().openConversation('c1');
    rig.api.listMessages.mockResolvedValue(stamp({ items: [user('u3', 'üç', 3)], hasMore: false }));
    await rig.store.getState().loadOlderMessages();

    rig.api.listConversations.mockResolvedValue(stamp({ items: [conv('c1')], nextCursor: null }));
    const snapshot = deferred<Stamped<ConversationDetail>>();
    rig.api.getConversation.mockReturnValue(snapshot.promise);
    const sync = rig.store.getState().resync();
    // Arrives while the snapshot is on its way, and is newer than anything in it.
    rig.api.getMessage.mockResolvedValue(stamp(user('u9', 'dokuz', 9)));
    rig.store
      .getState()
      .handleEvent(
        event('message.created', { conversationId: 'c1', messageId: 'u9', role: 'user' }),
      );
    await settle();
    // a5 was retried elsewhere: the snapshot has a7 in its place.
    snapshot.resolve(
      detail(conv('c1'), [user('u5', 'beş', 5), assistant('a7', 'yeni yanıt', 7)], true),
    );
    await sync;
    expect(rig.state().messageIds).toEqual(['u3', 'u5', 'a7', 'u9']);
    expect(rig.state().detail.hasMore).toBe(false);
  });

  it('reads streaming replies again when the server process changed', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    rig.api.listConversations.mockResolvedValue(stamp({ items: [busy], nextCursor: null }));
    await rig.store.getState().loadConversations();
    rig.api.getMessage.mockResolvedValue(
      stamp(assistant('a1', 'Sel', 2, { status: 'interrupted', replyTo: 'u1' })),
    );
    rig.api.getConversation.mockResolvedValue(detail(conv('c1'), []));
    await rig.store.getState().handleBootChanged();
    expect(rig.api.getMessage).toHaveBeenCalledWith('c1', 'a1');
    expect(rig.state().messages.a1?.status).toBe('interrupted');
    expect(textOf(rig, 'a1')).toBe('Sel');
    expect(selectSendBlock('c1')(rig.state())).toBeNull();
    // Nothing streaming: a later boot change reads nothing.
    rig.api.getMessage.mockClear();
    rig.api.getConversation.mockClear();
    await rig.store.getState().handleBootChanged();
    expect(rig.api.getMessage).not.toHaveBeenCalled();
    expect(rig.api.getConversation).not.toHaveBeenCalled();
  });

  it('is driven by the monitor: events, deltas, sync and boot change', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    const listeners = {
      event: [] as ((event: ExecutionEvent) => void)[],
      delta: [] as ((delta: DeltaFrame) => void)[],
      sync: [] as (() => void)[],
      boot: [] as ((change: BootChange) => void)[],
    };
    const subscribe =
      <T>(list: T[]) =>
      (listener: T) => {
        list.push(listener);
        return () => void list.splice(list.indexOf(listener), 1);
      };
    const stop = startChat(
      {
        onEvent: subscribe(listeners.event),
        onDelta: subscribe(listeners.delta),
        onSyncNeeded: subscribe(listeners.sync),
        onBootChanged: subscribe(listeners.boot),
      },
      rig.store,
    );
    listeners.delta[0]!(delta(3, 'am'));
    expect(textOf(rig, 'a1')).toBe('Selam');

    rig.api.listConversations.mockResolvedValue(stamp({ items: [busy], nextCursor: null }));
    rig.api.getConversation.mockResolvedValue(detail(busy, [u1, a1Streaming]));
    listeners.sync[0]!();
    await settle();
    expect(rig.api.getConversation).toHaveBeenCalledWith('c1', { limit: 100 });

    rig.api.getMessage.mockResolvedValue(
      stamp(assistant('a1', 'Selam', 2, { status: 'interrupted' })),
    );
    listeners.boot[0]!({ previous: 'boot-1', current: 'boot-2' });
    await settle();
    expect(rig.state().messages.a1?.status).toBe('interrupted');

    listeners.event[0]!(event('message.superseded', { conversationId: 'c1', messageIds: ['a1'] }));
    expect(rig.state().messageIds).toEqual(['u1']);
    stop();
    expect(Object.values(listeners).every((list) => list.length === 0)).toBe(true);
  });
});

describe('chat store: sending', () => {
  const u2 = user('u2', 'Nasılsın', 5);
  const a2 = streaming('a2', '', 6, { replyTo: 'u2' });
  const after = conv('c1', { activeMessageId: 'a2', updatedAt: at(5) });

  it('shows the message as pending, then replaces it with the accepted one: never both', async () => {
    const rig = await opened([u1]);
    const answer = deferred<Stamped<SendAccepted>>();
    rig.api.sendMessage.mockReturnValue(answer.promise);

    const sending = rig.store.getState().send({ text: '  Nasılsın  ' });
    expect(selectPendingSend('c1')(rig.state())).toMatchObject({
      text: 'Nasılsın',
      status: 'sending',
      clientRequestId: 'request-1',
    });
    expect(rig.state().messageIds).toEqual(['u1']);
    expect(rig.api.sendMessage).toHaveBeenCalledWith('c1', {
      text: 'Nasılsın',
      clientRequestId: 'request-1',
    });

    // The events of our own send overtake its answer.
    rig.store
      .getState()
      .handleEvent(
        event('message.created', { conversationId: 'c1', messageId: 'u2', role: 'user' }),
      );
    rig.store.getState().handleEvent(
      event('message.started', {
        conversationId: 'c1',
        messageId: 'a2',
        replyTo: 'u2',
        providerKind: 'claude-local',
      }),
    );
    rig.store.getState().handleDelta(delta(0, 'İyi', { messageId: 'a2' }));
    expect(rig.state().messageIds).toEqual(['u1']);
    expect(rig.api.getMessage).not.toHaveBeenCalled();

    answer.resolve(accepted(after, u2, a2));
    await expect(sending).resolves.toEqual({
      ok: true,
      conversationId: 'c1',
      userMessageId: 'u2',
      assistantMessageId: 'a2',
    });
    expect(selectPendingSend('c1')(rig.state())).toBeUndefined();
    expect(rig.state().messageIds).toEqual(['u1', 'u2', 'a2']);
    // The delta that came before the answer was held, not lost.
    expect(textOf(rig, 'a2')).toBe('İyi');
    expect(selectSendBlock('c1')(rig.state())).toBe('busy');
    expect(rig.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses a second send while a reply is running, without calling the server', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    const result = await rig.store.getState().send({ text: 'ikinci' });
    expect(result).toMatchObject({ ok: false, error: { reason: 'busy', key: 'chat.errors.busy' } });
    expect(rig.api.sendMessage).not.toHaveBeenCalled();
    expect(selectPendingSend('c1')(rig.state())).toBeUndefined();
  });

  it('refuses a second send while the first is still on its way', async () => {
    const rig = await opened([u1]);
    rig.api.sendMessage.mockReturnValue(new Promise(() => {}));
    void rig.store.getState().send({ text: 'bir' });
    const second = await rig.store.getState().send({ text: 'iki' });
    expect(second).toMatchObject({ ok: false, error: { reason: 'sending' } });
    expect(rig.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses empty and oversized text', async () => {
    const rig = await opened([u1]);
    expect(await rig.store.getState().send({ text: '   ' })).toMatchObject({
      ok: false,
      error: { reason: 'empty' },
    });
    expect(await rig.store.getState().send({ text: 'x'.repeat(20_001) })).toMatchObject({
      ok: false,
      error: { reason: 'too_long', params: { max: 20_000 } },
    });
    expect(rig.api.sendMessage).not.toHaveBeenCalled();
  });

  it('reports 409 as busy and re-reads the conversation', async () => {
    const rig = await opened([u1]);
    rig.api.sendMessage.mockRejectedValue(apiError(409, 'conversation_busy', 'Yanıt sürüyor'));
    rig.api.getConversation.mockResolvedValue(detail(busy, [u1, a1Streaming]));
    const result = await rig.store.getState().send({ text: 'Nasılsın' });
    expect(result).toEqual({
      ok: false,
      error: { reason: 'busy', key: 'chat.errors.busy', detail: 'Yanıt sürüyor' },
    });
    await settle();
    // The other client's reply is now visible, and ours waits as failed, not sent.
    expect(rig.state().messageIds).toEqual(['u1', 'a1']);
    expect(selectPendingSend('c1')(rig.state())).toMatchObject({
      status: 'failed',
      error: { reason: 'busy' },
    });
    expect(selectSendBlock('c1')(rig.state())).toBe('busy');
  });

  it('reports 503 as provider unavailable with the server reason', async () => {
    const rig = await opened([u1]);
    rig.api.sendMessage.mockRejectedValue(
      apiError(503, 'provider_unavailable', 'Claude Code oturumu açık değil'),
    );
    rig.api.getConversation.mockResolvedValue(detail(conv('c1'), [u1]));
    const result = await rig.store.getState().send({ text: 'Nasılsın' });
    expect(result).toEqual({
      ok: false,
      error: {
        reason: 'provider_unavailable',
        key: 'chat.errors.providerUnavailable',
        detail: 'Claude Code oturumu açık değil',
      },
    });
    expect(selectPendingSend('c1')(rig.state())?.status).toBe('failed');
    expect(rig.state().messageIds).toEqual(['u1']);
  });

  it('retries a failed send with the same clientRequestId and ends with one message', async () => {
    const rig = await opened([u1]);
    rig.api.sendMessage.mockRejectedValueOnce(unreachable());
    const first = await rig.store.getState().send({ text: 'Nasılsın' });
    expect(first).toMatchObject({ ok: false, error: { reason: 'unreachable' } });
    expect(selectPendingSend('c1')(rig.state())).toMatchObject({ status: 'failed' });
    expect(rig.api.getConversation).not.toHaveBeenCalled();

    rig.api.sendMessage.mockResolvedValueOnce(accepted(after, u2, a2));
    const second = await rig.store.getState().retrySend('c1');
    expect(second).toMatchObject({ ok: true, userMessageId: 'u2' });
    expect(rig.api.sendMessage.mock.calls.map((call) => call[1].clientRequestId)).toEqual([
      'request-1',
      'request-1',
    ]);
    expect(rig.state().messageIds).toEqual(['u1', 'u2', 'a2']);
    expect(selectPendingSend('c1')(rig.state())).toBeUndefined();
    // A new send is a new request.
    rig.store
      .getState()
      .handleEvent(
        event('message.cancelled', { conversationId: 'c1', messageId: 'a2', reason: 'user' }),
      );
    rig.api.sendMessage.mockResolvedValueOnce(
      accepted(after, user('u3', 'üç', 8), streaming('a3', '', 9)),
    );
    await rig.store.getState().send({ text: 'üç' });
    expect(rig.api.sendMessage.mock.calls.at(-1)?.[1].clientRequestId).toBe('request-2');
  });

  it('repeats a send whose answer was lost under the same request id and takes the first result', async () => {
    const rig = await opened([u1]);
    rig.api.sendMessage.mockRejectedValueOnce(
      new ApiClientError('timeout', 'Request timed out after 30000ms'),
    );
    await rig.store.getState().send({ text: 'Nasılsın' });
    expect(selectPendingSend('c1')(rig.state())?.status).toBe('failed');

    // The server did accept it: the stream shows the message and the reply in progress.
    rig.api.getMessage.mockImplementation(async (_conversationId, id) =>
      stamp(id === 'u2' ? u2 : a2),
    );
    rig.store
      .getState()
      .handleEvent(
        event('message.created', { conversationId: 'c1', messageId: 'u2', role: 'user' }),
      );
    rig.store.getState().handleEvent(
      event('message.started', {
        conversationId: 'c1',
        messageId: 'a2',
        replyTo: 'u2',
        providerKind: 'claude-local',
      }),
    );
    await settle();
    // No guessing by text: the send stays pending until its own answer says which message it is.
    expect(selectPendingSend('c1')(rig.state())?.status).toBe('failed');

    rig.api.sendMessage.mockResolvedValueOnce(accepted(after, u2, a2));
    const result = await rig.store.getState().retrySend('c1');
    expect(result).toMatchObject({ ok: true, userMessageId: 'u2', assistantMessageId: 'a2' });
    const [first, second] = rig.api.sendMessage.mock.calls;
    expect(second?.[1].clientRequestId).toBe(first?.[1].clientRequestId);
    expect(selectPendingSend('c1')(rig.state())).toBeUndefined();
    expect(rig.state().messageIds).toEqual(['u1', 'u2', 'a2']);
  });

  it('lets a failed send be discarded and gives its text back', async () => {
    const rig = await opened([u1]);
    rig.api.sendMessage.mockRejectedValueOnce(unreachable());
    await rig.store.getState().send({ text: 'Nasılsın' });
    expect(rig.store.getState().discardSend('c1')).toBe('Nasılsın');
    expect(selectPendingSend('c1')(rig.state())).toBeUndefined();
    expect(rig.store.getState().discardSend('c1')).toBeNull();
    expect(await rig.store.getState().retrySend('c1')).toMatchObject({
      ok: false,
      error: { reason: 'not_found' },
    });
  });

  it('is not left busy when the reply ended before the answer to the send arrived', async () => {
    const rig = await opened([u1]);
    const answer = deferred<Stamped<SendAccepted>>();
    rig.api.sendMessage.mockReturnValue(answer.promise);
    const done = assistant('a2', 'İyiyim', 6, { replyTo: 'u2', completedAt: at(7) });
    rig.api.getMessage.mockResolvedValue(stamp(done));
    rig.api.getConversation.mockResolvedValue(detail(conv('c1', { updatedAt: at(7) }), []));
    const sending = rig.store.getState().send({ text: 'Nasılsın' });
    rig.store.getState().handleEvent(
      event('message.completed', {
        conversationId: 'c1',
        messageId: 'a2',
        stopReason: 'end_turn',
        usage: null,
      }),
    );
    await settle();
    answer.resolve(accepted(after, u2, a2)); // still says "streaming"
    await sending;
    await settle();
    expect(rig.state().messageIds).toEqual(['u1', 'u2', 'a2']);
    expect(rig.state().messages.a2?.status).toBe('completed');
    expect(textOf(rig, 'a2')).toBe('İyiyim');
    expect(selectSendBlock('c1')(rig.state())).toBeNull();
  });

  it('opens a new conversation in place, once, even when its events come first', async () => {
    const { api, store, state } = setup();
    api.listConversations.mockResolvedValue(stamp({ items: [], nextCursor: null }));
    await store.getState().loadConversations();
    await store.getState().openConversation(null);

    const answer = deferred<Stamped<SendAccepted>>();
    api.createConversation.mockReturnValue(answer.promise);
    const created = conv('n1', { activeMessageId: 'na', updatedAt: at(50) });
    const first = user('nu', 'İlk ileti', 50, { conversationId: 'n1' });
    const reply = streaming('na', '', 51, { conversationId: 'n1', replyTo: 'nu' });

    const sending = store.getState().send({ text: 'İlk ileti', model: 'sonnet' });
    expect(selectPendingSend(null)(state())).toMatchObject({ conversationId: null });
    expect(api.createConversation).toHaveBeenCalledWith({
      text: 'İlk ileti',
      clientRequestId: 'request-1',
      model: 'sonnet',
    });

    api.getConversation.mockResolvedValue(detail(created, [first, reply]));
    store.getState().handleEvent(event('conversation.created', { conversationId: 'n1' }));
    await settle();
    expect(state().list.ids).toEqual(['n1']);

    answer.resolve(accepted(created, first, reply));
    await expect(sending).resolves.toMatchObject({ ok: true, conversationId: 'n1' });
    expect(state().activeId).toBe('n1');
    expect(state().detail.status).toBe('ready');
    expect(state().list.ids).toEqual(['n1']);
    expect(state().messageIds).toEqual(['nu', 'na']);
    expect(selectPendingSend(null)(state())).toBeUndefined();

    // The route then opens the same conversation: nothing is read or reset.
    api.getConversation.mockClear();
    await store.getState().openConversation('n1');
    expect(api.getConversation).not.toHaveBeenCalled();
    store.getState().handleDelta(delta(0, 'Selam', { conversationId: 'n1', messageId: 'na' }));
    expect(selectMessageText('na')(state())).toBe('Selam');
  });

  it('a rebuilt store (page reload) has no pending send and never sends one by itself', async () => {
    const api = fakeApi();
    api.getConversation.mockResolvedValue(detail(conv('c1'), [u1]));
    api.listConversations.mockResolvedValue(stamp({ items: [conv('c1')], nextCursor: null }));
    api.sendMessage.mockReturnValue(new Promise(() => {})); // the page goes away mid-request

    const before = createChatStore({ api, newRequestId: () => 'request-old' });
    await before.getState().openConversation('c1');
    void before.getState().send({ text: 'Nasılsın' });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);

    // Reload: a new store on the same server. It syncs, receives events, the stream reconnects.
    const reloaded = createChatStore({ api, newRequestId: () => 'request-new' });
    await reloaded.getState().openConversation('c1');
    await reloaded.getState().resync();
    await reloaded.getState().handleBootChanged();
    reloaded.getState().handleEvent(event('conversation.updated', { conversationId: 'c1' }));
    await settle();
    expect(reloaded.getState().pending).toEqual({});
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.createConversation).not.toHaveBeenCalled();
    expect(await reloaded.getState().retrySend('c1')).toMatchObject({ ok: false });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('chat store: retry, edit, cancel and conversation actions', () => {
  const a1 = assistant('a1', 'ilk yanıt', 2, { status: 'failed', replyTo: 'u1' });

  it('retries the last reply: the old one goes, the user message is not repeated', async () => {
    const rig = await opened([u1, a1]);
    const a2 = streaming('a2', '', 4, { replyTo: 'u1' });
    rig.api.retryMessage.mockResolvedValue(accepted(conv('c1', { activeMessageId: 'a2' }), u1, a2));
    const result = await rig.store.getState().retryMessage('a1', { model: 'opus' });
    expect(rig.api.retryMessage).toHaveBeenCalledWith('c1', 'a1', {
      clientRequestId: 'request-1',
      model: 'opus',
    });
    expect(result).toMatchObject({ ok: true, userMessageId: 'u1', assistantMessageId: 'a2' });
    expect(rig.state().messageIds).toEqual(['u1', 'a2']);
    // The superseded event that follows changes nothing.
    rig.store
      .getState()
      .handleEvent(event('message.superseded', { conversationId: 'c1', messageIds: ['a1'] }));
    expect(rig.state().messageIds).toEqual(['u1', 'a2']);
  });

  it('repeats a lost retry under the same request id, a refused one under a new id', async () => {
    const rig = await opened([u1, a1]);
    rig.api.retryMessage.mockRejectedValueOnce(unreachable());
    expect(await rig.store.getState().retryMessage('a1')).toMatchObject({
      ok: false,
      error: { reason: 'unreachable' },
    });
    rig.api.retryMessage.mockRejectedValueOnce(apiError(503, 'provider_unavailable'));
    rig.api.getConversation.mockResolvedValue(detail(conv('c1'), [u1, a1]));
    expect(await rig.store.getState().retryMessage('a1')).toMatchObject({
      ok: false,
      error: { reason: 'provider_unavailable' },
    });
    rig.api.retryMessage.mockRejectedValueOnce(apiError(409, 'conversation_busy'));
    expect(await rig.store.getState().retryMessage('a1')).toMatchObject({
      ok: false,
      error: { reason: 'busy' },
    });
    expect(rig.api.retryMessage.mock.calls.map((call) => call[2].clientRequestId)).toEqual([
      'request-1',
      'request-1',
      'request-2',
    ]);
    expect(rig.state().requesting).toEqual({});
  });

  it('edits a user message: it and everything after it are replaced', async () => {
    const rig = await opened([
      u1,
      assistant('a1', 'bir', 2),
      user('u2', 'iki', 3),
      assistant('a2', 'iki yanıt', 4),
    ]);
    const edited = user('u3', 'iki, düzeltilmiş', 6);
    const reply = streaming('a3', '', 7, { replyTo: 'u3' });
    rig.api.editMessage.mockResolvedValue(
      accepted(conv('c1', { activeMessageId: 'a3' }), edited, reply),
    );
    const result = await rig.store.getState().editMessage('u2', ' iki, düzeltilmiş ');
    expect(rig.api.editMessage).toHaveBeenCalledWith('c1', 'u2', {
      text: 'iki, düzeltilmiş',
      clientRequestId: 'request-1',
    });
    expect(result).toMatchObject({ ok: true, userMessageId: 'u3' });
    expect(rig.state().messageIds).toEqual(['u1', 'a1', 'u3', 'a3']);
    expect(await rig.store.getState().editMessage('u1', 'x')).toMatchObject({
      ok: false,
      error: { reason: 'busy' },
    });
  });

  it('cancels the running reply and reads what was kept of it', async () => {
    const rig = await opened([u1, a1Streaming], busy);
    rig.api.cancelConversation.mockResolvedValue(
      stamp({ conversation: conv('c1'), cancelled: true }),
    );
    rig.api.getMessage.mockResolvedValue(
      stamp(assistant('a1', 'Selam', 2, { status: 'cancelled', replyTo: 'u1' })),
    );
    expect(await rig.store.getState().cancel()).toEqual({ ok: true });
    await settle();
    expect(rig.api.cancelConversation).toHaveBeenCalledWith('c1');
    expect(rig.state().messages.a1?.status).toBe('cancelled');
    expect(textOf(rig, 'a1')).toBe('Selam');
    expect(selectSendBlock('c1')(rig.state())).toBeNull();
  });

  it('renames, archives and changes the model through PATCH', async () => {
    const rig = await opened([u1]);
    rig.api.listConversations.mockResolvedValue(stamp({ items: [conv('c1')], nextCursor: null }));
    await rig.store.getState().loadConversations();

    rig.api.updateConversation.mockResolvedValueOnce(
      stamp(conv('c1', { title: 'Yeni ad', titleSource: 'user' })),
    );
    expect(await rig.store.getState().renameConversation('c1', '  Yeni ad ')).toEqual({ ok: true });
    expect(rig.api.updateConversation).toHaveBeenLastCalledWith('c1', { title: 'Yeni ad' });
    expect(rig.state().conversations.c1?.title).toBe('Yeni ad');
    expect(await rig.store.getState().renameConversation('c1', '  ')).toMatchObject({ ok: false });

    rig.api.updateConversation.mockResolvedValueOnce(stamp(conv('c1', { model: 'opus' })));
    await rig.store.getState().setModel('c1', 'opus');
    expect(rig.api.updateConversation).toHaveBeenLastCalledWith('c1', { model: 'opus' });

    rig.api.updateConversation.mockResolvedValueOnce(stamp(conv('c1', { archivedAt: at(9) })));
    await rig.store.getState().setArchived('c1', true);
    expect(rig.api.updateConversation).toHaveBeenLastCalledWith('c1', { archived: true });
    expect(rig.state().list.ids).toEqual([]);

    rig.api.updateConversation.mockRejectedValueOnce(unreachable());
    expect(await rig.store.getState().setArchived('c1', false)).toMatchObject({
      ok: false,
      error: { reason: 'unreachable', key: 'chat.errors.unreachable' },
    });
  });

  it('deletes a conversation; the open one becomes not_found', async () => {
    const rig = await opened([u1]);
    rig.api.deleteConversation.mockResolvedValue(undefined);
    expect(await rig.store.getState().deleteConversation('c1')).toEqual({ ok: true });
    expect(rig.state().conversations.c1).toBeUndefined();
    expect(rig.state().detail.status).toBe('not_found');
    expect(rig.state().messageIds).toEqual([]);
    // Already deleted elsewhere is still a success; a server that cannot be reached is not.
    rig.api.deleteConversation.mockRejectedValueOnce(notFound());
    expect(await rig.store.getState().deleteConversation('c1')).toEqual({ ok: true });
    rig.api.deleteConversation.mockRejectedValueOnce(unreachable());
    expect(await rig.store.getState().deleteConversation('c2')).toMatchObject({ ok: false });
  });
});

describe('chat errors', () => {
  it('maps API failures to reasons', () => {
    const cases: [unknown, ChatFailure][] = [
      [apiError(409, 'conversation_busy'), 'busy'],
      [apiError(503, 'provider_unavailable'), 'provider_unavailable'],
      [unreachable(), 'unreachable'],
      [new ApiClientError('http', 'HTTP 502', { status: 502 }), 'unreachable'],
      [notFound(), 'not_found'],
      [apiError(400, 'validation_failed'), 'rejected'],
      [apiError(500, 'internal_error'), 'failed'],
      [new Error('boom'), 'failed'],
    ];
    for (const [error, reason] of cases) expect(toChatError(error).reason).toBe(reason);
  });

  it('K-379: a device-bridge 409 keeps the server sentence and the notice code', () => {
    const refused = toChatError(
      new ApiClientError('api', 'Bilgisayarın bağlı değil.', {
        status: 409,
        code: 'conflict' as never,
        serverCode: 'conflict',
        details: [{ path: 'deviceBridge', message: 'not_connected' }],
      }),
    );
    expect(refused).toMatchObject({
      reason: 'rejected',
      detail: 'Bilgisayarın bağlı değil.',
      deviceBridge: 'not_connected',
    });
    // Any other 409 is not the bridge's.
    expect(toChatError(apiError(409, 'conflict')).deviceBridge).toBeUndefined();
    expect(toChatError(apiError(409, 'conversation_busy')).deviceBridge).toBeUndefined();
  });

  it('K-391: the 409 also says which platform and kind the test asked for', () => {
    const refusal = (details: { path: string; message: string }[]) =>
      toChatError(
        new ApiClientError('api', 'neden', {
          status: 409,
          code: 'conflict' as never,
          serverCode: 'conflict',
          details,
        }),
      );
    expect(
      refusal([
        { path: 'deviceBridge', message: 'no_android' },
        { path: 'deviceBridge.platform', message: 'android' },
        { path: 'deviceBridge.kind', message: 'virtual' },
      ]),
    ).toMatchObject({
      deviceBridge: 'no_android',
      deviceBridgeAsk: { platform: 'android', kind: 'virtual' },
    });
    // Absent, or a value the contract does not know: left out, never passed on.
    expect(refusal([{ path: 'deviceBridge', message: 'guards_on' }]).deviceBridgeAsk).toEqual({});
    expect(
      refusal([
        { path: 'deviceBridge', message: 'no_ios' },
        { path: 'deviceBridge.platform', message: 'ios' },
        { path: 'deviceBridge.kind', message: 'tablet' },
      ]).deviceBridgeAsk,
    ).toEqual({ platform: 'ios' });
  });

  it('K-391: the manual device choice goes with the first message, and with every repeat of it', async () => {
    const { api, store, state } = setup();
    const device = { computerId: 'ab12cd34-0000-4000-8000-000000000001', deviceId: 'SIM-1' };
    api.createConversation.mockRejectedValue(
      new ApiClientError('api', 'neden', {
        status: 409,
        code: 'conflict' as never,
        serverCode: 'conflict',
        details: [{ path: 'deviceBridge', message: 'device_busy' }],
      }),
    );
    const input = {
      text: 'iPhone uygulamasında girişi test et',
      conversationId: null,
      model: 'beta',
      providerKind: 'claude-local' as const,
      agentId: 'mobile-test-expert',
      device,
    };
    expect(await store.getState().send(input)).toMatchObject({ ok: false });
    expect(selectPendingSend(null)(state())).toMatchObject({ status: 'failed', device });
    // What "try again" and the wait for the device both do.
    expect(await store.getState().retrySend(null)).toMatchObject({ ok: false });
    const [first, second] = api.createConversation.mock.calls.map((call) => call[0]);
    expect(first).toEqual({
      text: input.text,
      clientRequestId: 'request-1',
      model: 'beta',
      providerKind: 'claude-local',
      agentId: 'mobile-test-expert',
      device,
    });
    // A device-bridge refusal is the server's answer to that request id: asking again is a new
    // request (the same id would only be answered with the refusal's conversation).
    expect(second).toEqual({ ...first, clientRequestId: 'request-2' });

    // Without a choice no `device` field is sent, and a follow-up message never carries one.
    store.getState().discardSend(null);
    await store.getState().send({ text: 'selam', conversationId: null });
    expect(api.createConversation.mock.calls.at(-1)?.[0]).not.toHaveProperty('device');
  });

  it('has a Turkish message for every reason', () => {
    const reasons: ChatFailure[] = [
      'empty',
      'too_long',
      'busy',
      'sending',
      'provider_unavailable',
      'unreachable',
      'not_found',
      'rejected',
      'select_capacity',
      'failed',
    ];
    for (const reason of reasons) {
      const error = chatError(reason);
      const text = t(error.key, error.params);
      expect(text, reason).not.toBe(error.key);
      expect(text, reason).not.toMatch(/\{\w+\}/);
    }
  });
});

describe('chat store: agents, new parts and selection (FAZ 3)', () => {
  function rigWith(messages: Message[], conversation: Conversation = conv('c1')) {
    const api = fakeApi();
    const orchestration = {
      setConversationAgent: vi.fn<ChatOrchestrationApi['setConversationAgent']>(),
      select: vi.fn<ChatOrchestrationApi['select']>(),
    };
    let n = 0;
    const store = createChatStore({
      api,
      orchestration,
      newRequestId: () => `request-${(n += 1)}`,
      now: () => at(100),
    });
    api.getConversation.mockResolvedValue(detail(conversation, messages));
    return { api, orchestration, store, state: () => store.getState() };
  }
  async function openedWith(messages: Message[], conversation: Conversation = conv('c1')) {
    const rig = rigWith(messages, conversation);
    await rig.store.getState().openConversation('c1');
    rig.api.getConversation.mockClear();
    return rig;
  }
  const u2 = user('u2', 'Yanıt', 5);
  const a2 = streaming('a2', '', 6, { replyTo: 'u2' });

  it('opens a conversation with the chosen agent, with no agent, or with the server default', async () => {
    const rig = rigWith([]);
    const opened = accepted(conv('c9', { agentId: 'ui-test-expert' }), u2, a2);
    rig.api.createConversation.mockResolvedValue(opened);

    await rig.store
      .getState()
      .send({ text: 'bir', conversationId: null, agentId: 'ui-test-expert' });
    expect(rig.api.createConversation).toHaveBeenLastCalledWith({
      text: 'bir',
      clientRequestId: 'request-1',
      agentId: 'ui-test-expert',
    });
    await rig.store.getState().send({ text: 'iki', conversationId: null, agentId: null });
    expect(rig.api.createConversation).toHaveBeenLastCalledWith({
      text: 'iki',
      clientRequestId: 'request-2',
      agentId: null,
    });
    // Nothing chosen: the field is left out and the server applies its default agent.
    await rig.store.getState().send({ text: 'üç', conversationId: null });
    expect(rig.api.createConversation).toHaveBeenLastCalledWith({
      text: 'üç',
      clientRequestId: 'request-3',
    });
  });

  it('answers a question with questionId, and keeps it when the send is repeated', async () => {
    const rig = await openedWith([u1]);
    rig.api.sendMessage.mockRejectedValueOnce(unreachable());
    const first = await rig.store.getState().send({ text: 'Test', questionId: 'q1' });
    expect(first.ok).toBe(false);
    const body = { text: 'Test', clientRequestId: 'request-1', questionId: 'q1' };
    expect(rig.api.sendMessage).toHaveBeenLastCalledWith('c1', body);

    rig.api.sendMessage.mockResolvedValueOnce(
      accepted(conv('c1', { activeMessageId: 'a2' }), u2, a2),
    );
    await rig.store.getState().retrySend('c1');
    expect(rig.api.sendMessage).toHaveBeenLastCalledWith('c1', body);
  });

  it('changes the agent of a conversation and refuses while a reply runs', async () => {
    const rig = await openedWith([u1], conv('c1', { agentId: 'qa-orchestrator' }));
    rig.orchestration.setConversationAgent.mockResolvedValueOnce(
      conv('c1', { agentId: 'skill-architect' }),
    );
    await expect(rig.store.getState().setAgent('c1', 'skill-architect')).resolves.toEqual({
      ok: true,
    });
    expect(rig.orchestration.setConversationAgent).toHaveBeenCalledWith('c1', 'skill-architect');
    expect(rig.state().conversations.c1?.agentId).toBe('skill-architect');

    // 409 from the server: a reply started that this client had not heard of.
    rig.orchestration.setConversationAgent.mockRejectedValueOnce(
      apiError(409, 'conversation_busy'),
    );
    rig.api.getConversation.mockResolvedValue(
      detail(conv('c1', { agentId: 'skill-architect', activeMessageId: 'a1' }), [u1, a1Streaming]),
    );
    const refused = await rig.store.getState().setAgent('c1', null);
    expect(refused).toMatchObject({ ok: false, error: { reason: 'busy' } });
    await settle();
    expect(selectSendBlock('c1')(rig.state())).toBe('busy');

    // Known to be busy now: refused without asking.
    rig.orchestration.setConversationAgent.mockClear();
    const local = await rig.store.getState().setAgent('c1', null);
    expect(local).toMatchObject({ ok: false, error: { reason: 'busy' } });
    expect(rig.orchestration.setConversationAgent).not.toHaveBeenCalled();
    expect(rig.state().conversations.c1?.agentId).toBe('skill-architect');
  });

  it('applies a handoff at once and remembers its reason', async () => {
    const rig = await openedWith(
      [u1, assistant('a1', 'Devrediyorum', 2, { agentId: 'qa-orchestrator' })],
      conv('c1', { agentId: 'qa-orchestrator' }),
    );
    rig.store.getState().handleEvent(
      event(
        'conversation.handoff',
        {
          conversationId: 'c1',
          fromAgentId: 'qa-orchestrator',
          toAgentId: 'skill-architect',
          reason: 'Skill yazımı onun işi',
        },
        7,
      ),
    );
    expect(rig.state().conversations.c1?.agentId).toBe('skill-architect');
    expect(selectHandoff('c1')(rig.state())).toEqual({
      fromAgentId: 'qa-orchestrator',
      toAgentId: 'skill-architect',
      reason: 'Skill yazımı onun işi',
      at: at(7),
    });
    expect(selectAgentChanges(rig.state())).toBe('a1>skill-architect');
  });

  it('is busy again when the new agent starts by itself after a handoff', async () => {
    const rig = await openedWith(
      [u1, streaming('a1', 'Devrediyorum', 2, { agentId: 'qa-orchestrator' })],
      conv('c1', { agentId: 'qa-orchestrator', activeMessageId: 'a1' }),
    );
    const task = user('s1', 'Giriş akışı için skill yaz', 3, { role: 'system' });
    rig.api.getMessage.mockImplementation((_conversationId, messageId) =>
      messageId === 's1'
        ? Promise.resolve(stamp(task))
        : Promise.resolve(
            stamp(assistant('a1', 'Devrediyorum', 2, { agentId: 'qa-orchestrator' })),
          ),
    );
    const { handleEvent } = rig.store.getState();
    handleEvent(event('message.completed', { conversationId: 'c1', messageId: 'a1' } as never, 3));
    handleEvent(
      event(
        'conversation.handoff',
        {
          conversationId: 'c1',
          fromAgentId: 'qa-orchestrator',
          toAgentId: 'skill-architect',
          reason: null,
        },
        3,
      ),
    );
    expect(selectSendBlock('c1')(rig.state())).toBeNull();
    // Nobody sent anything: the server wrote the task and started the new agent's reply.
    handleEvent(
      event('message.created', { conversationId: 'c1', messageId: 's1', role: 'system' }),
    );
    handleEvent(
      event(
        'message.started',
        { conversationId: 'c1', messageId: 'a2', replyTo: 's1', providerKind: 'claude-local' },
        4,
      ),
    );
    expect(rig.state().conversations.c1?.activeMessageId).toBe('a2');
    expect(selectSendBlock('c1')(rig.state())).toBe('busy');
    await settle();
    expect(rig.state().messageIds).toEqual(['u1', 'a1', 's1', 'a2']);
    expect(rig.state().messages.s1?.role).toBe('system');
    expect(rig.state().messages.a2).toMatchObject({
      status: 'streaming',
      replyTo: 's1',
      agentId: 'skill-architect',
    });
    expect(selectSendBlock('c1')(rig.state())).toBe('busy');
  });

  it('derives agent changes from stored replies alone, so they survive a reload', async () => {
    const messages = [
      u1,
      assistant('a1', 'bir', 2, { agentId: 'qa-orchestrator' }),
      user('u2', 'iki', 3),
      assistant('a2', 'iki', 4, { agentId: 'skill-architect' }),
      user('u3', 'üç', 5),
      assistant('a3', 'üç', 6, { agentId: 'skill-architect' }),
    ];
    const rig = await openedWith(messages, conv('c1', { agentId: null }));
    const changes = parseAgentChanges(selectAgentChanges(rig.state()));
    // After a1 the conversation went to skill-architect; after a3 to plain chat.
    expect([...changes]).toEqual([
      ['a1', 'skill-architect'],
      ['a3', null],
    ]);
    expect(parseAgentChanges('').size).toBe(0);

    // A plain conversation, and a reply still running for the current agent: no change.
    const plain = await openedWith([u1, assistant('a1', 'bir', 2)]);
    expect(selectAgentChanges(plain.state())).toBe('');
    const running = await openedWith(
      [u1, streaming('a1', '', 2, { agentId: 'qa-orchestrator' })],
      conv('c1', { agentId: 'qa-orchestrator', activeMessageId: 'a1' }),
    );
    expect(selectAgentChanges(running.state())).toBe('');
  });

  it('names the conversation agent on a reply it only knows from message.started', async () => {
    const rig = await openedWith([u1], conv('c1', { agentId: 'ui-test-expert' }));
    rig.store.getState().handleEvent(
      event('message.started', {
        conversationId: 'c1',
        messageId: 'a1',
        replyTo: 'u1',
        providerKind: 'claude-local',
      }),
    );
    expect(selectMessage('a1')(rig.state())?.agentId).toBe('ui-test-expert');
  });

  it('reads a running reply again when a part that is not text appears or changes', async () => {
    const rig = await openedWith([u1, a1Streaming], busy);
    const tool = {
      conversationId: 'c1',
      messageId: 'a1',
      runId: null,
      toolUseId: 't1',
      tool: 'Bash',
    };
    const withParts = (parts: Message['parts']) =>
      stamp(streaming('a1', '', 2, { replyTo: 'u1', parts }));

    rig.api.getMessage.mockResolvedValueOnce(
      withParts([
        { type: 'text', text: 'Sel' },
        { type: 'tool_activity', toolUseId: 't1', tool: 'Bash', summary: 'ls', status: 'denied' },
      ]),
    );
    rig.store.getState().handleEvent(event('tool.denied', { ...tool, reason: 'izin yok' }));
    await settle();
    expect(selectMessage('a1')(rig.state())?.parts[1]).toMatchObject({ status: 'denied' });

    const question = { type: 'question', questionId: 'q1' } as const;
    rig.api.getMessage.mockResolvedValueOnce(withParts([{ type: 'text', text: 'Sel' }, question]));
    rig.store.getState().handleEvent(
      event('question.asked', {
        questionId: 'q1',
        conversationId: 'c1',
        messageId: 'a1',
        testRunId: null,
      }),
    );
    await settle();
    expect(selectMessage('a1')(rig.state())?.parts[1]).toEqual(question);

    // A draft event names the conversation only: the reply in progress there is read.
    const draft = { type: 'draft_ref', draftId: 'd1', kind: 'skill', iteration: 1 } as const;
    rig.api.getMessage.mockResolvedValueOnce(withParts([{ type: 'text', text: 'Sel' }, draft]));
    rig.store.getState().handleEvent(
      event('workspace.draft.updated', {
        draftId: 'd1',
        conversationId: 'c1',
        kind: 'skill',
        iteration: 1,
        status: 'draft',
      }),
    );
    await settle();
    expect(selectMessage('a1')(rig.state())?.parts[1]).toEqual(draft);
    expect(rig.api.getMessage).toHaveBeenCalledTimes(3);
    // Text that arrived through deltas is never lost to such a read.
    expect(textOf(rig, 'a1')).toBe('Sel');
  });

  it('does not read for parts of another conversation, a finished reply or a run outside a chat', async () => {
    const rig = await openedWith([u1, assistant('a1', 'Bitti', 2)]);
    const { handleEvent } = rig.store.getState();
    handleEvent(
      event('tool.completed', {
        conversationId: 'c1',
        messageId: 'a1',
        runId: null,
        toolUseId: 't1',
        tool: 'skill.read',
      }),
    );
    handleEvent(
      event('tool.started', {
        conversationId: null,
        messageId: null,
        runId: 'r1',
        toolUseId: 't2',
        tool: 'skill.read',
        summary: '',
      }),
    );
    handleEvent(
      event('question.asked', {
        questionId: 'q',
        conversationId: 'c2',
        messageId: 'x',
        testRunId: null,
      }),
    );
    handleEvent(
      event('workspace.draft.updated', {
        draftId: 'd1',
        conversationId: 'c1',
        kind: 'selection',
        iteration: 1,
        status: 'draft',
      }),
    );
    await settle();
    expect(rig.api.getMessage).not.toHaveBeenCalled();
  });

  it('shows a task selection as running until the model call answers', async () => {
    const rig = await openedWith([u1]);
    const answer = deferred<Awaited<ReturnType<ChatOrchestrationApi['select']>>>();
    rig.orchestration.select.mockReturnValue(answer.promise);

    const selecting = rig.store.getState().selectForTask('c1', '  Favorileri test et ');
    expect(rig.orchestration.select).toHaveBeenCalledWith({
      task: 'Favorileri test et',
      conversationId: 'c1',
    });
    expect(selectSelection('c1')(rig.state())).toEqual({
      task: 'Favorileri test et',
      startedAt: at(100),
      status: 'running',
      error: null,
    });
    // One at a time per conversation.
    await expect(rig.store.getState().selectForTask('c1', 'başka')).resolves.toMatchObject({
      ok: false,
      error: { reason: 'sending' },
    });
    expect(rig.orchestration.select).toHaveBeenCalledTimes(1);

    answer.resolve({} as never);
    await expect(selecting).resolves.toEqual({ ok: true });
    // The result is the conversation's selection draft; nothing of it is kept here.
    expect(selectSelection('c1')(rig.state())).toBeUndefined();
    await expect(rig.store.getState().selectForTask('c1', '   ')).resolves.toMatchObject({
      ok: false,
      error: { reason: 'empty' },
    });
  });

  it('keeps a failed selection in view with its reason: full run slots, bad result, lost call', async () => {
    const rig = await openedWith([u1]);
    const select = (error: unknown) => {
      rig.orchestration.select.mockRejectedValueOnce(error);
      return rig.store.getState().selectForTask('c1', 'görev');
    };

    await select(apiError(409, 'conflict', 'Eşzamanlı çalıştırma sınırı dolu (4)'));
    expect(selectSelection('c1')(rig.state())).toMatchObject({
      status: 'failed',
      task: 'görev',
      error: {
        reason: 'select_capacity',
        key: 'chat.errors.selectCapacity',
        detail: 'Eşzamanlı çalıştırma sınırı dolu (4)',
      },
    });
    // Trying again replaces the failed request.
    await select(apiError(502, 'internal_error', 'Seçim okunamadı'));
    expect(selectSelection('c1')(rig.state())?.error).toMatchObject({
      reason: 'failed',
      detail: 'Seçim okunamadı',
    });
    await select(unreachable());
    expect(selectSelection('c1')(rig.state())?.error?.reason).toBe('unreachable');

    rig.store.getState().dismissSelection('c1');
    expect(selectSelection('c1')(rig.state())).toBeUndefined();
  });
});
