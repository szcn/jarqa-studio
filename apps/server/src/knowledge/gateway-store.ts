/**
 * FAZ 7.4 gateway state (migration 0015): settings, stable source labels, the usage log, the task
 * flow's stages and the plan scenario ↔ document links. The usage log carries ids, modes and
 * counts only; no knowledge text is ever stored here (titles live in `info_json` like they do in
 * `knowledge_documents`).
 */
import type BetterSqlite3 from 'better-sqlite3';
import {
  DEFAULT_KNOWLEDGE_SETTINGS,
  KnowledgeActivity,
  KnowledgeDocumentInfo,
  KnowledgePrivacyMode,
  KnowledgeSettings,
} from '@studio/contracts';
import type {
  KnowledgeActivity as KnowledgeActivityType,
  KnowledgeBasis,
  KnowledgeDocumentInfo as DocumentInfo,
  KnowledgePrivacyMode as PrivacyMode,
  KnowledgeSettings as Settings,
} from '@studio/contracts';

export const GLOBAL_SETTINGS_KEY = 'gateway_settings';

export interface LabelRow {
  label: number;
  bank: string;
  documentId: string;
  info: DocumentInfo;
}

export interface UsageRow {
  scopeKey: string;
  conversationId: string | null;
  agentRunId: string;
  rootRunId: string;
  agentId: string;
  label: number;
  bank: string;
  documentId: string;
  contentPolicy: string;
  privacyMode: PrivacyMode;
  via: 'context' | 'tool';
  at: string;
}

export interface ScenarioLinkRow {
  draftId: string;
  iteration: number;
  conversationId: string;
  scenarioId: string;
  scenarioTitle: string;
  label: number;
  bank: string;
  documentId: string;
  basis: KnowledgeBasis;
  linkedAt: string;
}

const PartialSettings = KnowledgeSettings.partial();

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export class GatewayStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  /* ------------------------------------------------------------ settings */

  globalSettings(): Settings {
    const row = this.#db
      .prepare('SELECT value FROM knowledge_settings WHERE key = ?')
      .get(GLOBAL_SETTINGS_KEY) as { value: string } | undefined;
    if (!row) return { ...DEFAULT_KNOWLEDGE_SETTINGS };
    const parsed = PartialSettings.safeParse(parseJson(row.value));
    return { ...DEFAULT_KNOWLEDGE_SETTINGS, ...(parsed.success ? parsed.data : {}) };
  }

  setGlobalSettings(settings: Settings, at: string): void {
    this.#db
      .prepare(
        `INSERT INTO knowledge_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(GLOBAL_SETTINGS_KEY, JSON.stringify(settings), at);
  }

  conversationOverrides(conversationId: string): Partial<Settings> | null {
    const row = this.#db
      .prepare(
        'SELECT overrides_json FROM knowledge_conversation_settings WHERE conversation_id = ?',
      )
      .get(conversationId) as { overrides_json: string } | undefined;
    if (!row) return null;
    const parsed = PartialSettings.safeParse(parseJson(row.overrides_json));
    return parsed.success ? parsed.data : {};
  }

  setConversationOverrides(conversationId: string, overrides: Partial<Settings>, at: string): void {
    this.#db
      .prepare(
        `INSERT INTO knowledge_conversation_settings (conversation_id, overrides_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (conversation_id) DO UPDATE SET overrides_json = excluded.overrides_json,
           updated_at = excluded.updated_at`,
      )
      .run(conversationId, JSON.stringify(overrides), at);
  }

  clearConversationOverrides(conversationId: string): void {
    this.#db
      .prepare('DELETE FROM knowledge_conversation_settings WHERE conversation_id = ?')
      .run(conversationId);
  }

  skillSettings(): { skill: string; privacyMode: PrivacyMode | null; updatedAt: string }[] {
    const rows = this.#db
      .prepare(
        'SELECT skill, privacy_mode, updated_at FROM knowledge_skill_settings ORDER BY skill',
      )
      .all() as { skill: string; privacy_mode: string | null; updated_at: string }[];
    return rows.map((row) => {
      const mode = KnowledgePrivacyMode.safeParse(row.privacy_mode);
      return {
        skill: row.skill,
        privacyMode: mode.success ? mode.data : null,
        updatedAt: row.updated_at,
      };
    });
  }

  skillModes(skills: readonly string[]): Map<string, PrivacyMode> {
    const out = new Map<string, PrivacyMode>();
    if (skills.length === 0) return out;
    for (const row of this.skillSettings())
      if (row.privacyMode !== null && skills.includes(row.skill))
        out.set(row.skill, row.privacyMode);
    return out;
  }

  setSkillMode(skill: string, mode: PrivacyMode | null, at: string): void {
    if (mode === null) {
      this.#db.prepare('DELETE FROM knowledge_skill_settings WHERE skill = ?').run(skill);
      return;
    }
    this.#db
      .prepare(
        `INSERT INTO knowledge_skill_settings (skill, privacy_mode, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (skill) DO UPDATE SET privacy_mode = excluded.privacy_mode,
           updated_at = excluded.updated_at`,
      )
      .run(skill, mode, at);
  }

  /* -------------------------------------------------------------- labels */

  /** The scope's label for this document, given now if it has none. Atomic. */
  label(scopeKey: string, info: DocumentInfo, at: string): number {
    return this.#db.transaction(() => {
      const found = this.#db
        .prepare(
          'SELECT label FROM knowledge_labels WHERE scope_key = ? AND bank = ? AND document_id = ?',
        )
        .get(scopeKey, info.bank, info.documentId) as { label: number } | undefined;
      if (found) {
        this.#db
          .prepare('UPDATE knowledge_labels SET info_json = ? WHERE scope_key = ? AND label = ?')
          .run(JSON.stringify(info), scopeKey, found.label);
        return found.label;
      }
      const next =
        ((
          this.#db
            .prepare('SELECT MAX(label) AS n FROM knowledge_labels WHERE scope_key = ?')
            .get(scopeKey) as { n: number | null }
        ).n ?? 0) + 1;
      this.#db
        .prepare(
          `INSERT INTO knowledge_labels (scope_key, label, bank, document_id, info_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(scopeKey, next, info.bank, info.documentId, JSON.stringify(info), at);
      return next;
    })();
  }

  labels(scopeKey: string): LabelRow[] {
    const rows = this.#db
      .prepare(
        'SELECT label, bank, document_id, info_json FROM knowledge_labels WHERE scope_key = ? ORDER BY label',
      )
      .all(scopeKey) as { label: number; bank: string; document_id: string; info_json: string }[];
    const out: LabelRow[] = [];
    for (const row of rows) {
      const info = KnowledgeDocumentInfo.safeParse(parseJson(row.info_json));
      if (info.success)
        out.push({
          label: row.label,
          bank: row.bank,
          documentId: row.document_id,
          info: info.data,
        });
    }
    return out;
  }

  /** The latest known info of a document (any scope), for the trace view. */
  documentInfo(documentId: string, bank?: string): DocumentInfo | null {
    const row = this.#db
      .prepare(
        `SELECT info_json FROM knowledge_labels WHERE document_id = ? ${bank ? 'AND bank = ?' : ''}
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(...(bank ? [documentId, bank] : [documentId])) as { info_json: string } | undefined;
    if (!row) return null;
    const info = KnowledgeDocumentInfo.safeParse(parseJson(row.info_json));
    return info.success ? info.data : null;
  }

  /* --------------------------------------------------------------- usage */

  recordUsage(rows: readonly UsageRow[]): void {
    if (rows.length === 0) return;
    const insert = this.#db.prepare(
      `INSERT INTO knowledge_usage (scope_key, conversation_id, agent_run_id, root_run_id, agent_id,
         label, bank, document_id, content_policy, privacy_mode, via, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#db.transaction(() => {
      for (const r of rows)
        insert.run(
          r.scopeKey,
          r.conversationId,
          r.agentRunId,
          r.rootRunId,
          r.agentId,
          r.label,
          r.bank,
          r.documentId,
          r.contentPolicy,
          r.privacyMode,
          r.via,
          r.at,
        );
    })();
  }

  usage(filter: { conversationId?: string; agentRunId?: string; documentId?: string }): UsageRow[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.conversationId !== undefined) {
      where.push('conversation_id = ?');
      args.push(filter.conversationId);
    }
    if (filter.agentRunId !== undefined) {
      where.push('agent_run_id = ?');
      args.push(filter.agentRunId);
    }
    if (filter.documentId !== undefined) {
      where.push('document_id = ?');
      args.push(filter.documentId);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM knowledge_usage ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY id LIMIT 5000`,
      )
      .all(...args) as Record<string, unknown>[];
    return rows.map((row) => ({
      scopeKey: row.scope_key as string,
      conversationId: (row.conversation_id as string | null) ?? null,
      agentRunId: row.agent_run_id as string,
      rootRunId: row.root_run_id as string,
      agentId: row.agent_id as string,
      label: row.label as number,
      bank: row.bank as string,
      documentId: row.document_id as string,
      contentPolicy: row.content_policy as string,
      privacyMode: row.privacy_mode as PrivacyMode,
      via: row.via as 'context' | 'tool',
      at: row.at as string,
    }));
  }

  /** Test runs opened in the chain of these root agent runs (`test_runs.agent_run_id`). */
  testRunsOf(
    rootRunIds: readonly string[],
  ): { testRunId: string; agentRunId: string; startedAt: string }[] {
    if (rootRunIds.length === 0) return [];
    const marks = rootRunIds.map(() => '?').join(', ');
    const rows = this.#db
      .prepare(
        `SELECT id, agent_run_id, created_at FROM test_runs WHERE agent_run_id IN (${marks})
          ORDER BY created_at`,
      )
      .all(...rootRunIds) as { id: string; agent_run_id: string; created_at: string }[];
    return rows.map((row) => ({
      testRunId: row.id,
      agentRunId: row.agent_run_id,
      startedAt: row.created_at,
    }));
  }

  /* ------------------------------------------------------------ activity */

  recordActivity(activity: KnowledgeActivityType): void {
    this.#db
      .prepare(
        `INSERT INTO knowledge_activity (id, conversation_id, agent_run_id, activity_json, at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        activity.id,
        activity.conversationId,
        activity.agentRunId,
        JSON.stringify(activity),
        activity.at,
      );
  }

  /** The stages of the conversation's latest task flow (the last query id), oldest first. */
  latestActivity(conversationId: string): KnowledgeActivityType[] {
    const rows = this.#db
      .prepare(
        `SELECT activity_json FROM knowledge_activity WHERE conversation_id = ?
          ORDER BY at DESC, rowid DESC LIMIT 200`,
      )
      .all(conversationId) as { activity_json: string }[];
    const parsed = rows
      .map((row) => KnowledgeActivity.safeParse(parseJson(row.activity_json)))
      .filter((p) => p.success)
      .map((p) => p.data);
    const last = parsed[0];
    if (!last) return [];
    const runId = last.agentRunId;
    return parsed.filter((a) => a.agentRunId === runId).reverse();
  }

  /* --------------------------------------------------------- scenarios */

  replaceScenarioLinks(draftId: string, iteration: number, rows: readonly ScenarioLinkRow[]): void {
    const insert = this.#db.prepare(
      `INSERT OR REPLACE INTO knowledge_scenario_links (draft_id, iteration, conversation_id,
         scenario_id, scenario_title, label, bank, document_id, basis, linked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#db.transaction(() => {
      this.#db
        .prepare('DELETE FROM knowledge_scenario_links WHERE draft_id = ? AND iteration = ?')
        .run(draftId, iteration);
      for (const r of rows)
        insert.run(
          r.draftId,
          r.iteration,
          r.conversationId,
          r.scenarioId,
          r.scenarioTitle,
          r.label,
          r.bank,
          r.documentId,
          r.basis,
          r.linkedAt,
        );
    })();
  }

  /** Links of the LATEST iteration of every plan draft that links this document. */
  scenarioLinksForDocument(documentId: string, bank?: string): ScenarioLinkRow[] {
    const rows = this.#db
      .prepare(
        `SELECT l.* FROM knowledge_scenario_links l
          JOIN (SELECT draft_id, MAX(iteration) AS it FROM knowledge_scenario_links GROUP BY draft_id) m
            ON m.draft_id = l.draft_id AND m.it = l.iteration
          WHERE l.document_id = ? ${bank ? 'AND l.bank = ?' : ''}
          ORDER BY l.linked_at`,
      )
      .all(...(bank ? [documentId, bank] : [documentId])) as Record<string, unknown>[];
    return rows.map(linkOf);
  }

  /** The scenario's links in the latest iteration of the draft that has any. */
  scenarioLinks(
    draftId: string,
    scenarioId: string,
  ): { iteration: number; rows: ScenarioLinkRow[] } {
    const it = this.#db
      .prepare('SELECT MAX(iteration) AS it FROM knowledge_scenario_links WHERE draft_id = ?')
      .get(draftId) as { it: number | null };
    if (it.it === null) return { iteration: 0, rows: [] };
    const rows = this.#db
      .prepare(
        `SELECT * FROM knowledge_scenario_links WHERE draft_id = ? AND iteration = ? AND scenario_id = ?
          ORDER BY label`,
      )
      .all(draftId, it.it, scenarioId) as Record<string, unknown>[];
    return { iteration: it.it, rows: rows.map(linkOf) };
  }
}

function linkOf(row: Record<string, unknown>): ScenarioLinkRow {
  return {
    draftId: row.draft_id as string,
    iteration: row.iteration as number,
    conversationId: row.conversation_id as string,
    scenarioId: row.scenario_id as string,
    scenarioTitle: row.scenario_title as string,
    label: row.label as number,
    bank: row.bank as string,
    documentId: row.document_id as string,
    basis: row.basis as KnowledgeBasis,
    linkedAt: row.linked_at as string,
  };
}
