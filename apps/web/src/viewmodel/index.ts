import { useEffect, useMemo } from 'react';
import { DEFAULT_ACTIVITY_LINES, selectActivity } from './activity';
import { selectActiveAgents, selectFocus } from './focus';
import { syncNeeded, type ViewModelState } from './state';
import { scopeKey, useViewModel, watchScope } from './store';
import type { ActiveAgent, ActivityLine, FocusSuggestion, ViewScope } from './types';

export type {
  ActiveAgent,
  ActivityLine,
  ActivityTone,
  FocusKind,
  FocusSuggestion,
  PanelTarget,
  ViewScope,
} from './types';
export { FOCUS_PRIORITY } from './types';
export { ACTIVITY_LIMIT } from './state';
export { DEFAULT_ACTIVITY_LINES, GAP_ID } from './activity';
export type { AgentActivityState } from './focus';

/**
 * Reading the view model (FAZ 5). The hooks are plain reads of an in-memory store fed by the
 * event stream; nothing they do sends anything. While a hook is mounted its scope is
 * "on screen": it is read from REST once when it appears and again whenever events were
 * missed (`sync.ts`).
 *
 * Results keep their identity until their content changes, so they are safe as effect
 * dependencies: a new event that changes nothing in the scope causes no render.
 */

function useWatched(scope: Pick<ViewScope, 'conversationId' | 'runId'>): void {
  const key = scopeKey(scope);
  useEffect(() => (key === null ? undefined : watchScope(key)), [key]);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Recomputes only when one of `parts` changed, and keeps the old result when the new one is equal. */
function stable<P extends readonly unknown[], R>(
  parts: (state: ViewModelState) => P,
  compute: (state: ViewModelState) => R,
  equal: (a: R, b: R) => boolean,
): (state: ViewModelState) => R {
  let last: { parts: P; result: R } | undefined;
  return (state) => {
    const now = parts(state);
    if (last !== undefined && now.every((part, index) => part === last!.parts[index])) {
      return last.result;
    }
    const result = compute(state);
    last = {
      parts: now,
      result: last !== undefined && equal(last.result, result) ? last.result : result,
    };
    return last.result;
  };
}

const focusParts = (state: ViewModelState) =>
  [
    state.questions,
    state.runs,
    state.drafts,
    state.agentRuns,
    state.conversations,
    state.minSequence,
  ] as const;

/**
 * The panel the events say deserves the screen in this scope, or null when nothing does (keep
 * what is shown). Highest priority first, see `FOCUS_PRIORITY` and `selectFocus`.
 * - A question that was answered or dismissed is never suggested again; with
 *   `questionsInChat` no question is (K-451: it is answered above the composer), except
 *   those in `releasedQuestions` (no card came for them).
 * - With `runId`, only that run's own matters count: another run's events change nothing.
 * - `sourceSequence` is null when the suggestion comes from REST alone (a reload, a
 *   conversation opened again), not from an event that just happened.
 */
export function useFocusSuggestion(scope: ViewScope): FocusSuggestion | null {
  const { conversationId } = scope;
  const runId = scope.runId ?? null;
  const agentId = scope.agentId ?? null;
  const questionsInChat = scope.questionsInChat === true;
  // By content: the caller's list may be a new array with the same ids.
  const releasedKey = questionsInChat ? (scope.releasedQuestions ?? []).join('\n') : '';
  useWatched({ conversationId, runId });
  const select = useMemo(
    () =>
      stable(
        focusParts,
        (state) =>
          selectFocus(state, {
            conversationId,
            runId,
            agentId,
            questionsInChat,
            releasedQuestions: releasedKey === '' ? [] : releasedKey.split('\n'),
          }),
        same,
      ),
    [conversationId, runId, agentId, questionsInChat, releasedKey],
  );
  return useViewModel(select);
}

const NO_QUESTIONS: string[] = [];

/**
 * The ids of the conversation's open questions, first asked first (K-451: the workspace gives a
 * question whose card does not reach the chat page to the panel, `workspace/questionGrace.ts`).
 */
export function useOpenQuestionIds(conversationId: string | null): string[] {
  const select = useMemo(
    () =>
      stable(
        (state) => [state.questions] as const,
        (state) =>
          conversationId === null
            ? NO_QUESTIONS
            : Object.values(state.questions)
                .filter((q) => q.status === 'open' && q.conversationId === conversationId)
                .map((q) => q.questionId),
        same,
      ),
    [conversationId],
  );
  return useViewModel(select);
}

const linesEqual = (a: ActivityLine[], b: ActivityLine[]) =>
  a.length === b.length &&
  a.every((line, index) => line.id === b[index]!.id && line.runId === b[index]!.runId);

/**
 * The scope's newest activity lines, oldest first: at most `limit` (default
 * `DEFAULT_ACTIVITY_LINES`; the store keeps `ACTIVITY_LIMIT` per conversation). `runId` and
 * `agentId` narrow it ("bu ajanı izle"). `raw` is the event behind a line, for an optional
 * detail view; a line whose id starts with `GAP_ID` marks events lost to a disconnect.
 */
export function useActivity(
  scope: ViewScope,
  limit: number = DEFAULT_ACTIVITY_LINES,
): ActivityLine[] {
  const { conversationId } = scope;
  const runId = scope.runId ?? null;
  const agentId = scope.agentId ?? null;
  useWatched({ conversationId, runId });
  const select = useMemo(
    () =>
      stable(
        (state) => [state.activity, state.runs, state.agentRuns, state.gapMarks] as const,
        (state) => selectActivity(state, { conversationId, runId, agentId }, limit),
        linesEqual,
      ),
    [conversationId, runId, agentId, limit],
  );
  return useViewModel(select);
}

/** The agents at work in the conversation now, oldest first (see `selectActiveAgents`). */
export function useActiveAgents(scope: { conversationId: string | null }): ActiveAgent[] {
  const { conversationId } = scope;
  useWatched({ conversationId, runId: null });
  const select = useMemo(
    () =>
      stable(
        (state) => [state.agentRuns, state.questions, state.runs] as const,
        (state) => selectActiveAgents(state, { conversationId }),
        same,
      ),
    [conversationId],
  );
  return useViewModel(select);
}

/** True while events are known to be missing and REST has not been read again yet. */
export function useSyncNeeded(): boolean {
  return useViewModel(syncNeeded);
}
