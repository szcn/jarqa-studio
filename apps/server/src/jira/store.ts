/**
 * Jira persistence (`0009_jira.sql`, `0010_jira_scoped_token.sql`, `0011_jira_updated_prompt.sql`, `0012_jira_question_answers.sql`). Synchronous, like the other stores. No credential is ever
 * written here; issue texts are the sanitised copies.
 */
import type BetterSqlite3 from 'better-sqlite3';
import {
  JiraConnection,
  JiraCriteriaField,
  JiraCustomFieldId,
  JiraCriterion,
  JiraDefectDraft,
  JiraIssueRead,
  JiraOpenQuestion,
  RUN_TERMINAL_STATES,
} from '@studio/contracts';
import type {
  JiraAuthMethod,
  JiraConnectionState,
  JiraContentPolicy,
  JiraWriteApproval,
  JiraWriteApprovalStatus,
} from '@studio/contracts';

type Row = Record<string, unknown>;
type Value = string | number | null;

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const int = (value: unknown): number | null => (typeof value === 'number' ? value : null);

export interface ConnectionRow {
  id: string;
  baseUrl: string;
  origin: string;
  deployment: 'cloud' | 'data_center';
  authMethod: JiraAuthMethod;
  /** Scoped-token connections only (`0010_jira_scoped_token.sql`); not a secret. */
  cloudId: string | null;
  accountLabel: string;
  credentialStored: boolean;
  writesEnabled: boolean;
  criteriaFields: JiraCriteriaField[];
  /** `0011_jira_updated_prompt.sql` (K-115). */
  contentPolicy: JiraContentPolicy;
  /** Custom field allowlist fetched on read (`0011`). */
  extraFields: string[];
  state: JiraConnectionState;
  stateDetail: string | null;
  httpStatus: number | null;
  retryAfterSec: number | null;
  checkedAt: string | null;
  lastConnectedAt: string | null;
  remoteDisplayName: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * The contract shape. `gatewayOrigin` is the process's Atlassian gateway (`gateway.ts`); it only
 * shows in `apiBaseUrl` of a scoped-token connection.
 */
export function toConnection(row: ConnectionRow, gatewayOrigin: string): JiraConnection {
  const gateway = row.authMethod === 'scoped_api_token' && row.cloudId !== null;
  return JiraConnection.parse({
    id: row.id,
    baseUrl: row.baseUrl,
    deployment: row.deployment,
    authMethod: row.authMethod,
    apiVersion: row.deployment === 'cloud' ? '3' : '2',
    apiRoute: gateway ? 'cloud_gateway' : 'site',
    cloudId: gateway ? row.cloudId : null,
    apiBaseUrl: gateway ? `${gatewayOrigin}/ex/jira/${row.cloudId}` : row.baseUrl,
    accountLabel: row.accountLabel,
    credentialStored: row.credentialStored,
    writes: row.writesEnabled ? 'enabled' : 'disabled',
    criteriaFields: row.criteriaFields,
    contentPolicy: row.contentPolicy,
    extraFields: row.extraFields,
    status: {
      state: row.state,
      checkedAt: row.checkedAt,
      detail: row.stateDetail,
      httpStatus: row.httpStatus,
      retryAfterSec: row.retryAfterSec,
      lastConnectedAt: row.lastConnectedAt,
      remoteDisplayName: row.remoteDisplayName,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/**
 * A read stored before `0011` has no `revision` in its JSON; it equals the read's own id, update
 * stamp, hash and previous read, so it is filled on load (lossless, not invented).
 */
export function withRevision(read: JiraIssueRead): JiraIssueRead {
  if (read.revision !== null) return read;
  return {
    ...read,
    revision: {
      jiraUpdated: read.jiraUpdated,
      contentHash: read.contentHash,
      readId: read.id,
      previousReadId: read.previousReadId,
      // The hash of a read without `revision` was made over the old field set (K-118).
      hashVersion: 1,
    },
  };
}

export interface RunLinkRow {
  runId: string;
  connectionId: string;
  issueKey: string;
  readId: string;
  snapshot: JiraIssueRead;
  criteria: JiraCriterion[];
  linkedAt: string;
}

export interface ProposalRow {
  conversationId: string;
  id: string;
  connectionId: string;
  issueKey: string;
  kind: 'ai_suggested' | 'assumption' | 'question';
  item: JiraCriterion | JiraOpenQuestion;
  createdAt: string;
}

/** A user's answer to an open question of a conversation's issue (`0012`, K-150). */
export interface QuestionAnswerRow {
  conversationId: string;
  connectionId: string;
  issueKey: string;
  questionId: string;
  answer: string;
  clientRequestId: string;
  userMessageId: string;
  answeredAt: string;
  /** K-180: when the carrying message was replaced; null while the answer is current. */
  supersededAt?: string | null;
}

export class JiraStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  #all(sql: string, ...params: Value[]): Row[] {
    return this.#db.prepare(sql).all(...params) as Row[];
  }
  #get(sql: string, ...params: Value[]): Row | undefined {
    return this.#db.prepare(sql).get(...params) as Row | undefined;
  }
  #run(sql: string, ...params: Value[]): number {
    return this.#db.prepare(sql).run(...params).changes;
  }

  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn)();
  }

  /* ------------------------------ connections ------------------------------ */

  #toConnectionRow(row: Row): ConnectionRow {
    let fields: JiraCriteriaField[];
    try {
      fields = JiraCriteriaField.array().parse(JSON.parse(String(row.criteria_fields_json)));
    } catch {
      fields = [];
    }
    let extraFields: string[];
    try {
      extraFields = JiraCustomFieldId.array()
        .max(20)
        .parse(JSON.parse(String(row.extra_fields_json)));
    } catch {
      extraFields = [];
    }
    return {
      id: String(row.id),
      baseUrl: String(row.base_url),
      origin: String(row.origin),
      deployment: row.deployment as ConnectionRow['deployment'],
      authMethod: row.auth_method as ConnectionRow['authMethod'],
      cloudId: text(row.cloud_id),
      accountLabel: String(row.account_label),
      credentialStored: row.credential_stored === 1,
      writesEnabled: row.writes_enabled === 1,
      criteriaFields: fields,
      contentPolicy: row.content_policy as JiraContentPolicy,
      extraFields,
      state: row.state as JiraConnectionState,
      stateDetail: text(row.state_detail),
      httpStatus: int(row.http_status),
      retryAfterSec: int(row.retry_after_sec),
      checkedAt: text(row.checked_at),
      lastConnectedAt: text(row.last_connected_at),
      remoteDisplayName: text(row.remote_display_name),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listConnections(): ConnectionRow[] {
    return this.#all('SELECT * FROM jira_connections ORDER BY created_at, id').map((row) =>
      this.#toConnectionRow(row),
    );
  }

  getConnection(id: string): ConnectionRow | undefined {
    const row = this.#get('SELECT * FROM jira_connections WHERE id = ?', id);
    return row ? this.#toConnectionRow(row) : undefined;
  }

  findConnectionByBase(baseUrl: string): ConnectionRow | undefined {
    const row = this.#get('SELECT * FROM jira_connections WHERE base_url = ?', baseUrl);
    return row ? this.#toConnectionRow(row) : undefined;
  }

  insertConnection(row: ConnectionRow): void {
    this.#run(
      `INSERT INTO jira_connections (id, base_url, origin, deployment, auth_method, cloud_id,
        account_label, credential_stored, writes_enabled, criteria_fields_json, content_policy,
        extra_fields_json, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'not_checked', ?, ?)`,
      row.id,
      row.baseUrl,
      row.origin,
      row.deployment,
      row.authMethod,
      row.cloudId,
      row.accountLabel,
      row.credentialStored ? 1 : 0,
      JSON.stringify(row.criteriaFields),
      row.contentPolicy,
      JSON.stringify(row.extraFields),
      row.createdAt,
      row.updatedAt,
    );
  }

  updateConnection(
    id: string,
    patch: Partial<
      Pick<
        ConnectionRow,
        | 'accountLabel'
        | 'credentialStored'
        | 'writesEnabled'
        | 'criteriaFields'
        | 'contentPolicy'
        | 'extraFields'
        | 'state'
        | 'stateDetail'
        | 'httpStatus'
        | 'retryAfterSec'
        | 'checkedAt'
        | 'lastConnectedAt'
        | 'remoteDisplayName'
      >
    >,
  ): void {
    const columns: Record<string, Value | undefined> = {
      account_label: patch.accountLabel,
      credential_stored:
        patch.credentialStored === undefined ? undefined : patch.credentialStored ? 1 : 0,
      writes_enabled: patch.writesEnabled === undefined ? undefined : patch.writesEnabled ? 1 : 0,
      criteria_fields_json:
        patch.criteriaFields === undefined ? undefined : JSON.stringify(patch.criteriaFields),
      content_policy: patch.contentPolicy,
      extra_fields_json:
        patch.extraFields === undefined ? undefined : JSON.stringify(patch.extraFields),
      state: patch.state,
      state_detail: patch.stateDetail,
      http_status: patch.httpStatus,
      retry_after_sec: patch.retryAfterSec,
      checked_at: patch.checkedAt,
      last_connected_at: patch.lastConnectedAt,
      remote_display_name: patch.remoteDisplayName,
    };
    const set = Object.entries(columns).filter(([, value]) => value !== undefined);
    if (set.length === 0) return;
    this.#run(
      `UPDATE jira_connections SET ${set.map(([name]) => `${name} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
      ...set.map(([, value]) => value as Value),
      new Date().toISOString(),
      id,
    );
  }

  /**
   * K-426: the Cloud credential kind of a connection changes; `auth_method` and `cloud_id` in ONE
   * statement (the table's CHECK ties them). Nothing else of the row changes.
   */
  setAuthMethod(
    id: string,
    authMethod: 'api_token' | 'scoped_api_token',
    cloudId: string | null,
  ): boolean {
    return (
      this.#run(
        `UPDATE jira_connections SET auth_method = ?, cloud_id = ?, updated_at = ? WHERE id = ? AND deployment = 'cloud'`,
        authMethod,
        authMethod === 'scoped_api_token' ? cloudId : null,
        new Date().toISOString(),
        id,
      ) > 0
    );
  }

  deleteConnection(id: string): boolean {
    return this.#run('DELETE FROM jira_connections WHERE id = ?', id) > 0;
  }

  /* --------------------------------- reads --------------------------------- */

  insertRead(read: JiraIssueRead): void {
    this.#run(
      `INSERT INTO jira_issue_reads (id, connection_id, issue_key, conversation_id, read_at,
        jira_updated, content_hash, previous_read_id, issue_id, source_id, read_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      read.id,
      read.connectionId,
      read.issueKey,
      read.conversationId,
      read.readAt,
      read.jiraUpdated,
      read.contentHash,
      read.previousReadId,
      read.issue.issueId,
      read.issue.sourceId,
      JSON.stringify(read),
    );
  }

  #toRead(row: Row | undefined): JiraIssueRead | undefined {
    if (!row) return undefined;
    // The stored copy is immutable, except that a deleted conversation is unlinked.
    const read = withRevision(JiraIssueRead.parse(JSON.parse(String(row.read_json))));
    return { ...read, conversationId: text(row.conversation_id) };
  }

  getRead(id: string): JiraIssueRead | undefined {
    return this.#toRead(this.#get('SELECT * FROM jira_issue_reads WHERE id = ?', id));
  }

  latestRead(connectionId: string, issueKey: string): JiraIssueRead | undefined {
    return this.#toRead(
      this.#get(
        `SELECT * FROM jira_issue_reads WHERE connection_id = ? AND issue_key = ?
         ORDER BY read_at DESC, rowid DESC LIMIT 1`,
        connectionId,
        issueKey,
      ),
    );
  }

  listReads(connectionId: string, issueKey: string, limit: number): JiraIssueRead[] {
    return this.#all(
      `SELECT * FROM jira_issue_reads WHERE connection_id = ? AND issue_key = ?
       ORDER BY read_at DESC, rowid DESC LIMIT ?`,
      connectionId,
      issueKey,
      limit,
    ).map((row) => this.#toRead(row)!);
  }

  /* --------------------------------- focus --------------------------------- */

  setFocus(conversationId: string, connectionId: string, issueKey: string, readId: string): void {
    this.#run(
      `INSERT INTO jira_conversation_focus (conversation_id, connection_id, issue_key, read_id, set_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (conversation_id) DO UPDATE SET connection_id = excluded.connection_id,
         issue_key = excluded.issue_key, read_id = excluded.read_id, set_at = excluded.set_at`,
      conversationId,
      connectionId,
      issueKey,
      readId,
      new Date().toISOString(),
    );
  }

  getFocus(
    conversationId: string,
  ): { connectionId: string; issueKey: string; readId: string; setAt: string } | undefined {
    const row = this.#get(
      'SELECT * FROM jira_conversation_focus WHERE conversation_id = ?',
      conversationId,
    );
    return row
      ? {
          connectionId: String(row.connection_id),
          issueKey: String(row.issue_key),
          readId: String(row.read_id),
          setAt: String(row.set_at),
        }
      : undefined;
  }

  clearFocus(conversationId: string): boolean {
    return (
      this.#run('DELETE FROM jira_conversation_focus WHERE conversation_id = ?', conversationId) > 0
    );
  }

  conversationExists(conversationId: string): boolean {
    return this.#get('SELECT 1 AS x FROM conversations WHERE id = ?', conversationId) !== undefined;
  }

  /* ------------------------------- proposals ------------------------------- */

  upsertProposal(row: ProposalRow): void {
    this.#run(
      `INSERT INTO jira_proposals (conversation_id, id, connection_id, issue_key, kind, item_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (conversation_id, id) DO UPDATE SET item_json = excluded.item_json`,
      row.conversationId,
      row.id,
      row.connectionId,
      row.issueKey,
      row.kind,
      JSON.stringify(row.item),
      row.createdAt,
    );
  }

  listProposals(conversationId: string, connectionId: string, issueKey: string): ProposalRow[] {
    return this.#all(
      `SELECT * FROM jira_proposals WHERE conversation_id = ? AND connection_id = ? AND issue_key = ?
       ORDER BY created_at, rowid`,
      conversationId,
      connectionId,
      issueKey,
    ).map((row) => ({
      conversationId: String(row.conversation_id),
      id: String(row.id),
      connectionId: String(row.connection_id),
      issueKey: String(row.issue_key),
      kind: row.kind as ProposalRow['kind'],
      item:
        row.kind === 'question'
          ? JiraOpenQuestion.parse(JSON.parse(String(row.item_json)))
          : JiraCriterion.parse(JSON.parse(String(row.item_json))),
      createdAt: String(row.created_at),
    }));
  }

  /** The newest `limit` reads made in a conversation, oldest first (references only). */
  listConversationReads(
    conversationId: string,
    limit: number,
  ): { readId: string; connectionId: string; issueKey: string; readAt: string }[] {
    return this.#all(
      `SELECT id, connection_id, issue_key, read_at FROM jira_issue_reads WHERE conversation_id = ?
       ORDER BY read_at DESC, rowid DESC LIMIT ?`,
      conversationId,
      limit,
    )
      .map((row) => ({
        readId: String(row.id),
        connectionId: String(row.connection_id),
        issueKey: String(row.issue_key),
        readAt: String(row.read_at),
      }))
      .reverse();
  }

  /** The newest read of an issue in a conversation, by its key or the key it was asked with. */
  latestReadIn(conversationId: string, key: string): JiraIssueRead | undefined {
    return this.#toRead(
      this.#get(
        `SELECT * FROM jira_issue_reads WHERE conversation_id = ?
           AND (issue_key = ? OR read_json ->> '$.askedKey' = ?)
         ORDER BY read_at DESC, rowid DESC LIMIT 1`,
        conversationId,
        key,
        key,
      ),
    );
  }

  /**
   * What the person wrote in a conversation, and the keys of the issues they opened in its Jira
   * panel, newest first; replaced messages are left out.
   */
  personWords(conversationId: string): string[] {
    return this.#all(
      `SELECT parts_json ->> '$[0].text' AS words, created_at AS at FROM messages
         WHERE conversation_id = ? AND role = 'user' AND superseded_at IS NULL
       UNION ALL
       SELECT issue_key || ' ' || coalesce(read_json ->> '$.askedKey', ''), read_at
         FROM jira_issue_reads WHERE conversation_id = ? AND read_json ->> '$.byPerson' = 1
       ORDER BY at DESC`,
      conversationId,
      conversationId,
    ).map((row) => text(row.words) ?? '');
  }

  /* ---------------------------- question answers --------------------------- */

  /**
   * Kept only when the question has no CURRENT answer (the first current answer stays; K-180:
   * a superseded one does not count) and the message carries no answer yet.
   */
  insertQuestionAnswer(row: QuestionAnswerRow): boolean {
    return (
      this.#run(
        `INSERT OR IGNORE INTO jira_question_answers (conversation_id, connection_id, issue_key,
          question_id, answer, client_request_id, user_message_id, answered_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        row.conversationId,
        row.connectionId,
        row.issueKey,
        row.questionId,
        row.answer,
        row.clientRequestId,
        row.userMessageId,
        row.answeredAt,
      ) > 0
    );
  }

  /**
   * K-180: answers whose carrying message was replaced (`messages.superseded_at`) are marked
   * superseded from that moment on. Idempotent; returns how many answers changed.
   */
  supersedeQuestionAnswers(conversationId: string): number {
    return this.#run(
      `UPDATE jira_question_answers
          SET superseded_at = (SELECT m.superseded_at FROM messages m
                                WHERE m.id = jira_question_answers.user_message_id
                                  AND m.conversation_id = jira_question_answers.conversation_id)
        WHERE conversation_id = ? AND superseded_at IS NULL
          AND EXISTS (SELECT 1 FROM messages m
                       WHERE m.id = jira_question_answers.user_message_id
                         AND m.conversation_id = jira_question_answers.conversation_id
                         AND m.superseded_at IS NOT NULL)`,
      conversationId,
    );
  }

  /**
   * Oldest first. `supersededAt` also reflects a carrying message replaced but not yet marked
   * here (read-only: the mark is written by `supersedeQuestionAnswers`).
   */
  listQuestionAnswers(
    conversationId: string,
    connectionId: string,
    issueKey: string,
  ): QuestionAnswerRow[] {
    return this.#all(
      `SELECT a.*, coalesce(a.superseded_at, m.superseded_at) AS effective_superseded_at
         FROM jira_question_answers a
         LEFT JOIN messages m ON m.id = a.user_message_id AND m.conversation_id = a.conversation_id
        WHERE a.conversation_id = ? AND a.connection_id = ? AND a.issue_key = ?
        ORDER BY a.answered_at, a.rowid`,
      conversationId,
      connectionId,
      issueKey,
    ).map((row) => ({
      conversationId: String(row.conversation_id),
      connectionId: String(row.connection_id),
      issueKey: String(row.issue_key),
      questionId: String(row.question_id),
      answer: String(row.answer),
      clientRequestId: String(row.client_request_id),
      userMessageId: String(row.user_message_id),
      answeredAt: String(row.answered_at),
      supersededAt:
        row.effective_superseded_at === null ? null : String(row.effective_superseded_at),
    }));
  }

  /* ------------------------------- run links ------------------------------- */

  insertRunLink(link: RunLinkRow): boolean {
    return (
      this.#run(
        `INSERT OR IGNORE INTO jira_run_links (run_id, connection_id, issue_key, read_id, snapshot_json,
          criteria_json, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        link.runId,
        link.connectionId,
        link.issueKey,
        link.readId,
        JSON.stringify(link.snapshot),
        JSON.stringify(link.criteria),
        link.linkedAt,
      ) > 0
    );
  }

  getRunLink(runId: string): RunLinkRow | undefined {
    const row = this.#get('SELECT * FROM jira_run_links WHERE run_id = ?', runId);
    if (!row) return undefined;
    return {
      runId: String(row.run_id),
      connectionId: String(row.connection_id),
      issueKey: String(row.issue_key),
      readId: String(row.read_id),
      snapshot: withRevision(JiraIssueRead.parse(JSON.parse(String(row.snapshot_json)))),
      criteria: JiraCriterion.array().parse(JSON.parse(String(row.criteria_json))),
      linkedAt: String(row.linked_at),
    };
  }

  listRunLinksOfConversation(
    conversationId: string,
  ): { runId: string; readId: string; issueKey: string; linkedAt: string }[] {
    return this.#all(
      `SELECT l.run_id, l.read_id, l.issue_key, l.linked_at FROM jira_run_links l
       JOIN test_runs r ON r.id = l.run_id WHERE r.conversation_id = ? ORDER BY l.linked_at`,
      conversationId,
    ).map((row) => ({
      runId: String(row.run_id),
      readId: String(row.read_id),
      issueKey: String(row.issue_key),
      linkedAt: String(row.linked_at),
    }));
  }

  /**
   * Finished runs linked to any of `issueKeys` on one connection, newest finish first (the
   * regression candidates' rows). Bounded by `limit`.
   */
  listFinishedRunLinks(
    connectionId: string,
    issueKeys: readonly string[],
    limit: number,
  ): { runId: string; issueKey: string; finishedAt: string }[] {
    if (issueKeys.length === 0) return [];
    const terminal = RUN_TERMINAL_STATES.map(() => '?').join(', ');
    const keys = issueKeys.map(() => '?').join(', ');
    return this.#all(
      `SELECT l.run_id, l.issue_key, COALESCE(r.finished_at, r.created_at) AS finished
       FROM jira_run_links l JOIN test_runs r ON r.id = l.run_id
       WHERE l.connection_id = ? AND l.issue_key IN (${keys}) AND r.state IN (${terminal})
       ORDER BY finished DESC, l.run_id DESC LIMIT ?`,
      connectionId,
      ...issueKeys,
      ...RUN_TERMINAL_STATES,
      limit,
    ).map((row) => ({
      runId: String(row.run_id),
      issueKey: String(row.issue_key),
      finishedAt: String(row.finished),
    }));
  }

  /** The reserved Phase 6 column: the run list filters on it (`?jira=KEY`). */
  setRunJiraKey(runId: string, issueKey: string): void {
    this.#run(
      'UPDATE test_runs SET jira_key = ? WHERE id = ? AND jira_key IS NULL',
      issueKey,
      runId,
    );
  }

  /* -------------------------------- defects -------------------------------- */

  insertDraft(draft: JiraDefectDraft): void {
    this.#run(
      `INSERT INTO jira_defect_drafts (id, run_id, case_id, connection_id, issue_key, status,
        content_hash, draft_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      draft.id,
      draft.runId,
      draft.caseId,
      draft.connectionId,
      draft.issueKey,
      draft.status,
      draft.contentHash,
      JSON.stringify(draft),
      draft.createdAt,
      draft.updatedAt,
    );
  }

  updateDraft(draft: JiraDefectDraft): void {
    this.#run(
      `UPDATE jira_defect_drafts SET status = ?, content_hash = ?, draft_json = ?, updated_at = ?
       WHERE id = ?`,
      draft.status,
      draft.contentHash,
      JSON.stringify(draft),
      draft.updatedAt,
      draft.id,
    );
  }

  getDraft(id: string): JiraDefectDraft | undefined {
    const row = this.#get('SELECT draft_json FROM jira_defect_drafts WHERE id = ?', id);
    return row ? JiraDefectDraft.parse(JSON.parse(String(row.draft_json))) : undefined;
  }

  listDrafts(runId: string | null): JiraDefectDraft[] {
    return (
      runId === null
        ? this.#all('SELECT draft_json FROM jira_defect_drafts ORDER BY created_at DESC LIMIT 200')
        : this.#all(
            'SELECT draft_json FROM jira_defect_drafts WHERE run_id = ? ORDER BY created_at DESC',
            runId,
          )
    ).map((row) => JiraDefectDraft.parse(JSON.parse(String(row.draft_json))));
  }

  /* ------------------------------- approvals ------------------------------- */

  #toApproval(row: Row): JiraWriteApproval {
    return {
      id: String(row.id),
      draftId: String(row.draft_id),
      connectionId: String(row.connection_id),
      siteOrigin: String(row.site_origin),
      operation: row.operation as JiraWriteApproval['operation'],
      issueKey: text(row.issue_key),
      projectKey: text(row.project_key),
      issueType: text(row.issue_type),
      contentHash: String(row.content_hash),
      idempotencyKey: String(row.idempotency_key),
      status: row.status as JiraWriteApprovalStatus,
      remote:
        typeof row.remote_id === 'string' ? { id: row.remote_id, key: text(row.remote_key) } : null,
      detail: text(row.detail),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  insertApproval(approval: JiraWriteApproval): void {
    this.#run(
      `INSERT INTO jira_write_approvals (id, draft_id, connection_id, site_origin, operation, issue_key,
        project_key, issue_type, content_hash, idempotency_key, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      approval.id,
      approval.draftId,
      approval.connectionId,
      approval.siteOrigin,
      approval.operation,
      approval.issueKey,
      approval.projectKey,
      approval.issueType,
      approval.contentHash,
      approval.idempotencyKey,
      approval.status,
      approval.createdAt,
      approval.updatedAt,
    );
  }

  getApproval(id: string): JiraWriteApproval | undefined {
    const row = this.#get('SELECT * FROM jira_write_approvals WHERE id = ?', id);
    return row ? this.#toApproval(row) : undefined;
  }

  listApprovals(draftId: string): JiraWriteApproval[] {
    return this.#all(
      'SELECT * FROM jira_write_approvals WHERE draft_id = ? ORDER BY created_at, rowid',
      draftId,
    ).map((row) => this.#toApproval(row));
  }

  /**
   * Compare-and-set of an approval's status: changes it only when it is in one of `from`.
   * The write path uses it so two requests can never both execute one approval.
   */
  transitionApproval(
    id: string,
    from: readonly JiraWriteApprovalStatus[],
    to: JiraWriteApprovalStatus,
    extra: { remoteId?: string; remoteKey?: string | null; detail?: string | null } = {},
  ): boolean {
    return (
      this.#run(
        `UPDATE jira_write_approvals SET status = ?, remote_id = COALESCE(?, remote_id),
          remote_key = COALESCE(?, remote_key), detail = ?, updated_at = ?
         WHERE id = ? AND status IN (${from.map(() => '?').join(', ')})`,
        to,
        extra.remoteId ?? null,
        extra.remoteKey ?? null,
        extra.detail ?? null,
        new Date().toISOString(),
        id,
        ...from,
      ) > 0
    );
  }

  /**
   * Every not-yet-executed approval of a draft becomes invalid (its content or target changed).
   * An `ambiguous` one is NOT touched: that write may have happened; it must be settled first.
   */
  invalidateApprovals(draftId: string, detail: string): string[] {
    const open = this.#all(
      `SELECT id FROM jira_write_approvals WHERE draft_id = ? AND status = 'approved'`,
      draftId,
    ).map((row) => String(row.id));
    for (const id of open) this.transitionApproval(id, ['approved'], 'invalidated', { detail });
    return open;
  }

  hasAmbiguousApproval(draftId: string): boolean {
    return (
      this.#get(
        `SELECT 1 AS x FROM jira_write_approvals WHERE draft_id = ? AND status IN ('ambiguous', 'executing')`,
        draftId,
      ) !== undefined
    );
  }

  /** Another approval of the same draft whose write is in flight or unsettled (`executing`, `ambiguous`). */
  otherUnsettledApproval(draftId: string, exceptId: string): string | null {
    const row = this.#get(
      `SELECT id FROM jira_write_approvals
        WHERE draft_id = ? AND id <> ? AND status IN ('ambiguous', 'executing') LIMIT 1`,
      draftId,
      exceptId,
    );
    return row ? String(row.id) : null;
  }

  /** Writes of a connection that may have reached Jira but were never settled. */
  connectionHasUnsettledWrites(connectionId: string): boolean {
    return (
      this.#get(
        `SELECT 1 AS x FROM jira_write_approvals WHERE connection_id = ? AND status IN ('ambiguous', 'executing')`,
        connectionId,
      ) !== undefined
    );
  }

  /**
   * At boot nothing can still be executing: a write that was in flight when the process stopped
   * may or may not have reached Jira, so it becomes `ambiguous` (looked up before any resend).
   */
  reconcileExecuting(detail: string): string[] {
    const stuck = this.#all(`SELECT id FROM jira_write_approvals WHERE status = 'executing'`).map(
      (row) => String(row.id),
    );
    for (const id of stuck) this.transitionApproval(id, ['executing'], 'ambiguous', { detail });
    return stuck;
  }

  /** Not-yet-executed approvals of a connection become invalid (writes switched off, credential changed). */
  invalidateConnectionApprovals(connectionId: string, detail: string): string[] {
    const open = this.#all(
      `SELECT id FROM jira_write_approvals WHERE connection_id = ? AND status = 'approved'`,
      connectionId,
    ).map((row) => String(row.id));
    for (const id of open) this.transitionApproval(id, ['approved'], 'invalidated', { detail });
    return open;
  }
}
