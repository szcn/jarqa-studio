/**
 * FAZ 8 E (K-256): the ports backed by what is on `main`: agent runs (`RunsStore`), test runs
 * and their live browser (`Execution`), and two read-only counts on the execution tables.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { RunsStore } from '../agents/runs-store.ts';
import type { EventStore } from '../db/events-store.ts';
import type { Execution } from '../execution/index.ts';
import type { ConversationEvents, LiveTestRun, RunSignals, RunSource } from './ports.ts';

export function storeRunSource(
  sqlite: BetterSqlite3.Database,
  agentRuns: RunsStore,
  execution: Execution,
): RunSource {
  const evidenceCount = sqlite.prepare('SELECT count(*) AS n FROM evidence WHERE run_id = ?');
  const lastAction = sqlite.prepare(
    `SELECT kind FROM run_steps WHERE run_id = ? AND kind IN ('browser', 'http')
     ORDER BY idx DESC LIMIT 1`,
  );
  return {
    agentRun: (id) => agentRuns.get(id),
    testRun(id): LiveTestRun | undefined {
      const run = execution.store.getRun(id);
      if (!run) return undefined;
      let browser: LiveTestRun['browser'] = { open: false, frameSequence: null };
      try {
        const frame = execution.runs.detail(id).frame;
        if (frame) browser = { open: frame.browserOpen, frameSequence: frame.sequence };
      } catch {
        // The run went away between the two reads: no browser.
      }
      return {
        run,
        evidenceCount: (evidenceCount.get(id) as { n: number }).n,
        browser,
      };
    },
    signals(testRunId): RunSignals | undefined {
      const run = execution.store.getRun(testRunId);
      if (!run) return undefined;
      const kind = (lastAction.get(testRunId) as { kind: 'browser' | 'http' } | undefined)?.kind;
      const failed = execution.store.listAssertions(testRunId, { status: 'failed', limit: 1 })[0];
      return {
        state: run.state,
        result: run.result,
        lastActionKind: kind ?? null,
        failedAssertion: failed ? { caseId: failed.caseId, assertionId: failed.id } : null,
      };
    },
  };
}

export function logConversationEvents(store: EventStore): ConversationEvents {
  return {
    latest: (conversationId, types, limit) => store.latestOfTypes(conversationId, types, limit),
  };
}
