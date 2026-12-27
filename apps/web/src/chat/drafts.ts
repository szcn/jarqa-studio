import { conversationDraftId, DraftId, type ExecutionEvent } from '@studio/contracts';
import { api, type ApiClient } from '../api/client';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import {
  DRAFT_DEBOUNCE_MS,
  draftRemote,
  isRetryableSaveError,
  parseDraftText,
} from '../sync/resources';
import { SyncedValue, type KeyValueStorage, type SaveOptions } from '../sync/syncedValue';

/**
 * Composer drafts of existing conversations: one local-first synced value per conversation,
 * under the contract's `conversationDraftId(id)`. The draft of the new-conversation screen
 * stays `draftSync` in `sync/resources.ts`; this is the same pattern, keyed by conversation.
 */

export const conversationDraftStorageKey = (conversationId: string) =>
  `jarqa-studio:draft:${conversationDraftId(conversationId)}`;

const CONVERSATION_DRAFT_PREFIX = conversationDraftId('');

export interface ConversationDraftsOptions {
  api?: Pick<ApiClient, 'getDraft' | 'putDraft'>;
  storage?: KeyValueStorage;
  isOnline?: () => boolean;
  debounceMs?: number;
}

export function createConversationDrafts(options: ConversationDraftsOptions = {}) {
  const client = options.api ?? api;
  const online = options.isOnline ?? (() => isOnline(useConnection.getState()));
  const open = new Map<string, SyncedValue<string>>();

  function storage(): KeyValueStorage | undefined {
    if (options.storage) return options.storage;
    try {
      return window.localStorage;
    } catch {
      return undefined;
    }
  }

  /**
   * The draft of a conversation, created on first use and reconciled with the server when it is
   * reachable. Read it with `useSynced(draft)`, change it with `draft.set(text)`.
   */
  function get(conversationId: string): SyncedValue<string> {
    const existing = open.get(conversationId);
    if (existing) return existing;
    const draftId = conversationDraftId(conversationId);
    // A conversation id the draft id format cannot carry keeps its draft in this browser only.
    const syncable = DraftId.safeParse(draftId).success;
    const draft = new SyncedValue<string>({
      storageKey: conversationDraftStorageKey(conversationId),
      storage: options.storage,
      remote: draftRemote(client, draftId),
      parse: parseDraftText,
      fallback: '',
      debounceMs: options.debounceMs ?? DRAFT_DEBOUNCE_MS,
      isOnline: () => syncable && online(),
      isRetryable: isRetryableSaveError,
    });
    open.set(conversationId, draft);
    if (syncable && online()) void draft.reconcile();
    return draft;
  }

  /** The conversation is no longer shown: pushes what is pending and lets the value go. */
  async function release(conversationId: string, save: SaveOptions = {}): Promise<void> {
    const draft = open.get(conversationId);
    if (draft === undefined) return;
    open.delete(conversationId);
    if (online()) await draft.flush(save).catch(() => undefined);
    draft.dispose();
  }

  /** The conversation was deleted; the server deleted its draft with it. */
  function forget(conversationId: string): void {
    open.get(conversationId)?.dispose();
    open.delete(conversationId);
    try {
      storage()?.removeItem(conversationDraftStorageKey(conversationId));
    } catch {
      // Storage blocked: nothing was stored either.
    }
  }

  function handleEvent(event: ExecutionEvent): void {
    if (event.type === 'conversation.deleted') {
      forget(event.payload.conversationId);
    } else if (
      event.type === 'draft.updated' &&
      event.payload.draftId.startsWith(CONVERSATION_DRAFT_PREFIX)
    ) {
      const conversationId = event.payload.draftId.slice(CONVERSATION_DRAFT_PREFIX.length);
      void open.get(conversationId)?.remoteChanged();
    }
  }

  return {
    get,
    release,
    forget,
    handleEvent,
    /** The server became reachable, or its state may be stale. */
    reconcileAll: () => Promise.allSettled([...open.values()].map((draft) => draft.reconcile())),
    flushAll(save: SaveOptions = {}) {
      for (const draft of open.values()) void draft.flush(save);
    },
    /** Conversation ids with an open draft. */
    openIds: () => [...open.keys()],
  };
}

export type ConversationDrafts = ReturnType<typeof createConversationDrafts>;

export const conversationDrafts = createConversationDrafts();

/** Wires conversation drafts to the connection, like `startSync` does for the fixed resources. */
export function startConversationDrafts(
  monitor: Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded'>,
  drafts: ConversationDrafts = conversationDrafts,
): () => void {
  const stops = [
    monitor.onSyncNeeded(() => void drafts.reconcileAll()),
    monitor.onEvent(drafts.handleEvent),
  ];
  const flush = () => drafts.flushAll({ keepalive: true });
  const onHide = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', flush);
  return () => {
    for (const stop of stops) stop();
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', flush);
  };
}
