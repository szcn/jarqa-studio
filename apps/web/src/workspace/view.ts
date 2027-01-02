import {
  WORKSPACE_VIEW_PANELS,
  WORKSPACE_VIEW_TRIGGER_EVENTS,
  WORKSPACE_VIEW_SUGGESTION_TTL_MS,
  type ExecutionEvent,
  type WorkspacePanelKind,
  type WorkspaceViewKind,
  type WorkspaceViewSuggestion,
} from '@studio/contracts';
import type { GraphActivity } from '../api/graphs';
import { t } from '../i18n';
import { FOCUS_PRIORITY, type FocusSuggestion, type PanelTarget } from '../viewmodel/types';
import { suggestionKey } from './follow';
import { checkPanelTarget } from './panelSpec';

/*
 * FAZ 8 §10 (K-249): the workspace VIEW, as a pure function of what the client knows.
 *
 * A view is a closed set of registered panels (`WORKSPACE_VIEW_PANELS`); nothing here, nor in
 * the server's suggestion, can name markup or code. Two sources:
 *
 *  - the DETERMINISTIC view, event-driven: the view model's focus (`selectFocus`) leads, and the
 *    view it belongs to adds its other panels behind it (`companions`); a graph running tasks in
 *    parallel brings the multi-agent view (`graphViewCandidate`).
 *  - the SERVER's suggestion (`WorkspaceViewSuggestion`, paket E). Applied only while fresh and
 *    valid (`suggestionFocus`, `chooseView`); otherwise the deterministic view applies.
 *
 * Neither moves anything by itself: the result is a `FocusSuggestion` for the follow machine
 * (`follow.ts`), which keeps a pinned panel, a manual choice, the user's typing (the composer
 * too), scrolling and focus exactly as before. A suggestion that waits for the user's hands
 * and goes stale in the meantime is replaced by the deterministic one (`viewSuggestion.ts`).
 */

/** How strongly a server view competes, on the `FOCUS_PRIORITY` scale. */
export const VIEW_PRIORITY = {
  idle: 0,
  requirement_analysis: 45,
  skill_generation: 50,
  ui_execution: 60,
  api_execution: 60,
  parallel_execution: FOCUS_PRIORITY.view,
  failure: 80,
  review: 55,
  completed: 30,
} as const satisfies Record<WorkspaceViewKind, number>;

/** The view the view model's own focus belongs to. Drafts other than a skill have none. */
const FOCUS_VIEW: Partial<Record<FocusSuggestion['kind'], WorkspaceViewKind>> = {
  failed_assertion: 'failure',
  ui_step: 'ui_execution',
  api_step: 'api_execution',
  skill_draft: 'skill_generation',
  run_summary: 'completed',
};

type Companion = { panel: WorkspacePanelKind; target: PanelTarget };

/**
 * The run views keep their FAZ 5 behaviour (the follow rules of specs 24–26): one panel per
 * step of the run, the failure when an assertion fails, the run's summary in front at its end,
 * and no other tab opened by itself. The event-driven view model decides them; the Workspace
 * Agent's suggestion of such a view is not applied (`suggestionFocus`) and they bring no
 * companions. A report is opened by the user (or the summary's own link), never by the view.
 */
export const RUN_VIEWS: ReadonlySet<WorkspaceViewKind> = new Set([
  'ui_execution',
  'api_execution',
  'failure',
  'completed',
]);

/**
 * The deterministic view's other panels, from what the focus names. Only FAZ 8 views have
 * them: a skill's workflow is drawn once a task graph exists (the parallel view brings its own,
 * `graphViewCandidate`). Run views have none (`RUN_VIEWS`).
 */
function companionsOf(focus: FocusSuggestion, graph: GraphActivity | null): Companion[] {
  switch (focus.kind) {
    case 'skill_draft':
      return graph === null
        ? []
        : [{ panel: 'workflow_graph', target: { graphId: graph.graphId } }];
    default:
      return [];
  }
}

/** Keeps the companions the view really has, each with a target its kind can show. */
function validCompanions(
  view: WorkspaceViewKind,
  lead: WorkspacePanelKind,
  companions: readonly Companion[],
): Companion[] {
  const allowed: readonly WorkspacePanelKind[] = WORKSPACE_VIEW_PANELS[view];
  const out: Companion[] = [];
  for (const companion of companions) {
    if (companion.panel === lead || !allowed.includes(companion.panel)) continue;
    const checked = checkPanelTarget(companion.panel, companion.target, { strict: true });
    if (checked.ok) out.push({ panel: checked.kind, target: checked.target });
  }
  return out;
}

/** The focus with the view it belongs to and that view's other panels. */
export function withView(focus: FocusSuggestion, graph: GraphActivity | null): FocusSuggestion {
  const view = FOCUS_VIEW[focus.kind];
  if (view === undefined) return focus;
  const companions = validCompanions(view, focus.panel, companionsOf(focus, graph));
  return { ...focus, view, ...(companions.length === 0 ? {} : { companions }) };
}

/**
 * Parallel execution → the multi-agent view: the conversation's newest graph is running (or
 * waits for an answer) and has run at least two tasks at once. It stays until the graph ends,
 * so a moment with one task running does not swap the screen back and forth.
 */
export function graphViewCandidate(graph: GraphActivity | null): FocusSuggestion | null {
  if (graph === null) return null;
  if (graph.status !== 'running' && graph.status !== 'waiting_for_input') return null;
  if (graph.peakRunning < 2) return null;
  const target = { graphId: graph.graphId };
  return {
    kind: 'view',
    view: 'parallel_execution',
    panel: 'multi_agent',
    target,
    companions: [{ panel: 'workflow_graph', target }],
    priority: FOCUS_PRIORITY.view,
    reason: t('workspaceView.reason.graph_parallel'),
    at: graph.at,
    sourceSequence: graph.seq,
  };
}

/**
 * K-451: are the questions of the conversation the workspace follows pinned in the chat?
 * `pinnedConversationId`: the conversation whose chat page, with a composer, is on screen
 * (`usePinnedQuestions`; null without a composer, as in somebody else's conversation, and on
 * every other page). There the question's card stands above the composer and is answered
 * there, so its suggestion is not given at all (`useWatchedFocus`): the panel does not switch
 * to a second copy of the form by itself, nor light the "Panel" dot of a narrow screen for it,
 * and keeps following what the priority table says without the question (the live screen of
 * the run that waits). A tab of the question the person opens themselves is theirs. Everywhere
 * else the question comes first, as before. So does a question of this conversation that has
 * no card in the chat after a grace (`questionGrace.ts`): it must not stay unseen.
 */
export const questionsPinnedInChat = (
  pinnedConversationId: string | null,
  conversationId: string | null,
): boolean => conversationId !== null && pinnedConversationId === conversationId;

/**
 * The event-driven view: the higher of the view model's focus (with its view) and the
 * multi-agent view. A question (100) or a failed assertion (80) still comes first.
 */
export function deterministicView(
  focus: FocusSuggestion | null,
  graph: GraphActivity | null,
): FocusSuggestion | null {
  const lead = focus === null ? null : withView(focus, graph);
  const parallel = graphViewCandidate(graph);
  if (parallel === null) return lead;
  if (lead === null) return parallel;
  return lead.priority > parallel.priority ? lead : parallel;
}

/* ---------------- the server's suggestion ---------------- */

/** What the `workspace.view.suggested` notice said; the suggestion is read by its id. */
export interface ViewNotice {
  conversationId: string;
  suggestionId: string;
  view: WorkspaceViewKind;
  basedOnSequence: number;
}

/** Why a server suggestion was not used. The deterministic view applies in every case. */
export type SuggestionRejection =
  | 'conversation'
  | 'superseded'
  | 'view_mismatch'
  | 'idle'
  | 'run_view'
  | 'panel_not_in_view'
  | 'panel_invalid'
  | 'empty'
  | 'stale_sequence'
  | 'expired';

export type SuggestionCheck =
  { ok: true; focus: FocusSuggestion } | { ok: false; reason: SuggestionRejection };

/**
 * Turns a server suggestion (already schema-checked by the API client) into what the follow
 * machine takes, or says why it is not used. The whole suggestion is refused when any of its
 * panels is not one of its view's (`WORKSPACE_VIEW_PANELS`) or names a target its kind cannot
 * show; the server's panel ids and pins are not taken over (only the user pins).
 */
export function suggestionFocus(
  suggestion: WorkspaceViewSuggestion,
  notice: ViewNotice,
): SuggestionCheck {
  if (suggestion.conversationId !== notice.conversationId) {
    return { ok: false, reason: 'conversation' };
  }
  if (suggestion.id !== notice.suggestionId) return { ok: false, reason: 'superseded' };
  if (suggestion.view !== notice.view) return { ok: false, reason: 'view_mismatch' };
  // "Nothing to show" never clears the screen: what is shown stays.
  if (suggestion.view === 'idle') return { ok: false, reason: 'idle' };
  // A run's own views stay with the event-driven view model (FAZ 5; `RUN_VIEWS`).
  if (RUN_VIEWS.has(suggestion.view)) return { ok: false, reason: 'run_view' };
  const allowed: readonly WorkspacePanelKind[] = WORKSPACE_VIEW_PANELS[suggestion.view];
  const panels: Array<Companion & { id: string }> = [];
  for (const panel of suggestion.panels) {
    if (!allowed.includes(panel.kind)) return { ok: false, reason: 'panel_not_in_view' };
    // A workflow is drawn only for a task graph: a skill's or a draft's workflow tab would only
    // say "not drawn yet" (the deterministic view leaves it out the same way).
    if (panel.kind === 'workflow_graph' && panel.target.graphId === undefined) continue;
    const checked = checkPanelTarget(panel.kind, panel.target, { strict: true });
    if (!checked.ok) return { ok: false, reason: 'panel_invalid' };
    if (panels.some((item) => item.panel === checked.kind)) continue;
    panels.push({ id: panel.id, panel: checked.kind, target: checked.target });
  }
  const lead = panels.find((panel) => panel.id === suggestion.activePanelId) ?? panels[0];
  if (lead === undefined) return { ok: false, reason: 'empty' };
  const companions = panels
    .filter((panel) => panel !== lead)
    .map(({ panel, target }) => ({ panel, target }));
  return {
    ok: true,
    focus: {
      kind: 'view',
      view: suggestion.view,
      panel: lead.panel,
      target: lead.target,
      ...(companions.length === 0 ? {} : { companions }),
      priority: VIEW_PRIORITY[suggestion.view],
      reason: t(`workspaceView.reason.${suggestion.reason}`),
      at: suggestion.createdAt,
      sourceSequence: suggestion.basedOnSequence,
    },
  };
}

/**
 * The moment (on this browser's clock) after which a suggestion that has not been applied is
 * stale: its own life (`expiresAt − createdAt`, at most `WORKSPACE_VIEW_SUGGESTION_TTL_MS`)
 * counted from when its notice arrived. Server times are not compared with this clock, which
 * may be off by more than the whole life (K-261).
 */
export function suggestionDeadline(
  suggestion: Pick<WorkspaceViewSuggestion, 'createdAt' | 'expiresAt'>,
  receivedAt: number,
): number {
  const life = Date.parse(suggestion.expiresAt) - Date.parse(suggestion.createdAt);
  const bounded = Number.isFinite(life) ? life : 0;
  return receivedAt + Math.max(0, Math.min(WORKSPACE_VIEW_SUGGESTION_TTL_MS, bounded));
}

/**
 * The events that can change the view (paket E, #363; `WORKSPACE_VIEW_TRIGGER_EVENTS`): a
 * suggestion built before one of them is stale. Tool calls, message pieces, steps, evidence and
 * frames do not move the view, so they never make a suggestion stale.
 */
export const VIEW_TRIGGER_EVENTS = WORKSPACE_VIEW_TRIGGER_EVENTS;

const TRIGGERS: ReadonlySet<string> = new Set(VIEW_TRIGGER_EVENTS);

/** True for an event that can change the workspace view (`VIEW_TRIGGER_EVENTS`). */
export const isViewTrigger = (event: Pick<ExecutionEvent, 'type'>): boolean =>
  TRIGGERS.has(event.type);

/**
 * Behind the events: the client already saw a later view-changing event of the conversation
 * (`VIEW_TRIGGER_EVENTS`) than the one the suggestion was built on. `lastSeq`: the newest
 * sequence of such an event of the conversation seen here.
 */
export const behindEvents = (basedOnSequence: number, lastSeq: number | null): boolean =>
  lastSeq !== null && basedOnSequence < lastSeq;

/** A server suggestion that passed `suggestionFocus`, with what decides how long it holds. */
export interface HeldSuggestion {
  focus: FocusSuggestion;
  /** `suggestionDeadline`. */
  deadline: number;
  basedOnSequence: number;
  /** `suggestionKey` of the deterministic view when the suggestion arrived (null: none). */
  baseKey: string | null;
}

export type ViewSource = 'deterministic' | 'server';

export interface ViewChoice {
  focus: FocusSuggestion | null;
  source: ViewSource;
  /** True: the held suggestion is over and is to be let go. */
  release: boolean;
}

const keyOf = (focus: FocusSuggestion | null) => (focus === null ? null : suggestionKey(focus));

/**
 * Which suggestion goes to the follow machine.
 *
 * - An open question (the deterministic focus) always comes first.
 * - A server suggestion not yet on screen is used while it is fresh: before its deadline and
 *   not behind the events. Stale, it is let go and the deterministic view applies.
 * - Once on screen (the follow machine brought it: `shownKey`), it stays the suggestion for as
 *   long as the events' own choice has not moved since it arrived; when that moves, the
 *   deterministic view takes over. So an applied suggestion is not undone when its two seconds
 *   are over, and the screen still follows what happens next.
 */
export function chooseView(input: {
  deterministic: FocusSuggestion | null;
  held: HeldSuggestion | null;
  now: number;
  lastSeq: number | null;
  shownKey: string | null;
}): ViewChoice {
  const { deterministic, held } = input;
  if (held === null) return { focus: deterministic, source: 'deterministic', release: false };
  if (deterministic?.kind === 'question') {
    return { focus: deterministic, source: 'deterministic', release: false };
  }
  const applied = input.shownKey !== null && input.shownKey === suggestionKey(held.focus);
  if (applied) {
    return keyOf(deterministic) === held.baseKey
      ? { focus: held.focus, source: 'server', release: false }
      : { focus: deterministic, source: 'deterministic', release: true };
  }
  const fresh = input.now < held.deadline && !behindEvents(held.basedOnSequence, input.lastSeq);
  return fresh
    ? { focus: held.focus, source: 'server', release: false }
    : { focus: deterministic, source: 'deterministic', release: true };
}

export { keyOf as viewKey };
