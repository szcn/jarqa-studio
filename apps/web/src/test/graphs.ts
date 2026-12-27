import {
  countGraphTasks,
  DEFAULT_PARALLEL_POLICY,
  DEFAULT_TASK_BUDGET,
  GraphLiveView,
  TaskGraph,
  WorkspaceViewSuggestion,
  type GraphLiveTask,
  type GraphTask,
} from '@studio/contracts';

/** Test fixtures only: contract-valid task graphs, live views and view suggestions (FAZ 8). */

export const CONV = 'conv-graph-1';
export const GRAPH = 'graph-1';
export const AT = '2026-12-20T10:00:00.000Z';
export const SHA = 'a'.repeat(64);

export function graphTask(id: string, overrides: Partial<GraphTask> = {}): GraphTask {
  return {
    id,
    title: `Görev ${id}`,
    kind: 'execution',
    taskType: 'ui_test',
    agentId: `agent-${id}`,
    requiredSkills: [],
    compositionId: null,
    dependsOn: [],
    parallelGroup: null,
    requiredTools: [],
    allowedContext: {
      dependencyOutputs: true,
      knowledgeAreas: [],
      knowledgeRefs: [],
      jiraIssue: false,
      testPlanDraftId: null,
    },
    budget: DEFAULT_TASK_BUDGET,
    expectedOutput: 'Sonuç',
    evidenceRequirements: [],
    completionCriteria: ['Bitti'],
    dataScope: null,
    viewHint: null,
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
    ...overrides,
  };
}

export function taskGraph(tasks: GraphTask[], overrides: Partial<TaskGraph> = {}): TaskGraph {
  return TaskGraph.parse({
    id: GRAPH,
    conversationId: CONV,
    rootAgentRunId: null,
    selectionId: null,
    title: 'Favoriler incelemesi',
    goal: 'Favoriler modülünü UI ve API ile test et',
    status: 'running',
    reasonCode: null,
    issues: [],
    policy: DEFAULT_PARALLEL_POLICY,
    tasks,
    edges: tasks.flatMap((task) =>
      task.dependsOn.map((from) => ({ from, to: task.id, kind: 'dependency' as const })),
    ),
    counts: countGraphTasks(tasks),
    knowledge: null,
    revision: 3,
    createdAt: AT,
    startedAt: AT,
    finishedAt: null,
    ...overrides,
  });
}

export function liveTask(taskId: string, overrides: Partial<GraphLiveTask> = {}): GraphLiveTask {
  return {
    taskId,
    agentId: `agent-${taskId}`,
    status: 'pending',
    waitingOn: null,
    waitingFor: [],
    agentRunId: null,
    testRunId: null,
    skills: [],
    knowledgeRefs: [],
    toolCalls: { total: 0, running: 0, failed: 0, denied: 0, last: null },
    evidenceCount: 0,
    browser: { open: false, frameSequence: null },
    reasonCode: null,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

export function liveView(graph: TaskGraph, tasks: GraphLiveTask[], asOf = AT): GraphLiveView {
  return GraphLiveView.parse({
    graphId: graph.id,
    status: graph.status,
    revision: graph.revision,
    counts: countGraphTasks(tasks),
    tasks,
    edges: graph.edges,
    asOf,
  });
}

export function viewSuggestion(
  overrides: Partial<WorkspaceViewSuggestion> = {},
): WorkspaceViewSuggestion {
  return WorkspaceViewSuggestion.parse({
    id: 'sugg-1',
    conversationId: CONV,
    view: 'parallel_execution',
    panels: [
      { id: 'p1', kind: 'multi_agent', pinned: false, target: { graphId: GRAPH } },
      { id: 'p2', kind: 'workflow_graph', pinned: false, target: { graphId: GRAPH } },
    ],
    activePanelId: 'p1',
    source: 'rules',
    reason: 'graph_parallel',
    basedOnSequence: 10,
    createdAt: AT,
    expiresAt: '2026-12-20T10:00:02.000Z',
    ...overrides,
  });
}
