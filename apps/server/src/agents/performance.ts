/**
 * FAZ 8 §6 (package B, K-252): an agent's VERIFIED past performance, as counts only (K-045: no
 * score, no rating, no estimate). Everything is read from what really happened and was stored:
 *
 *  - runs: `agent_runs` of the agent that ended (a run still going is not counted yet);
 *  - cases: the agent's own test cases (`test_cases.agent_id`) with an engine result. Model-free
 *    replays (`source_case_id`) are the engine's, not the agent's, and are left out; `skipped` and
 *    `cancelled` are not results of the agent's work. `retracted` counts the failures the agent or
 *    the user withdrew as a wrong expectation (K-057, classification `test_error`); such a case
 *    also counts as `inconclusive`, the result the engine gave it;
 *  - reviews: the independent reviewer's per-case verdicts (§12) on those cases, from the newest
 *    submitted report of each test run. Read only when the review table exists (package F); a
 *    server without it has no reviews, so the counts are zero, never guessed.
 *
 * `window.from` is the earliest of those records (null without any), `window.to` the time of the
 * answer. `medianDurationMs` is the median wall time of the completed runs (null without one).
 */
import type BetterSqlite3 from 'better-sqlite3';
import { z } from 'zod';
import { CaseReviewVerdict, Id } from '@studio/contracts';
import type { AgentPerformance } from '@studio/contracts';

/** The part of a stored review report (`ReviewReport.cases`) the counts read. */
const ReportCases = z.object({
  cases: z.array(z.object({ caseId: Id, verdict: CaseReviewVerdict })),
});

const CASE_RESULTS = ['passed', 'failed', 'inconclusive', 'blocked', 'error'] as const;
type CaseResult = (typeof CASE_RESULTS)[number];

/** True when the performance holds no record at all (the UI shows "henüz veri yok"). */
export function isEmptyPerformance(performance: AgentPerformance): boolean {
  return (
    performance.runs.total === 0 &&
    performance.cases.total === 0 &&
    performance.reviews.confirmed +
      performance.reviews.disputed +
      performance.reviews.inconclusive ===
      0
  );
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Math.max(0, Math.round(value));
}

/** Read-only queries over the stored runs; one per app instance. */
export class AgentHistory {
  readonly #sqlite: BetterSqlite3.Database;
  #reviewTable: boolean | null = null;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  /** Whether the review reports table exists (package F's migration); checked once it does. */
  #hasReviews(): boolean {
    if (this.#reviewTable === true) return true;
    const row = this.#sqlite
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('review_reports') as { found: number } | undefined;
    // A missing table is looked up again next time: the migration may run after this store.
    this.#reviewTable = row !== undefined;
    return this.#reviewTable;
  }

  performance(agentId: string, now: Date = new Date()): AgentPerformance {
    const runs = { total: 0, completed: 0, failed: 0, cancelled: 0, interrupted: 0 };
    const runRows = this.#sqlite
      .prepare(
        `SELECT status, COUNT(*) AS n, MIN(started_at) AS first FROM agent_runs
         WHERE agent_id = ? AND status <> 'running' GROUP BY status`,
      )
      .all(agentId) as Array<{ status: string; n: number; first: string }>;
    let from: string | null = null;
    const earliest = (at: string | null): void => {
      if (at !== null && (from === null || at < from)) from = at;
    };
    for (const row of runRows) {
      if (
        row.status === 'completed' ||
        row.status === 'failed' ||
        row.status === 'cancelled' ||
        row.status === 'interrupted'
      ) {
        runs[row.status] += row.n;
        runs.total += row.n;
        earliest(row.first);
      }
    }

    const durations = (
      this.#sqlite
        .prepare(
          `SELECT started_at, finished_at FROM agent_runs
           WHERE agent_id = ? AND status = 'completed' AND finished_at IS NOT NULL`,
        )
        .all(agentId) as Array<{ started_at: string; finished_at: string }>
    )
      .map((row) => Date.parse(row.finished_at) - Date.parse(row.started_at))
      .filter((ms) => Number.isFinite(ms) && ms >= 0);

    const cases = {
      total: 0,
      passed: 0,
      failed: 0,
      inconclusive: 0,
      blocked: 0,
      error: 0,
      retracted: 0,
    };
    const caseRows = this.#sqlite
      .prepare(
        `SELECT result, COUNT(*) AS n, MIN(COALESCE(started_at, finished_at)) AS first,
                SUM(CASE WHEN verification_json IS NOT NULL AND json_valid(verification_json)
                          AND json_extract(verification_json, '$.classification') = 'test_error'
                         THEN 1 ELSE 0 END) AS retracted
         FROM test_cases
         WHERE agent_id = ? AND source_case_id IS NULL AND result IS NOT NULL
         GROUP BY result`,
      )
      .all(agentId) as Array<{
      result: string;
      n: number;
      first: string | null;
      retracted: number;
    }>;
    for (const row of caseRows) {
      if (!(CASE_RESULTS as readonly string[]).includes(row.result)) continue;
      cases[row.result as CaseResult] += row.n;
      cases.total += row.n;
      cases.retracted += row.retracted;
      earliest(row.first);
    }

    const reviews = { confirmed: 0, disputed: 0, inconclusive: 0 };
    if (cases.total > 0 && this.#hasReviews()) {
      const own = new Set(
        (
          this.#sqlite
            .prepare(
              `SELECT id FROM test_cases
               WHERE agent_id = ? AND source_case_id IS NULL AND result IS NOT NULL`,
            )
            .all(agentId) as Array<{ id: string }>
        ).map((row) => row.id),
      );
      const reports = this.#sqlite
        .prepare(
          `SELECT r.test_run_id AS run, r.report_json AS json, r.created_at AS at
           FROM review_reports r
           WHERE r.status = 'submitted'
             AND r.test_run_id IN (SELECT DISTINCT run_id FROM test_cases WHERE agent_id = ?)
           ORDER BY r.test_run_id, r.round DESC, r.created_at DESC`,
        )
        .all(agentId) as Array<{ run: string; json: string; at: string }>;
      const seenRun = new Set<string>();
      for (const report of reports) {
        // The newest submitted round of a run is its review; earlier rounds were superseded.
        if (seenRun.has(report.run)) continue;
        seenRun.add(report.run);
        let parsed: unknown;
        try {
          parsed = JSON.parse(report.json);
        } catch {
          continue;
        }
        const body = ReportCases.safeParse(parsed);
        if (!body.success) continue;
        for (const review of body.data.cases)
          if (own.has(review.caseId)) reviews[review.verdict] += 1;
      }
    }

    return {
      agentId,
      window: { from, to: now.toISOString() },
      runs,
      cases,
      reviews,
      medianDurationMs: median(durations),
    };
  }

  /** The registered environment's write permission; null when there is no such environment. */
  environment(id: string): { allowWrites: boolean } | null {
    const row = this.#sqlite
      .prepare('SELECT allow_writes FROM environments WHERE id = ?')
      .get(id) as { allow_writes: number } | undefined;
    return row === undefined ? null : { allowWrites: row.allow_writes === 1 };
  }

  /** Whether any registered environment allows writes. */
  anyWritableEnvironment(): boolean {
    return (
      this.#sqlite
        .prepare('SELECT 1 AS found FROM environments WHERE allow_writes = 1 LIMIT 1')
        .get() !== undefined
    );
  }
}
