import { useMemo } from 'react';
import { create } from 'zustand';
import {
  useActiveAgents,
  useActivity,
  useFocusSuggestion,
  type ActiveAgent,
  type ActivityLine,
  type FocusSuggestion,
  type ViewScope,
} from '../viewmodel';

/**
 * "Bu ajanı izle" (FAZ 5): which of the agents working in a conversation the user follows.
 * The choice only narrows what is READ from the view model (activity and focus suggestion);
 * it is a preference of this visit, kept in memory per conversation, and never a second copy
 * of any run state. Without a choice everything of the conversation is shown.
 */
export interface WatchedAgent {
  agentId: string;
  /** The test run the agent was working in when it was chosen; null outside a test run. */
  runId: string | null;
}

/** Conversations whose choice is remembered; the oldest is forgotten beyond this. */
export const MAX_WATCHED = 50;

interface AgentWatchStore {
  watched: Record<string, WatchedAgent>;
  /** Follows that agent in the conversation; null goes back to everything. */
  watch(conversationId: string, agent: WatchedAgent | null): void;
}

export const useAgentWatch = create<AgentWatchStore>((set) => ({
  watched: {},
  watch: (conversationId, agent) =>
    set((state) => {
      const next = { ...state.watched };
      delete next[conversationId];
      if (agent !== null) next[conversationId] = { agentId: agent.agentId, runId: agent.runId };
      const ids = Object.keys(next);
      for (const id of ids.slice(0, Math.max(0, ids.length - MAX_WATCHED))) delete next[id];
      return { watched: next };
    }),
}));

export const sameAgent = (a: WatchedAgent | null, b: Pick<ActiveAgent, 'agentId' | 'runId'>) =>
  a !== null && a.agentId === b.agentId && a.runId === b.runId;

/** The agent followed in that conversation, or null. */
export function useWatchedAgent(conversationId: string | null): WatchedAgent | null {
  return useAgentWatch((state) =>
    conversationId === null ? null : (state.watched[conversationId] ?? null),
  );
}

/**
 * What to ask the view model for: the whole conversation, or only the followed agent in its
 * run. An event of another run or another agent is outside the scope, so it can neither enter
 * the activity nor suggest a panel while an agent is followed.
 */
export function watchScope(conversationId: string | null, watched: WatchedAgent | null): ViewScope {
  if (watched === null) return { conversationId };
  return { conversationId, runId: watched.runId, agentId: watched.agentId };
}

function useWatchScope(conversationId: string | null): ViewScope {
  const watched = useWatchedAgent(conversationId);
  return useMemo(() => watchScope(conversationId, watched), [conversationId, watched]);
}

const NONE_RELEASED: readonly string[] = [];

/**
 * The focus suggestion of the conversation, narrowed to the followed agent when there is one.
 * A question is never narrowed away: whoever asked it (the orchestrator's `user.ask`, an
 * environment approval, another run), it waits for the user, so it stays a candidate even
 * while one agent is followed.
 */
export function useWatchedFocus(
  conversationId: string | null,
  /**
   * K-451: the conversation's questions are pinned above its composer (`questionsPinnedInChat`).
   * They are answered there, so no question is suggested for the panel: it keeps what it shows.
   */
  questionsInChat = false,
  /** Except these: no card came for them in time, so the panel has them (`questionGrace.ts`). */
  releasedQuestions: readonly string[] = NONE_RELEASED,
): FocusSuggestion | null {
  const scope = useWatchScope(conversationId);
  const inChat = useMemo(
    () =>
      questionsInChat
        ? { questionsInChat, ...(releasedQuestions.length > 0 ? { releasedQuestions } : {}) }
        : null,
    [questionsInChat, releasedQuestions],
  );
  const whole = useFocusSuggestion(
    useMemo(() => ({ conversationId, ...inChat }), [conversationId, inChat]),
  );
  const watched = useFocusSuggestion(
    useMemo(() => (inChat === null ? scope : { ...scope, ...inChat }), [scope, inChat]),
  );
  return watchedFocus(watched, whole);
}

/** The followed agent's suggestion, unless the conversation has a question it does not. */
export function watchedFocus(
  watched: FocusSuggestion | null,
  whole: FocusSuggestion | null,
): FocusSuggestion | null {
  if (whole?.kind === 'question' && watched?.kind !== 'question') return whole;
  return watched;
}

/** The activity lines of the conversation, narrowed the same way. */
export function useWatchedActivity(conversationId: string | null, limit?: number): ActivityLine[] {
  return useActivity(useWatchScope(conversationId), limit);
}

/** The agents working in the conversation now. */
export function useConversationAgents(conversationId: string | null): ActiveAgent[] {
  const scope = useMemo(() => ({ conversationId }), [conversationId]);
  return useActiveAgents(scope);
}
