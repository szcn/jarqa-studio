/**
 * FAZ 8 E test fixtures: synthetic graphs, a fake run source, an in-memory event log and event
 * builders. Test-only (CLAUDE.md "Sahte yok" allows fakes in tests).
 */
import {
  countGraphTasks,
  DEFAULT_PARALLEL_POLICY,
  ExecutionEvent,
  GraphTaskSpec,
  TaskGraph,
} from '@studio/contracts';
import type {
  ExecutionEventInput,
  GraphTask,
  ToolCallRecord,
  WorkspaceViewKind,
} from '@studio/contracts';
import { EventBus } from '../src/events/bus.ts';
import type { EventLog } from '../src/events/bus.ts';
import type {
  ConversationEvents,
  GraphReader,
  LiveAgentRun,
  LiveTestRun,
  RunSignals,
  RunSource,
} from '../src/workspace-view/ports.ts';

export const T0 = '2026-12-20T10:00:00.000Z';
export const at = (seconds: number): string =>
  new Date(Date.parse(T0) + seconds * 1000).toISOString();
export const SHA = 'b'.repeat(64);

export function task(
  id: string,
  extra: Partial<GraphTask> & { dependsOn?: string[]; viewHint?: WorkspaceViewKind | null } = {},
): GraphTask {
  const spec = GraphTaskSpec.parse({
    id,
    title: `Görev ${id}`,
    kind: 'execution',
    taskType: 'ui_test',
    agentId: 'ui-test-expert',
    dependsOn: extra.dependsOn ?? [],
    expectedOutput: 'Sonuç',
    completionCriteria: ['Bitti'],
    viewHint: extra.viewHint ?? null,
  });
  return {
    ...spec,
    status: 'pending',
    waitingOn: null,
    reasonCode: null,
    verdict: null,
    attempts: 0,
    inputRounds: 0,
    agentRunIds: [],
    testRunId: null,
    questionId: null,
    pinnedSkills: [],
    grantedTools: [],
    rationale: null,
    override: null,
    knowledgeRefs: [],
    evidence: { count: 0, ids: [] },
    outputSummary: null,
    queuedAt: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    ...extra,
  };
}

export function graph(tasks: GraphTask[], extra: Partial<TaskGraph> = {}): TaskGraph {
  return TaskGraph.parse({
    id: 'g-1',
    conversationId: 'c-1',
    rootAgentRunId: 'ar-root',
    selectionId: null,
    title: 'Favoriler',
    goal: 'Favoriler akışını test et',
    status: 'running',
    reasonCode: null,
    issues: [],
    policy: DEFAULT_PARALLEL_POLICY,
    tasks,
    edges: tasks.flatMap((t) =>
      t.dependsOn.map((dep) => ({ from: dep, to: t.id, kind: 'dependency' as const })),
    ),
    counts: countGraphTasks(tasks),
    knowledge: null,
    revision: 4,
    createdAt: T0,
    startedAt: T0,
    finishedAt: null,
    ...extra,
  });
}

export class FakeGraphs implements GraphReader {
  readonly graphs = new Map<string, TaskGraph>();
  add(g: TaskGraph): this {
    this.graphs.set(g.id, g);
    return this;
  }
  get(graphId: string): TaskGraph | undefined {
    return this.graphs.get(graphId);
  }
  latestForConversation(conversationId: string): TaskGraph | undefined {
    return [...this.graphs.values()]
      .filter((g) => g.conversationId === conversationId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }
}

export function call(
  tool: string,
  status: ToolCallRecord['status'],
  startedAt: string,
): ToolCallRecord {
  return {
    id: `${tool}-${startedAt}`,
    tool,
    status,
    summary: '',
    detail: null,
    startedAt,
    finishedAt: status === 'running' ? null : startedAt,
  };
}

export class FakeRuns implements RunSource {
  readonly agentRuns = new Map<string, LiveAgentRun>();
  readonly testRuns = new Map<string, LiveTestRun>();
  readonly runSignals = new Map<string, RunSignals>();
  signalReads = 0;

  agentRun(id: string): LiveAgentRun | undefined {
    return this.agentRuns.get(id);
  }
  testRun(id: string): LiveTestRun | undefined {
    return this.testRuns.get(id);
  }
  signals(id: string): RunSignals | undefined {
    this.signalReads += 1;
    return this.runSignals.get(id);
  }
  setSignals(id: string, signals: Partial<RunSignals> = {}): void {
    this.runSignals.set(id, {
      state: 'running',
      result: null,
      lastActionKind: null,
      failedAssertion: null,
      ...signals,
    });
  }
}

/** A persistent log in memory; records what was appended. */
export class MemoryLog implements EventLog, ConversationEvents {
  readonly events: ExecutionEvent[] = [];
  lastSequence(): number {
    return this.events.at(-1)?.sequence ?? 0;
  }
  append(event: ExecutionEvent): void {
    this.events.push(event);
  }
  readAfter(sequence: number, limit: number): ExecutionEvent[] {
    return this.events.filter((e) => e.sequence > sequence).slice(0, limit);
  }
  latest(conversationId: string, types: readonly string[], limit: number): ExecutionEvent[] {
    return this.events
      .filter((e) => e.sessionId === conversationId && types.includes(e.type))
      .slice(-limit);
  }
}

/** A bus whose events are validated against the contract (used to build event fixtures). */
export function eventMaker(bus = new EventBus()) {
  return (input: ExecutionEventInput): ExecutionEvent => ExecutionEvent.parse(bus.publish(input));
}

export const COMPOSITION_COUNTS = {
  candidates: 2,
  rules: 5,
  merged: 1,
  mandatory: 2,
  notApplicable: 0,
  conflicts: 0,
  unresolvedConflicts: 0,
  knowledgeRefs: 1,
};

export const REVIEW_COUNTS = {
  findings: 1,
  confirmed: 1,
  disputed: 0,
  inconclusive: 0,
  reverifyRequested: 0,
};

/** Event inputs of the conversation `c` (the envelope's `sessionId` follows the payload). */
export const inputs = {
  jira: (c: string): ExecutionEventInput => ({
    type: 'jira.context.changed',
    payload: { conversationId: c },
  }),
  knowledge: (c: string): ExecutionEventInput => ({
    type: 'knowledge.usage.changed',
    payload: { conversationId: c, agentRunId: null, draftId: null },
  }),
  runCreated: (c: string, runId: string): ExecutionEventInput => ({
    type: 'run.created',
    payload: { runId, conversationId: c },
  }),
  runState: (
    c: string,
    runId: string,
    state: 'running' | 'completed' | 'failed' | 'error' | 'cancelled',
    result: 'passed' | 'failed' | 'error' | null = null,
  ): ExecutionEventInput => ({
    type: 'run.state',
    payload: { runId, conversationId: c, state, pausePending: false, result },
  }),
  step: (c: string, runId: string, kind: 'browser' | 'http', index = 0): ExecutionEventInput => ({
    type: 'run.step.updated',
    sessionId: c,
    payload: {
      runId,
      stepId: `${runId}-s${index}`,
      caseId: null,
      index,
      status: 'succeeded',
      kind,
    },
  }),
  composition: (
    c: string,
    status: 'running' | 'needs_resolution' | 'ready' | 'failed',
    draftId: string | null = 'd-1',
  ): ExecutionEventInput => ({
    type: 'composition.updated',
    payload: {
      compositionId: 'comp-1',
      conversationId: c,
      draftId,
      stage: 'composition',
      status,
      revision: 1,
      counts: COMPOSITION_COUNTS,
    },
  }),
  draft: (c: string, status: 'draft' | 'saved' = 'draft'): ExecutionEventInput => ({
    type: 'workspace.draft.updated',
    payload: { draftId: 'd-2', conversationId: c, kind: 'skill', iteration: 1, status },
  }),
  review: (
    c: string,
    status: 'running' | 'submitted',
    testRunId = 'tr-1',
  ): ExecutionEventInput => ({
    type: 'review.updated',
    payload: {
      reviewId: 'rv-1',
      testRunId,
      conversationId: c,
      graphId: null,
      status,
      verdict: status === 'submitted' ? 'accepted' : null,
      round: 1,
      counts: REVIEW_COUNTS,
    },
  }),
  graphUpdated: (
    c: string,
    status: 'running' | 'completed',
    graphId = 'g-1',
  ): ExecutionEventInput => ({
    type: 'graph.updated',
    payload: {
      graphId,
      conversationId: c,
      status,
      revision: 2,
      counts: countGraphTasks([]),
    },
  }),
  graphTask: (
    c: string,
    taskId: string,
    status: 'running' | 'completed',
    testRunId: string | null = null,
  ): ExecutionEventInput => ({
    type: 'graph.task.updated',
    payload: {
      graphId: 'g-1',
      conversationId: c,
      taskId,
      status,
      waitingOn: null,
      reasonCode: null,
      attempt: 1,
      agentId: 'ui-test-expert',
      agentRunId: null,
      testRunId,
      questionId: null,
      verdict: null,
      revision: 3,
    },
  }),
};
