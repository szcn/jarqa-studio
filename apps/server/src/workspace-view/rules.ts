/**
 * FAZ 8 §10 (K-249, K-256): the Workspace Agent's rules. Code, not a model: a fold over the
 * conversation's persisted events plus a fixed precedence that picks one `WorkspaceViewKind`,
 * whose panels come only from `WORKSPACE_VIEW_PANELS` and carry only ids.
 *
 * Precedence (first that yields at least one panel wins):
 *
 * 1. A live graph (`running` / `waiting_for_input`) with two or more active tasks (`running` or
 *    `waiting_for_input`) → `parallel_execution` (`graph_parallel`).
 * 2. A live graph with exactly one active task that has a `viewHint` → that view
 *    (`source: graph_hint`, `graph_task_started`).
 * 3. A review in progress → `review` (`review_started`).
 * 4. A live test run of the conversation: a failed assertion → `failure` (`assertion_failed`);
 *    otherwise `api_execution` when its newest browser/HTTP step is HTTP, else `ui_execution`
 *    (`run_started`).
 * 5. A skill composition in progress (`running`, `needs_resolution`) → `skill_generation`
 *    (`composition_started`).
 * 6. A live graph (no task view above) → `parallel_execution` (`graph_parallel`).
 * 7. The most recent (by event sequence) of: a submitted review → `review` (`review_submitted`);
 *    an ended run → `failure` (`run_failed`, failed / error) or `completed` (`run_completed`);
 *    an ended graph → `completed` (`graph_completed`, its last task run); a skill draft or a ready
 *    composition → `skill_generation` (`draft_updated`); Jira focus → `requirement_analysis`
 *    (`jira_focus`); knowledge activity → `requirement_analysis` (`knowledge_activity`).
 * 8. Nothing → `idle` (`no_activity`), no panels.
 */
import { createHash } from 'node:crypto';
import { isRunTerminal, WORKSPACE_VIEW_PANELS } from '@studio/contracts';
import type {
  CompositionStatus,
  ExecutionEvent,
  GraphStatus,
  GraphTaskStatus,
  ReviewStatus,
  RunState,
  TaskGraph,
  TestResult,
  WorkspacePanel,
  WorkspaceViewKind,
  WorkspaceViewReason,
  WorkspaceViewSuggestion,
} from '@studio/contracts';
import type { RunSignals } from './ports.ts';

/* ---------------------------------------------------------------- facts */

/** Event types the facts are folded from (all persisted, all scoped to a conversation). */
export const FOLD_EVENT_TYPES = [
  'run.created',
  'run.state',
  'graph.created',
  'graph.updated',
  'graph.task.updated',
  'composition.updated',
  'workspace.draft.updated',
  'review.updated',
  'jira.context.changed',
  'jira.issue.read',
  'knowledge.activity',
  'knowledge.usage.changed',
] as const;

/** Newest events read from the log when a conversation's facts are not in memory. */
export const FOLD_LOG_LIMIT = 400;
const MAX_RUNS = 8;

interface RunFact {
  runId: string;
  sequence: number;
  state: RunState;
  result: TestResult | null;
}

interface GraphFact {
  graphId: string;
  sequence: number;
  status: GraphStatus;
  tasks: Map<string, { status: GraphTaskStatus; testRunId: string | null }>;
}

/** What the rules know about one conversation. `sequence`: the event that last touched it. */
export interface ViewFacts {
  conversationId: string;
  /** Highest event sequence folded. */
  folded: number;
  jira: number | null;
  knowledge: number | null;
  /** The newest skill draft still in `draft` status. */
  draft: { sequence: number; draftId: string } | null;
  composition: {
    sequence: number;
    compositionId: string;
    draftId: string | null;
    status: CompositionStatus;
  } | null;
  /** Newest first. */
  runs: RunFact[];
  graph: GraphFact | null;
  review: { sequence: number; reviewId: string; testRunId: string; status: ReviewStatus } | null;
}

export function emptyFacts(conversationId: string): ViewFacts {
  return {
    conversationId,
    folded: 0,
    jira: null,
    knowledge: null,
    draft: null,
    composition: null,
    runs: [],
    graph: null,
    review: null,
  };
}

function touchRun(facts: ViewFacts, runId: string, sequence: number): RunFact {
  const index = facts.runs.findIndex((run) => run.runId === runId);
  const run = index >= 0 ? facts.runs.splice(index, 1)[0]! : null;
  const fact = run ?? { runId, sequence, state: 'created' as RunState, result: null };
  fact.sequence = sequence;
  facts.runs.unshift(fact);
  facts.runs.length = Math.min(facts.runs.length, MAX_RUNS);
  return fact;
}

function graphFact(facts: ViewFacts, graphId: string, sequence: number): GraphFact {
  if (facts.graph?.graphId !== graphId)
    facts.graph = { graphId, sequence, status: 'planned', tasks: new Map() };
  facts.graph.sequence = sequence;
  return facts.graph;
}

/** Folds one event into the facts. Events at or below `facts.folded` are ignored. */
export function foldEvent(facts: ViewFacts, event: ExecutionEvent): void {
  if (event.sequence <= facts.folded) return;
  if (event.sessionId !== facts.conversationId) return;
  const seq = event.sequence;
  switch (event.type) {
    case 'run.created':
      touchRun(facts, event.payload.runId, seq);
      break;
    case 'run.state': {
      const run = touchRun(facts, event.payload.runId, seq);
      run.state = event.payload.state;
      run.result = event.payload.result;
      break;
    }
    case 'graph.created':
      graphFact(facts, event.payload.graphId, seq);
      break;
    case 'graph.updated':
      graphFact(facts, event.payload.graphId, seq).status = event.payload.status;
      break;
    case 'graph.task.updated':
      graphFact(facts, event.payload.graphId, seq).tasks.set(event.payload.taskId, {
        status: event.payload.status,
        testRunId: event.payload.testRunId,
      });
      break;
    case 'composition.updated':
      facts.composition = {
        sequence: seq,
        compositionId: event.payload.compositionId,
        draftId: event.payload.draftId,
        status: event.payload.status,
      };
      break;
    case 'workspace.draft.updated':
      if (event.payload.kind !== 'skill') break;
      if (event.payload.status === 'draft')
        facts.draft = { sequence: seq, draftId: event.payload.draftId };
      else if (facts.draft?.draftId === event.payload.draftId) facts.draft = null;
      break;
    case 'review.updated':
      facts.review = {
        sequence: seq,
        reviewId: event.payload.reviewId,
        testRunId: event.payload.testRunId,
        status: event.payload.status,
      };
      break;
    case 'jira.context.changed':
    case 'jira.issue.read':
      facts.jira = seq;
      break;
    case 'knowledge.activity':
    case 'knowledge.usage.changed':
      facts.knowledge = seq;
      break;
    default:
      return;
  }
  facts.folded = seq;
}

/* ---------------------------------------------------------------- panels */

/** The references a view's panels can carry (ids only). */
export interface ViewRefs {
  conversationId?: string;
  runId?: string;
  caseId?: string;
  assertionId?: string;
  graphId?: string;
  graphTaskId?: string;
  reviewId?: string;
  draftId?: string;
  compositionId?: string;
}
type RefKey = keyof ViewRefs;

type ViewPanelKind = (typeof WORKSPACE_VIEW_PANELS)[WorkspaceViewKind][number];

/**
 * Per panel: the references it may carry and the ones of which it needs at least one. Mirrors
 * the web's `PANEL_TARGETS` (`apps/web/src/workspace/panelSpec.ts`) plus the FAZ 8 keys the
 * contract gives these panels (`workspace.ts`: `graphId`, `graphTaskId`, `reviewId`,
 * `compositionId`). A panel whose reference is missing is left out of the suggestion.
 */
const PANEL_REFS = {
  jira_viewer: { keys: ['conversationId', 'runId'], anyOf: ['conversationId', 'runId'] },
  knowledge_sources: { keys: ['conversationId'], anyOf: ['conversationId'] },
  skill_editor: { keys: ['draftId', 'compositionId'], anyOf: ['draftId', 'compositionId'] },
  workflow_graph: {
    keys: ['draftId', 'compositionId', 'graphId'],
    anyOf: ['draftId', 'compositionId', 'graphId'],
  },
  live_browser: { keys: ['runId', 'caseId'], anyOf: ['runId'] },
  execution_timeline: { keys: ['runId', 'caseId'], anyOf: ['runId'] },
  api_inspector: { keys: ['runId', 'caseId'], anyOf: ['runId'] },
  multi_agent: { keys: ['graphId', 'graphTaskId'], anyOf: ['graphId'] },
  failure_analysis: { keys: ['runId', 'caseId', 'assertionId'], anyOf: ['runId'] },
  evidence_viewer: { keys: ['runId', 'caseId'], anyOf: ['runId'] },
  review_findings: { keys: ['reviewId', 'runId'], anyOf: ['reviewId', 'runId'] },
  test_matrix: { keys: ['runId'], anyOf: ['runId'] },
  report_viewer: { keys: ['runId'], anyOf: ['runId'] },
  run_summary: { keys: ['runId'], anyOf: ['runId'] },
} as const satisfies Record<ViewPanelKind, { keys: readonly RefKey[]; anyOf: readonly RefKey[] }>;

/** Stable for the same kind and target: the web keeps a panel it already has. */
function panelId(kind: string, target: Record<string, string>): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([kind, target]))
    .digest('hex');
  return `wv-${kind}-${hash.slice(0, 10)}`;
}

/** The view's panels (`WORKSPACE_VIEW_PANELS` order), each with the references it can carry. */
export function panelsFor(view: WorkspaceViewKind, refs: ViewRefs): WorkspacePanel[] {
  const panels: WorkspacePanel[] = [];
  for (const kind of WORKSPACE_VIEW_PANELS[view] as readonly ViewPanelKind[]) {
    const rule: { keys: readonly RefKey[]; anyOf: readonly RefKey[] } = PANEL_REFS[kind];
    if (!rule.anyOf.some((key) => refs[key] !== undefined)) continue;
    const target: Record<string, string> = {};
    for (const key of rule.keys) {
      const value = refs[key];
      if (value !== undefined) target[key] = value;
    }
    panels.push({ id: panelId(kind, target), kind, pinned: false, target });
  }
  return panels.slice(0, 4);
}

/* ---------------------------------------------------------------- rules */

export interface DerivedView {
  view: WorkspaceViewKind;
  source: WorkspaceViewSuggestion['source'];
  reason: WorkspaceViewReason;
  panels: WorkspacePanel[];
}

export interface DeriveInput {
  facts: ViewFacts;
  /** The conversation's newest graph from package A's store; authoritative over the facts. */
  graph: TaskGraph | undefined;
  signals(testRunId: string): RunSignals | undefined;
}

interface GraphView {
  graphId: string;
  status: GraphStatus;
  sequence: number;
  tasks: Array<{
    id: string;
    status: GraphTaskStatus;
    testRunId: string | null;
    viewHint: WorkspaceViewKind | null;
    compositionId: string | null;
  }>;
}

function graphView(facts: ViewFacts, graph: TaskGraph | undefined): GraphView | null {
  if (graph)
    return {
      graphId: graph.id,
      status: graph.status,
      sequence: facts.graph?.graphId === graph.id ? facts.graph.sequence : 0,
      tasks: graph.tasks.map((task) => ({
        id: task.id,
        status: task.status,
        testRunId: task.testRunId,
        viewHint: task.viewHint,
        compositionId: task.compositionId,
      })),
    };
  if (!facts.graph) return null;
  return {
    graphId: facts.graph.graphId,
    status: facts.graph.status,
    sequence: facts.graph.sequence,
    tasks: [...facts.graph.tasks].map(([id, task]) => ({
      id,
      ...task,
      viewHint: null,
      compositionId: null,
    })),
  };
}

const LIVE_GRAPH: readonly GraphStatus[] = ['running', 'waiting_for_input'];
const ACTIVE_TASK: readonly GraphTaskStatus[] = ['running', 'waiting_for_input'];
const LIVE_COMPOSITION: readonly CompositionStatus[] = ['running', 'needs_resolution'];

const runFailed = (state: RunState, result: TestResult | null): boolean =>
  state === 'failed' || state === 'error' || result === 'failed' || result === 'error';

export function deriveView(input: DeriveInput): DerivedView {
  const { facts } = input;
  const make = (
    view: WorkspaceViewKind,
    reason: WorkspaceViewReason,
    refs: ViewRefs,
    source: DerivedView['source'] = 'rules',
  ): DerivedView | null => {
    const panels = panelsFor(view, refs);
    return panels.length > 0 ? { view, source, reason, panels } : null;
  };
  const skillRefs = (draftId: string | null, compositionId: string | null): ViewRefs =>
    draftId !== null ? { draftId } : compositionId !== null ? { compositionId } : {};

  // 1, 2: the graph.
  const graph = graphView(facts, input.graph);
  const graphLive = graph !== null && LIVE_GRAPH.includes(graph.status);
  if (graph && graphLive) {
    const active = graph.tasks.filter((task) => ACTIVE_TASK.includes(task.status));
    if (active.length >= 2) {
      const view = make('parallel_execution', 'graph_parallel', { graphId: graph.graphId });
      if (view) return view;
    }
    const task = active.length === 1 ? active[0]! : null;
    if (task?.viewHint && task.viewHint !== 'idle') {
      const hint = task.viewHint;
      const run = task.testRunId !== null ? { runId: task.testRunId } : {};
      const composition =
        facts.composition && facts.composition.compositionId === task.compositionId
          ? facts.composition.draftId
          : null;
      const refs: ViewRefs =
        hint === 'requirement_analysis'
          ? { conversationId: facts.conversationId }
          : hint === 'skill_generation'
            ? skillRefs(composition, task.compositionId)
            : hint === 'parallel_execution'
              ? { graphId: graph.graphId, graphTaskId: task.id }
              : hint === 'review' && facts.review && facts.review.testRunId === task.testRunId
                ? { reviewId: facts.review.reviewId, ...run }
                : run;
      const view = make(hint, 'graph_task_started', refs, 'graph_hint');
      if (view) return view;
    }
  }

  // 3: a review in progress.
  if (facts.review?.status === 'running') {
    const view = make('review', 'review_started', {
      reviewId: facts.review.reviewId,
      runId: facts.review.testRunId,
    });
    if (view) return view;
  }

  // 4: a live test run. The store decides whether it still lives (a crash leaves no event).
  let liveChecked: { runId: string; signals: RunSignals | undefined } | null = null;
  const live = facts.runs.find((run) => !isRunTerminal(run.state));
  if (live) {
    const signals = input.signals(live.runId);
    liveChecked = { runId: live.runId, signals };
    if (signals && !isRunTerminal(signals.state)) {
      const failed = signals.failedAssertion;
      const view = failed
        ? make('failure', 'assertion_failed', {
            runId: live.runId,
            caseId: failed.caseId,
            assertionId: failed.assertionId,
          })
        : make(
            signals.lastActionKind === 'http' ? 'api_execution' : 'ui_execution',
            'run_started',
            { runId: live.runId },
          );
      if (view) return view;
    }
  }

  // 5: a composition in progress.
  if (facts.composition && LIVE_COMPOSITION.includes(facts.composition.status)) {
    const view = make(
      'skill_generation',
      'composition_started',
      skillRefs(facts.composition.draftId, facts.composition.compositionId),
    );
    if (view) return view;
  }

  // 6: the live graph as a whole.
  if (graph && graphLive) {
    const view = make('parallel_execution', 'graph_parallel', { graphId: graph.graphId });
    if (view) return view;
  }

  // 7: the most recent ended or standing activity.
  const candidates: Array<{ sequence: number; view: () => DerivedView | null }> = [];
  if (facts.review?.status === 'submitted') {
    const review = facts.review;
    candidates.push({
      sequence: review.sequence,
      view: () =>
        make('review', 'review_submitted', { reviewId: review.reviewId, runId: review.testRunId }),
    });
  }
  for (const run of facts.runs) {
    const signals =
      liveChecked?.runId === run.runId ? liveChecked.signals : input.signals(run.runId);
    const state = signals?.state ?? run.state;
    if (!isRunTerminal(state)) continue;
    const result = signals ? signals.result : run.result;
    const failed = runFailed(state, result);
    const assertion = signals?.failedAssertion ?? null;
    candidates.push({
      sequence: run.sequence,
      view: () =>
        failed
          ? make('failure', 'run_failed', {
              runId: run.runId,
              ...(assertion
                ? { caseId: assertion.caseId, assertionId: assertion.assertionId }
                : {}),
            })
          : make('completed', 'run_completed', { runId: run.runId }),
    });
    break; // the newest ended run only
  }
  if (graph && !graphLive && graph.status !== 'planned' && graph.status !== 'invalid') {
    const lastRun = [...graph.tasks].reverse().find((task) => task.testRunId !== null);
    candidates.push({
      sequence: graph.sequence,
      view: () =>
        make(
          'completed',
          'graph_completed',
          lastRun?.testRunId ? { runId: lastRun.testRunId } : {},
        ),
    });
  }
  if (facts.draft) {
    const draft = facts.draft;
    candidates.push({
      sequence: draft.sequence,
      view: () => make('skill_generation', 'draft_updated', { draftId: draft.draftId }),
    });
  }
  if (facts.composition?.status === 'ready') {
    const composition = facts.composition;
    candidates.push({
      sequence: composition.sequence,
      view: () =>
        make(
          'skill_generation',
          'draft_updated',
          skillRefs(composition.draftId, composition.compositionId),
        ),
    });
  }
  const conversation = { conversationId: facts.conversationId };
  if (facts.jira !== null) {
    const sequence = facts.jira;
    candidates.push({
      sequence,
      view: () => make('requirement_analysis', 'jira_focus', conversation),
    });
  }
  if (facts.knowledge !== null) {
    const sequence = facts.knowledge;
    candidates.push({
      sequence,
      view: () => make('requirement_analysis', 'knowledge_activity', conversation),
    });
  }
  // Newest first; on a tie the order above (stable sort) decides.
  candidates.sort((a, b) => b.sequence - a.sequence);
  for (const candidate of candidates) {
    const view = candidate.view();
    if (view) return view;
  }

  // 8: nothing to show.
  return { view: 'idle', source: 'rules', reason: 'no_activity', panels: [] };
}

/** Same view, reason, source and panels: no new suggestion is announced. */
export function viewSignature(view: DerivedView): string {
  return JSON.stringify([
    view.view,
    view.source,
    view.reason,
    view.panels.map((panel) => [panel.kind, panel.target]),
  ]);
}
