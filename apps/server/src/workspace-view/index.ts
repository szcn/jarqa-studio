/**
 * FAZ 8 package E (K-256): Dynamic Workspace Intelligence, server side.
 *
 * - §11 `GET /api/graphs/:id/live` → `GraphLiveView` (`live.ts`).
 * - §10 `GET /api/conversations/:id/workspace-view` → `WorkspaceViewSuggestion` and the ephemeral
 *   `workspace.view.suggested` event (`agent.ts`, `rules.ts`).
 *
 * Graphs come from package A through `GraphReader` (`ports.ts`); until it is wired the module
 * answers "no graph" (`NO_GRAPHS`).
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { GraphLiveView, WorkspaceViewSuggestion } from '@studio/contracts';
import type { RunsStore } from '../agents/runs-store.ts';
import type { EventStore } from '../db/events-store.ts';
import type { EventBus } from '../events/bus.ts';
import type { Execution } from '../execution/index.ts';
import type { Logger } from '../logger.ts';
import { WorkspaceAgent } from './agent.ts';
import { buildGraphLiveView } from './live.ts';
import { NO_GRAPHS } from './ports.ts';
import type { ConversationEvents, GraphReader, RunSource } from './ports.ts';
import { logConversationEvents, storeRunSource } from './sources.ts';

export type { GraphReader, RunSource, ConversationEvents } from './ports.ts';
export { NO_GRAPHS } from './ports.ts';

export interface WorkspaceView {
  /** The live view of a graph; undefined when the graph is unknown. */
  live(graphId: string): GraphLiveView | undefined;
  suggestion(conversationId: string): WorkspaceViewSuggestion;
  /** Package A wires its graph store here; `null` goes back to "no graph". */
  useGraphs(reader: GraphReader | null): void;
  dispose(): void;
}

export interface WorkspaceViewOptions {
  bus: EventBus;
  logger: Logger;
  /** Defaults to the stores on `main`; tests may give fakes. */
  runs: RunSource;
  events: ConversationEvents;
  graphs?: GraphReader;
  now?: () => number;
}

export function createWorkspaceViewWith(options: WorkspaceViewOptions): WorkspaceView {
  let graphs: GraphReader = options.graphs ?? NO_GRAPHS;
  const now = options.now ?? Date.now;
  const agent = new WorkspaceAgent({
    bus: options.bus,
    events: options.events,
    runs: options.runs,
    graphs: () => graphs,
    logger: options.logger,
    now,
  });
  return {
    live(graphId) {
      const graph = graphs.get(graphId);
      return graph ? buildGraphLiveView(graph, options.runs, new Date(now())) : undefined;
    },
    suggestion: (conversationId) => agent.suggestion(conversationId),
    useGraphs(reader) {
      graphs = reader ?? NO_GRAPHS;
    },
    dispose: () => agent.dispose(),
  };
}

/** Wired to the stores of one app instance. */
export function createWorkspaceView(options: {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  eventStore: EventStore;
  agentRuns: RunsStore;
  execution: Execution;
  logger: Logger;
}): WorkspaceView {
  return createWorkspaceViewWith({
    bus: options.bus,
    logger: options.logger,
    runs: storeRunSource(options.sqlite, options.agentRuns, options.execution),
    events: logConversationEvents(options.eventStore),
  });
}
