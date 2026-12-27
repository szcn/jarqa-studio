import {
  isGraphTaskTerminal,
  type GraphEdge,
  type GraphIssue,
  type GraphLiveTask,
  type GraphLiveView,
  type GraphStatus,
  type GraphTask,
  type GraphTaskStatus,
  type PinnedSkill,
  type TaskGraph,
} from '@studio/contracts';
import type { Tone } from '../../../ds';
import type { MessageKey } from '../../../i18n';

/*
 * FAZ 8 §11: what the `multi_agent` and `workflow_graph` panels derive from a `TaskGraph` and its
 * `GraphLiveView`, without React. Nothing is estimated: there is no percentage, a duration is
 * measured between two server times (`startedAt` → `finishedAt`, or → `asOf` while it runs), and
 * a task the server has not started has none.
 */

export interface StatusInfo {
  tone: Tone;
  labelKey: MessageKey;
  /** Work is happening now (the dot pulses). */
  live?: boolean;
}

export const TASK_STATUS: Record<GraphTaskStatus, StatusInfo> = {
  pending: { tone: 'neutral', labelKey: 'graph.status.pending' },
  ready: { tone: 'neutral', labelKey: 'graph.status.ready' },
  running: { tone: 'running', labelKey: 'graph.status.running', live: true },
  waiting_for_input: { tone: 'warning', labelKey: 'graph.status.waiting_for_input' },
  completed: { tone: 'success', labelKey: 'graph.status.completed' },
  failed: { tone: 'failure', labelKey: 'graph.status.failed' },
  cancelled: { tone: 'neutral', labelKey: 'graph.status.cancelled' },
  skipped: { tone: 'neutral', labelKey: 'graph.status.skipped' },
  blocked: { tone: 'failure', labelKey: 'graph.status.blocked' },
};

export const GRAPH_STATUS: Record<GraphStatus, StatusInfo> = {
  planned: { tone: 'neutral', labelKey: 'graph.graphStatus.planned' },
  running: { tone: 'running', labelKey: 'graph.graphStatus.running', live: true },
  waiting_for_input: { tone: 'warning', labelKey: 'graph.graphStatus.waiting_for_input' },
  completed: { tone: 'success', labelKey: 'graph.graphStatus.completed' },
  cancelled: { tone: 'neutral', labelKey: 'graph.graphStatus.cancelled' },
  failed: { tone: 'failure', labelKey: 'graph.graphStatus.failed' },
  invalid: { tone: 'failure', labelKey: 'graph.graphStatus.invalid' },
};

/** The count rows a graph header shows, in this order; zero counts are left out. */
export const COUNT_ORDER = [
  ['running', 'running'],
  ['waitingForInput', 'waiting_for_input'],
  ['ready', 'ready'],
  ['pending', 'pending'],
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['blocked', 'blocked'],
  ['skipped', 'skipped'],
  ['cancelled', 'cancelled'],
] as const satisfies ReadonlyArray<readonly [keyof TaskGraph['counts'], GraphTaskStatus]>;

/**
 * Measured time of a task in ms, or null when it has not started. A finished task: the server's
 * `durationMs` (time waiting for the user not counted) when it gave one, else start → finish. A
 * task under way: start → `asOf`, the moment the live view was read.
 */
export function taskDuration(
  task: Pick<GraphLiveTask, 'startedAt' | 'finishedAt'> & { durationMs?: number | null },
  asOf: string | null,
): { ms: number; running: boolean } | null {
  if (task.startedAt === null) return null;
  const start = Date.parse(task.startedAt);
  if (task.finishedAt !== null) {
    if (task.durationMs !== undefined && task.durationMs !== null) {
      return { ms: task.durationMs, running: false };
    }
    return { ms: Math.max(0, Date.parse(task.finishedAt) - start), running: false };
  }
  if (asOf === null) return null;
  return { ms: Math.max(0, Date.parse(asOf) - start), running: true };
}

/** The issues of one task (`taskId`), and those of the graph as a whole (`taskId: null`). */
export function issuesByTask(issues: readonly GraphIssue[]): Map<string | null, GraphIssue[]> {
  const out = new Map<string | null, GraphIssue[]>();
  for (const issue of issues) out.set(issue.taskId, [...(out.get(issue.taskId) ?? []), issue]);
  return out;
}

/** One task as the panels show it: the graph's task, with its live row when there is one. */
export interface TaskRow {
  id: string;
  title: string;
  kind: GraphTask['kind'];
  agentId: string;
  status: GraphTaskStatus;
  waitingOn: GraphTask['waitingOn'];
  /** Dependencies not finished yet. */
  waitingFor: string[];
  reasonCode: GraphTask['reasonCode'];
  verdict: GraphTask['verdict'];
  attempts: number;
  agentRunId: string | null;
  testRunId: string | null;
  questionId: string | null;
  skills: PinnedSkill[];
  knowledgeRefs: string[];
  /** Null: the live view was not read (its counts are not known, not zero). */
  toolCalls: GraphLiveTask['toolCalls'] | null;
  evidenceCount: number;
  /** Null: not known without the live view. */
  browserOpen: boolean | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  outputSummary: string | null;
  /** The live test run's current step (paket E); null when not known or none. */
  currentStep: string | null;
}

/**
 * The rows of a graph, in the graph's task order. The live view (`GraphLiveView`) adds what only
 * it knows (tool calls, browser, the current agent run); for the state the newer of the two
 * copies wins (`revision`), so a live view read before the graph changed cannot turn it back.
 */
export function taskRows(graph: TaskGraph, live: GraphLiveView | undefined): TaskRow[] {
  const liveOf = new Map<string, GraphLiveTask>();
  if (live !== undefined && live.graphId === graph.id) {
    for (const row of live.tasks) liveOf.set(row.taskId, row);
  }
  const liveNewer =
    live !== undefined && live.graphId === graph.id && live.revision >= graph.revision;
  const statusOf = new Map(graph.tasks.map((task) => [task.id, task.status]));
  return graph.tasks.map((task) => {
    const row = liveOf.get(task.id);
    const fromLive = row !== undefined && liveNewer;
    const status = fromLive ? row.status : task.status;
    return {
      id: task.id,
      title: fromLive ? (row.title ?? task.title) : task.title,
      kind: fromLive ? (row.kind ?? task.kind) : task.kind,
      agentId: fromLive ? row.agentId : task.agentId,
      status,
      waitingOn: fromLive ? row.waitingOn : task.waitingOn,
      waitingFor: fromLive
        ? row.waitingFor
        : task.dependsOn.filter((dep) => {
            const depStatus = statusOf.get(dep);
            return depStatus !== undefined && !isGraphTaskTerminal(depStatus);
          }),
      reasonCode: fromLive ? row.reasonCode : task.reasonCode,
      verdict: fromLive && row.verdict !== undefined ? row.verdict : task.verdict,
      attempts: fromLive ? (row.attempts ?? task.attempts) : task.attempts,
      agentRunId: row?.agentRunId ?? task.agentRunIds.at(-1) ?? null,
      testRunId: row?.testRunId ?? task.testRunId,
      questionId: fromLive && row.questionId !== undefined ? row.questionId : task.questionId,
      skills: row !== undefined && row.skills.length > 0 ? row.skills : task.pinnedSkills,
      knowledgeRefs: row !== undefined ? row.knowledgeRefs : task.knowledgeRefs,
      toolCalls: row?.toolCalls ?? null,
      evidenceCount: row !== undefined ? row.evidenceCount : task.evidence.count,
      browserOpen: row?.browser.open ?? null,
      startedAt: fromLive ? row.startedAt : task.startedAt,
      finishedAt: fromLive ? row.finishedAt : task.finishedAt,
      durationMs: task.durationMs,
      outputSummary: task.outputSummary,
      currentStep: row?.currentStep ?? null,
    };
  });
}

/**
 * The rows of a graph from its live view alone (#375): paket E's live rows carry the title,
 * kind, attempts, verdict and question, so the list can be drawn while the graph itself is not
 * (yet) read. What only the graph has (output summary, skills of a task not started, measured
 * duration) is left empty, never guessed.
 */
export function liveRows(live: GraphLiveView): TaskRow[] {
  return live.tasks.map((row) => ({
    id: row.taskId,
    title: row.title ?? row.taskId,
    kind: row.kind ?? 'other',
    agentId: row.agentId,
    status: row.status,
    waitingOn: row.waitingOn,
    waitingFor: row.waitingFor,
    reasonCode: row.reasonCode,
    verdict: row.verdict ?? null,
    attempts: row.attempts ?? 0,
    agentRunId: row.agentRunId,
    testRunId: row.testRunId,
    questionId: row.questionId ?? null,
    skills: row.skills,
    knowledgeRefs: row.knowledgeRefs,
    toolCalls: row.toolCalls,
    evidenceCount: row.evidenceCount,
    browserOpen: row.browser.open,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    durationMs: row.finishedAt === null ? null : (row.elapsedMs ?? null),
    outputSummary: null,
    currentStep: row.currentStep ?? null,
  }));
}

/**
 * The task the detail opens on: the one asked for, else the first task with a browser open,
 * else the first running task, else the first task. Null for a graph without tasks.
 */
export function defaultTask(rows: readonly TaskRow[], wanted: string | null): string | null {
  if (wanted !== null && rows.some((row) => row.id === wanted)) return wanted;
  return (
    rows.find((row) => row.browserOpen === true && row.testRunId !== null)?.id ??
    rows.find((row) => row.status === 'running')?.id ??
    rows[0]?.id ??
    null
  );
}

/* ---------------- workflow layout ---------------- */

export interface LaidOutNode {
  id: string;
  /** Column: the longest chain of dependencies before it. */
  level: number;
  /** Row inside the column. */
  row: number;
  /** Part of (or behind) a cycle: its column could not be ordered. */
  cyclic: boolean;
}

export interface GraphLayout {
  nodes: LaidOutNode[];
  levels: number;
  rows: number;
  /** Every edge to draw: the server's `edges`, plus a `dependsOn` it did not list. */
  edges: GraphEdge[];
}

/**
 * Columns for the workflow drawing: a task sits one column right of its latest dependency (data
 * scope order counts too). Tasks the ordering cannot reach (a cycle, or behind one) get a column
 * of their own at the end and are marked; unknown ids in edges are ignored. Rows keep the
 * graph's own task order.
 */
export function layoutGraph(
  tasks: ReadonlyArray<Pick<GraphTask, 'id' | 'dependsOn'>>,
  serverEdges: readonly GraphEdge[],
): GraphLayout {
  const ids = new Set(tasks.map((task) => task.id));
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  const add = (edge: GraphEdge) => {
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) return;
    const key = `${edge.from}>${edge.to}>${edge.kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(edge);
  };
  for (const edge of serverEdges) add(edge);
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!seen.has(`${dep}>${task.id}>dependency`))
        add({ from: dep, to: task.id, kind: 'dependency' });
    }
  }

  const incoming = new Map<string, string[]>();
  for (const task of tasks) incoming.set(task.id, []);
  for (const edge of edges) incoming.get(edge.to)!.push(edge.from);

  const level = new Map<string, number>();
  let changed = true;
  // Kahn by rounds: a task gets its column once all its predecessors have one.
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (level.has(task.id)) continue;
      const before = incoming.get(task.id)!;
      if (before.every((from) => level.has(from))) {
        level.set(
          task.id,
          before.length === 0 ? 0 : Math.max(...before.map((f) => level.get(f)!)) + 1,
        );
        changed = true;
      }
    }
  }
  const ordered = level.size === 0 ? -1 : Math.max(...level.values());
  const cyclicLevel = ordered + 1;
  const rowsInLevel = new Map<number, number>();
  const nodes: LaidOutNode[] = [];
  for (const task of tasks) {
    if (nodes.some((node) => node.id === task.id)) continue;
    const cyclic = !level.has(task.id);
    const column = level.get(task.id) ?? cyclicLevel;
    const row = rowsInLevel.get(column) ?? 0;
    rowsInLevel.set(column, row + 1);
    nodes.push({ id: task.id, level: column, row, cyclic });
  }
  const levels = nodes.length === 0 ? 0 : Math.max(...nodes.map((node) => node.level)) + 1;
  const rows = Math.max(0, ...rowsInLevel.values());
  return { nodes, levels, rows, edges };
}
