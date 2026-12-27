/**
 * FAZ 8 §12 (migration 0018): review reports. The report body is stored as JSON and validated
 * against the contract on every read; the queried fields are columns.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { ReviewReport } from '@studio/contracts';

type Row = Record<string, unknown>;

export class ReviewStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  insert(report: ReviewReport, clientRequestId: string | null): void {
    this.#db
      .prepare(
        `INSERT INTO review_reports (id, test_run_id, conversation_id, graph_id, graph_task_id,
           reviewer_agent_id, reviewer_agent_run_id, round, status, verdict, client_request_id,
           report_json, created_at, submitted_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.id,
        report.testRunId,
        report.conversationId,
        report.graphId,
        report.graphTaskId,
        report.reviewerAgentId,
        report.reviewerAgentRunId,
        report.round,
        report.status,
        report.verdict,
        clientRequestId,
        JSON.stringify(ReviewReport.parse(report)),
        report.createdAt,
        report.submittedAt,
        new Date().toISOString(),
      );
  }

  update(report: ReviewReport): void {
    this.#db
      .prepare(
        `UPDATE review_reports SET reviewer_agent_run_id = ?, status = ?, verdict = ?,
           report_json = ?, submitted_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        report.reviewerAgentRunId,
        report.status,
        report.verdict,
        JSON.stringify(ReviewReport.parse(report)),
        report.submittedAt,
        new Date().toISOString(),
        report.id,
      );
  }

  get(id: string): ReviewReport | undefined {
    const row = this.#db.prepare('SELECT report_json FROM review_reports WHERE id = ?').get(id) as
      Row | undefined;
    return row ? toReport(row) : undefined;
  }

  /** Newest first. */
  listByRun(testRunId: string): ReviewReport[] {
    return (
      this.#db
        .prepare(
          'SELECT report_json FROM review_reports WHERE test_run_id = ? ORDER BY created_at DESC, rowid DESC',
        )
        .all(testRunId) as Row[]
    ).map(toReport);
  }

  byClientRequest(testRunId: string, clientRequestId: string): ReviewReport | undefined {
    const row = this.#db
      .prepare(
        'SELECT report_json FROM review_reports WHERE test_run_id = ? AND client_request_id = ?',
      )
      .get(testRunId, clientRequestId) as Row | undefined;
    return row ? toReport(row) : undefined;
  }

  /** The running report the agent run works on, for this test run (or any run when omitted). */
  runningFor(agentRunId: string, testRunId?: string): ReviewReport | undefined {
    const row = this.#db
      .prepare(
        `SELECT report_json FROM review_reports WHERE reviewer_agent_run_id = ? AND status = 'running'
           AND (? IS NULL OR test_run_id = ?) ORDER BY created_at DESC LIMIT 1`,
      )
      .get(agentRunId, testRunId ?? null, testRunId ?? null) as Row | undefined;
    return row ? toReport(row) : undefined;
  }

  /** #428: reports with a re-verification still `requested` or `running` (any report status). */
  withLiveReverify(): ReviewReport[] {
    return (
      this.#db
        .prepare(
          `SELECT report_json FROM review_reports WHERE EXISTS (
             SELECT 1 FROM json_each(report_json, '$.reverify')
             WHERE json_extract(value, '$.status') IN ('requested', 'running'))`,
        )
        .all() as Row[]
    ).map(toReport);
  }

  running(): ReviewReport[] {
    return (
      this.#db
        .prepare("SELECT report_json FROM review_reports WHERE status = 'running'")
        .all() as Row[]
    ).map(toReport);
  }
}

function toReport(row: Row): ReviewReport {
  return ReviewReport.parse(JSON.parse(row.report_json as string));
}
