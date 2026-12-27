import { useEffect, useMemo } from 'react';
import { draftSync } from '../sync/resources';
import type { SyncedValue } from '../sync/syncedValue';
import { conversationDrafts } from './drafts';

/** How many mounted views use each conversation's draft. */
const users = new Map<string, number>();

/**
 * The composer draft that belongs to what is on screen: the new-conversation draft on the
 * landing page, the conversation's own draft inside a conversation. A conversation draft is
 * released (pushed to the server, then let go) once no view uses it any more; the check is
 * deferred, so a view that remounts at once keeps the same value.
 */
export function useDraft(conversationId: string | null): SyncedValue<string> {
  const draft = useMemo(
    () => (conversationId === null ? draftSync : conversationDrafts.get(conversationId)),
    [conversationId],
  );
  useEffect(() => {
    if (conversationId === null) return;
    users.set(conversationId, (users.get(conversationId) ?? 0) + 1);
    return () => {
      const left = (users.get(conversationId) ?? 1) - 1;
      if (left > 0) {
        users.set(conversationId, left);
        return;
      }
      users.delete(conversationId);
      queueMicrotask(() => {
        if (!users.has(conversationId)) void conversationDrafts.release(conversationId);
      });
    };
  }, [conversationId]);
  return draft;
}
