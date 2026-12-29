import type BetterSqlite3 from 'better-sqlite3';
import { DELEGATED_BY_AGENT_MAX } from '@studio/contracts';
import type { AgentRun, AgentRunStatus, DelegatedUsage, ToolCallRecord } from '@studio/contracts';
import { currentActor } from '../identity/actor.ts';
import { visibleAgentRuns } from '../identity/ownership.ts';
import type { Viewer } from '../identity/ownership.ts';

interface RunRow {
  id: string;
  agent_id: string;
  agent_name: string;
  agent_revision: number;
  conversation_id: string | null;
  message_id: string | null;
  parent_run_id: string | null;
  task_type: string;
  input: string;
  status: string;
  skills_json: string;
  skipped_skills_json: string;
  tools_json: string;
  provider_kind: string;
  model: string | null;
  output: string | null;
  structured_json: string | null;
  error_json: string | null;
  tool_calls_json: string;
  usage_json: string | null;
  started_at: string;
  finished_at: string | null;
  /** FAZ 8 (0016): null outside a task graph. */
  graph_id?: string | null;
  graph_task_id?: string | null;
}

function toRun(row: RunRow): AgentRun {
  const skipped = JSON.parse(row.skipped_skills_json) as NonNullable<AgentRun['skippedSkills']>;
  return {
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    agentRevision: row.agent_revision,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    parentRunId: row.parent_run_id,
    taskType: row.task_type as AgentRun['taskType'],
    input: row.input,
    status: row.status as AgentRunStatus,
    skills: JSON.parse(row.skills_json) as AgentRun['skills'],
    ...(skipped.length > 0 ? { skippedSkills: skipped } : {}),
    tools: JSON.parse(row.tools_json) as AgentRun['tools'],
    providerKind: row.provider_kind as AgentRun['providerKind'],
    model: row.model,
    output: row.output,
    structuredOutput: row.structured_json === null ? null : JSON.parse(row.structured_json),
    error: row.error_json === null ? null : (JSON.parse(row.error_json) as AgentRun['error']),
    toolCalls: JSON.parse(row.tool_calls_json) as ToolCallRecord[],
    usage: row.usage_json === null ? null : (JSON.parse(row.usage_json) as AgentRun['usage']),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ...(row.graph_id ? { graphId: row.graph_id, graphTaskId: row.graph_task_id ?? null } : {}),
  };
}

export interface RunFinish {
  status: AgentRunStatus;
  model: string | null;
  output: string | null;
  structuredOutput: unknown;
  error: AgentRun['error'];
  toolCalls: ToolCallRecord[];
  usage: AgentRun['usage'];
  finishedAt: string;
}

/** Agent run records (`agent_runs`). Definitions are files; only what happened is stored here. */
export class RunsStore {
  readonly #sqlite: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#sqlite = sqlite;
  }

  insert(run: AgentRun): void {
    this.#sqlite
      .prepare(
        `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, conversation_id, message_id,
           parent_run_id, task_type, input, status, skills_json, skipped_skills_json, tools_json,
           provider_kind, model, tool_calls_json, started_at, graph_id, graph_task_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.agentId,
        run.agentName,
        run.agentRevision,
        run.conversationId,
        run.messageId,
        run.parentRunId,
        run.taskType,
        run.input,
        run.status,
        JSON.stringify(run.skills),
        JSON.stringify(run.skippedSkills ?? []),
        JSON.stringify(run.tools),
        run.providerKind,
        run.model,
        JSON.stringify(run.toolCalls),
        run.startedAt,
        run.graphId ?? null,
        run.graphTaskId ?? null,
        // K-373: whose a run outside any conversation is (a conversation's run is its owner's).
        currentActor()?.id ?? null,
      );
  }

  get(id: string): AgentRun | undefined {
    const row = this.#sqlite.prepare('SELECT * FROM agent_runs WHERE id = ?').get(id) as
      RunRow | undefined;
    return row ? toRun(row) : undefined;
  }

  /** Newest first. */
  /** `viewer` (K-373): only what this person may see; null: everything. */
  listByAgent(agentId: string, limit = 50, viewer: Viewer | null = null): AgentRun[] {
    const seen = viewer === null ? null : visibleAgentRuns('agent_runs', viewer);
    const mine = seen === null ? '' : `AND ${seen.sql}`;
    return (
      this.#sqlite
        .prepare(
          `SELECT * FROM agent_runs WHERE agent_id = ? ${mine}
           ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        )
        .all(agentId, ...(seen?.params ?? []), limit) as RunRow[]
    ).map(toRun);
  }

  /** Oldest first: the order they happened in the conversation. */
  listByConversation(conversationId: string, limit = 200): AgentRun[] {
    return (
      this.#sqlite
        .prepare(
          `SELECT * FROM (SELECT *, rowid AS r FROM agent_runs WHERE conversation_id = ?
                          ORDER BY started_at DESC, rowid DESC LIMIT ?)
           ORDER BY started_at, r`,
        )
        .all(conversationId, limit) as RunRow[]
    ).map(toRun);
  }

  listRecent(limit = 50, viewer: Viewer | null = null): AgentRun[] {
    const seen = viewer === null ? null : visibleAgentRuns('agent_runs', viewer);
    const mine = seen === null ? '' : `WHERE ${seen.sql}`;
    return (
      this.#sqlite
        .prepare(`SELECT * FROM agent_runs ${mine} ORDER BY started_at DESC, rowid DESC LIMIT ?`)
        .all(...(seen?.params ?? []), limit) as RunRow[]
    ).map(toRun);
  }

  /**
   * D-04: what the runs delegated under `rootRunId` (children, grandchildren …) used together,
   * and (K-178) the same split by agent, in the order each agent first ran. Null when it
   * delegated nothing. `versionOf` names the definition version of an agent revision when it
   * is still known (the run record keeps only the revision).
   */
  delegatedUsage(
    rootRunId: string,
    versionOf: (agentId: string, revision: number) => string | undefined = () => undefined,
  ): DelegatedUsage | null {
    const rows = this.#sqlite
      .prepare(
        `WITH RECURSIVE tree(id, depth) AS (
           SELECT id, 1 FROM agent_runs WHERE parent_run_id = ?
           UNION ALL
           SELECT r.id, t.depth + 1 FROM agent_runs r JOIN tree t ON r.parent_run_id = t.id
           WHERE t.depth < 32
         )
         SELECT agent_id, agent_name, agent_revision, usage_json, started_at, finished_at
         FROM agent_runs WHERE id IN (SELECT id FROM tree)
         ORDER BY started_at, rowid`,
      )
      .all(rootRunId) as Array<
      Pick<
        RunRow,
        'agent_id' | 'agent_name' | 'agent_revision' | 'usage_json' | 'started_at' | 'finished_at'
      >
    >;
    if (rows.length === 0) return null;
    interface Tally {
      runs: number;
      unreportedRuns: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number | undefined;
    }
    const add = (tally: Tally, usage: AgentRun['usage']): void => {
      tally.runs += 1;
      if (usage === null) {
        tally.unreportedRuns += 1;
        return;
      }
      tally.inputTokens += usage.inputTokens;
      tally.outputTokens += usage.outputTokens;
      if (usage.cacheReadTokens !== undefined)
        tally.cacheReadTokens = (tally.cacheReadTokens ?? 0) + usage.cacheReadTokens;
    };
    const empty = (): Tally => ({
      runs: 0,
      unreportedRuns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: undefined,
    });
    const total = empty();
    const byAgent = new Map<
      string,
      Tally & { agentName: string; revision: number; durationMs: number }
    >();
    for (const row of rows) {
      const usage =
        row.usage_json === null ? null : (JSON.parse(row.usage_json) as AgentRun['usage']);
      add(total, usage);
      let entry = byAgent.get(row.agent_id);
      if (!entry) {
        entry = {
          ...empty(),
          agentName: row.agent_name,
          revision: row.agent_revision,
          durationMs: 0,
        };
        byAgent.set(row.agent_id, entry);
      }
      add(entry, usage);
      // The latest run names the agent (a rename or a new revision during the answer).
      entry.agentName = row.agent_name;
      entry.revision = row.agent_revision;
      if (row.finished_at !== null) {
        const ms = Date.parse(row.finished_at) - Date.parse(row.started_at);
        if (Number.isFinite(ms) && ms > 0) entry.durationMs += Math.round(ms);
      }
    }
    const tallied = (tally: Tally) => ({
      runs: tally.runs,
      unreportedRuns: tally.unreportedRuns,
      inputTokens: tally.inputTokens,
      outputTokens: tally.outputTokens,
      ...(tally.cacheReadTokens !== undefined ? { cacheReadTokens: tally.cacheReadTokens } : {}),
    });
    return {
      ...tallied(total),
      byAgent: [...byAgent.entries()].slice(0, DELEGATED_BY_AGENT_MAX).map(([agentId, entry]) => {
        const version = versionOf(agentId, entry.revision);
        return {
          agentId,
          agentName: entry.agentName,
          ...(version !== undefined ? { agentVersion: version } : {}),
          ...tallied(entry),
          durationMs: entry.durationMs,
        };
      }),
    };
  }

  listRunning(): AgentRun[] {
    return (
      this.#sqlite.prepare("SELECT * FROM agent_runs WHERE status = 'running'").all() as RunRow[]
    ).map(toRun);
  }

  saveProgress(id: string, toolCalls: ToolCallRecord[], model: string | null): void {
    this.#sqlite
      .prepare('UPDATE agent_runs SET tool_calls_json = ?, model = ? WHERE id = ?')
      .run(JSON.stringify(toolCalls), model, id);
  }

  /** Only a running run can be finished; returns false when it already was. */
  finish(id: string, f: RunFinish): boolean {
    return (
      this.#sqlite
        .prepare(
          `UPDATE agent_runs SET status = ?, model = ?, output = ?, structured_json = ?, error_json = ?,
                  tool_calls_json = ?, usage_json = ?, finished_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(
          f.status,
          f.model,
          f.output,
          f.structuredOutput === null || f.structuredOutput === undefined
            ? null
            : JSON.stringify(f.structuredOutput),
          f.error ? JSON.stringify(f.error) : null,
          JSON.stringify(f.toolCalls),
          f.usage ? JSON.stringify(f.usage) : null,
          f.finishedAt,
          id,
        ).changes > 0
    );
  }
}
