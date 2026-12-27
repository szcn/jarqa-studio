import {
  DEFAULT_WORKSPACE_LAYOUT,
  DRAFT_MAX_LENGTH,
  NEW_CONVERSATION_DRAFT_ID,
  PREFERENCE_KEYS,
  type Json,
  type PreferenceScope,
  type WorkspaceLayout,
} from '@studio/contracts';
import { useSyncExternalStore } from 'react';
import { api, ApiClientError, type ApiClient } from '../api/client';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { parseLayout } from '../workspace/layout';
import { useWorkspace } from '../workspace/store';
import { SyncedValue, type SyncedRemote, type SyncedSnapshot } from './syncedValue';

export const STORAGE_KEYS = {
  sidebarCollapsed: 'jarqa-studio:pref:sidebar.collapsed',
  workspaceLayout: 'jarqa-studio:pref:workspace.layout',
  draft: `jarqa-studio:draft:${NEW_CONVERSATION_DRAFT_ID}`,
} as const;

export const DRAFT_DEBOUNCE_MS = 600;
const LAYOUT_DEBOUNCE_MS = 300;

type PreferenceApi = Pick<ApiClient, 'getPreferences' | 'putPreference'>;
type DraftApi = Pick<ApiClient, 'getDraft' | 'putDraft'>;

export function preferenceRemote(
  client: PreferenceApi,
  ref: { scope: PreferenceScope; key: string },
): SyncedRemote<unknown> {
  return {
    async load() {
      const { values } = await client.getPreferences(ref.scope);
      return Object.hasOwn(values, ref.key) ? values[ref.key] : undefined;
    },
    async save(value, options) {
      await client.putPreference(ref.scope, ref.key, value as Json, options);
    },
  };
}

/**
 * The contract makes "no draft" and "empty draft" the same thing: reading an absent draft
 * answers with empty text, and writing empty text deletes it. So the remote is a plain
 * string, never "missing".
 */
export function draftRemote(client: DraftApi, id: string): SyncedRemote<string> {
  return {
    async load() {
      return (await client.getDraft(id)).text;
    },
    async save(text, options) {
      await client.putDraft(id, text, options);
    },
  };
}

/** A 4xx answer means the server rejected the value itself; sending it again cannot help. */
export function isRetryableSaveError(error: unknown): boolean {
  if (!(error instanceof ApiClientError) || error.kind !== 'api') return true;
  const status = error.status ?? 0;
  return status >= 500 || status === 408 || status === 429;
}

export const parseDraftText = (raw: unknown): string | undefined =>
  typeof raw === 'string' && raw.length <= DRAFT_MAX_LENGTH ? raw : undefined;

const online = () => isOnline(useConnection.getState());

export const sidebarCollapsedSync = new SyncedValue<boolean>({
  storageKey: STORAGE_KEYS.sidebarCollapsed,
  remote: preferenceRemote(api, PREFERENCE_KEYS.sidebarCollapsed) as SyncedRemote<boolean>,
  parse: (raw) => (typeof raw === 'boolean' ? raw : undefined),
  fallback: false,
  isOnline: online,
  isRetryable: isRetryableSaveError,
});

export const workspaceLayoutSync = new SyncedValue<WorkspaceLayout>({
  storageKey: STORAGE_KEYS.workspaceLayout,
  remote: preferenceRemote(api, PREFERENCE_KEYS.workspaceLayout) as SyncedRemote<WorkspaceLayout>,
  parse: parseLayout,
  fallback: DEFAULT_WORKSPACE_LAYOUT,
  debounceMs: LAYOUT_DEBOUNCE_MS,
  isOnline: online,
  isRetryable: isRetryableSaveError,
});

export const draftSync = new SyncedValue<string>({
  storageKey: STORAGE_KEYS.draft,
  remote: draftRemote(api, NEW_CONVERSATION_DRAFT_ID),
  parse: parseDraftText,
  fallback: '',
  debounceMs: DRAFT_DEBOUNCE_MS,
  isOnline: online,
  isRetryable: isRetryableSaveError,
});

const all = [sidebarCollapsedSync, workspaceLayoutSync, draftSync] as const;

export function useSynced<T>(resource: SyncedValue<T>): SyncedSnapshot<T> {
  return useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot);
}

export interface ReconcileReport {
  /** True when changes made while offline were pushed to the server. */
  pushedLocalChanges: boolean;
}

/**
 * Wires the local-first stores to the connection: reconcile whenever the monitor says the
 * REST state may be stale (after the event stream is up, so nothing is missed in between), follow
 * server-sent change events, and keep the zustand workspace store and its synced copy equal.
 */
export function startSync(
  monitor: ConnectionMonitor,
  onReconciled?: (report: ReconcileReport) => void,
) {
  useWorkspace.getState().hydrate(workspaceLayoutSync.value);

  const stops = [
    // The user-wide layout is the workspace of the screen without a conversation. While a
    // conversation is on screen its own record is bound instead (`workspace/layoutScope.ts`).
    useWorkspace.subscribe((state) => {
      if (state.scope === null) workspaceLayoutSync.set(state.layout);
    }),
    workspaceLayoutSync.subscribe(() => {
      if (useWorkspace.getState().scope !== null) return;
      const next = workspaceLayoutSync.value;
      if (JSON.stringify(next) !== JSON.stringify(useWorkspace.getState().layout)) {
        useWorkspace.getState().hydrate(next);
      }
    }),
    monitor.onSyncNeeded(() => {
      const hadLocal = all.some((resource) => resource.hasUnsyncedChanges);
      void Promise.allSettled(all.map((resource) => resource.reconcile())).then(() => {
        onReconciled?.({
          pushedLocalChanges: hadLocal && all.every((resource) => !resource.hasUnsyncedChanges),
        });
      });
    }),
    monitor.onEvent((event) => {
      if (event.type === 'preferences.updated') {
        const { scope, key } = event.payload;
        if (
          scope === PREFERENCE_KEYS.sidebarCollapsed.scope &&
          key === PREFERENCE_KEYS.sidebarCollapsed.key
        ) {
          void sidebarCollapsedSync.remoteChanged();
        }
        if (
          scope === PREFERENCE_KEYS.workspaceLayout.scope &&
          key === PREFERENCE_KEYS.workspaceLayout.key
        ) {
          void workspaceLayoutSync.remoteChanged();
        }
      } else if (
        event.type === 'draft.updated' &&
        event.payload.draftId === NEW_CONVERSATION_DRAFT_ID
      ) {
        void draftSync.remoteChanged();
      }
    }),
  ];

  // Leaving the page: local storage already has every change; `keepalive` lets the last write
  // reach the server even though the page that sent it is gone.
  const flushAll = () => {
    for (const resource of all) void resource.flush({ keepalive: true });
  };
  const onHide = () => {
    if (document.visibilityState === 'hidden') flushAll();
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', flushAll);

  return () => {
    for (const stop of stops) stop();
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', flushAll);
  };
}
