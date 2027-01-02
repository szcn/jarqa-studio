import type { ExecutionEvent, WorkspaceViewSuggestion } from '@studio/contracts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { create, useStore } from 'zustand';
import { graphsApi, useConversationGraphActivity } from '../api/graphs';
import type { ReadOptions } from '../api/client';
import {
  connectionMonitor,
  type ConnectionMonitor,
  type ViewSuggestionNotice,
} from '../connection/monitor';
import type { FocusSuggestion } from '../viewmodel';
import type { WorkspaceStoreApi } from './store';
import {
  behindEvents,
  chooseView,
  deterministicView,
  isViewTrigger,
  suggestionDeadline,
  suggestionFocus,
  viewKey,
  type HeldSuggestion,
  type SuggestionRejection,
  type ViewChoice,
  type ViewNotice,
} from './view';

/*
 * FAZ 8 §10 (W5): the Workspace Agent's view suggestion, from its notice to the follow machine.
 *
 * A `workspace.view.suggested` notice of the conversation on screen asks for the suggestion
 * (`GET /api/conversations/:id/workspace-view`). It is used only when it is the one the notice
 * named, valid (`suggestionFocus`) and fresh: answered before its deadline and not behind the
 * events seen since. A newer notice drops the read of the older one. Nothing is read without a
 * notice: a suggestion is not durable, and one read back after a reload is already stale.
 */

/* ------------------------------------------------- view-changing events */

interface ViewTriggerState {
  /** Per conversation: the sequence of the newest view-changing event seen here. */
  byConversation: Record<string, number>;
}

/**
 * The newest sequence of a view-changing event (`VIEW_TRIGGER_EVENTS`) per conversation: what a
 * suggestion's `basedOnSequence` is compared with. A tool, message or frame event after the
 * suggestion does not make it stale. Events only, in memory.
 */
export const useViewTriggers = create<ViewTriggerState>(() => ({ byConversation: {} }));

function conversationOf(event: ExecutionEvent): string | null {
  const payload = event.payload as { conversationId?: unknown };
  return typeof payload.conversationId === 'string' ? payload.conversationId : event.sessionId;
}

/** Folds one event into `useViewTriggers`; anything not view-changing is ignored. */
export function foldViewTrigger(state: ViewTriggerState, event: ExecutionEvent): ViewTriggerState {
  if (!isViewTrigger(event)) return state;
  const conversationId = conversationOf(event);
  if (conversationId === null) return state;
  if ((state.byConversation[conversationId] ?? -1) >= event.sequence) return state;
  return { byConversation: { ...state.byConversation, [conversationId]: event.sequence } };
}

/** The subscription that keeps `useViewTriggers` current (mounted once, in `main.tsx`). */
export function startViewTriggerSync(monitor: Pick<ConnectionMonitor, 'onEvent'>): () => void {
  return monitor.onEvent((event) => {
    const before = useViewTriggers.getState();
    const after = foldViewTrigger(before, event);
    if (after !== before) useViewTriggers.setState(after, true);
  });
}

const triggerSeqOf = (conversationId: string): number | null =>
  useViewTriggers.getState().byConversation[conversationId] ?? null;

export interface ViewSuggestionReaderOptions {
  conversationId: string;
  read(conversationId: string, options: ReadOptions): Promise<WorkspaceViewSuggestion>;
  /** Newest sequence of a view-changing event of the conversation seen here, or null. */
  lastSeq(): number | null;
  /** The deterministic view when the notice is handled (its key is kept with the suggestion). */
  baseKey(): string | null;
  now?(): number;
  onAccept(held: HeldSuggestion): void;
  onReject?(reason: SuggestionRejection | 'read_failed'): void;
}

export interface ViewSuggestionReader {
  notice(notice: ViewNotice): void;
  dispose(): void;
}

export function createViewSuggestionReader(
  options: ViewSuggestionReaderOptions,
): ViewSuggestionReader {
  const { conversationId, now = Date.now } = options;
  let controller: AbortController | null = null;
  let disposed = false;
  const reject = (reason: SuggestionRejection | 'read_failed') => options.onReject?.(reason);

  return {
    notice(notice) {
      if (disposed || notice.conversationId !== conversationId) return;
      // Already behind what this page saw, or "nothing to show": no read at all.
      if (behindEvents(notice.basedOnSequence, options.lastSeq())) return reject('stale_sequence');
      if (notice.view === 'idle') return reject('idle');
      const receivedAt = now();
      const baseKey = options.baseKey();
      controller?.abort();
      const current = new AbortController();
      controller = current;
      options.read(conversationId, { signal: current.signal }).then(
        (suggestion) => {
          if (disposed || controller !== current) return;
          controller = null;
          const checked = suggestionFocus(suggestion, notice);
          if (!checked.ok) return reject(checked.reason);
          const deadline = suggestionDeadline(suggestion, receivedAt);
          if (now() >= deadline) return reject('expired');
          if (behindEvents(suggestion.basedOnSequence, options.lastSeq())) {
            return reject('stale_sequence');
          }
          options.onAccept({
            focus: checked.focus,
            deadline,
            basedOnSequence: suggestion.basedOnSequence,
            baseKey,
          });
        },
        () => {
          if (disposed || controller !== current) return;
          controller = null;
          // Unreachable, 404 (no suggestion), invalid answer: the deterministic view applies.
          reject('read_failed');
        },
      );
    },
    dispose() {
      disposed = true;
      controller?.abort();
      controller = null;
    },
  };
}

export interface WorkspaceViewDeps {
  subscribe(listener: (notice: ViewSuggestionNotice) => void): () => void;
  read: ViewSuggestionReaderOptions['read'];
  now(): number;
}

const defaultDeps: WorkspaceViewDeps = {
  subscribe: (listener) => connectionMonitor.onViewSuggestion(listener),
  read: (conversationId, options) => graphsApi.workspaceView(conversationId, options),
  now: () => Date.now(),
};

const toNotice = (event: ViewSuggestionNotice): ViewNotice => ({
  conversationId: event.payload.conversationId,
  suggestionId: event.payload.suggestionId,
  view: event.payload.view,
  basedOnSequence: event.payload.basedOnSequence,
});

/**
 * The suggestion the follow machine is given for the conversation on screen: the server's view
 * while it is fresh (or on screen and not overtaken by events), else the deterministic view
 * (`view.ts`). `focus`: the view model's suggestion (`useWatchedFocus`); it holds no question
 * while the conversation's questions are pinned in the chat (`questionsPinnedInChat`, K-451).
 */
export function useWorkspaceView(
  store: WorkspaceStoreApi,
  conversationId: string | null,
  focus: FocusSuggestion | null,
  deps: WorkspaceViewDeps = defaultDeps,
): ViewChoice {
  const graph = useConversationGraphActivity(conversationId);
  const deterministic = useMemo(() => deterministicView(focus, graph), [focus, graph]);
  const lastSeq = useViewTriggers((state) =>
    conversationId === null ? null : (state.byConversation[conversationId] ?? null),
  );
  const shownKey = useStore(store, (state) => state.follow.shown?.key ?? null);
  const [held, setHeld] = useState<{ conversationId: string; value: HeldSuggestion } | null>(null);
  const [now, setNow] = useState(() => deps.now());
  const baseRef = useRef<FocusSuggestion | null>(deterministic);
  baseRef.current = deterministic;
  const depsRef = useRef(deps);
  depsRef.current = deps;

  useEffect(() => {
    if (conversationId === null) return;
    const { subscribe, read, now: clock } = depsRef.current;
    const reader = createViewSuggestionReader({
      conversationId,
      read,
      now: clock,
      lastSeq: () => triggerSeqOf(conversationId),
      baseKey: () => viewKey(baseRef.current),
      onAccept: (value) => {
        setNow(clock());
        setHeld({ conversationId, value });
      },
    });
    const stop = subscribe((event) => reader.notice(toNotice(event)));
    return () => {
      stop();
      reader.dispose();
      setHeld(null);
    };
  }, [conversationId]);

  const current = held !== null && held.conversationId === conversationId ? held.value : null;
  const applied = current !== null && shownKey !== null && shownKey === viewKey(current.focus);

  // A suggestion not yet on screen goes stale at its deadline: look again then.
  useEffect(() => {
    if (current === null || applied) return;
    const wait = current.deadline - depsRef.current.now();
    const timer = setTimeout(() => setNow(depsRef.current.now()), Math.max(0, wait) + 1);
    return () => clearTimeout(timer);
  }, [current, applied]);

  const choice = useMemo(
    () => chooseView({ deterministic, held: current, now, lastSeq, shownKey }),
    [deterministic, current, now, lastSeq, shownKey],
  );

  useEffect(() => {
    if (choice.release) setHeld(null);
  }, [choice.release]);

  return choice;
}
