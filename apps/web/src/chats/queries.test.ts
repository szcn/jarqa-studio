import type { ExecutionEvent } from '@studio/contracts';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStore } from '../chat/store';
import { conversation } from '../test/chat';
import { chatsKeys, CHATS_SYNC_WINDOW_MS, startChatsSync } from './queries';

function monitor() {
  const listeners = {
    event: [] as ((event: ExecutionEvent) => void)[],
    sync: [] as (() => void)[],
    boot: [] as (() => void)[],
  };
  const on =
    <T>(list: T[]) =>
    (listener: T) => {
      list.push(listener);
      return () => void list.splice(list.indexOf(listener), 1);
    };
  return {
    onEvent: on(listeners.event),
    onSyncNeeded: on(listeners.sync),
    onBootChanged: on(listeners.boot),
    emit: (type: string) => {
      for (const listener of listeners.event) listener({ type, payload: {} } as ExecutionEvent);
    },
    sync: () => listeners.sync.forEach((listener) => listener()),
    boot: () => listeners.boot.forEach((listener) => listener()),
    listeners,
  };
}

describe('K-450: what makes the conversation lists read again', () => {
  let client: QueryClient;
  let invalidate: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient();
    invalidate = vi.spyOn(client, 'invalidateQueries');
  });
  afterEach(() => vi.useRealTimers());

  it('a change of the chat store’s conversations: a new one, a title, a reply, an archive', () => {
    const store = createChatStore();
    const stop = startChatsSync(monitor(), client, store);
    store.setState({ conversations: { c1: conversation('c1') } });
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: chatsKeys.all });

    vi.advanceTimersByTime(CHATS_SYNC_WINDOW_MS);
    store.setState({ conversations: { c1: conversation('c1', { title: 'Yeni ad' }) } });
    expect(invalidate).toHaveBeenCalledTimes(2);

    // Something else in the store (a streaming token, the open conversation) reads nothing.
    vi.advanceTimersByTime(CHATS_SYNC_WINDOW_MS);
    store.setState({ activeId: 'c1' });
    store.setState({ messageIds: ['m1'] });
    expect(invalidate).toHaveBeenCalledTimes(2);
    stop();
  });

  it('run, question, conversation and reply events; not the events of a working run’s steps', () => {
    const source = monitor();
    const stop = startChatsSync(source, client, createChatStore());
    const reads = [
      'conversation.created',
      'conversation.updated',
      'conversation.deleted',
      'message.started',
      'message.completed',
      'message.failed',
      'message.cancelled',
      'question.asked',
      'question.answered',
      'run.created',
      'run.state',
      'jira.context.changed',
    ];
    for (const [index, type] of reads.entries()) {
      source.emit(type);
      expect(invalidate, type).toHaveBeenCalledTimes(index + 1);
      vi.advanceTimersByTime(CHATS_SYNC_WINDOW_MS);
    }
    for (const type of ['run.step.updated', 'run.assertion.recorded', 'run.frame', 'tool.started'])
      source.emit(type);
    expect(invalidate).toHaveBeenCalledTimes(reads.length);
    stop();
  });

  it('a reconnect and another server process read everything again', () => {
    const source = monitor();
    const stop = startChatsSync(source, client, createChatStore());
    source.sync();
    vi.advanceTimersByTime(CHATS_SYNC_WINDOW_MS);
    source.boot();
    expect(invalidate).toHaveBeenCalledTimes(2);
    stop();
  });

  it('a burst is one read at once and one more when the window closes', () => {
    const source = monitor();
    const stop = startChatsSync(source, client, createChatStore());
    for (let index = 0; index < 20; index += 1) source.emit('run.state');
    expect(invalidate).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(CHATS_SYNC_WINDOW_MS);
    expect(invalidate).toHaveBeenCalledTimes(2);
    // Nothing more arrived: the window closes without a third read.
    vi.advanceTimersByTime(CHATS_SYNC_WINDOW_MS * 3);
    expect(invalidate).toHaveBeenCalledTimes(2);
    stop();
  });

  it('stopping unsubscribes everything and cancels the pending read', () => {
    const source = monitor();
    const store = createChatStore();
    const stop = startChatsSync(source, client, store);
    source.emit('run.state');
    source.emit('run.state');
    stop();
    vi.advanceTimersByTime(CHATS_SYNC_WINDOW_MS * 2);
    store.setState({ conversations: { c1: conversation('c1') } });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(source.listeners.event).toHaveLength(0);
    expect(source.listeners.sync).toHaveLength(0);
    expect(source.listeners.boot).toHaveLength(0);
  });
});
