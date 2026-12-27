import { create } from 'zustand';
import { reduceViewModel } from './reducer';
import { bucketKey, initialViewModelState, type ViewAction, type ViewModelState } from './state';
import type { ViewScope } from './types';

/**
 * The view model in memory: the reducer's state and nothing else. It is not a second source
 * of truth and is never stored: it is what the event stream said since this page loaded,
 * repaired from REST (`sync.ts`). A reload starts empty.
 */
export const useViewModel = create<ViewModelState>(() => initialViewModelState);
export type ViewModelStoreApi = typeof useViewModel;

/** The only way the state changes. */
export function dispatchViewModel(
  action: ViewAction,
  store: ViewModelStoreApi = useViewModel,
): void {
  const before = store.getState();
  const after = reduceViewModel(before, action);
  if (after !== before) store.setState(after, true);
}

/* ---- Scopes on screen ---- */

/**
 * What is on screen is what gets read from REST: a hook that reads a scope watches it for as
 * long as it is mounted. Keys are the activity bucket keys (`c:<conversation>`, `r:<run>`).
 */
const watched = new Map<string, number>();
const watchListeners = new Set<(key: string) => void>();

/** The key REST is read for: the conversation when there is one, else the run alone. */
export function scopeKey(scope: Pick<ViewScope, 'conversationId' | 'runId'>): string | null {
  if (scope.conversationId !== null) return bucketKey.conversation(scope.conversationId);
  const runId = scope.runId ?? null;
  return runId === null ? null : bucketKey.run(runId);
}

/** Starts watching a scope; the returned function stops. The first watcher causes a read. */
export function watchScope(key: string): () => void {
  const count = watched.get(key) ?? 0;
  watched.set(key, count + 1);
  if (count === 0) for (const listener of [...watchListeners]) listener(key);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const left = (watched.get(key) ?? 1) - 1;
    if (left <= 0) watched.delete(key);
    else watched.set(key, left);
  };
}

export const watchedScopes = (): string[] => [...watched.keys()];

/** For `sync.ts`: told when a scope gets its first watcher. */
export function onScopeWatched(listener: (key: string) => void): () => void {
  watchListeners.add(listener);
  return () => void watchListeners.delete(listener);
}

/** For tests. */
export function resetViewModel(): void {
  watched.clear();
  useViewModel.setState(initialViewModelState, true);
}
