import type BetterSqlite3 from 'better-sqlite3';
import { RUN_TERMINAL_STATES, WORKSPACE_DRAFT_REVISIONS_MAX } from '@studio/contracts';
import { createHash } from 'node:crypto';
import { DraftProposal } from '@studio/contracts';
import type {
  AgentQuestion,
  DefinitionIssue,
  DraftKind,
  WorkspaceDraft,
  WorkspaceDraftRevision,
} from '@studio/contracts';

interface DraftRow {
  id: string;
  conversation_id: string;
  kind: string;
  name: string | null;
  title: string;
  content: string;
  previous_content: string | null;
  base_revision: number | null;
  issues_json: string;
  valid: number;
  status: string;
  iteration: number;
  saved_revision: number | null;
  message_id: string | null;
  updated_at: string;
  /* FAZ 8 (0017) */
  last_editor: string | null;
  composition_id: string | null;
  open_proposals: number;
}

/** The draft row with its open proposal count (FAZ 8). */
const SELECT_DRAFT = `SELECT d.*, (SELECT count(*) FROM workspace_draft_proposals p
    WHERE p.draft_id = d.id AND p.status = 'open') AS open_proposals FROM workspace_drafts d`;

export const sha256Of = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** An immutable pinned copy of a draft iteration (`skill_pins`). */
export interface DraftPin {
  draftId: string;
  iteration: number;
  name: string;
  content: string;
  sha256: string;
  pinnedAt: string;
}

function toDraft(row: DraftRow): WorkspaceDraft {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    kind: row.kind as DraftKind,
    name: row.name,
    title: row.title,
    content: row.content,
    previousContent: row.previous_content,
    baseRevision: row.base_revision,
    issues: JSON.parse(row.issues_json) as DefinitionIssue[],
    valid: row.valid === 1,
    status: row.status as WorkspaceDraft['status'],
    iteration: row.iteration,
    savedRevision: row.saved_revision,
    messageId: row.message_id,
    updatedAt: row.updated_at,
    // FAZ 8 (K-248): additive; a row written before 0017 has no editor and no composition.
    ...(row.last_editor === 'agent' || row.last_editor === 'user'
      ? { lastEditor: row.last_editor }
      : {}),
    ...(row.composition_id !== null ? { compositionId: row.composition_id } : {}),
    ...(row.open_proposals > 0 ? { openProposals: row.open_proposals } : {}),
  };
}

/**
 * Workspace drafts (`workspace_drafts`): what an agent wrote in a conversation and nobody has
 * saved yet. One row per conversation + kind + name; a new version replaces the content and
 * keeps the previous one for the "what changed" view.
 */
export class DraftsStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  get(id: string): WorkspaceDraft | undefined {
    const row = this.#sqlite.prepare(`${SELECT_DRAFT} WHERE d.id = ?`).get(id) as
      DraftRow | undefined;
    return row ? toDraft(row) : undefined;
  }

  find(conversationId: string, kind: DraftKind, name: string | null): WorkspaceDraft | undefined {
    const row = this.#sqlite
      .prepare(
        `${SELECT_DRAFT} WHERE d.conversation_id = ? AND d.kind = ? AND coalesce(d.name, '') = ?`,
      )
      .get(conversationId, kind, name ?? '') as DraftRow | undefined;
    return row ? toDraft(row) : undefined;
  }

  listByConversation(conversationId: string): WorkspaceDraft[] {
    return (
      this.#sqlite
        .prepare(`${SELECT_DRAFT} WHERE d.conversation_id = ? ORDER BY d.updated_at, d.rowid`)
        .all(conversationId) as DraftRow[]
    ).map(toDraft);
  }

  /**
   * Writes the draft and records its content as a revision, in one transaction. Only the
   * newest `WORKSPACE_DRAFT_REVISIONS_MAX` revisions of a draft are kept.
   */
  putWithRevision(draft: WorkspaceDraft): void {
    this.#sqlite.transaction(() => {
      this.put(draft);
      this.#sqlite
        .prepare(
          `INSERT OR REPLACE INTO workspace_draft_revisions
             (draft_id, iteration, content, valid, issue_count, updated_at, author)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          draft.id,
          draft.iteration,
          draft.content,
          draft.valid ? 1 : 0,
          draft.issues.length,
          draft.updatedAt,
          draft.lastEditor ?? null,
        );
      this.#sqlite
        .prepare(
          `DELETE FROM workspace_draft_revisions WHERE draft_id = ? AND iteration NOT IN (
             SELECT iteration FROM workspace_draft_revisions WHERE draft_id = ?
             ORDER BY iteration DESC LIMIT ?)`,
        )
        .run(draft.id, draft.id, WORKSPACE_DRAFT_REVISIONS_MAX);
    })();
  }

  /** The kept revisions of a draft, newest first. */
  revisions(draftId: string): WorkspaceDraftRevision[] {
    return (
      this.#sqlite
        .prepare(
          `SELECT draft_id, iteration, content, valid, issue_count, updated_at, author
           FROM workspace_draft_revisions WHERE draft_id = ? ORDER BY iteration DESC`,
        )
        .all(draftId) as Array<{
        draft_id: string;
        iteration: number;
        content: string;
        valid: number;
        issue_count: number;
        updated_at: string;
        author: string | null;
      }>
    ).map((row) => ({
      draftId: row.draft_id,
      iteration: row.iteration,
      content: row.content,
      valid: row.valid === 1,
      issueCount: row.issue_count,
      updatedAt: row.updated_at,
      ...(row.author === 'agent' || row.author === 'user' ? { author: row.author } : {}),
    }));
  }

  /** The content of one kept iteration; undefined when it was dropped (or never existed). */
  revisionContent(draftId: string, iteration: number): string | undefined {
    const row = this.#sqlite
      .prepare('SELECT content FROM workspace_draft_revisions WHERE draft_id = ? AND iteration = ?')
      .get(draftId, iteration) as { content: string } | undefined;
    return row?.content;
  }

  /* ------------------------------------------------ FAZ 8 §7 pins (0017) */

  /**
   * Pins an iteration: its text is copied once into `skill_pins` and never changes (a trigger
   * refuses updates). Pinning again returns the stored pin. Undefined when the iteration's text
   * is no longer kept.
   */
  pin(draftId: string, iteration: number, name: string): DraftPin | undefined {
    const existing = this.pinned(draftId, iteration);
    if (existing) return existing;
    const content = this.revisionContent(draftId, iteration);
    if (content === undefined) return undefined;
    const pin: DraftPin = {
      draftId,
      iteration,
      name,
      content,
      sha256: sha256Of(content),
      pinnedAt: new Date().toISOString(),
    };
    this.#sqlite
      .prepare(
        `INSERT OR IGNORE INTO skill_pins (draft_id, iteration, name, content, sha256, pinned_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(pin.draftId, pin.iteration, pin.name, pin.content, pin.sha256, pin.pinnedAt);
    return this.pinned(draftId, iteration);
  }

  pinned(draftId: string, iteration: number): DraftPin | undefined {
    const row = this.#sqlite
      .prepare('SELECT * FROM skill_pins WHERE draft_id = ? AND iteration = ?')
      .get(draftId, iteration) as
      | {
          draft_id: string;
          iteration: number;
          name: string;
          content: string;
          sha256: string;
          pinned_at: string;
        }
      | undefined;
    return row
      ? {
          draftId: row.draft_id,
          iteration: row.iteration,
          name: row.name,
          content: row.content,
          sha256: row.sha256,
          pinnedAt: row.pinned_at,
        }
      : undefined;
  }

  /* -------------------------------------------- FAZ 8 §8 proposals (0017) */

  /** `baseContent` is written with a new proposal only; an update keeps the stored one. */
  putProposal(proposal: DraftProposal, baseContent = ''): void {
    this.#sqlite
      .prepare(
        `INSERT INTO workspace_draft_proposals (id, draft_id, conversation_id, status, base_content, data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET status = excluded.status, data_json = excluded.data_json`,
      )
      .run(
        proposal.id,
        proposal.draftId,
        proposal.conversationId,
        proposal.status,
        baseContent,
        JSON.stringify(proposal),
        proposal.createdAt,
      );
  }

  proposalBase(id: string): string | undefined {
    const row = this.#sqlite
      .prepare('SELECT base_content FROM workspace_draft_proposals WHERE id = ?')
      .get(id) as { base_content: string } | undefined;
    return row?.base_content;
  }

  /** The newest iteration an agent wrote (its last view of the draft); undefined: none kept. */
  lastAgentIteration(draftId: string): number | undefined {
    const row = this.#sqlite
      .prepare(
        `SELECT max(iteration) AS n FROM workspace_draft_revisions WHERE draft_id = ? AND author = 'agent'`,
      )
      .get(draftId) as { n: number | null } | undefined;
    return row?.n ?? undefined;
  }

  getProposal(id: string): DraftProposal | undefined {
    const row = this.#sqlite
      .prepare('SELECT data_json FROM workspace_draft_proposals WHERE id = ?')
      .get(id) as { data_json: string } | undefined;
    return row ? DraftProposal.parse(JSON.parse(row.data_json)) : undefined;
  }

  /** Newest first. */
  listProposals(draftId: string): DraftProposal[] {
    return (
      this.#sqlite
        .prepare(
          'SELECT data_json FROM workspace_draft_proposals WHERE draft_id = ? ORDER BY created_at DESC, rowid DESC',
        )
        .all(draftId) as Array<{ data_json: string }>
    ).map((row) => DraftProposal.parse(JSON.parse(row.data_json)));
  }

  /** Insert or replace by id. */
  put(draft: WorkspaceDraft): void {
    this.#sqlite
      .prepare(
        `INSERT INTO workspace_drafts (id, conversation_id, kind, name, title, content, previous_content,
           base_revision, issues_json, valid, status, iteration, saved_revision, message_id, updated_at,
           last_editor, composition_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, title = excluded.title,
           content = excluded.content, previous_content = excluded.previous_content,
           base_revision = excluded.base_revision, issues_json = excluded.issues_json,
           valid = excluded.valid, status = excluded.status, iteration = excluded.iteration,
           saved_revision = excluded.saved_revision, message_id = excluded.message_id,
           updated_at = excluded.updated_at, last_editor = excluded.last_editor,
           composition_id = excluded.composition_id`,
      )
      .run(
        draft.id,
        draft.conversationId,
        draft.kind,
        draft.name,
        draft.title,
        draft.content,
        draft.previousContent,
        draft.baseRevision,
        JSON.stringify(draft.issues),
        draft.valid ? 1 : 0,
        draft.status,
        draft.iteration,
        draft.savedRevision,
        draft.messageId,
        draft.updatedAt,
        draft.lastEditor ?? null,
        draft.compositionId ?? null,
      );
  }
}

const TERMINAL = RUN_TERMINAL_STATES.map((state) => `'${state}'`).join(', ');

interface QuestionRow {
  id: string;
  conversation_id: string;
  message_id: string;
  agent_id: string;
  questions_json: string;
  status: string;
  answer_message_id: string | null;
  test_run_id: string | null;
  created_at: string;
  /** FAZ 8 (0016, K-246): a `task.needs_input` question of a graph task; null otherwise. */
  graph_id?: string | null;
  graph_task_id?: string | null;
  asked_by_agent_run_id?: string | null;
}

function toQuestion(row: QuestionRow): AgentQuestion {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    agentId: row.agent_id,
    questions: (JSON.parse(row.questions_json) as AgentQuestion['questions']).map((item) => ({
      ...item,
      kind: item.kind ?? 'text',
    })),
    status: row.status as AgentQuestion['status'],
    answerMessageId: row.answer_message_id,
    testRunId: row.test_run_id,
    createdAt: row.created_at,
    ...(row.graph_id
      ? {
          graphId: row.graph_id,
          graphTaskId: row.graph_task_id ?? null,
          askedByAgentRunId: row.asked_by_agent_run_id ?? null,
        }
      : {}),
  };
}

/** Structured questions an agent asked the user (`agent_questions`). */
export class QuestionsStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  insert(question: AgentQuestion): void {
    this.#sqlite
      .prepare(
        `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status,
           answer_message_id, test_run_id, created_at, graph_id, graph_task_id, asked_by_agent_run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        question.id,
        question.conversationId,
        question.messageId,
        question.agentId,
        JSON.stringify(question.questions),
        question.status,
        question.answerMessageId,
        question.testRunId,
        question.createdAt,
        question.graphId ?? null,
        question.graphTaskId ?? null,
        question.askedByAgentRunId ?? null,
      );
  }

  get(id: string): AgentQuestion | undefined {
    const row = this.#sqlite.prepare('SELECT * FROM agent_questions WHERE id = ?').get(id) as
      QuestionRow | undefined;
    return row ? toQuestion(row) : undefined;
  }

  listByConversation(conversationId: string): AgentQuestion[] {
    return (
      this.#sqlite
        .prepare(
          'SELECT * FROM agent_questions WHERE conversation_id = ? ORDER BY created_at, rowid',
        )
        .all(conversationId) as QuestionRow[]
    ).map(toQuestion);
  }

  /** The still-open questions a test run asked. */
  listOpenByRun(testRunId: string): AgentQuestion[] {
    return (
      this.#sqlite
        .prepare(
          `SELECT * FROM agent_questions WHERE test_run_id = ? AND status = 'open' ORDER BY created_at, rowid`,
        )
        .all(testRunId) as QuestionRow[]
    ).map(toQuestion);
  }

  /** Open questions whose test run is over (terminal state) or no longer exists. */
  listOpenOfEndedRuns(): AgentQuestion[] {
    return (
      this.#sqlite
        .prepare(
          `SELECT q.* FROM agent_questions q
            WHERE q.status = 'open' AND q.test_run_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM test_runs r
                               WHERE r.id = q.test_run_id AND r.state NOT IN (${TERMINAL}))
            ORDER BY q.created_at, q.rowid`,
        )
        .all() as QuestionRow[]
    ).map(toQuestion);
  }

  /**
   * K-180 for save approvals (FAZ 7.3): the answered questions whose answer message is one of
   * `answerMessageIds` keep their answer as history, but every approval decision they carry gets
   * `decisionSupersededAt` (once). Returns the questions changed.
   */
  supersedeDecisions(
    conversationId: string,
    answerMessageIds: readonly string[],
    at: string,
  ): AgentQuestion[] {
    const superseded = new Set(answerMessageIds);
    const changed: AgentQuestion[] = [];
    for (const question of this.listByConversation(conversationId)) {
      if (question.status !== 'answered' || question.answerMessageId === null) continue;
      if (!superseded.has(question.answerMessageId)) continue;
      let touched = false;
      const items = question.questions.map((item) => {
        if (!item.approval?.decision || item.approval.decisionSupersededAt) return item;
        touched = true;
        return { ...item, approval: { ...item.approval, decisionSupersededAt: at } };
      });
      if (!touched) continue;
      this.#sqlite
        .prepare('UPDATE agent_questions SET questions_json = ? WHERE id = ?')
        .run(JSON.stringify(items), question.id);
      changed.push({ ...question, questions: items });
    }
    return changed;
  }

  /**
   * Only an open question changes state; returns false otherwise. `questions`, when given,
   * replaces the stored items in the same write (K-179: an approval item's `decision`).
   */
  close(
    id: string,
    status: 'answered' | 'dismissed',
    answerMessageId: string | null,
    questions?: AgentQuestion['questions'],
  ): boolean {
    if (questions === undefined)
      return (
        this.#sqlite
          .prepare(
            `UPDATE agent_questions SET status = ?, answer_message_id = ? WHERE id = ? AND status = 'open'`,
          )
          .run(status, answerMessageId, id).changes > 0
      );
    return (
      this.#sqlite
        .prepare(
          `UPDATE agent_questions SET status = ?, answer_message_id = ?, questions_json = ?
            WHERE id = ? AND status = 'open'`,
        )
        .run(status, answerMessageId, JSON.stringify(questions), id).changes > 0
    );
  }
}
