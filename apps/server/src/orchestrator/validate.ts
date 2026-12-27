/**
 * FAZ 8 §3 (K-250): a task graph is checked before anything runs. First its shape (the contract's
 * `graphShapeIssues`: duplicate task, unknown or self dependency, cycle, size), then the catalogue:
 * the agent exists and can run, the skills exist and are valid, the tools the task needs are in
 * the agent's definition and work on this server, the data scope names a registered environment
 * that allows what the task does. A task with an error and every task that depends on it is
 * `blocked` (`unrunnableClosure`); it never starts.
 *
 * Granted tools (K-245 invariant): definition ∩ `requiredTools` (the definition when empty) ∩
 * working tools, minus what a delegated run is never offered. With `requiredTools` empty, an
 * analysis, planning or reporting task (`NON_EXECUTING_TASK_KINDS`) does not get the execution
 * tools (#440, K-312). `task.needs_input` is added only
 * for an agent whose definition may ask the user (`user.ask`); nothing else is ever added. Such an
 * agent's task that names `user.ask` gets that same grant, with a warning (K-313).
 */
import {
  dataScopeKey,
  graphShapeIssues,
  NON_EXECUTING_TASK_KINDS,
  unrunnableClosure,
} from '@studio/contracts';
import type {
  GraphEdge,
  GraphIssue,
  GraphIssueCode,
  GraphTask,
  GraphTaskSpec,
  ParallelPolicy,
  ProviderKind,
  StudioTool,
} from '@studio/contracts';
import type { AgentService } from '../agents/catalog.ts';
import type { SkillPort } from '../agents/ports.ts';
import {
  CONVERSATION_ONLY_TOOLS,
  EXECUTION_TOOLS,
  NOT_FOR_DELEGATES,
} from '../agents/tool-catalog.ts';
import type { ToolCatalog } from '../agents/tool-catalog.ts';
import { AppError } from '../errors.ts';
import { scopesOverlap } from '../execution/data-scope.ts';

export const GRAPH_SUBMIT: StudioTool = 'graph.submit';
export const NEEDS_INPUT: StudioTool = 'task.needs_input';

/**
 * Tools a graph task never gets: what a delegated run is not offered, and the graph tools. The
 * task's own test run is the exception (K-258, K-265): its run opens and closes it
 * (`run.start`, `run.finish`).
 */
const NOT_FOR_TASKS: ReadonlySet<StudioTool> = new Set<StudioTool>([
  ...NOT_FOR_DELEGATES.filter((tool) => tool !== 'run.start' && tool !== 'run.finish'),
  ...CONVERSATION_ONLY_TOOLS.filter((tool) => tool !== 'plan.submit'),
  GRAPH_SUBMIT,
  NEEDS_INPUT,
]);

export interface CatalogDeps {
  agents: Pick<AgentService, 'load'>;
  /** Throws an AppError when the agent cannot run on this provider (runtime.prepare). */
  prepare(agentId: string, providerKind: ProviderKind): void;
  skills: Pick<SkillPort, 'get'>;
  tools: Pick<ToolCatalog, 'isAvailable'>;
  /** The registered environment's write permission; null when there is no such environment. */
  environment?: ((id: string) => { allowWrites: boolean } | null) | undefined;
  /** Whether a skill composition exists (package C); absent: none can be verified. */
  composition?: ((id: string) => boolean) | undefined;
  /**
   * K-330 (`STUDIO_GUARDS`): with guards off a planning task keeps its agent's execution tools
   * (#440 / K-312 stripping is a guard) and a writing data scope is not refused for the
   * environment's write switch. Absent = on.
   */
  guards?: (() => 'off' | 'on') | undefined;
}

export interface TaskCheck {
  issues: GraphIssue[];
  grantedTools: StudioTool[];
}

const detailOf = (text: string): string => text.slice(0, 300);

/** The catalogue checks of one task with its (possibly new) agent. */
export function checkTask(
  task: Pick<
    GraphTaskSpec,
    | 'id'
    | 'kind'
    | 'agentId'
    | 'requiredSkills'
    | 'requiredTools'
    | 'compositionId'
    | 'dataScope'
    | 'allowedContext'
  >,
  deps: CatalogDeps,
  providerKind: ProviderKind,
): TaskCheck {
  const issues: GraphIssue[] = [];
  const add = (code: GraphIssueCode, detail: string, severity: 'error' | 'warning' = 'error') =>
    issues.push({ code, severity, taskId: task.id, detail: detailOf(detail) });

  const agent = deps.agents.load(task.agentId);
  let allowed: readonly StudioTool[] = [];
  let usable = false;
  if (!agent) add('agent_missing', task.agentId);
  else {
    try {
      deps.prepare(task.agentId, providerKind);
      allowed = agent.definition.allowedTools;
      usable = true;
    } catch (err) {
      add('agent_unusable', err instanceof AppError ? err.message : task.agentId);
    }
  }

  const granted: StudioTool[] = [];
  if (usable) {
    // K-275: an agent that may ask (`user.ask`) is granted `task.needs_input` below; asking for
    // it by name is that same grant, not a tool outside the definition.
    const mayAsk = allowed.includes('user.ask') || allowed.includes(NEEDS_INPUT);
    // K-313: `user.ask` named by a task of an agent that may ask is the task's question,
    // `task.needs_input`: normalised with a warning, no new permission. An agent that may not ask
    // keeps the error (`tool_not_in_definition`).
    const asksByName = mayAsk && task.requiredTools.includes('user.ask');
    if (asksByName) add('tool_normalized', `user.ask → ${NEEDS_INPUT}`, 'warning');
    const required: readonly StudioTool[] = asksByName
      ? [
          ...new Set(
            task.requiredTools.map((tool): StudioTool =>
              tool === 'user.ask' ? NEEDS_INPUT : tool,
            ),
          ),
        ]
      : task.requiredTools;
    for (const tool of required)
      if (!allowed.includes(tool) && !(tool === NEEDS_INPUT && mayAsk))
        add('tool_not_in_definition', `${task.agentId}: ${tool}`);
    if (required.includes(NEEDS_INPUT) && mayAsk && !deps.tools.isAvailable(NEEDS_INPUT))
      add('tool_unavailable', NEEDS_INPUT);
    // #440 (K-312): an analysis, planning or reporting task gets the execution tools only by
    // name; otherwise it would count as an executor and end "no test run" (`no_test_run`).
    const planning = NON_EXECUTING_TASK_KINDS.includes(task.kind) && deps.guards?.() !== 'off';
    const base =
      required.length > 0
        ? allowed.filter((tool) => required.includes(tool))
        : planning
          ? allowed.filter((tool) => !EXECUTION_TOOLS.includes(tool))
          : allowed;
    for (const tool of base) {
      if (NOT_FOR_TASKS.has(tool)) {
        if (required.includes(tool) && tool !== NEEDS_INPUT)
          add('tool_unavailable', `${tool}: görev çalıştırmasında sunulmaz (alt ajan)`);
        continue;
      }
      if (!deps.tools.isAvailable(tool)) {
        if (required.includes(tool)) add('tool_unavailable', tool);
        continue;
      }
      // #425 (K-292): Jira is in a task's context only when `allowedContext.jiraIssue` says so;
      // otherwise its Jira tools are not given (the grant only narrows).
      if (tool.startsWith('jira.') && !task.allowedContext.jiraIssue) continue;
      granted.push(tool);
    }
    // K-246: the delegate-safe way to ask, only for an agent that may ask at all.
    if (mayAsk && deps.tools.isAvailable(NEEDS_INPUT)) granted.push(NEEDS_INPUT);
  }

  for (const name of task.requiredSkills) {
    const skill = deps.skills.get(name);
    if (!skill) add('skill_missing', name);
    else if (!skill.valid || skill.archived)
      add('skill_invalid', `${name}${skill.archived ? ' (arşivde)' : ''}`);
  }

  if (task.compositionId !== null && !(deps.composition?.(task.compositionId) ?? false))
    add('composition_missing', task.compositionId);

  if (task.dataScope !== null) {
    const environment = deps.environment?.(task.dataScope.environmentId) ?? null;
    if (!environment) add('environment_missing', task.dataScope.environmentId);
    else if (
      task.dataScope.access === 'write' &&
      !environment.allowWrites &&
      deps.guards?.() !== 'off'
    )
      add('data_scope_forbidden', `${task.dataScope.environmentId}: yazma izni yok`);
  }
  return { issues, grantedTools: granted };
}

/** Task fields the checks read; a stored `GraphTask` fits as well as a spec. */
type Checked = GraphTaskSpec | GraphTask;

export interface Assessment {
  issues: GraphIssue[];
  /** Tasks that cannot start: an error of their own or a dependency that cannot. */
  blocked: Set<string>;
  /** Tasks with an error of their own. */
  direct: Set<string>;
  granted: Map<string, StudioTool[]>;
  edges: GraphEdge[];
}

/** Shape + catalogue of the whole graph. `shapeOnly` errors (duplicates, size) are graph-wide. */
export function assessGraph(
  tasks: readonly Checked[],
  deps: CatalogDeps,
  policy: ParallelPolicy,
  providerKind: ProviderKind,
): Assessment {
  const issues = graphShapeIssues(tasks, policy.maxTasksPerGraph);
  const granted = new Map<string, StudioTool[]>();
  for (const task of tasks) {
    const check = checkTask(task, deps, providerKind);
    issues.push(...check.issues);
    granted.set(task.id, check.grantedTools);
  }
  const direct = new Set(
    issues.flatMap((issue) =>
      issue.severity === 'error' && issue.taskId !== null ? [issue.taskId] : [],
    ),
  );
  const blocked = unrunnableClosure(tasks, direct);
  for (const task of tasks)
    if (blocked.has(task.id) && !direct.has(task.id)) {
      const cause = task.dependsOn.find((dep) => blocked.has(dep)) ?? '';
      issues.push({
        code: 'dependency_unrunnable',
        severity: 'error',
        taskId: task.id,
        detail: cause,
      });
    }
  return { issues: issues.slice(0, 100), blocked, direct, granted, edges: edgesOf(tasks) };
}

/**
 * The tasks in an order that respects their dependencies (a dependency comes before its
 * dependents), graph order among the tasks that are free at the same time. Tasks on a cycle
 * (blocked anyway) follow in graph order.
 */
function dependencyOrder(tasks: readonly Checked[]): Checked[] {
  const ids = new Set(tasks.map((task) => task.id));
  const placed = new Set<string>();
  const order: Checked[] = [];
  let progress = true;
  while (progress && order.length < tasks.length) {
    progress = false;
    for (const task of tasks) {
      if (placed.has(task.id)) continue;
      if (task.dependsOn.some((dep) => dep !== task.id && ids.has(dep) && !placed.has(dep)))
        continue;
      placed.add(task.id);
      order.push(task);
      progress = true;
      // Back to the start: an earlier task in graph order freed by this one goes first.
      break;
    }
  }
  for (const task of tasks) if (!placed.has(task.id)) order.push(task);
  return order;
}

/**
 * Dependency edges, and the scheduler's order of the tasks that write the same data scope
 * (`data_scope`: consecutive writers, unless a dependency already orders them). QA #415: writers
 * are chained in dependency order, not in the order the model listed them: a writer listed
 * before a writer it depends on would otherwise wait for it (`data_scope`) while it waits for
 * the writer (`dependency`), and neither would ever start.
 */
export function edgesOf(tasks: readonly Checked[]): GraphEdge[] {
  const ids = new Set(tasks.map((task) => task.id));
  const edges: GraphEdge[] = [];
  for (const task of tasks)
    for (const dep of new Set(task.dependsOn))
      if (ids.has(dep) && dep !== task.id)
        edges.push({ from: dep, to: task.id, kind: 'dependency' });
  // #423 (K-291): writers are ordered by OVERLAP, as the engine's lock compares them: an unknown
  // account is the whole environment and overlaps every account of it. Each writer follows the
  // latest earlier writer of every overlapping key (one per key keeps the edges few; writers of
  // one key are chained already).
  const lastWriter = new Map<string, { id: string; scope: NonNullable<Checked['dataScope']> }>();
  for (const task of dependencyOrder(tasks)) {
    if (task.dataScope === null || task.dataScope.access !== 'write') continue;
    const scope = task.dataScope;
    for (const before of lastWriter.values())
      if (scopesOverlap(before.scope, scope) && !task.dependsOn.includes(before.id))
        edges.push({ from: before.id, to: task.id, kind: 'data_scope' });
    lastWriter.set(dataScopeKey(scope), { id: task.id, scope });
  }
  return edges.slice(0, 500);
}

/** Graph-wide shape errors: the graph cannot even be stored (task ids are its keys). */
export function fatalShapeIssues(issues: readonly GraphIssue[]): GraphIssue[] {
  return issues.filter(
    (issue) =>
      issue.code === 'duplicate_task' ||
      issue.code === 'too_many_tasks' ||
      issue.code === 'empty_graph',
  );
}
