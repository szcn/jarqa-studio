import type BetterSqlite3 from 'better-sqlite3';
import { countGraphTasks } from '@studio/contracts';
import type { GraphTask, ProviderKind, TaskGraph } from '@studio/contracts';

/**
 * What a graph's task runs are started with, besides the graph itself (not part of `TaskGraph`):
 * the orchestrator run's message (questions attach to it), provider, model and the knowledge
 * privacy chain of the runs above (K-235). No content.
 */
export interface GraphRunContext {
  messageId: string | null;
  providerKind: ProviderKind;
  model: string | null;
  knowledgeSkills: string[][];
}

interface GraphRow {
  id: string;
  conversation_id: string | null;
  root_agent_run_id: string | null;
  message_id: string | null;
  selection_id: string | null;
  title: string;
  goal: string;
  status: string;
  reason_code: string | null;
  issues_json: string;
  policy_json: string;
  edges_json: string;
  knowledge_json: string | null;
  criteria_json: string | null;
  provider_kind: string;
  model: string | null;
  knowledge_skills_json: string;
  revision: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface TaskRow {
  state_json: string;
}

/** Task graphs and their tasks (migration 0016). Every write is one transaction. */
export class GraphStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  #tasks(graphId: string): GraphTask[] {
    return (
      this.#sqlite
        .prepare('SELECT state_json FROM graph_tasks WHERE graph_id = ? ORDER BY position')
        .all(graphId) as TaskRow[]
    ).map((row) => JSON.parse(row.state_json) as GraphTask);
  }

  #toGraph(row: GraphRow): TaskGraph {
    const tasks = this.#tasks(row.id);
    return {
      id: row.id,
      conversationId: row.conversation_id,
      rootAgentRunId: row.root_agent_run_id,
      selectionId: row.selection_id,
      title: row.title,
      goal: row.goal,
      status: row.status as TaskGraph['status'],
      reasonCode: row.reason_code as TaskGraph['reasonCode'],
      issues: JSON.parse(row.issues_json) as TaskGraph['issues'],
      policy: JSON.parse(row.policy_json) as TaskGraph['policy'],
      tasks,
      edges: JSON.parse(row.edges_json) as TaskGraph['edges'],
      counts: countGraphTasks(tasks),
      knowledge:
        row.knowledge_json === null
          ? null
          : (JSON.parse(row.knowledge_json) as TaskGraph['knowledge']),
      // K-348: absent on graphs without criteria (older rows too).
      ...(row.criteria_json !== null
        ? { criteria: JSON.parse(row.criteria_json) as NonNullable<TaskGraph['criteria']> }
        : {}),
      revision: row.revision,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    };
  }

  #writeTasks(graph: TaskGraph): void {
    const upsert = this.#sqlite.prepare(
      `INSERT INTO graph_tasks (graph_id, task_id, position, status, agent_id, question_id, state_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (graph_id, task_id) DO UPDATE SET position = excluded.position,
         status = excluded.status, agent_id = excluded.agent_id,
         question_id = excluded.question_id, state_json = excluded.state_json`,
    );
    graph.tasks.forEach((task, position) =>
      upsert.run(
        graph.id,
        task.id,
        position,
        task.status,
        task.agentId,
        task.questionId,
        JSON.stringify(task),
      ),
    );
  }

  insert(graph: TaskGraph, context: GraphRunContext): void {
    this.#sqlite.transaction(() => {
      this.#sqlite
        .prepare(
          `INSERT INTO task_graphs (id, conversation_id, root_agent_run_id, message_id, selection_id,
             title, goal, status, reason_code, issues_json, policy_json, edges_json, knowledge_json,
             provider_kind, model, knowledge_skills_json, revision, created_at, started_at, finished_at,
             criteria_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          graph.id,
          graph.conversationId,
          graph.rootAgentRunId,
          context.messageId,
          graph.selectionId,
          graph.title,
          graph.goal,
          graph.status,
          graph.reasonCode,
          JSON.stringify(graph.issues),
          JSON.stringify(graph.policy),
          JSON.stringify(graph.edges),
          graph.knowledge === null ? null : JSON.stringify(graph.knowledge),
          context.providerKind,
          context.model,
          JSON.stringify(context.knowledgeSkills),
          graph.revision,
          graph.createdAt,
          graph.startedAt,
          graph.finishedAt,
          graph.criteria ? JSON.stringify(graph.criteria) : null,
        );
      this.#writeTasks(graph);
    })();
  }

  /** Writes the whole graph; the caller has bumped `revision`. */
  save(graph: TaskGraph): void {
    this.#sqlite.transaction(() => {
      this.#sqlite
        .prepare(
          `UPDATE task_graphs SET status = ?, reason_code = ?, issues_json = ?, policy_json = ?,
             edges_json = ?, knowledge_json = ?, revision = ?, started_at = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(
          graph.status,
          graph.reasonCode,
          JSON.stringify(graph.issues),
          JSON.stringify(graph.policy),
          JSON.stringify(graph.edges),
          graph.knowledge === null ? null : JSON.stringify(graph.knowledge),
          graph.revision,
          graph.startedAt,
          graph.finishedAt,
          graph.id,
        );
      this.#writeTasks(graph);
    })();
  }

  get(id: string): TaskGraph | undefined {
    const row = this.#sqlite.prepare('SELECT * FROM task_graphs WHERE id = ?').get(id) as
      GraphRow | undefined;
    return row ? this.#toGraph(row) : undefined;
  }

  context(id: string): GraphRunContext | undefined {
    const row = this.#sqlite
      .prepare(
        'SELECT message_id, provider_kind, model, knowledge_skills_json FROM task_graphs WHERE id = ?',
      )
      .get(id) as
      | Pick<GraphRow, 'message_id' | 'provider_kind' | 'model' | 'knowledge_skills_json'>
      | undefined;
    if (!row) return undefined;
    return {
      messageId: row.message_id,
      providerKind: row.provider_kind as ProviderKind,
      model: row.model,
      knowledgeSkills: JSON.parse(row.knowledge_skills_json) as string[][],
    };
  }

  /** Newest first. */
  listByConversation(conversationId: string, limit = 50): TaskGraph[] {
    return (
      this.#sqlite
        .prepare(
          'SELECT * FROM task_graphs WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        )
        .all(conversationId, limit) as GraphRow[]
    ).map((row) => this.#toGraph(row));
  }

  /** Graphs a process was driving (running or waiting for an answer). */
  listActive(): TaskGraph[] {
    return (
      this.#sqlite
        .prepare(
          "SELECT * FROM task_graphs WHERE status IN ('running', 'waiting_for_input') ORDER BY created_at",
        )
        .all() as GraphRow[]
    ).map((row) => this.#toGraph(row));
  }

  countByRootRun(agentRunId: string): number {
    return (
      this.#sqlite
        .prepare('SELECT COUNT(*) AS n FROM task_graphs WHERE root_agent_run_id = ?')
        .get(agentRunId) as { n: number }
    ).n;
  }
}
