import type BetterSqlite3 from 'better-sqlite3';
import { EnvironmentProxy, isPartialPass, RUN_TERMINAL_STATES } from '@studio/contracts';
import { z } from 'zod';
import type {
  AppVersion,
  Assertion,
  AssertionStatus,
  Environment,
  Evidence,
  EvidenceType,
  RecordedAction,
  RunDataScope,
  RunAppBuild,
  RunSource,
  RunSourceNote,
  RunDevice,
  RunKnowledge,
  RunInstruction,
  RunStep,
  Target,
  TestCase,
  TestRun,
} from '@studio/contracts';
import type { CaseReportFields } from './report-fields.ts';
import { countCases } from './verdict.ts';

/** `test.compare` as recorded: enough to read and compare both values again. */
export interface CompareRecord {
  description: string;
  ui: { target: Target; read: 'text' | 'value' | 'count' | 'state'; name?: string };
  /** `stepId`: the `http.request` step of the SAME run whose response is read. */
  api: { stepId: string; path: string };
  match: 'equals' | 'contains';
}

/** What a model-free replay needs beyond `RunStep.action`. Never part of the contract. */
export interface StepReplay {
  compare?: CompareRecord;
  /**
   * An `http.openapi` step: where the document came from, so a replay can load it again.
   * `document: null`: it was given inline and was too large to keep.
   */
  openapi?: { url: string } | { document: string | null };
  /** A value typed into a password field was masked: the step cannot be replayed. */
  masked?: boolean;
}

export interface ReplayableStep {
  step: RunStep;
  replay: StepReplay | null;
}

/** Internal case fields next to the contract's `TestCase`. */
export interface CaseRecord {
  testCase: TestCase;
  startUrl: string | null;
  sourceCaseId: string | null;
}

type Row = Record<string, unknown>;
type Value = string | number | null;

const TERMINAL = RUN_TERMINAL_STATES.map((s) => `'${s}'`).join(', ');

const json = <T>(value: unknown): T => JSON.parse(value as string) as T;
const jsonOrNull = <T>(value: unknown): T | null =>
  value === null || value === undefined ? null : json<T>(value);
const text = (value: unknown): string | null => (value as string | null) ?? null;

/**
 * K-441: what `test_runs.sources_json` holds. The list of sources, as it always was; when the run
 * also carries an issue-level note (`TestRun.sourceNotes`), an object with both. One column: the
 * notes came later and need no migration this way.
 */
export function encodeRunSources(
  sources: readonly RunSource[],
  notes: readonly RunSourceNote[],
): string | null {
  if (notes.length > 0) return JSON.stringify({ sources, notes });
  return sources.length > 0 ? JSON.stringify(sources) : null;
}

function decodeRunSources(stored: unknown): {
  sources?: RunSource[];
  sourceNotes?: RunSourceNote[];
} {
  if (stored === null || stored === undefined) return {};
  const value = JSON.parse(String(stored)) as
    RunSource[] | { sources?: RunSource[]; notes?: RunSourceNote[] };
  if (Array.isArray(value)) return { sources: value };
  return {
    ...(value.sources && value.sources.length > 0 ? { sources: value.sources } : {}),
    ...(value.notes && value.notes.length > 0 ? { sourceNotes: value.notes } : {}),
  };
}

const STORED_PROXY = EnvironmentProxy.nullable().catch(null);
const STORED_AUTH_ORIGINS = z
  .array(z.string())
  .nullable()
  .transform((value) => value ?? [])
  .catch([]);

function toEnvironment(row: Row): Environment {
  return {
    id: row.id as string,
    name: row.name as string,
    baseUrl: row.base_url as string,
    extraOrigins: json(row.extra_origins_json),
    kind: row.kind as Environment['kind'],
    allowWrites: row.allow_writes === 1,
    // K-316: written only through `SaveEnvironmentRequest` (loopback SOCKS5), read back checked.
    proxy: STORED_PROXY.parse(jsonOrNull(row.proxy_json)),
    // K-321: identity-provider origins; null column (older rows) = none.
    authOrigins: STORED_AUTH_ORIGINS.parse(jsonOrNull(row.auth_origins_json)),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

/** K-385: only the fields that were written (absent on older rows). */
function toReportFields(row: Row): CaseReportFields {
  const platform = text(row.platform) as TestCase['platform'] | null;
  const testType = text(row.test_type);
  const summary = text(row.summary);
  const actual = text(row.actual);
  const steps = jsonOrNull<string[]>(row.steps_json) ?? [];
  const productQuestion = text(row.product_question);
  return {
    ...(platform !== null ? { platform } : {}),
    ...(testType !== null ? { testType } : {}),
    ...(summary !== null ? { summary } : {}),
    ...(actual !== null ? { actual } : {}),
    ...(steps.length > 0 ? { steps } : {}),
    ...(productQuestion !== null ? { productQuestion } : {}),
  };
}

/** The columns of the given fields; one that is not given is left as it is. */
export function reportFieldColumns(fields: CaseReportFields): CasePatch {
  return {
    ...(fields.platform !== undefined ? { platform: fields.platform } : {}),
    ...(fields.testType !== undefined ? { test_type: fields.testType } : {}),
    ...(fields.summary !== undefined ? { summary: fields.summary } : {}),
    ...(fields.actual !== undefined ? { actual: fields.actual } : {}),
    ...(fields.steps !== undefined ? { steps_json: JSON.stringify(fields.steps) } : {}),
    ...(fields.productQuestion !== undefined ? { product_question: fields.productQuestion } : {}),
  };
}

function toCase(row: Row): TestCase {
  return {
    id: row.id as string,
    runId: row.run_id as string,
    index: row.idx as number,
    title: row.title as string,
    kind: row.kind as TestCase['kind'],
    technique: row.technique as TestCase['technique'],
    // K-364: only where the test has tags (absent on older rows).
    ...((jsonOrNull<string[]>(row.tags_json) ?? []).length > 0
      ? { tags: jsonOrNull<string[]>(row.tags_json) ?? [] }
      : {}),
    ...toReportFields(row),
    requirement: text(row.requirement),
    scenarioId: text(row.scenario_id),
    requirementIds: jsonOrNull<string[]>(row.requirement_ids_json) ?? [],
    expected: row.expected as string,
    state: row.state as TestCase['state'],
    result: text(row.result) as TestCase['result'],
    resultReason: text(row.result_reason),
    agentId: text(row.agent_id),
    hasSideEffects: row.has_side_effects === 1,
    verification: jsonOrNull(row.verification_json),
    defect: jsonOrNull(row.defect_json),
    // K-330: only where it was written (absent on older rows).
    ...(text(row.verdict_source) !== null
      ? { verdictSource: text(row.verdict_source) as TestCase['verdictSource'] }
      : {}),
    counts: {
      steps: row.n_steps as number,
      assertions: row.n_assertions as number,
      passed: row.n_passed as number,
      failed: row.n_failed as number,
    },
    startedAt: text(row.started_at),
    finishedAt: text(row.finished_at),
  };
}

function toStep(row: Row): RunStep {
  return {
    id: row.id as string,
    runId: row.run_id as string,
    caseId: text(row.case_id),
    index: row.idx as number,
    kind: row.kind as RunStep['kind'],
    tool: row.tool as string,
    title: row.title as string,
    agentId: text(row.agent_id),
    action: jsonOrNull<RecordedAction>(row.action_json),
    status: row.status as RunStep['status'],
    error: text(row.error),
    brittle: row.brittle === 1,
    startedAt: row.started_at as string,
    finishedAt: text(row.finished_at),
    durationMs: (row.duration_ms as number | null) ?? null,
    evidenceIds: json(row.evidence_ids),
  };
}

function toAssertion(row: Row): Assertion {
  return {
    id: row.id as string,
    runId: row.run_id as string,
    caseId: row.case_id as string,
    stepId: row.step_id as string,
    type: row.type as string,
    description: row.description as string,
    expected: json(row.expected_json),
    actual: json(row.actual_json),
    status: row.status as AssertionStatus,
    source: row.source as Assertion['source'],
    failureReason: text(row.failure_reason),
    evidenceIds: json(row.evidence_ids_json),
    createdAt: row.created_at as string,
  };
}

function toEvidence(row: Row): Evidence {
  return {
    id: row.id as string,
    runId: row.run_id as string,
    caseId: text(row.case_id),
    stepId: text(row.step_id),
    agentId: text(row.agent_id),
    type: row.type as EvidenceType,
    title: row.title as string,
    mediaType: row.media_type as string,
    sizeBytes: row.size_bytes as number,
    sha256: row.sha256 as string,
    relativePath: row.relative_path as string,
    missing: row.missing === 1,
    sensitive: row.sensitive === 1,
    metadata: json(row.metadata_json),
    createdAt: row.created_at as string,
  };
}

function toInstruction(row: Row): RunInstruction {
  return {
    id: row.id as string,
    runId: row.run_id as string,
    text: row.text as string,
    status: row.status as RunInstruction['status'],
    createdAt: row.created_at as string,
    deliveredAt: text(row.delivered_at),
  };
}

const CASE_SELECT = `SELECT c.*,
  (SELECT count(*) FROM run_steps s WHERE s.case_id = c.id) AS n_steps,
  (SELECT count(*) FROM assertions a WHERE a.case_id = c.id) AS n_assertions,
  (SELECT count(*) FROM assertions a WHERE a.case_id = c.id AND a.source = 'deterministic' AND a.status = 'passed') AS n_passed,
  (SELECT count(*) FROM assertions a WHERE a.case_id = c.id AND a.source = 'deterministic' AND a.status = 'failed') AS n_failed
  FROM test_cases c`;
const STEP_SELECT = `SELECT s.*,
  (SELECT json_group_array(e.id) FROM evidence e WHERE e.step_id = s.id) AS evidence_ids
  FROM run_steps s`;

export type RunPatch = Partial<{
  agents_json: Value;
  skills_json: Value;
  agent_run_id: Value;
  state: Value;
  pause_pending: Value;
  state_reason: Value;
  result: Value;
  verdict_source: Value;
  agent_verdict_json: Value;
  current_agent_id: Value;
  current_case_id: Value;
  current_step: Value;
  summary: Value;
  app_versions_json: Value;
  devices_json: Value;
  question_id: Value;
  started_at: Value;
  finished_at: Value;
  app_builds_json: Value;
  sources_json: Value;
}>;

export type CasePatch = Partial<{
  state: Value;
  result: Value;
  result_reason: Value;
  verdict_source: Value;
  has_side_effects: Value;
  verification_json: Value;
  defect_json: Value;
  platform: Value;
  test_type: Value;
  summary: Value;
  actual: Value;
  steps_json: Value;
  product_question: Value;
  start_url: Value;
  started_at: Value;
  finished_at: Value;
}>;

export type StepPatch = Partial<{
  title: Value;
  action_json: Value;
  replay_json: Value;
  status: Value;
  error: Value;
  brittle: Value;
  finished_at: Value;
  duration_ms: Value;
}>;

/**
 * Everything FAZ 4 keeps in SQLite: environments, runs, cases, steps, assertions, evidence
 * METADATA and instructions. Synchronous like the other stores; large content is on disk.
 */
export class RunStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  transaction<T>(fn: () => T): T {
    return this.#sqlite.transaction(fn)();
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

  /** Column names come from the typed patch objects above, never from input. */
  #update(table: string, id: string, patch: Record<string, Value | undefined>): void {
    const entries = Object.entries(patch).filter(
      (entry): entry is [string, Value] => entry[1] !== undefined,
    );
    if (entries.length === 0) return;
    this.#run(
      `UPDATE ${table} SET ${entries.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`,
      ...entries.map(([, value]) => value),
      id,
    );
  }

  /* ------------------------------ environments ------------------------------ */

  listEnvironments(): Environment[] {
    return this.#all('SELECT * FROM environments ORDER BY name COLLATE NOCASE, created_at').map(
      toEnvironment,
    );
  }

  getEnvironment(id: string): Environment | undefined {
    const row = this.#get('SELECT * FROM environments WHERE id = ?', id);
    return row ? toEnvironment(row) : undefined;
  }

  saveEnvironment(environment: Environment): void {
    this.#run(
      `INSERT INTO environments (id, name, base_url, extra_origins_json, kind, allow_writes, proxy_json, auth_origins_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, base_url = excluded.base_url,
         extra_origins_json = excluded.extra_origins_json, kind = excluded.kind,
         allow_writes = excluded.allow_writes, proxy_json = excluded.proxy_json,
         auth_origins_json = excluded.auth_origins_json, updated_at = excluded.updated_at`,
      environment.id,
      environment.name,
      environment.baseUrl,
      JSON.stringify(environment.extraOrigins),
      environment.kind,
      environment.allowWrites ? 1 : 0,
      environment.proxy ? JSON.stringify(environment.proxy) : null,
      environment.authOrigins && environment.authOrigins.length > 0
        ? JSON.stringify(environment.authOrigins)
        : null,
      environment.createdAt,
      environment.updatedAt,
    );
  }

  deleteEnvironment(id: string): boolean {
    return this.#run('DELETE FROM environments WHERE id = ?', id) > 0;
  }

  /* ---------------------------------- runs ---------------------------------- */

  #toRun(row: Row): TestRun {
    const id = row.id as string;
    const cases = this.#all('SELECT state, result FROM test_cases WHERE run_id = ?', id) as {
      state: TestCase['state'];
      result: TestCase['result'];
    }[];
    const startedAt = text(row.started_at);
    const finishedAt = text(row.finished_at);
    const counts = countCases(cases);
    const agentVerdict =
      text(row.agent_verdict_json) !== null
        ? jsonOrNull<NonNullable<TestRun['agentVerdict']>>(row.agent_verdict_json)
        : undefined;
    return {
      id,
      conversationId: text(row.conversation_id),
      agentRunId: text(row.agent_run_id),
      title: row.title as string,
      task: row.task as string,
      mode: row.mode as TestRun['mode'],
      rerunOf: text(row.rerun_of),
      state: row.state as TestRun['state'],
      pausePending: row.pause_pending === 1,
      stateReason: text(row.state_reason),
      result: text(row.result) as TestRun['result'],
      // K-330: only where it was written (absent on older rows).
      ...(text(row.verdict_source) !== null
        ? { verdictSource: text(row.verdict_source) as TestRun['verdictSource'] }
        : {}),
      ...(agentVerdict !== undefined ? { agentVerdict } : {}),
      // K-390 (item 12): the name "Kısmen geçti", derived; written only when it holds.
      ...(isPartialPass({
        source: text(row.verdict_source) as TestRun['verdictSource'],
        agentVerdict: agentVerdict?.verdict,
        counts,
      })
        ? { partialPass: true }
        : {}),
      agents: json(row.agents_json),
      skills: json(row.skills_json),
      environment: json(row.environment_json),
      browser: json(row.browser_json),
      limits: json(row.limits_json),
      counts,
      currentAgentId: text(row.current_agent_id),
      currentCaseId: text(row.current_case_id),
      currentStep: text(row.current_step),
      summary: text(row.summary),
      hasSensitiveEvidence:
        this.#get('SELECT 1 AS x FROM evidence WHERE run_id = ? AND sensitive = 1 LIMIT 1', id) !==
        undefined,
      jiraKey: text(row.jira_key),
      // FAZ 8 (K-258): only on a graph task's run (absent on others and on older records).
      ...(text(row.graph_id) !== null ? { graphId: text(row.graph_id) } : {}),
      ...(text(row.graph_task_id) !== null ? { graphTaskId: text(row.graph_task_id) } : {}),
      ...(row.data_scope_json !== null && row.data_scope_json !== undefined
        ? { dataScope: json<RunDataScope>(row.data_scope_json) }
        : {}),
      ...(row.knowledge_json !== null && row.knowledge_json !== undefined
        ? { knowledge: json<RunKnowledge>(row.knowledge_json) }
        : {}),
      ...(row.app_builds_json !== null && row.app_builds_json !== undefined
        ? { appBuilds: json<RunAppBuild[]>(row.app_builds_json) }
        : {}),
      ...decodeRunSources(row.sources_json),
      ...(row.app_versions_json !== null && row.app_versions_json !== undefined
        ? { appVersions: json<AppVersion[]>(row.app_versions_json) }
        : {}),
      ...(row.devices_json !== null && row.devices_json !== undefined
        ? { devices: json<RunDevice[]>(row.devices_json) }
        : {}),
      createdAt: row.created_at as string,
      startedAt,
      finishedAt,
      durationMs:
        startedAt !== null && finishedAt !== null
          ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt))
          : null,
    };
  }

  /** `reverifyRound`: the run is a `review.reverify` replay of `rerunOf` (K-259). */
  insertRun(run: TestRun, extra: { reverifyRound?: number } = {}): void {
    this.#run(
      `INSERT INTO test_runs (id, conversation_id, agent_run_id, title, task, mode, rerun_of, state,
         agents_json, skills_json, environment_json, browser_json, limits_json, current_agent_id, created_at,
         graph_id, graph_task_id, data_scope_json, reverify_round, knowledge_json, app_builds_json,
         sources_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.id,
      run.conversationId,
      run.agentRunId,
      run.title,
      run.task,
      run.mode,
      run.rerunOf,
      run.state,
      JSON.stringify(run.agents),
      JSON.stringify(run.skills),
      JSON.stringify(run.environment),
      JSON.stringify(run.browser),
      JSON.stringify(run.limits),
      run.currentAgentId,
      run.createdAt,
      run.graphId ?? null,
      run.graphTaskId ?? null,
      run.dataScope ? JSON.stringify(run.dataScope) : null,
      extra.reverifyRound ?? null,
      run.knowledge ? JSON.stringify(run.knowledge) : null,
      run.appBuilds ? JSON.stringify(run.appBuilds) : null,
      encodeRunSources(run.sources ?? [], run.sourceNotes ?? []),
    );
  }

  /** K-259: the highest `review.reverify` round recorded for a source run (0: none). */
  reverifyRounds(sourceRunId: string): number {
    const row = this.#get(
      'SELECT COALESCE(MAX(reverify_round), 0) AS n FROM test_runs WHERE rerun_of = ? AND reverify_round IS NOT NULL',
      sourceRunId,
    );
    return Number(row?.n ?? 0);
  }

  /** FAZ 8: the runs of a graph (newest first); a task's runs when `graphTaskId` is given. */
  listGraphRuns(graphId: string, graphTaskId?: string): TestRun[] {
    const rows =
      graphTaskId !== undefined
        ? this.#all(
            'SELECT * FROM test_runs WHERE graph_id = ? AND graph_task_id = ? ORDER BY created_at DESC, rowid DESC',
            graphId,
            graphTaskId,
          )
        : this.#all(
            'SELECT * FROM test_runs WHERE graph_id = ? ORDER BY created_at DESC, rowid DESC',
            graphId,
          );
    return rows.map((row) => this.#toRun(row));
  }

  /** FAZ 8 (K-265): how much evidence a run has, and the first `max` ids (oldest first). */
  evidenceSummary(runId: string, max: number): { count: number; ids: string[] } {
    const count = Number(
      this.#get('SELECT COUNT(*) AS n FROM evidence WHERE run_id = ?', runId)?.n ?? 0,
    );
    const ids = this.#all(
      'SELECT id FROM evidence WHERE run_id = ? ORDER BY created_at, rowid LIMIT ?',
      runId,
      max,
    ).map((row) => row.id as string);
    return { count, ids };
  }

  getRun(id: string): TestRun | undefined {
    const row = this.#get('SELECT * FROM test_runs WHERE id = ?', id);
    return row ? this.#toRun(row) : undefined;
  }

  /** Newest first. */
  listRuns(filter: { conversationId?: string | undefined; limit: number }): TestRun[] {
    const rows =
      filter.conversationId !== undefined
        ? this.#all(
            'SELECT * FROM test_runs WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
            filter.conversationId,
            filter.limit,
          )
        : this.#all(
            'SELECT * FROM test_runs ORDER BY created_at DESC, rowid DESC LIMIT ?',
            filter.limit,
          );
    return rows.map((row) => this.#toRun(row));
  }

  /** K-435: the runs one agent run opened (its experts' too: a run belongs to the root), oldest first. */
  listRunsOfAgentRun(agentRunId: string): TestRun[] {
    return this.#all(
      'SELECT * FROM test_runs WHERE agent_run_id = ? ORDER BY created_at, rowid',
      agentRunId,
    ).map((row) => this.#toRun(row));
  }

  /** Runs whose state is not terminal (after a restart: runs nobody is driving). */
  listLiveRunIds(): string[] {
    return this.#all(`SELECT id FROM test_runs WHERE state NOT IN (${TERMINAL})`).map(
      (row) => row.id as string,
    );
  }

  /** Finished runs, oldest first, with the bytes their evidence still holds on disk. */
  listFinishedRunsWithBytes(): { id: string; finishedAt: string; bytes: number }[] {
    return this.#all(
      `SELECT r.id, COALESCE(r.finished_at, r.created_at) AS finished_at,
              COALESCE((SELECT sum(e.size_bytes) FROM evidence e WHERE e.run_id = r.id AND e.missing = 0), 0) AS bytes
       FROM test_runs r WHERE r.state IN (${TERMINAL}) ORDER BY finished_at, r.rowid`,
    ).map((row) => ({
      id: row.id as string,
      finishedAt: row.finished_at as string,
      bytes: row.bytes as number,
    }));
  }

  updateRun(id: string, patch: RunPatch): void {
    this.#update('test_runs', id, patch);
  }

  /** The conversation of a question (`agent_questions` belongs to the agent side; read only). */
  /** The conversation an agent run belongs to (null: unknown run, or one without a conversation). */
  /**
   * The conversation of a conversation-level agent run. A graph task's agent run (FAZ 8, K-265)
   * has none here: it drives only its task's own test run, never the conversation's.
   */
  agentRunConversation(agentRunId: string): string | null {
    const row = this.#get(
      'SELECT conversation_id FROM agent_runs WHERE id = ? AND graph_id IS NULL',
      agentRunId,
    );
    return row ? (row.conversation_id as string | null) : null;
  }

  questionConversation(questionId: string): string | null {
    const row = this.#get('SELECT conversation_id FROM agent_questions WHERE id = ?', questionId);
    return row ? (row.conversation_id as string) : null;
  }

  /** FAZ 8 (#381, K-300): the graph task a question was asked for; null for any other question. */
  questionGraph(questionId: string): { graphId: string; graphTaskId: string } | null {
    const row = this.#get(
      'SELECT graph_id, graph_task_id FROM agent_questions WHERE id = ?',
      questionId,
    );
    return row && typeof row.graph_id === 'string' && typeof row.graph_task_id === 'string'
      ? { graphId: row.graph_id, graphTaskId: row.graph_task_id }
      : null;
  }

  /* ---------------------------------- cases --------------------------------- */

  insertCase(record: CaseRecord): void {
    const c = record.testCase;
    this.#run(
      `INSERT INTO test_cases (id, run_id, idx, title, kind, technique, requirement, expected, state,
         agent_id, has_side_effects, start_url, source_case_id, started_at, scenario_id,
         requirement_ids_json, tags_json, platform, test_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      c.id,
      c.runId,
      c.index,
      c.title,
      c.kind,
      c.technique,
      c.requirement,
      c.expected,
      c.state,
      c.agentId,
      c.hasSideEffects ? 1 : 0,
      record.startUrl,
      record.sourceCaseId,
      c.startedAt,
      c.scenarioId ?? null,
      JSON.stringify(c.requirementIds ?? []),
      c.tags !== undefined && c.tags.length > 0 ? JSON.stringify(c.tags) : null,
      c.platform ?? null,
      c.testType ?? null,
    );
  }

  nextCaseIndex(runId: string): number {
    const row = this.#get('SELECT count(*) AS n FROM test_cases WHERE run_id = ?', runId);
    return (row?.n as number | undefined) ?? 0;
  }

  getCaseRecord(id: string): CaseRecord | undefined {
    const row = this.#get(`${CASE_SELECT} WHERE c.id = ?`, id);
    return row
      ? {
          testCase: toCase(row),
          startUrl: text(row.start_url),
          sourceCaseId: text(row.source_case_id),
        }
      : undefined;
  }

  /**
   * The case an agent recorded that a replay case ultimately repeats: `source_case_id` is
   * followed back through reruns of reruns to the case without a source. A rerun of a rerun
   * thus replays the ORIGINAL recording with the original run's setup (earlier cases, OpenAPI
   * loads), which the intermediate rerun ran unrecorded. A broken link stops at the last case
   * found. Undefined: `id` itself is not a case.
   */
  replayOrigin(id: string): CaseRecord | undefined {
    let record = this.getCaseRecord(id);
    const seen = new Set<string>();
    while (record?.sourceCaseId && !seen.has(record.testCase.id) && seen.size < 64) {
      seen.add(record.testCase.id);
      const earlier = this.getCaseRecord(record.sourceCaseId);
      if (!earlier) break;
      record = earlier;
    }
    return record;
  }

  getCase(id: string): TestCase | undefined {
    return this.getCaseRecord(id)?.testCase;
  }

  listCases(runId: string): TestCase[] {
    return this.#all(`${CASE_SELECT} WHERE c.run_id = ? ORDER BY c.idx`, runId).map(toCase);
  }

  updateCase(id: string, patch: CasePatch): void {
    this.#update('test_cases', id, patch);
  }

  /* ---------------------------------- steps --------------------------------- */

  insertStep(step: RunStep, replay: StepReplay | null): void {
    this.#run(
      `INSERT INTO run_steps (id, run_id, case_id, idx, kind, tool, title, agent_id, action_json,
         replay_json, status, brittle, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      step.id,
      step.runId,
      step.caseId,
      step.index,
      step.kind,
      step.tool,
      step.title,
      step.agentId,
      step.action === null ? null : JSON.stringify(step.action),
      replay === null ? null : JSON.stringify(replay),
      step.status,
      step.brittle ? 1 : 0,
      step.startedAt,
    );
  }

  updateStep(id: string, patch: StepPatch): void {
    this.#update('run_steps', id, patch);
  }

  getStep(id: string): RunStep | undefined {
    const row = this.#get(`${STEP_SELECT} WHERE s.id = ?`, id);
    return row ? toStep(row) : undefined;
  }

  countSteps(runId: string): number {
    const row = this.#get('SELECT count(*) AS n FROM run_steps WHERE run_id = ?', runId);
    return (row?.n as number | undefined) ?? 0;
  }

  /** Ascending by index; `after` is exclusive. Returns one more than `limit` when there is more. */
  listSteps(
    runId: string,
    filter: { caseId?: string | undefined; after?: number | undefined; limit: number },
  ): RunStep[] {
    return this.#all(
      `${STEP_SELECT} WHERE s.run_id = ? AND s.idx > ? AND (? IS NULL OR s.case_id = ?)
       ORDER BY s.idx LIMIT ?`,
      runId,
      filter.after ?? -1,
      filter.caseId ?? null,
      filter.caseId ?? null,
      filter.limit,
    ).map(toStep);
  }

  /** The case's steps with their replay data, in execution order. */
  listCaseSteps(caseId: string): ReplayableStep[] {
    return this.#all(`${STEP_SELECT} WHERE s.case_id = ? ORDER BY s.idx`, caseId).map((row) => ({
      step: toStep(row),
      replay: jsonOrNull<StepReplay>(row.replay_json),
    }));
  }

  /**
   * The steps a run recorded outside any case, in order (an agent's exploration: opening the
   * application, signing in, navigating). A rerun repeats them as setup (K-322).
   */
  listLooseSteps(runId: string): ReplayableStep[] {
    return this.#all(
      `${STEP_SELECT} WHERE s.run_id = ? AND s.case_id IS NULL ORDER BY s.idx`,
      runId,
    ).map((row) => ({ step: toStep(row), replay: jsonOrNull<StepReplay>(row.replay_json) }));
  }

  /** The succeeded `http.openapi` steps of a run, in order (inside a case or outside any). */
  listOpenApiLoads(runId: string): ReplayableStep[] {
    return this.#all(
      `${STEP_SELECT} WHERE s.run_id = ? AND s.tool = 'http.openapi' AND s.status = 'succeeded' ORDER BY s.idx`,
      runId,
    ).map((row) => ({ step: toStep(row), replay: jsonOrNull<StepReplay>(row.replay_json) }));
  }

  /** Steps a stopped or dead run left `running`. */
  cancelRunningSteps(runId: string, at: string): void {
    this.#run(
      `UPDATE run_steps SET status = 'cancelled', finished_at = ? WHERE run_id = ? AND status = 'running'`,
      at,
      runId,
    );
  }

  /* ------------------------------- assertions ------------------------------- */

  insertAssertion(assertion: Assertion, ordinal: number): void {
    this.#run(
      `INSERT INTO assertions (id, run_id, case_id, step_id, ordinal, type, description, expected_json,
         actual_json, status, source, failure_reason, evidence_ids_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      assertion.id,
      assertion.runId,
      assertion.caseId,
      assertion.stepId,
      ordinal,
      assertion.type,
      assertion.description,
      JSON.stringify(assertion.expected ?? null),
      JSON.stringify(assertion.actual ?? null),
      assertion.status,
      assertion.source,
      assertion.failureReason,
      JSON.stringify(assertion.evidenceIds),
      assertion.createdAt,
    );
  }

  /** Oldest first; `after` is the id of the last assertion already seen. */
  listAssertions(
    runId: string,
    filter: {
      caseId?: string | undefined;
      status?: AssertionStatus | undefined;
      after?: string | undefined;
      limit?: number | undefined;
    } = {},
  ): Assertion[] {
    const after =
      filter.after !== undefined
        ? ((this.#get(
            'SELECT rowid AS r FROM assertions WHERE id = ? AND run_id = ?',
            filter.after,
            runId,
          )?.r as number | undefined) ?? 0)
        : 0;
    return this.#all(
      `SELECT * FROM assertions WHERE run_id = ? AND rowid > ? AND (? IS NULL OR case_id = ?)
         AND (? IS NULL OR status = ?) ORDER BY rowid LIMIT ?`,
      runId,
      after,
      filter.caseId ?? null,
      filter.caseId ?? null,
      filter.status ?? null,
      filter.status ?? null,
      filter.limit ?? -1,
    ).map(toAssertion);
  }

  /** The case's assertions with the position each has inside its step. */
  listCaseAssertions(caseId: string): { assertion: Assertion; ordinal: number }[] {
    return this.#all('SELECT * FROM assertions WHERE case_id = ? ORDER BY rowid', caseId).map(
      (row) => ({ assertion: toAssertion(row), ordinal: row.ordinal as number }),
    );
  }

  /* -------------------------------- evidence -------------------------------- */

  insertEvidence(evidence: Evidence): void {
    this.#run(
      `INSERT INTO evidence (id, run_id, case_id, step_id, agent_id, type, title, media_type, size_bytes,
         sha256, relative_path, missing, sensitive, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      evidence.id,
      evidence.runId,
      evidence.caseId,
      evidence.stepId,
      evidence.agentId,
      evidence.type,
      evidence.title,
      evidence.mediaType,
      evidence.sizeBytes,
      evidence.sha256,
      evidence.relativePath,
      evidence.missing ? 1 : 0,
      evidence.sensitive ? 1 : 0,
      JSON.stringify(evidence.metadata),
      evidence.createdAt,
    );
  }

  getEvidence(id: string): Evidence | undefined {
    const row = this.#get('SELECT * FROM evidence WHERE id = ?', id);
    return row ? toEvidence(row) : undefined;
  }

  listEvidence(
    runId: string,
    filter: {
      caseId?: string | undefined;
      stepId?: string | undefined;
      type?: EvidenceType | undefined;
      /** Id of the last evidence already seen (same order: oldest first). */
      after?: string | undefined;
      limit?: number | undefined;
    } = {},
  ): Evidence[] {
    const anchor =
      filter.after !== undefined
        ? this.#get(
            'SELECT created_at AS c, rowid AS r FROM evidence WHERE id = ? AND run_id = ?',
            filter.after,
            runId,
          )
        : undefined;
    const at = (anchor?.c as string | undefined) ?? null;
    return this.#all(
      `SELECT * FROM evidence WHERE run_id = ? AND (? IS NULL OR case_id = ?)
         AND (? IS NULL OR step_id = ?) AND (? IS NULL OR type = ?)
         AND (? IS NULL OR created_at > ? OR (created_at = ? AND rowid > ?))
       ORDER BY created_at, rowid LIMIT ?`,
      runId,
      filter.caseId ?? null,
      filter.caseId ?? null,
      filter.stepId ?? null,
      filter.stepId ?? null,
      filter.type ?? null,
      filter.type ?? null,
      at,
      at,
      at,
      (anchor?.r as number | undefined) ?? 0,
      filter.limit ?? -1,
    ).map(toEvidence);
  }

  /** Bytes ever written for the run (the per-run ceiling counts what was produced). */
  evidenceBytes(runId: string): number {
    const row = this.#get(
      'SELECT COALESCE(sum(size_bytes), 0) AS n FROM evidence WHERE run_id = ?',
      runId,
    );
    return (row?.n as number | undefined) ?? 0;
  }

  markEvidenceMissing(id: string): void {
    this.#run('UPDATE evidence SET missing = 1 WHERE id = ?', id);
  }

  markRunEvidenceMissing(runId: string): number {
    return this.#run('UPDATE evidence SET missing = 1 WHERE run_id = ? AND missing = 0', runId);
  }

  /* ------------------------------ instructions ------------------------------ */

  insertInstruction(instruction: RunInstruction): void {
    this.#run(
      'INSERT INTO run_instructions (id, run_id, text, status, created_at) VALUES (?, ?, ?, ?, ?)',
      instruction.id,
      instruction.runId,
      instruction.text,
      instruction.status,
      instruction.createdAt,
    );
  }

  listInstructions(runId: string): RunInstruction[] {
    return this.#all(
      'SELECT * FROM run_instructions WHERE run_id = ? ORDER BY created_at, rowid',
      runId,
    ).map(toInstruction);
  }

  /** Queued instructions change state together; returns them in their new state. */
  closeQueuedInstructions(
    runId: string,
    status: 'delivered' | 'expired',
    at: string,
  ): RunInstruction[] {
    return this.transaction(() => {
      const queued = this.#all(
        `SELECT * FROM run_instructions WHERE run_id = ? AND status = 'queued' ORDER BY created_at, rowid`,
        runId,
      ).map(toInstruction);
      if (queued.length === 0) return [];
      this.#run(
        `UPDATE run_instructions SET status = ?, delivered_at = ? WHERE run_id = ? AND status = 'queued'`,
        status,
        status === 'delivered' ? at : null,
        runId,
      );
      return queued.map((i) => ({
        ...i,
        status,
        deliveredAt: status === 'delivered' ? at : null,
      }));
    });
  }
}
