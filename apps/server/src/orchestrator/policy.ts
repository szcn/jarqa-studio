/**
 * FAZ 8 §4 (K-250): the parallel execution policy this server really applies. The scheduler reads
 * its limits only from here (`GET /api/graph-policy` shows the same object); nothing in the
 * scheduler is a hard-coded ceiling.
 *
 * Each limit is the contract default narrowed by what the server can actually serve:
 * - `maxConcurrentTasks`: never more than the agent runtime's run slots (`STUDIO_MAX_AGENT_RUNS`);
 *   a task run is one of those slots.
 * - `maxConcurrentExecutors`: never more than the execution engine's live runs
 *   (`STUDIO_MAX_TEST_RUNS`).
 * - `maxLiveRunsPerConversation`, `maxConcurrentExecutors`: what the execution engine really
 *   allows (`execution.runs.parallelLimits()`, package G, K-259: measured defaults 2 and 2,
 *   `STUDIO_MAX_*`). Each executor task opens its own test run (K-258, K-265).
 */
import { DEFAULT_PARALLEL_POLICY, ParallelPolicy } from '@studio/contracts';

export interface PolicyLimits {
  /** The agent runtime's concurrent run slots. */
  maxAgentRuns?: number | undefined;
  /** The execution engine's concurrent live test runs. */
  maxTestRuns?: number | undefined;
  /** Live test runs the engine allows in one conversation (`parallelLimits()`; absent: 1). */
  maxLiveRunsPerConversation?: number | undefined;
  /** Graph tasks the engine lets hold a live run at once (`parallelLimits()`). */
  maxConcurrentExecutors?: number | undefined;
  /** Explicit values (tests, a later configuration); still narrowed by the server limits. */
  overrides?: Partial<Omit<ParallelPolicy, 'isolation'>> | undefined;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Math.floor(value)));

export function resolveParallelPolicy(limits: PolicyLimits = {}): ParallelPolicy {
  const wanted = { ...DEFAULT_PARALLEL_POLICY, ...limits.overrides };
  const cap = (value: number, server: number | undefined): number =>
    clamp(server !== undefined ? Math.min(value, server) : value, 1, 8);
  return ParallelPolicy.parse({
    ...wanted,
    maxConcurrentTasks: cap(wanted.maxConcurrentTasks, limits.maxAgentRuns),
    // The engine's own ceiling when it gives one (it applies it too: `executor_limit`).
    maxConcurrentExecutors: cap(
      limits.overrides?.maxConcurrentExecutors ??
        limits.maxConcurrentExecutors ??
        wanted.maxConcurrentExecutors,
      limits.maxTestRuns,
    ),
    maxLiveRunsPerConversation: cap(
      limits.overrides?.maxLiveRunsPerConversation ?? limits.maxLiveRunsPerConversation ?? 1,
      limits.maxTestRuns,
    ),
    isolation: DEFAULT_PARALLEL_POLICY.isolation,
  });
}

/** Executor tasks of one graph that may run at once under this policy. */
export function executorSlots(policy: ParallelPolicy): number {
  return Math.max(1, Math.min(policy.maxConcurrentExecutors, policy.maxLiveRunsPerConversation));
}
