/**
 * FAZ 8 E (K-256): what the Workspace Agent and the live graph view read. Read-only ports, so the
 * module runs on `main` before package A's graph store exists and its tests use fakes.
 */
import type { AgentRun, ExecutionEvent, TaskGraph, TestRun } from '@studio/contracts';

/**
 * Package A's graph store, read side. EXPECTED SIGNATURE for A's implementation (wire it with
 * `WorkspaceView.useGraphs(reader)` in `app.ts`):
 *
 * - `get(graphId)`: the graph exactly as `GET /api/graphs/:id` answers it (`TaskGraph`, tasks in
 *   spec order), or `undefined` when unknown.
 * - `latestForConversation(conversationId)`: the conversation's newest graph (by `createdAt`),
 *   or `undefined`.
 *
 * Both are synchronous (SQLite reads). Until A merges, `NO_GRAPHS` answers "no graph": the live
 * endpoint is a 404 and the view rules never see a graph. Nothing is invented.
 */
export interface GraphReader {
  get(graphId: string): TaskGraph | undefined;
  latestForConversation(conversationId: string): TaskGraph | undefined;
}

export const NO_GRAPHS: GraphReader = {
  get: () => undefined,
  latestForConversation: () => undefined,
};

/** The agent-run fields the live view reads (`RunsStore.get`). */
export type LiveAgentRun = Pick<
  AgentRun,
  'id' | 'status' | 'toolCalls' | 'startedAt' | 'finishedAt'
>;

/** A test run as the live view needs it. */
export interface LiveTestRun {
  run: Pick<TestRun, 'id' | 'state' | 'result' | 'currentStep'>;
  /** Evidence records of this run only (K-245 `per_run`). */
  evidenceCount: number;
  /** Open browser context and the sequence of its newest frame (`GET /api/test-runs/:id/frame`). */
  browser: { open: boolean; frameSequence: number | null };
}

/** What the view rules ask of a test run. */
export interface RunSignals {
  state: TestRun['state'];
  result: TestRun['result'];
  /** Kind of the run's newest `browser` / `http` step; null before the first. */
  lastActionKind: 'browser' | 'http' | null;
  /** The run's first failed assertion; null when none failed. */
  failedAssertion: { caseId: string; assertionId: string } | null;
}

/** Agent runs and test runs, from the stores on `main`. */
export interface RunSource {
  agentRun(id: string): LiveAgentRun | undefined;
  testRun(id: string): LiveTestRun | undefined;
  signals(testRunId: string): RunSignals | undefined;
}

/** The persistent event log, read side (`EventStore.latestOfTypes`). */
export interface ConversationEvents {
  /** The conversation's newest events of these types, oldest first. */
  latest(conversationId: string, types: readonly string[], limit: number): ExecutionEvent[];
}
