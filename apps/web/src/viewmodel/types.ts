import type { WorkspacePanel, WorkspacePanelKind, WorkspaceViewKind } from '@studio/contracts';

/**
 * The view model's public shapes (FAZ 5). What the workspace layout (follow modes) and the
 * context panels read; how they are derived is `reducer.ts`, `focus.ts` and `activity.ts`.
 */

/** What a panel shows, by id only: the same shape a `WorkspacePanel` carries. */
export type PanelTarget = WorkspacePanel['target'];

export type FocusKind =
  | 'question'
  | 'failed_assertion'
  | 'ui_step'
  | 'api_step'
  | 'skill_draft'
  | 'agent_draft'
  | 'plan'
  | 'selection'
  | 'run_summary'
  /** FAZ 8 §10: a workspace view (`workspace/view.ts`): the multi-agent view, or the server's. */
  | 'view'
  | 'none';

/** The panel the events say deserves the screen now. A suggestion: the layout decides. */
export interface FocusSuggestion {
  kind: FocusKind;
  /** The panel kind to open. */
  panel: WorkspacePanelKind;
  target: PanelTarget;
  /** Higher wins: see `FOCUS_PRIORITY`. */
  priority: number;
  /** A short Turkish sentence from `tr.ts` (`viewmodel.reason.*`). */
  reason: string;
  /** Time of the event that caused it (never the clock of this browser). */
  at: string;
  sourceSequence: number | null;
  /** FAZ 8 §10: the workspace view this panel leads (`WORKSPACE_VIEW_PANELS`), if any. */
  view?: WorkspaceViewKind;
  /**
   * The view's other panels: opened behind the one brought forward (never in front of it) when
   * the follow machine lets the suggestion through. What waits, waits with them.
   */
  companions?: ReadonlyArray<{ panel: WorkspacePanelKind; target: PanelTarget }>;
}

export const FOCUS_PRIORITY = {
  question: 100,
  failed_assertion: 80,
  ui_step: 60,
  api_step: 60,
  skill_draft: 50,
  agent_draft: 50,
  plan: 40,
  selection: 40,
  run_summary: 30,
  /** The multi-agent view of a graph running tasks in parallel; a server view has its own. */
  view: 65,
  none: 0,
} as const satisfies Record<FocusKind, number>;

export type ActivityTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'ai';

/** One visible action of an agent (or of the run engine), as a short Turkish sentence. */
export interface ActivityLine {
  /** The id of the event it was made from: stable across replays, usable as a React key. */
  id: string;
  at: string;
  agentId: string | null;
  runId: string | null;
  text: string;
  tone: ActivityTone;
  /** The event itself, for the optional detail view. Ids and states only; never rendered as HTML. */
  raw?: unknown;
}

/**
 * Whose events a reader wants. `conversationId: null` means "no conversation on screen": with
 * no `runId` either, nothing matches. A `runId` narrows to that test run (a run that belongs
 * to no conversation is addressed by `runId` alone); `agentId` narrows the activity to one
 * agent ("bu ajanı izle").
 */
export interface ViewScope {
  conversationId: string | null;
  runId?: string | null;
  agentId?: string | null;
  /**
   * K-451: the scope's open questions are answered in the chat (pinned above its composer), so
   * none of them is a focus candidate; everything else keeps its place in the priority table.
   * Only the focus reads it.
   */
  questionsInChat?: boolean;
  /**
   * With `questionsInChat`: the questions that are not in the chat after all (no card came for
   * them in time, `workspace/questionGrace.ts`). They are candidates like anywhere else.
   */
  releasedQuestions?: readonly string[];
}

export interface ActiveAgent {
  agentId: string;
  /** The test run the agent is working in; null for an agent run outside a test run. */
  runId: string | null;
  /** `running` | `waiting_for_input` | `paused` (see `AgentActivityState`). */
  state: string;
  /** The agent run behind the entry: what an `agent_activity` panel takes as `target.runId`. */
  agentRunId?: string;
}
