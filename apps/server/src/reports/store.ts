/**
 * SQLite side of FAZ 6: run snapshots, recorded definition contents, case result history,
 * narratives and the run list query. Read-only towards the execution tables: it never writes
 * to `test_runs`, `test_cases`, `run_steps`, `assertions` or `evidence`.
 */
import { createHash } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import { RUN_TERMINAL_STATES } from '@studio/contracts';
import type {
  AssertionStatus,
  DefectReport,
  FailureVerification,
  StepStatus,
  TestCase,
  TestPlan,
  TestResult,
  TestRunFacets,
  TestRunListQuery,
} from '@studio/contracts';
import { visibleRuns } from '../identity/ownership.ts';
import type { Viewer } from '../identity/ownership.ts';

/** One run's cases with what `unsoundPass` reads (`ReportStore.caseCheckInputs`). */
export interface CaseCheckInput {
  cases: { id: string; state: TestCase['state']; result: TestResult | null }[];
  /** By case id. */
  steps: Map<string, { id: string; index: number; status: StepStatus; error: string | null }[]>;
  /** By case id. */
  assertions: Map<
    string,
    {
      stepId: string;
      status: AssertionStatus;
      source: 'deterministic' | 'ai_judgement';
      evidenceIds: string[];
    }[]
  >;
  /** Ids of the run's evidence records. */
  evidence: Set<string>;
}

/** An ISO-8601 instant in the one form the database stores (`toISOString()`). */
export function isoInstant(value: string): string {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? value : new Date(time).toISOString();
}

const TERMINAL_SQL = RUN_TERMINAL_STATES.map((state) => `'${state}'`).join(', ');

type Row = Record<string, unknown>;
type Value = string | number | null;

const text = (value: unknown): string | null => (value as string | null) ?? null;
const parse = <T>(value: unknown): T | null => {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(value as string) as T;
  } catch {
    return null;
  }
};

export function sha256Of(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Search key: case-insensitive and Turkish-aware. `İ`/`I`/`ı`/`i` fold to `i` and letters with
 * diacritics to their bare form (`ç`→`c`, `ğ`→`g`, `ö`→`o`, `ş`→`s`, `ü`→`u`), both in the stored
 * text and in the query, so "İLAN", "ilan" and "ılan" find each other.
 */
export function foldText(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replaceAll('ı', 'i')
    .replace(/\s+/g, ' ');
}

export interface SnapshotRow {
  runId: string;
  capturedAt: string;
  task: string;
  title: string;
  environmentJson: string;
  browserJson: string;
  limitsJson: string;
  providerKind: string | null;
  model: string | null;
  planDraftId: string | null;
  planIteration: number | null;
  plan: TestPlan | null;
  planCapturedAt: string | null;
  planPhase: 'at_start' | 'at_finish' | null;
  inheritedFrom: string | null;
  finalizedAt: string | null;
}

export interface DefinitionFileRef {
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface DefinitionRow {
  runId: string;
  kind: 'agent' | 'skill';
  name: string;
  /** '' when the skill is run-scoped, and for agent rows. */
  agentId: string;
  title: string | null;
  version: string | null;
  revision: number | null;
  sha256: string | null;
  sizeBytes: number | null;
  files: DefinitionFileRef[];
  recorded: boolean;
  capturedAt: string | null;
}

export interface HistoryRow {
  id: number;
  caseId: string;
  at: string;
  cause: 'closed' | 'verified' | 'retracted' | 'defect_reported' | 'updated';
  fromResult: TestResult | null;
  toResult: TestResult | null;
  fromReason: string | null;
  toReason: string | null;
  fromVerification: FailureVerification | null;
  toVerification: FailureVerification | null;
  fromDefect: DefectReport | null;
  toDefect: DefectReport | null;
}

export interface NarrativeRow {
  runId: string;
  status: 'generating' | 'ready' | 'failed' | 'provider_unavailable';
  providerKind: string | null;
  model: string | null;
  contentJson: string | null;
  droppedStatements: number;
  basisHash: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface PlanDraftRow {
  draftId: string;
  iteration: number;
  content: string;
  updatedAt: string;
}

function toDefinition(row: Row): DefinitionRow {
  return {
    runId: row.run_id as string,
    kind: row.kind as DefinitionRow['kind'],
    name: row.name as string,
    agentId: row.agent_id as string,
    title: text(row.title),
    version: text(row.version),
    revision: (row.revision as number | null) ?? null,
    sha256: text(row.sha256),
    sizeBytes: (row.size_bytes as number | null) ?? null,
    files: parse<DefinitionFileRef[]>(row.files_json) ?? [],
    recorded: row.recorded === 1,
    capturedAt: text(row.captured_at),
  };
}

export class InvalidCursorError extends Error {
  override name = 'InvalidCursorError';
}

function encodeCursor(createdAt: string, rowid: number): string {
  return Buffer.from(JSON.stringify([createdAt, rowid]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; rowid: number } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      !Number.isNaN(Date.parse(value[0])) &&
      Number.isSafeInteger(value[1])
    )
      return { createdAt: value[0], rowid: value[1] as number };
  } catch {
    // fall through
  }
  throw new InvalidCursorError('cursor');
}

export class ReportStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
    sqlite.function('studio_fold', { deterministic: true }, (value: unknown) =>
      typeof value === 'string' ? foldText(value) : null,
    );
  }

  #all(sql: string, ...params: Value[]): Row[] {
    return this.#sqlite.prepare(sql).all(...params) as Row[];
  }

  #get(sql: string, ...params: Value[]): Row | undefined {
    return this.#sqlite.prepare(sql).get(...params) as Row | undefined;
  }

  #run(sql: string, ...params: Value[]): number {
    return this.#sqlite.prepare(sql).run(...params).changes;
  }

  transaction<T>(fn: () => T): T {
    return this.#sqlite.transaction(fn)();
  }

  /* ------------------------------ blobs ------------------------------ */

  /** Stores the content once per hash and returns its hash and size. */
  putBlob(content: string): { sha256: string; sizeBytes: number } {
    const sha256 = sha256Of(content);
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    this.#run(
      'INSERT OR IGNORE INTO definition_blobs (sha256, content, size_bytes, created_at) VALUES (?, ?, ?, ?)',
      sha256,
      content,
      sizeBytes,
      new Date().toISOString(),
    );
    return { sha256, sizeBytes };
  }

  getBlob(sha256: string): string | undefined {
    return this.#get('SELECT content FROM definition_blobs WHERE sha256 = ?', sha256)?.content as
      string | undefined;
  }

  /* ------------------------------ snapshots ------------------------------ */

  insertSnapshot(row: SnapshotRow): boolean {
    return (
      this.#run(
        `INSERT OR IGNORE INTO run_snapshots (run_id, captured_at, task, title, environment_json,
           browser_json, limits_json, provider_kind, model, plan_draft_id, plan_iteration, plan_json,
           plan_captured_at, plan_phase, inherited_from, finalized_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.runId,
        row.capturedAt,
        row.task,
        row.title,
        row.environmentJson,
        row.browserJson,
        row.limitsJson,
        row.providerKind,
        row.model,
        row.planDraftId,
        row.planIteration,
        row.plan === null ? null : JSON.stringify(row.plan),
        row.planCapturedAt,
        row.planPhase,
        row.inheritedFrom,
        row.finalizedAt,
      ) > 0
    );
  }

  getSnapshot(runId: string): SnapshotRow | undefined {
    const row = this.#get('SELECT * FROM run_snapshots WHERE run_id = ?', runId);
    if (!row) return undefined;
    return {
      runId,
      capturedAt: row.captured_at as string,
      task: row.task as string,
      title: row.title as string,
      environmentJson: row.environment_json as string,
      browserJson: row.browser_json as string,
      limitsJson: row.limits_json as string,
      providerKind: text(row.provider_kind),
      model: text(row.model),
      planDraftId: text(row.plan_draft_id),
      planIteration: (row.plan_iteration as number | null) ?? null,
      plan: parse<TestPlan>(row.plan_json),
      planCapturedAt: text(row.plan_captured_at),
      planPhase: text(row.plan_phase) as SnapshotRow['planPhase'],
      inheritedFrom: text(row.inherited_from),
      finalizedAt: text(row.finalized_at),
    };
  }

  /**
   * Completes a snapshot that is not finalized yet: fills what was unknown at the start (the
   * model, a plan submitted while the run was live) and locks the row. Never overwrites a value.
   */
  finalizeSnapshot(
    runId: string,
    fill: {
      providerKind: string | null;
      model: string | null;
      plan: { draftId: string; iteration: number; plan: TestPlan; capturedAt: string } | null;
    },
    at: string,
  ): void {
    this.#run(
      `UPDATE run_snapshots SET
         provider_kind = COALESCE(provider_kind, ?),
         model = COALESCE(model, ?),
         plan_phase = CASE WHEN plan_json IS NULL AND ? IS NOT NULL THEN 'at_finish' ELSE plan_phase END,
         plan_draft_id = CASE WHEN plan_json IS NULL THEN ? ELSE plan_draft_id END,
         plan_iteration = CASE WHEN plan_json IS NULL THEN ? ELSE plan_iteration END,
         plan_captured_at = CASE WHEN plan_json IS NULL THEN ? ELSE plan_captured_at END,
         plan_json = COALESCE(plan_json, ?),
         finalized_at = ?
       WHERE run_id = ? AND finalized_at IS NULL`,
      fill.providerKind,
      fill.model,
      fill.plan === null ? null : JSON.stringify(fill.plan.plan),
      fill.plan?.draftId ?? null,
      fill.plan?.iteration ?? null,
      fill.plan?.capturedAt ?? null,
      fill.plan === null ? null : JSON.stringify(fill.plan.plan),
      at,
      runId,
    );
  }

  /* ------------------------------ definitions ------------------------------ */

  hasDefinition(runId: string, kind: 'agent' | 'skill', name: string, agentId: string): boolean {
    return (
      this.#get(
        'SELECT 1 AS x FROM run_definitions WHERE run_id = ? AND kind = ? AND name = ? AND agent_id = ?',
        runId,
        kind,
        name,
        agentId,
      ) !== undefined
    );
  }

  /** Insert-only: a definition recorded for a run is never replaced. */
  insertDefinition(row: DefinitionRow): boolean {
    return (
      this.#run(
        `INSERT OR IGNORE INTO run_definitions (run_id, kind, name, agent_id, title, version, revision,
           sha256, size_bytes, files_json, recorded, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.runId,
        row.kind,
        row.name,
        row.agentId,
        row.title,
        row.version,
        row.revision,
        row.sha256,
        row.sizeBytes,
        JSON.stringify(row.files),
        row.recorded ? 1 : 0,
        row.capturedAt,
      ) > 0
    );
  }

  listDefinitions(runId: string): DefinitionRow[] {
    return this.#all(
      'SELECT * FROM run_definitions WHERE run_id = ? ORDER BY kind, name, agent_id',
      runId,
    ).map(toDefinition);
  }

  /** A replay run records the same definitions its source did. */
  copyDefinitions(fromRunId: string, toRunId: string): void {
    this.#run(
      `INSERT OR IGNORE INTO run_definitions (run_id, kind, name, agent_id, title, version, revision,
         sha256, size_bytes, files_json, recorded, captured_at)
       SELECT ?, kind, name, agent_id, title, version, revision, sha256, size_bytes, files_json,
              recorded, captured_at
         FROM run_definitions WHERE run_id = ?`,
      toRunId,
      fromRunId,
    );
  }

  /* ------------------------------ plans ------------------------------ */

  /**
   * The conversation's newest valid plan revision written in `(after, until]` (ISO instants).
   * `activeOnly`: the draft is not discarded now (at a run's start; a plan discarded after a
   * run had ended still was its plan).
   */
  planRevisionBetween(
    conversationId: string,
    window: { after: string | null; until: string; activeOnly: boolean },
  ): PlanDraftRow | undefined {
    const row = this.#get(
      // Each content change is a revision; submitting the same plan again only moves the
      // draft's own time, so the draft itself (its current content) is a candidate too.
      `SELECT id, iteration, content, updated_at FROM (
          SELECT r.draft_id AS id, r.iteration, r.content, r.updated_at, r.valid,
                 d.status, d.conversation_id, d.kind
            FROM workspace_draft_revisions r JOIN workspace_drafts d ON d.id = r.draft_id
          UNION ALL
          SELECT d.id, d.iteration, d.content, d.updated_at, d.valid, d.status, d.conversation_id, d.kind
            FROM workspace_drafts d)
        WHERE conversation_id = ? AND kind = 'plan' AND valid = 1
          AND (? = 0 OR status <> 'discarded')
          AND updated_at <= ? AND (? IS NULL OR updated_at > ?)
        ORDER BY updated_at DESC, iteration DESC LIMIT 1`,
      conversationId,
      window.activeOnly ? 1 : 0,
      window.until,
      window.after,
      window.after,
    );
    return row
      ? {
          draftId: row.id as string,
          iteration: row.iteration as number,
          content: row.content as string,
          updatedAt: row.updated_at as string,
        }
      : undefined;
  }

  /**
   * When the conversation's previous test run (created before this one) ended; null when there
   * is none or it has not ended. A plan written before then belonged to that run.
   */
  previousRunEnd(conversationId: string, runId: string, createdAt: string): string | null {
    const row = this.#get(
      `SELECT max(coalesce(finished_at, created_at)) AS at FROM test_runs
        WHERE conversation_id = ? AND id <> ? AND created_at <= ? AND mode = 'agent'`,
      conversationId,
      runId,
      createdAt,
    );
    return (row?.at as string | null | undefined) ?? null;
  }

  /** When snapshots began (migration 0008 applied); a later run without one failed to capture. */
  snapshotsSince(): string | null {
    const row = this.#get('SELECT applied_at FROM schema_migrations WHERE version = 8');
    return (row?.applied_at as string | undefined) ?? null;
  }

  /* ------------------------------ report cache ------------------------------ */

  /**
   * Everything a finished run's report is built from that can still change, as one text:
   * case results and verification (retraction, `test.verify`, defect record), the counts of
   * steps, assertions, evidence and missing evidence, reruns of it and their state, the app's
   * version (K-385: read from the device, it can arrive late) and the snapshot's lock. Null: no
   * such run, or it is not finished (its report is not cached).
   */
  reportFingerprint(runId: string): string | null {
    const row = this.#get(
      `SELECT r.state, r.result, r.finished_at, r.state_reason, r.jira_key, r.app_versions_json, r.sources_json,
          (SELECT group_concat(c.id || ':' || c.state || ':' || coalesce(c.result, '') || ':' ||
             coalesce(c.result_reason, '') || ':' || coalesce(c.verification_json, '') || ':' ||
             coalesce(c.defect_json, ''), '|') FROM test_cases c WHERE c.run_id = r.id) AS cases,
          (SELECT count(*) FROM run_steps s WHERE s.run_id = r.id) AS steps,
          (SELECT count(*) FROM assertions a WHERE a.run_id = r.id) AS assertions,
          (SELECT count(*) || ':' || coalesce(sum(e.missing), 0) FROM evidence e
            WHERE e.run_id = r.id) AS evidence,
          (SELECT coalesce(max(h.id), 0) FROM case_result_history h WHERE h.run_id = r.id) AS history,
          (SELECT group_concat(x.id || ':' || x.state || ':' || coalesce(x.result, ''), '|')
             FROM test_runs x WHERE x.rerun_of = r.id) AS reruns,
          (SELECT coalesce(s.finalized_at, '') || ':' || coalesce(s.plan_iteration, '') || ':' ||
             coalesce(s.model, '') FROM run_snapshots s WHERE s.run_id = r.id) AS snapshot
         FROM test_runs r WHERE r.id = ? AND r.state IN (${TERMINAL_SQL})`,
      runId,
    );
    return row ? JSON.stringify(Object.values(row)) : null;
  }

  /* ------------------------------ result inputs ------------------------------ */

  /**
   * EVERY step, assertion and evidence record of the run, with only what results need: the
   * report lists at most a capped number of each, but counts and the verdict come from all.
   */
  resultInputs(runId: string): {
    steps: {
      id: string;
      caseId: string | null;
      index: number;
      status: StepStatus;
      error: string | null;
    }[];
    assertions: {
      id: string;
      caseId: string;
      stepId: string;
      status: AssertionStatus;
      source: 'deterministic' | 'ai_judgement';
      evidenceIds: string[];
    }[];
    evidence: { id: string; missing: boolean }[];
  } {
    const steps = this.#all(
      'SELECT id, case_id, idx, status, error FROM run_steps WHERE run_id = ? ORDER BY idx',
      runId,
    ).map((row) => ({
      id: row.id as string,
      caseId: (row.case_id as string | null) ?? null,
      index: row.idx as number,
      status: row.status as StepStatus,
      error: (row.error as string | null) ?? null,
    }));
    const assertions = this.#all(
      `SELECT id, case_id, step_id, status, source, evidence_ids_json FROM assertions
        WHERE run_id = ? ORDER BY created_at, rowid`,
      runId,
    ).map((row) => ({
      id: row.id as string,
      caseId: row.case_id as string,
      stepId: row.step_id as string,
      status: row.status as AssertionStatus,
      source: row.source as 'deterministic' | 'ai_judgement',
      evidenceIds: JSON.parse(row.evidence_ids_json as string) as string[],
    }));
    const evidence = this.#all('SELECT id, missing FROM evidence WHERE run_id = ?', runId).map(
      (row) => ({ id: row.id as string, missing: row.missing === 1 }),
    );
    return { steps, assertions, evidence };
  }

  /**
   * What `unsoundPass` needs for the cases of the given runs, in four queries whatever the
   * number of runs (the run list asks only for runs whose every test passed): the cases, their
   * steps and assertions in lean form, and which evidence records exist.
   */
  caseCheckInputs(runIds: readonly string[]): Map<string, CaseCheckInput> {
    const out = new Map<string, CaseCheckInput>();
    const unique = [...new Set(runIds)];
    if (unique.length === 0) return out;
    const marks = unique.map(() => '?').join(', ');
    for (const id of unique)
      out.set(id, { cases: [], steps: new Map(), assertions: new Map(), evidence: new Set() });
    const push = <T>(map: Map<string, T[]>, key: string, value: T): void => {
      const list = map.get(key);
      if (list) list.push(value);
      else map.set(key, [value]);
    };
    for (const row of this.#all(
      `SELECT id, run_id, state, result FROM test_cases WHERE run_id IN (${marks}) ORDER BY idx`,
      ...unique,
    ))
      out.get(row.run_id as string)?.cases.push({
        id: row.id as string,
        state: row.state as TestCase['state'],
        result: text(row.result) as TestResult | null,
      });
    for (const row of this.#all(
      `SELECT id, run_id, case_id, idx, status, error FROM run_steps
        WHERE run_id IN (${marks}) AND case_id IS NOT NULL ORDER BY idx`,
      ...unique,
    )) {
      const entry = out.get(row.run_id as string);
      if (entry)
        push(entry.steps, row.case_id as string, {
          id: row.id as string,
          index: row.idx as number,
          status: row.status as StepStatus,
          error: text(row.error),
        });
    }
    for (const row of this.#all(
      `SELECT run_id, case_id, step_id, status, source, evidence_ids_json FROM assertions
        WHERE run_id IN (${marks}) ORDER BY created_at, rowid`,
      ...unique,
    )) {
      const entry = out.get(row.run_id as string);
      if (entry)
        push(entry.assertions, row.case_id as string, {
          stepId: row.step_id as string,
          status: row.status as AssertionStatus,
          source: row.source as 'deterministic' | 'ai_judgement',
          evidenceIds: JSON.parse(row.evidence_ids_json as string) as string[],
        });
    }
    for (const row of this.#all(
      `SELECT id, run_id FROM evidence WHERE run_id IN (${marks})`,
      ...unique,
    ))
      out.get(row.run_id as string)?.evidence.add(row.id as string);
    return out;
  }

  /* ------------------------------ history ------------------------------ */

  listHistory(runId: string): HistoryRow[] {
    return this.#all('SELECT * FROM case_result_history WHERE run_id = ? ORDER BY id', runId).map(
      (row) => ({
        id: row.id as number,
        caseId: row.case_id as string,
        at: row.at as string,
        cause: row.cause as HistoryRow['cause'],
        fromResult: text(row.from_result) as TestResult | null,
        toResult: text(row.to_result) as TestResult | null,
        fromReason: text(row.from_reason),
        toReason: text(row.to_reason),
        fromVerification: parse<FailureVerification>(row.from_verification_json),
        toVerification: parse<FailureVerification>(row.to_verification_json),
        fromDefect: parse<DefectReport>(row.from_defect_json),
        toDefect: parse<DefectReport>(row.to_defect_json),
      }),
    );
  }

  /* ------------------------------ case links ------------------------------ */

  /** `source_case_id` per case of the run (replay runs). */
  sourceCaseIds(runId: string): Map<string, string | null> {
    return new Map(
      this.#all('SELECT id, source_case_id FROM test_cases WHERE run_id = ?', runId).map((row) => [
        row.id as string,
        text(row.source_case_id),
      ]),
    );
  }

  /** The runs this one is a rerun of, nearest first (its source, that run's source, …). */
  rerunAncestors(runId: string, max = 64): string[] {
    return this.#all(
      `WITH RECURSIVE chain(id, depth) AS (
         SELECT rerun_of, 1 FROM test_runs WHERE id = ?
         UNION ALL
         SELECT r.rerun_of, c.depth + 1 FROM test_runs r JOIN chain c ON r.id = c.id
          WHERE c.depth < ?
       )
       SELECT id FROM chain WHERE id IS NOT NULL ORDER BY depth`,
      runId,
      max,
    ).map((row) => row.id as string);
  }

  /** Runs replayed from this one, oldest first. */
  reruns(
    runId: string,
  ): { id: string; title: string; createdAt: string; state: string; result: string | null }[] {
    return this.#all(
      'SELECT id, title, created_at, state, result FROM test_runs WHERE rerun_of = ? ORDER BY created_at, rowid',
      runId,
    ).map((row) => ({
      id: row.id as string,
      title: row.title as string,
      createdAt: row.created_at as string,
      state: row.state as string,
      result: text(row.result),
    }));
  }

  /** Cases of replay runs made from this run, by the source case they repeat; oldest first. */
  rerunCases(runId: string): {
    sourceCaseId: string;
    runId: string;
    caseId: string;
    result: string | null;
    finishedAt: string | null;
  }[] {
    return this.#all(
      `SELECT c.source_case_id, c.run_id, c.id, c.result, c.finished_at
         FROM test_cases c JOIN test_runs r ON r.id = c.run_id
        WHERE r.rerun_of = ? AND c.source_case_id IS NOT NULL
        ORDER BY r.created_at, r.rowid, c.idx`,
      runId,
    ).map((row) => ({
      sourceCaseId: row.source_case_id as string,
      runId: row.run_id as string,
      caseId: row.id as string,
      result: text(row.result),
      finishedAt: text(row.finished_at),
    }));
  }

  /** Ended runs whose snapshot was never locked (the process died first). */
  unfinalizedEndedRuns(): string[] {
    return this.#all(
      `SELECT s.run_id FROM run_snapshots s JOIN test_runs r ON r.id = s.run_id
        WHERE s.finalized_at IS NULL AND r.state IN (${TERMINAL_SQL})`,
    ).map((row) => row.run_id as string);
  }

  /* ------------------------------ narratives ------------------------------ */

  getNarrative(runId: string): NarrativeRow | undefined {
    const row = this.#get('SELECT * FROM run_narratives WHERE run_id = ?', runId);
    if (!row) return undefined;
    return {
      runId,
      status: row.status as NarrativeRow['status'],
      providerKind: text(row.provider_kind),
      model: text(row.model),
      contentJson: text(row.content_json),
      droppedStatements: row.dropped_statements as number,
      basisHash: text(row.basis_hash),
      error: text(row.error),
      startedAt: row.started_at as string,
      finishedAt: text(row.finished_at),
    };
  }

  putNarrative(row: NarrativeRow): void {
    this.#run(
      `INSERT INTO run_narratives (run_id, status, provider_kind, model, content_json,
         dropped_statements, basis_hash, error, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run_id) DO UPDATE SET status = excluded.status,
         provider_kind = excluded.provider_kind, model = excluded.model,
         content_json = excluded.content_json, dropped_statements = excluded.dropped_statements,
         basis_hash = excluded.basis_hash, error = excluded.error, started_at = excluded.started_at,
         finished_at = excluded.finished_at`,
      row.runId,
      row.status,
      row.providerKind,
      row.model,
      row.contentJson,
      row.droppedStatements,
      row.basisHash,
      row.error,
      row.startedAt,
      row.finishedAt,
    );
  }

  /** Startup: a generation a dead process left running can never finish. */
  /**
   * A generation the previous process left running: it failed, unless it was replacing an
   * earlier narrative (its content is still in the row), which then stands as it was.
   */
  failStaleNarratives(reason: string, at: string): number {
    const kept = this.#run(
      `UPDATE run_narratives SET status = 'ready', error = ?
        WHERE status = 'generating' AND content_json IS NOT NULL`,
      `Yeni anlatım üretilemedi; önceki anlatım duruyor. ${reason}`,
    );
    return (
      kept +
      this.#run(
        `UPDATE run_narratives SET status = 'failed', error = ?, finished_at = ? WHERE status = 'generating'`,
        reason,
        at,
      )
    );
  }

  /* ------------------------------ run list ------------------------------ */

  /** Writes the run's folded search text (title, task, case titles). */
  indexRun(runId: string): void {
    const run = this.#get('SELECT title, task FROM test_runs WHERE id = ?', runId);
    if (!run) return;
    const titles = this.#all('SELECT title FROM test_cases WHERE run_id = ? ORDER BY idx', runId);
    const folded = foldText([run.title, run.task, ...titles.map((row) => row.title)].join('\n'));
    this.#run(
      `INSERT INTO run_search (run_id, folded, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (run_id) DO UPDATE SET folded = excluded.folded, updated_at = excluded.updated_at
       WHERE run_search.folded IS NOT excluded.folded`,
      runId,
      folded,
      new Date().toISOString(),
    );
  }

  /** Startup: runs recorded before the search table existed (or while indexing failed). */
  indexMissingRuns(): number {
    const missing = this.#all(
      'SELECT r.id FROM test_runs r LEFT JOIN run_search s ON s.run_id = r.id WHERE s.run_id IS NULL',
    );
    for (const row of missing) this.indexRun(row.id as string);
    return missing.length;
  }

  /** Title of each given run (the source of a rerun, for the list row). */
  titles(ids: readonly string[]): Map<string, string> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    return new Map(
      this.#all(
        `SELECT id, title FROM test_runs WHERE id IN (${unique.map(() => '?').join(', ')})`,
        ...unique,
      ).map((row) => [row.id as string, row.title as string]),
    );
  }

  /**
   * Run ids for the list, newest first (`created_at DESC, rowid DESC`: stable under equal
   * timestamps). Reads one row more than asked to know whether there is a next page.
   */
  listRunIds(
    query: TestRunListQuery,
    viewer: Viewer | null = null,
  ): {
    ids: string[];
    hasMore: boolean;
    nextCursor: string | null;
    total: number | null;
  } {
    const where: string[] = [];
    const params: Value[] = [];
    const add = (sql: string, ...values: Value[]): void => {
      where.push(sql);
      params.push(...values);
    };
    const marks = (values: readonly unknown[]): string => values.map(() => '?').join(', ');

    // K-373: only what this person may see (shared installation).
    if (viewer !== null) {
      const seen = visibleRuns('r', viewer);
      add(seen.sql, ...seen.params);
    }
    if (query.conversationId !== undefined) add('r.conversation_id = ?', query.conversationId);
    // Half-open [from, to) over the moment the run started (or was created, if it never did).
    // Stored instants are written by `toISOString()` (`YYYY-MM-DDTHH:mm:ss.sssZ`); bindings are
    // brought to the same form, so text order is time order ('…:00Z' and '+03:00' included).
    if (query.from !== undefined)
      add('COALESCE(r.started_at, r.created_at) >= ?', isoInstant(query.from));
    if (query.to !== undefined)
      add('COALESCE(r.started_at, r.created_at) < ?', isoInstant(query.to));
    if (query.state !== undefined) add(`r.state IN (${marks(query.state)})`, ...query.state);
    if (query.phase !== undefined)
      add(`r.state ${query.phase === 'live' ? 'NOT IN' : 'IN'} (${TERMINAL_SQL})`);
    if (query.result !== undefined) {
      const named = query.result.filter((value) => value !== 'none');
      const parts: string[] = [];
      if (named.length > 0) parts.push(`r.result IN (${marks(named)})`);
      if (query.result.includes('none')) parts.push('r.result IS NULL');
      add(`(${parts.join(' OR ')})`, ...named);
    }
    if (query.environmentId !== undefined)
      add(`json_extract(r.environment_json, '$.id') = ?`, query.environmentId);
    if (query.jira !== undefined) add('r.jira_key = ?', query.jira);
    if (query.rerunOf !== undefined) add('r.rerun_of = ?', query.rerunOf);
    if (query.agentId !== undefined)
      add(
        `EXISTS (SELECT 1 FROM run_definitions d WHERE d.run_id = r.id AND d.kind = 'agent' AND d.name = ?)`,
        query.agentId,
      );
    if (query.skill !== undefined)
      add(
        `EXISTS (SELECT 1 FROM run_definitions d WHERE d.run_id = r.id AND d.kind = 'skill' AND d.name = ?)`,
        query.skill,
      );
    if (query.q !== undefined) {
      const needle = foldText(query.q);
      const id = query.q.trim().toLowerCase();
      // The stored folded text; a run not indexed yet is folded on the fly.
      const text = `instr(COALESCE((SELECT s.folded FROM run_search s WHERE s.run_id = r.id),
                         studio_fold(r.title || char(10) || r.task)), ?) > 0`;
      // An id prefix needs a few characters: "a" must not list every run whose id starts so.
      if (/^[0-9a-z-]{4,}$/.test(id))
        add(`(${text} OR substr(lower(r.id), 1, ?) = ?)`, needle, id.length, id);
      else add(`(${text})`, needle);
    }
    const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total =
      query.includeTotal === '1'
        ? ((this.#get(`SELECT count(*) AS n FROM test_runs r ${filter}`, ...params)?.n as
            number | undefined) ?? 0)
        : null;
    const paged = [...where];
    const pagedParams = [...params];
    if (query.cursor !== undefined) {
      const cursor = decodeCursor(query.cursor);
      paged.push('(r.created_at < ? OR (r.created_at = ? AND r.rowid < ?))');
      pagedParams.push(cursor.createdAt, cursor.createdAt, cursor.rowid);
    }
    const rows = this.#all(
      `SELECT r.id, r.created_at, r.rowid AS rid FROM test_runs r
       ${paged.length > 0 ? `WHERE ${paged.join(' AND ')}` : ''}
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
      ...pagedParams,
      query.limit + 1,
    );
    const hasMore = rows.length > query.limit;
    if (hasMore) rows.pop();
    const last = rows[rows.length - 1];
    return {
      ids: rows.map((row) => row.id as string),
      hasMore,
      nextCursor:
        hasMore && last ? encodeCursor(last.created_at as string, last.rid as number) : null,
      total,
    };
  }

  /** Environments, agents and skills that occur in recorded runs, with run counts. */
  facets(viewer: Viewer | null = null): TestRunFacets {
    // K-373: counted over what this viewer may see.
    const seen = viewer === null ? null : visibleRuns('test_runs', viewer);
    const seenDefs = viewer === null ? null : visibleRuns('vt', viewer);
    const mine = seen?.params ?? [];
    const runs = seen === null ? '' : `WHERE ${seen.sql}`;
    const defs =
      seenDefs === null
        ? ''
        : `AND EXISTS (SELECT 1 FROM test_runs vt WHERE vt.id = run_definitions.run_id AND ${seenDefs.sql})`;
    const byCount = <T extends { count: number }>(rows: T[], label: (row: T) => string): T[] =>
      rows.sort((a, b) => b.count - a.count || label(a).localeCompare(label(b), 'tr'));
    const environments = this.#all(
      `SELECT json_extract(environment_json, '$.id') AS id,
              json_extract(environment_json, '$.name') AS name, count(*) AS n, max(created_at) AS latest
         FROM test_runs ${runs} GROUP BY json_extract(environment_json, '$.id')`,
      ...mine,
    ).flatMap((row) =>
      typeof row.id === 'string'
        ? [{ id: row.id, name: (row.name as string | null) ?? row.id, count: row.n as number }]
        : [],
    );
    const agents = this.#all(
      `SELECT name, max(title) AS title, count(DISTINCT run_id) AS n FROM run_definitions
        WHERE kind = 'agent' ${defs} GROUP BY name`,
      ...mine,
    ).map((row) => ({
      id: row.name as string,
      name: (row.title as string | null) ?? (row.name as string),
      count: row.n as number,
    }));
    const skills = this.#all(
      `SELECT name, count(DISTINCT run_id) AS n FROM run_definitions
        WHERE kind = 'skill' ${defs} GROUP BY name`,
      ...mine,
    ).map((row) => ({ name: row.name as string, count: row.n as number }));
    return {
      environments: byCount(environments, (row) => row.name),
      agents: byCount(agents, (row) => row.name),
      skills: byCount(skills, (row) => row.name),
      totalRuns:
        (this.#get(`SELECT count(*) AS n FROM test_runs ${runs}`, ...mine)?.n as
          number | undefined) ?? 0,
    };
  }
}
