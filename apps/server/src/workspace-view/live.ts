/**
 * FAZ 8 §11 (K-256): the multi-agent live view of one task graph (`GET /api/graphs/:id/live`).
 *
 * A read-only join of the graph (package A) with the records the tasks point to: each task's own
 * agent runs (tool calls) and its own test run (state, current step, evidence, browser). Nothing
 * is estimated: no percentage, elapsed time only from timestamps, counts only from records. A
 * task reads ONLY the runs its ids name, so two agents' runs and evidence never mix.
 */
import { countGraphTasks, isGraphTaskTerminal, isRunTerminal } from '@studio/contracts';
import type {
  GraphLiveTask,
  GraphLiveView,
  GraphTask,
  TaskGraph,
  ToolCallRecord,
} from '@studio/contracts';
import type { RunSource } from './ports.ts';

const ms = (iso: string): number => Date.parse(iso);

/** Elapsed time from timestamps only; null when it never started. */
export function elapsedMs(
  startedAt: string | null,
  finishedAt: string | null,
  asOf: number,
  durationMs: number | null = null,
): number | null {
  if (startedAt === null) return null;
  if (finishedAt !== null) return durationMs ?? Math.max(0, ms(finishedAt) - ms(startedAt));
  return Math.max(0, asOf - ms(startedAt));
}

function toolCallsOf(task: GraphTask, runs: RunSource): GraphLiveTask['toolCalls'] {
  const calls: ToolCallRecord[] = [];
  for (const id of task.agentRunIds) calls.push(...(runs.agentRun(id)?.toolCalls ?? []));
  let last: ToolCallRecord | null = null;
  for (const call of calls) if (last === null || call.startedAt >= last.startedAt) last = call;
  const count = (status: ToolCallRecord['status']): number =>
    calls.filter((call) => call.status === status).length;
  return {
    total: calls.length,
    running: count('running'),
    failed: count('failed'),
    denied: count('denied'),
    last: last ? { tool: last.tool, status: last.status, startedAt: last.startedAt } : null,
  };
}

function liveTask(
  task: GraphTask,
  byId: ReadonlyMap<string, GraphTask>,
  runs: RunSource,
  asOf: number,
): GraphLiveTask {
  const testRun = task.testRunId !== null ? runs.testRun(task.testRunId) : undefined;
  const waitingFor = isGraphTaskTerminal(task.status)
    ? []
    : task.dependsOn.filter((dep) => byId.get(dep)?.status !== 'completed');
  return {
    taskId: task.id,
    agentId: task.agentId,
    status: task.status,
    waitingOn: task.waitingOn,
    waitingFor,
    agentRunId: task.agentRunIds.at(-1) ?? null,
    testRunId: task.testRunId,
    skills: task.pinnedSkills,
    knowledgeRefs: task.knowledgeRefs,
    toolCalls: toolCallsOf(task, runs),
    // The run's own evidence records when it exists (live); else what the graph recorded.
    evidenceCount: testRun ? testRun.evidenceCount : task.evidence.count,
    browser: testRun ? testRun.browser : { open: false, frameSequence: null },
    reasonCode: task.reasonCode,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    title: task.title,
    kind: task.kind,
    attempts: task.attempts,
    verdict: task.verdict,
    questionId: task.questionId,
    elapsedMs: elapsedMs(task.startedAt, task.finishedAt, asOf, task.durationMs),
    currentStep:
      testRun && !isRunTerminal(testRun.run.state) ? (testRun.run.currentStep ?? null) : null,
  };
}

export function buildGraphLiveView(
  graph: TaskGraph,
  runs: RunSource,
  asOf: Date = new Date(),
): GraphLiveView {
  const now = asOf.getTime();
  const byId = new Map(graph.tasks.map((task) => [task.id, task]));
  return {
    graphId: graph.id,
    status: graph.status,
    revision: graph.revision,
    counts: countGraphTasks(graph.tasks),
    tasks: graph.tasks.map((task) => liveTask(task, byId, runs, now)),
    edges: graph.edges,
    asOf: asOf.toISOString(),
    conversationId: graph.conversationId,
    startedAt: graph.startedAt,
    finishedAt: graph.finishedAt,
    elapsedMs: elapsedMs(graph.startedAt, graph.finishedAt, now),
  };
}
