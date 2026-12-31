/**
 * FAZ 8 package A (K-250, K-251): task graphs, wired. One call in the composition root
 * (`app.ts`): registers the graph tools (K-162 module), hands the runtime the graph task
 * questions (K-246) and closes the graphs an earlier process was driving.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { ParallelPolicy, PinnedSkill } from '@studio/contracts';
import type { AgentSystem } from '../agents/index.ts';
import type { EventBus } from '../events/bus.ts';
import type { Execution } from '../execution/index.ts';
import type { GraphKnowledgePort } from '../knowledge/flow.ts';
import type { Logger } from '../logger.ts';
import { GraphScheduler } from './scheduler.ts';
import type { GraphExecutionPort } from './scheduler.ts';
import { GraphStore } from './store.ts';
import { graphToolModule } from './tools.ts';

export { resolveParallelPolicy } from './policy.ts';

export interface GraphSystemOptions {
  sqlite: BetterSqlite3.Database;
  agents: AgentSystem;
  bus: EventBus;
  logger: Logger;
  /** The policy in force; `resolveParallelPolicy` with the server's limits. */
  policy: () => ParallelPolicy;
  /**
   * The execution engine: data scope environments, environment questions, and (FAZ 8 package G,
   * K-265) the task's own test runs, the data-scope lock and the cascading cancel.
   */
  execution?: Pick<Execution, 'environments' | 'tools' | 'runs' | 'store'> | null | undefined;
  /** Package C: whether a skill composition exists (absent: none can be verified yet). */
  composition?: ((id: string) => boolean) | undefined;
  /** Package C (K-265): pins a composition's SKILL.md for a task's run. */
  pinComposition?: ((id: string) => PinnedSkill) | undefined;
  /** FAZ 8 §9 (K-255): the knowledge flow's graph briefing; null while knowledge is off. */
  knowledge?: (() => GraphKnowledgePort | null) | undefined;
  /** K-352: how long a skill-mode `task.needs_input` waits in its call (ms); absent = 0. */
  askWaitMs?: (() => number) | undefined;
}

export interface GraphSystem {
  readonly store: GraphStore;
  readonly scheduler: GraphScheduler;
  dispose(): void;
}

/** The engine's side the scheduler uses (package G, `execution/engine-api.ts`). */
function executionPort(execution: Pick<Execution, 'runs' | 'store'>): GraphExecutionPort {
  const { runs, store } = execution;
  return {
    tryAcquireDataScope: (binding) => runs.tryAcquireDataScope(binding),
    acquireDataScope: (binding, signal) => runs.acquireDataScope(binding, signal),
    releaseDataScope: (binding) => runs.releaseDataScope(binding),
    cancelGraph: (graphId, options) => runs.cancelGraph(graphId, options),
    graphRuns: (graphId, graphTaskId) => runs.graphRuns(graphId, graphTaskId),
    run: (runId) => store.getRun(runId),
    evidence: (runId, max) => store.evidenceSummary(runId, max),
    graphSecretNames: (graphId, conversationId) => runs.graphSecretNames(graphId, conversationId),
    forgetGraphSecrets: (graphId) => runs.forgetGraphSecrets(graphId),
    coveredRequirements: (runId) => runs.coveredRequirements?.(runId) ?? [],
  };
}

export function createGraphSystem(options: GraphSystemOptions): GraphSystem {
  const { agents, execution } = options;
  const store = new GraphStore(options.sqlite);
  const scheduler = new GraphScheduler({
    store,
    runtime: agents.runtime,
    agents: agents.service,
    skills: agents.skillPort,
    tools: agents.tools,
    questions: agents.questions,
    bus: options.bus,
    logger: options.logger,
    policy: options.policy,
    planning: agents.orchestrator.planning,
    askWaitMs: options.askWaitMs,
    environment: execution
      ? (id) => {
          try {
            return { allowWrites: execution.environments.get(id).allowWrites };
          } catch {
            return null;
          }
        }
      : undefined,
    checkEnvironment: execution
      ? (url, work) => execution.tools.checkEnvironment(url, work)
      : undefined,
    composition: options.composition,
    pinComposition: options.pinComposition,
    knowledge: options.knowledge,
    runAgent: (runId) => agents.runs.get(runId)?.agentId ?? null,
    runOutput: (runId) => agents.runs.get(runId)?.output ?? null,
    // #425 (K-292): `allowedContext.testPlanDraftId`: only a plan draft of the same conversation.
    planDraft: (conversationId, draftId) => {
      try {
        const draft = agents.drafts.get(draftId);
        return draft.kind === 'plan' && draft.conversationId === conversationId
          ? draft.content
          : null;
      } catch {
        return null;
      }
    },
    execution: execution ? executionPort(execution) : null,
  });
  // K-265: a task shows its own test run as soon as it opens, and its verdict once it ended.
  const unsubscribeRuns = execution
    ? options.bus.subscribe((event) => {
        if (event.type === 'run.created') scheduler.runChanged(event.payload.runId, null);
        else if (event.type === 'run.state')
          scheduler.runChanged(event.payload.runId, event.payload.state);
      })
    : () => {};
  // #423 (K-291): a task's run waiting in the engine for its data-scope lock shows it.
  const unsubscribeScopes = execution
    ? execution.runs.onDataScopeWait((graphId, taskId, waiting) =>
        scheduler.dataScopeWait(graphId, taskId, waiting),
      )
    : () => {};
  const unsubscribe = (): void => {
    unsubscribeRuns();
    unsubscribeScopes();
  };
  agents.registerToolModule(graphToolModule(scheduler));
  agents.runtime.useGraphQuestions(scheduler);
  const recovered = scheduler.recover();
  if (recovered > 0)
    options.logger.warn({ recovered }, 'task graphs interrupted by the previous shutdown');
  return { store, scheduler, dispose: unsubscribe };
}
