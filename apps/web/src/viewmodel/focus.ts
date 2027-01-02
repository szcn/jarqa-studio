import type { WorkspacePanelKind } from '@studio/contracts';
import { t } from '../i18n';
import {
  isTerminal,
  testRunOf,
  type DraftView,
  type RunView,
  type StepView,
  type ViewModelState,
} from './state';
import {
  FOCUS_PRIORITY,
  type ActiveAgent,
  type FocusKind,
  type FocusSuggestion,
  type PanelTarget,
  type ViewScope,
} from './types';

/**
 * Which panel deserves the screen, from the state alone (pure; see `EVENTS.md` for the table).
 *
 * Candidates, highest priority first:
 * - 100 `question`: an open question. Answered or dismissed, it is never a candidate again.
 *   Nor is it one while it is answered in the chat (`scope.questionsInChat`, K-451): its card
 *   stands above the composer, and the panel keeps what the rest of this table says. Unless
 *   no card came for it (`scope.releasedQuestions`): then it is a candidate as ever.
 * - 80 `failed_assertion`: a failed assertion of a test that is still running, in a run that
 *   is not over. Once the test is closed the run moves on and so does the suggestion.
 * - 60 `ui_step` / `api_step`: what a run that is not over is working on: its running step,
 *   else the newest browser or HTTP step or tool call.
 * - 50 `skill_draft` / `agent_draft`, 40 `plan` / `selection`: a draft still in `draft`.
 * - 30 `run_summary`: the scope's newest run, once it is over.
 * The three passive tiers (50, 40, 30) only count when they are news of the current turn:
 * written after the conversation's newest user message, as far as events were seen. So an old
 * unsaved draft does not hide the summary of the run that just ended. A draft also stops being
 * news once the scope's newest run comes after it: written before that run started (a plan the
 * run carries out), or before it ended once it is over. So a run that began with a plan ends
 * on its summary, not on the plan. Equal priority: the newest wins.
 *
 * Scope: with a `runId`, only that run's own matters (its questions, failures, steps and
 * summary) are candidates, whatever else happens in the conversation or in another run. With
 * a conversation alone, the run followed is the newest one that is not over (a second run's
 * events never switch between runs), and conversation drafts and questions count too. With an
 * `agentId`, questions of other agents and steps known to be another agent's are left out.
 */
export function selectFocus(state: ViewModelState, scope: ViewScope): FocusSuggestion | null {
  const runId = scope.runId ?? null;
  const agentId = scope.agentId ?? null;
  const conversationId =
    scope.conversationId ?? (runId === null ? null : (state.runs[runId]?.conversationId ?? null));
  if (conversationId === null && runId === null) return null;

  const candidates: FocusSuggestion[] = [];
  const turnSeq =
    runId !== null || conversationId === null
      ? null
      : (state.conversations[conversationId]?.turnSeq ?? null);
  /** News of the current turn? A value only REST told is news only while no turn was seen. */
  const current = (seq: number | null) => turnSeq === null || (seq !== null && seq > turnSeq);

  const released = scope.releasedQuestions ?? [];
  for (const question of Object.values(state.questions)) {
    if (question.status !== 'open') continue;
    if (scope.questionsInChat === true && !released.includes(question.questionId)) continue;
    if (runId !== null) {
      if (question.testRunId !== runId) continue;
    } else if (question.conversationId !== conversationId) continue;
    if (agentId !== null && question.agentId !== null && question.agentId !== agentId) continue;
    const target: PanelTarget = {
      questionId: question.questionId,
      conversationId: question.conversationId,
    };
    if (question.testRunId !== null) target.runId = question.testRunId;
    candidates.push(suggestion('question', 'user_input_request', target, question));
  }

  const runs = scopeRuns(state, conversationId, runId);
  const live = runs.filter((run) => !isTerminal(run.state));
  // One run at a time: the newest that is not over. Another run's events change nothing here.
  const followed = live.at(-1);
  if (followed !== undefined) {
    const failure = currentFailure(followed);
    if (failure !== null) candidates.push(failure);
    const step = stepSuggestion(state, followed, agentId);
    if (step !== null) candidates.push(step);
  }
  const newest = runs.at(-1);
  if (newest !== undefined && isTerminal(newest.state) && current(newest.seq)) {
    candidates.push(suggestion('run_summary', 'run_summary', { runId: newest.runId }, newest));
  }

  if (runId === null) {
    // A draft the scope's newest run came after is that run's past: the plan it carried out,
    // the skill it was run with. It is news again only when written after the run started
    // (while the run is going on) or after it ended (once it is over), so the end of a run
    // brings its summary, not the plan that preceded it.
    const mark = newest === undefined ? null : runMark(newest);
    for (const draft of Object.values(state.drafts)) {
      if (draft.conversationId !== conversationId || draft.status !== 'draft') continue;
      if (!current(draft.seq)) continue;
      if (mark !== null && !after(draft, mark)) continue;
      candidates.push(
        suggestion(
          DRAFT_FOCUS[draft.kind].kind,
          DRAFT_FOCUS[draft.kind].panel,
          { draftId: draft.draftId, conversationId: draft.conversationId },
          draft,
        ),
      );
    }
  }

  let best: FocusSuggestion | null = null;
  for (const candidate of candidates) {
    if (best === null || before(best, candidate)) best = candidate;
  }
  // An event read back from the log (older than anything the stream delivered to this page)
  // is not something that just happened: the suggestion counts as read back, like REST's.
  if (
    best !== null &&
    best.sourceSequence !== null &&
    (state.minSequence === null || best.sourceSequence < state.minSequence)
  ) {
    return { ...best, sourceSequence: null };
  }
  return best;
}

const DRAFT_FOCUS: Record<
  DraftView['kind'],
  { kind: Exclude<FocusKind, 'none' | 'view'>; panel: WorkspacePanelKind }
> = {
  skill: { kind: 'skill_draft', panel: 'skill_editor' },
  agent: { kind: 'agent_draft', panel: 'agent_editor' },
  plan: { kind: 'plan', panel: 'test_plan' },
  selection: { kind: 'selection', panel: 'task_selection' },
};

function suggestion(
  kind: Exclude<FocusKind, 'none' | 'view'>,
  panel: WorkspacePanelKind,
  target: PanelTarget,
  source: { seq: number | null; at: string },
): FocusSuggestion {
  return {
    kind,
    panel,
    target,
    priority: FOCUS_PRIORITY[kind],
    reason: t(`viewmodel.reason.${kind}`),
    at: source.at,
    sourceSequence: source.seq,
  };
}

/**
 * True when `b` should replace `a`. Higher priority first. Between equals the newer one, but
 * for questions the older: the first one asked stays in front until it is answered.
 */
function before(a: FocusSuggestion, b: FocusSuggestion): boolean {
  if (a.priority !== b.priority) return b.priority > a.priority;
  const order = recency(b) - recency(a) || compareText(b.at, a.at) || compareText(key(a), key(b));
  return a.kind === 'question' && b.kind === 'question' ? order < 0 : order > 0;
}

const recency = (item: FocusSuggestion) => item.sourceSequence ?? -1;
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const key = (item: FocusSuggestion) =>
  `${item.kind}:${Object.values(item.target).sort().join(',')}`;

interface Moment {
  seq: number | null;
  at: string;
}

/**
 * Where a run stands in time for the drafts of its conversation: its end once it is over,
 * else its start. Null when neither is known (only steps or tests of it were heard of).
 */
function runMark(run: RunView): Moment | null {
  if (isTerminal(run.state)) return { seq: run.seq, at: run.at };
  if (run.createdSeq === null && run.createdAt === null) return null;
  return { seq: run.createdSeq, at: run.createdAt ?? '' };
}

/**
 * Whether `item` was written after `mark`: by sequence when both are events, else by time
 * (a value REST told carries no sequence). An unknown time is never "after".
 */
function after(item: Moment, mark: Moment): boolean {
  if (item.seq !== null && mark.seq !== null) return item.seq > mark.seq;
  const itemTime = Date.parse(item.at);
  const markTime = Date.parse(mark.at);
  if (Number.isNaN(itemTime)) return false;
  return Number.isNaN(markTime) || itemTime > markTime;
}

/** The scope's test runs, oldest first (by creation as far as it is known). */
function scopeRuns(
  state: ViewModelState,
  conversationId: string | null,
  runId: string | null,
): RunView[] {
  if (runId !== null) {
    const run = state.runs[runId];
    return run === undefined ? [] : [run];
  }
  return Object.values(state.runs)
    .filter((run) => run.conversationId === conversationId)
    .sort(
      (a, b) =>
        (a.createdSeq ?? -1) - (b.createdSeq ?? -1) ||
        compareText(a.createdAt ?? '', b.createdAt ?? '') ||
        compareText(a.runId, b.runId),
    );
}

function currentFailure(run: RunView): FocusSuggestion | null {
  let best: FocusSuggestion | null = null;
  for (const failure of Object.values(run.failures)) {
    if (run.cases[failure.caseId]?.state === 'finished') continue;
    const target: PanelTarget = {
      runId: run.runId,
      caseId: failure.caseId,
      assertionId: failure.assertionId,
    };
    if (failure.stepId !== null) target.stepId = failure.stepId;
    if (failure.evidenceId !== null) target.evidenceId = failure.evidenceId;
    const candidate = suggestion('failed_assertion', 'failure_analysis', target, failure);
    if (best === null || before(best, candidate)) best = candidate;
  }
  return best;
}

const SURFACE_FOCUS = {
  ui: { kind: 'ui_step', panel: 'live_browser' },
  api: { kind: 'api_step', panel: 'api_inspector' },
} as const;

function stepSuggestion(
  state: ViewModelState,
  run: RunView,
  agentId: string | null,
): FocusSuggestion | null {
  const mine = (step: StepView) =>
    agentId === null || step.agentId === null || step.agentId === agentId;
  let running: StepView | undefined;
  let newest: StepView | undefined;
  for (const step of Object.values(run.steps)) {
    if (!mine(step)) continue;
    if (step.status === 'running' && (running === undefined || step.index > running.index)) {
      running = step;
    }
    if (
      (step.surface === 'ui' || step.surface === 'api') &&
      (newest === undefined || step.index > newest.index)
    ) {
      newest = step;
    }
  }
  const fromStep = (step: StepView, surface: 'ui' | 'api'): FocusSuggestion => {
    const target: PanelTarget = { runId: run.runId, stepId: step.stepId };
    if (step.caseId !== null) target.caseId = step.caseId;
    return suggestion(SURFACE_FOCUS[surface].kind, SURFACE_FOCUS[surface].panel, target, step);
  };
  // The running step says it itself, once REST told what it drives.
  if (running !== undefined && (running.surface === 'ui' || running.surface === 'api')) {
    return fromStep(running, running.surface);
  }

  // Else what the run last touched: its newest browser or HTTP step, or a newer tool call of
  // an agent working in the run (events name the tool before REST names the step).
  let tool: { kind: 'ui' | 'api'; seq: number; at: string } | null = null;
  for (const agentRun of Object.values(state.agentRuns)) {
    const surface = agentRun.surface;
    if (surface === null || (tool !== null && tool.seq >= surface.seq)) continue;
    if (agentId !== null && agentRun.agentId !== agentId) continue;
    if (run.conversationId !== null && agentRun.conversationId !== run.conversationId) continue;
    if (testRunOf(state, agentRun.runId) !== run.runId) {
      continue;
    }
    tool = surface;
  }
  const stepSeq = newest === undefined ? -1 : (newest.seq ?? newest.stamp);
  if (tool !== null && tool.seq > stepSeq) {
    const target: PanelTarget = { runId: run.runId };
    // The step a tool call opened is the running one, whatever REST will call it.
    if (running !== undefined && (running.seq ?? running.stamp) > tool.seq) {
      target.stepId = running.stepId;
      if (running.caseId !== null) target.caseId = running.caseId;
    }
    return suggestion(SURFACE_FOCUS[tool.kind].kind, SURFACE_FOCUS[tool.kind].panel, target, {
      seq: tool.seq,
      at: tool.at,
    });
  }
  if (newest !== undefined && (newest.surface === 'ui' || newest.surface === 'api')) {
    return fromStep(newest, newest.surface);
  }
  return null;
}

/* ---- Active agents ---- */

export type AgentActivityState = 'running' | 'waiting_for_input' | 'paused';

const STATE_RANK: Record<string, number> = { waiting_for_input: 2, paused: 1, running: 0 };

/**
 * The agents at work in the conversation: one entry per agent and test run, from the agent
 * runs that are not over. `state` is `waiting_for_input` while a question of that agent run
 * is open, `paused` while its test run is paused, else `running`. Oldest first.
 */
export function selectActiveAgents(
  state: ViewModelState,
  scope: { conversationId: string | null },
): ActiveAgent[] {
  if (scope.conversationId === null) return [];
  const asking = new Set<string>();
  /** Agents with an open question only REST told about (it does not name the agent run). */
  const askingAgents = new Set<string>();
  for (const question of Object.values(state.questions)) {
    if (question.status !== 'open' || question.conversationId !== scope.conversationId) continue;
    if (question.agentRunId !== null) asking.add(question.agentRunId);
    else if (question.agentId !== null) askingAgents.add(question.agentId);
  }
  const rows = Object.values(state.agentRuns)
    .filter((run) => run.status === 'running' && run.conversationId === scope.conversationId)
    .sort(
      (a, b) =>
        (a.startedSeq ?? -1) - (b.startedSeq ?? -1) ||
        compareText(a.at, b.at) ||
        compareText(a.runId, b.runId),
    );
  const out = new Map<string, ActiveAgent>();
  for (const run of rows) {
    const runId = testRunOf(state, run.runId);
    const testRun = runId === null ? undefined : state.runs[runId];
    const agentState: AgentActivityState =
      asking.has(run.runId) || askingAgents.has(run.agentId)
        ? 'waiting_for_input'
        : testRun?.state === 'paused'
          ? 'paused'
          : 'running';
    const id = `${run.agentId}\n${runId ?? ''}`;
    const existing = out.get(id);
    if (existing === undefined || STATE_RANK[agentState]! > STATE_RANK[existing.state]!) {
      out.set(id, {
        agentId: run.agentId,
        runId,
        state: agentState,
        agentRunId: existing?.agentRunId ?? run.runId,
      });
    }
  }
  return [...out.values()];
}
