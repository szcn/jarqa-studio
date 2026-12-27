import type { ExecutionEvent } from '@studio/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conversationDraftStorageKey,
  createConversationDrafts,
  startConversationDrafts,
} from './drafts';

const NOW = '2026-12-19T08:00:00.000Z';
const ID = '9e2e2582-f692-4310-ae03-23b717c921cf';
const draftId = `conv-${ID}`;

function event(type: string, payload: unknown): ExecutionEvent {
  return {
    v: 1,
    id: 'evt-1',
    timestamp: NOW,
    sequence: 1,
    sessionId: null,
    runId: null,
    agentId: null,
    stepId: null,
    type,
    payload,
  } as ExecutionEvent;
}

function setup(online = true) {
  const server = new Map<string, string>();
  const api = {
    getDraft: vi.fn(async (id: string) => ({
      id,
      text: server.get(id) ?? '',
      updatedAt: server.has(id) ? NOW : null,
    })),
    putDraft: vi.fn(async (id: string, text: string) => {
      server.set(id, text);
      return { id, text, updatedAt: NOW };
    }),
  };
  const connection = { online };
  const drafts = createConversationDrafts({
    api,
    isOnline: () => connection.online,
    debounceMs: 100,
  });
  return { api, server, drafts, connection };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('conversation drafts', () => {
  it('keeps one draft per conversation under the contract draft id', async () => {
    const { api, drafts, server } = setup();
    server.set(draftId, 'sunucudaki taslak');
    const draft = drafts.get(ID);
    expect(drafts.get(ID)).toBe(draft);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getDraft).toHaveBeenCalledWith(draftId);
    expect(draft.value).toBe('sunucudaki taslak');

    draft.set('yeni metin');
    expect(JSON.parse(window.localStorage.getItem(conversationDraftStorageKey(ID))!)).toMatchObject(
      { value: 'yeni metin', dirty: true },
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(api.putDraft).toHaveBeenCalledWith(draftId, 'yeni metin', undefined);
    expect(draft.getSnapshot().status).toBe('synced');

    const other = drafts.get('another-conversation');
    expect(other).not.toBe(draft);
    expect(other.value).toBe('');
  });

  it('keeps an offline draft locally and pushes it when the server is back', async () => {
    const { api, drafts, connection } = setup(false);
    const draft = drafts.get(ID);
    draft.set('çevrimdışı yazıldı');
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.putDraft).not.toHaveBeenCalled();
    expect(draft.getSnapshot().status).toBe('local');

    connection.online = true;
    await drafts.reconcileAll();
    expect(api.putDraft).toHaveBeenCalledWith(draftId, 'çevrimdışı yazıldı', undefined);
  });

  it('follows draft.updated for an open draft and forgets the draft of a deleted conversation', async () => {
    const { api, drafts, server } = setup();
    const draft = drafts.get(ID);
    await vi.advanceTimersByTimeAsync(0);
    api.getDraft.mockClear();

    server.set(draftId, 'başka sekmeden');
    drafts.handleEvent(event('draft.updated', { draftId, deleted: false }));
    drafts.handleEvent(event('draft.updated', { draftId: 'new-conversation', deleted: false }));
    drafts.handleEvent(event('draft.updated', { draftId: 'conv-not-open', deleted: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getDraft).toHaveBeenCalledTimes(1);
    expect(draft.value).toBe('başka sekmeden');

    drafts.handleEvent(event('conversation.deleted', { conversationId: ID }));
    expect(window.localStorage.getItem(conversationDraftStorageKey(ID))).toBeNull();
    expect(drafts.openIds()).toEqual([]);
  });

  it('pushes what is pending when a conversation is released', async () => {
    const { api, drafts } = setup();
    const draft = drafts.get(ID);
    await vi.advanceTimersByTimeAsync(0);
    draft.set('yarım');
    await drafts.release(ID);
    expect(api.putDraft).toHaveBeenCalledWith(draftId, 'yarım', undefined);
    expect(drafts.openIds()).toEqual([]);
    // The text is still in this browser for the next visit.
    expect(drafts.get(ID).value).toBe('yarım');
  });

  it('keeps a draft local when the conversation id cannot be a draft id', async () => {
    const { api, drafts } = setup();
    const draft = drafts.get('Has_Upper_And_Underscore');
    draft.set('yerel');
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.getDraft).not.toHaveBeenCalled();
    expect(api.putDraft).not.toHaveBeenCalled();
    expect(draft.getSnapshot().status).toBe('local');
  });

  it('is wired to the monitor: sync reconciles, events are followed, stop unsubscribes', async () => {
    const { api, drafts } = setup();
    drafts.get(ID);
    await vi.advanceTimersByTimeAsync(0);
    api.getDraft.mockClear();
    const sync: (() => void)[] = [];
    const events: ((event: ExecutionEvent) => void)[] = [];
    const stop = startConversationDrafts(
      {
        onSyncNeeded: (listener) => {
          sync.push(listener);
          return () => void sync.splice(0);
        },
        onEvent: (listener) => {
          events.push(listener);
          return () => void events.splice(0);
        },
      },
      drafts,
    );
    sync[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getDraft).toHaveBeenCalledTimes(1);
    events[0]!(event('conversation.deleted', { conversationId: ID }));
    expect(drafts.openIds()).toEqual([]);
    stop();
    expect(sync).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});
