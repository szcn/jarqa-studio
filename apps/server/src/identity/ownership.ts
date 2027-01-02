/**
 * K-373: whose is it? ONE place answers, for every route, every list and every event.
 *
 * A conversation is its creator's (`conversations.created_by`). What a conversation gives rise
 * to (test runs, agent runs, questions, graphs, drafts, compositions, reviews, evidence, Jira
 * reads made for it, defect drafts …) is that conversation's. An agent run started outside any
 * conversation is its starter's (`agent_runs.created_by`), and so is the test run it starts.
 * What resolves to nobody (a conversation from before sign-in existed, a run whose conversation
 * was deleted) is NOBODY's: on a shared installation it is not shown to anyone, and not deleted.
 *
 * Two uses, one table (`ROUTE_SCOPES`):
 * - K-360, in every mode: an ordinary user (MCP role `user`) reaches only the routes marked
 *   `user`, and only their own work.
 * - Shared installation (pod), every signed-in person: every route is classified; an owned thing
 *   that is somebody else's (or nobody's) answers 404 as if it did not exist, lists are filtered,
 *   events go only to their owner. A route that is not in the table is refused, so a new route
 *   cannot leak by being forgotten (and a test walks every registered route).
 *
 * K-374: an administrator (`STUDIO_ADMINS`, the web sign-in only) SEES everybody's work and
 * changes only their own: a read of somebody else's passes, a write is refused. What is nobody's
 * stays hidden from an administrator too.
 *
 * Locally (no sign-in) nothing here is enforced: the machine is one person's.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { FastifyRequest } from 'fastify';
import { API_PREFIX, conversationOfPreferenceScope, PREFERENCE_KEYS } from '@studio/contracts';
import type { AdminKeyScope, ExecutionEvent, StudioRole } from '@studio/contracts';
import { ForbiddenError, NotFoundError, RoleForbiddenError } from '../errors.ts';

export type OwnedScope =
  | 'conversation'
  | 'run'
  | 'question'
  | 'agentRun'
  | 'graph'
  | 'evidence'
  | 'composition'
  | 'workspaceDraft'
  | 'review'
  | 'jiraRead'
  | 'defectDraft'
  | 'approval'
  | 'acquisition'
  | 'appBuild'
  | 'draft';

/** The stand-in id of Studio's own MCP server (K-371): it shows what a signed link names. */
export const SERVICE_ACTOR_ID = 'mcp-service';

/**
 * `{ owner }`: the thing exists and is that person's (null: nobody's). `'shared'`: it exists
 * and belongs to the installation (a Jira read made outside any conversation, an account taken
 * by hand). `undefined`: there is no such thing.
 */
type Found = { owner: string | null } | 'shared' | undefined;

/** Rows that carry their conversation: `[table, column]`. */
const OF_CONVERSATION: Partial<Record<OwnedScope, [string, string]>> = {
  question: ['agent_questions', 'conversation_id'],
  graph: ['task_graphs', 'conversation_id'],
  composition: ['skill_compositions', 'conversation_id'],
  workspaceDraft: ['workspace_drafts', 'conversation_id'],
};

/** Rows that belong to another owned row: `[table, column, scope of that row]`. */
const OF_PARENT: Partial<Record<OwnedScope, [string, string, OwnedScope]>> = {
  evidence: ['evidence', 'run_id', 'run'],
  review: ['review_reports', 'test_run_id', 'run'],
  defectDraft: ['jira_defect_drafts', 'run_id', 'run'],
  approval: ['jira_write_approvals', 'draft_id', 'defectDraft'],
};

const AGENT_RUN_OWNER = `CASE WHEN r.conversation_id IS NULL THEN r.created_by ELSE c.created_by END`;

/**
 * Whose view something is narrowed to. `all` (K-374, an administrator): everybody's work, as
 * long as it is somebody's.
 */
export interface Viewer {
  id: string;
  all: boolean;
}

/** A condition on `<column>` (a `created_by`) and its bindings. */
const ownedBy = (column: string, viewer: Viewer): { sql: string; params: string[] } =>
  viewer.all
    ? { sql: `${column} IS NOT NULL`, params: [] }
    : { sql: `${column} = ?`, params: [viewer.id] };

export interface Visible {
  sql: string;
  params: string[];
}

/** The conversations `viewer` may see. `alias` is the `conversations` row. */
export function visibleConversations(alias: string, viewer: Viewer): Visible {
  return ownedBy(`${alias}.created_by`, viewer);
}

/** The test runs `viewer` may see. `alias` is the `test_runs` row. */
export function visibleRuns(alias: string, viewer: Viewer): Visible {
  const ofConversation = ownedBy('oc.created_by', viewer);
  const ofTrial = ownedBy('oa.created_by', viewer);
  return {
    sql: `(EXISTS (SELECT 1 FROM conversations oc WHERE oc.id = ${alias}.conversation_id AND ${ofConversation.sql})
      OR (${alias}.conversation_id IS NULL AND EXISTS (
        SELECT 1 FROM agent_runs oa WHERE oa.id = ${alias}.agent_run_id
          AND oa.conversation_id IS NULL AND ${ofTrial.sql})))`,
    params: [...ofConversation.params, ...ofTrial.params],
  };
}

/** The same for `agent_runs` rows. */
export function visibleAgentRuns(alias: string, viewer: Viewer): Visible {
  const ofConversation = ownedBy('oc.created_by', viewer);
  const ofTrial = ownedBy(`${alias}.created_by`, viewer);
  return {
    sql: `(EXISTS (SELECT 1 FROM conversations oc WHERE oc.id = ${alias}.conversation_id AND ${ofConversation.sql})
      OR (${alias}.conversation_id IS NULL AND ${ofTrial.sql}))`,
    params: [...ofConversation.params, ...ofTrial.params],
  };
}

/** Events that are about the installation, not about anybody's work. */
const EVENTS_FOR_ALL = new Set([
  'system.server.started',
  'preferences.updated',
  'runtime.connected',
  'runtime.disconnected',
  'runtime.rate_limited',
  'skill.changed',
  'agent.changed',
  'environment.changed',
  'mcp.connection.changed',
  'jira.connection.changed',
  'knowledge.source.changed',
  'knowledge.profile.changed',
  'knowledge.sync.changed',
]);

/** `conversationDraftId()` of the contracts. */
const CONVERSATION_DRAFT = 'conv-';

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

/** Who an event is for: everybody, one person, nobody, or only whoever caused it. */
export type Audience = 'all' | 'publisher' | { owner: string | null };

export class Ownership {
  readonly #sqlite: BetterSqlite3.Database;
  /** Shared installation: ownership decides what a signed-in person sees. */
  readonly enforced: boolean;
  /** Owners of conversations seen lately, so a deletion's own event still finds its owner. */
  readonly #recent = new Map<string, string | null>();

  constructor(sqlite: BetterSqlite3.Database, options: { enforced: boolean }) {
    this.#sqlite = sqlite;
    this.enforced = options.enforced;
  }

  #row<T>(sql: string, id: string): T | undefined {
    return this.#sqlite.prepare(sql).get(id) as T | undefined;
  }

  ownerOf(scope: OwnedScope, id: string): Found {
    if (scope === 'conversation') {
      const row = this.#row<{ owner: string | null }>(
        'SELECT created_by AS owner FROM conversations WHERE id = ?',
        id,
      );
      if (row !== undefined) {
        if (this.#recent.size >= 5000) this.#recent.clear();
        this.#recent.set(id, row.owner);
      }
      return row;
    }
    if (scope === 'agentRun')
      return this.#row<{ owner: string | null }>(
        `SELECT ${AGENT_RUN_OWNER} AS owner FROM agent_runs r
         LEFT JOIN conversations c ON c.id = r.conversation_id WHERE r.id = ?`,
        id,
      );
    if (scope === 'run')
      return this.#row<{ owner: string | null }>(
        `SELECT CASE WHEN t.conversation_id IS NOT NULL THEN c.created_by
                     WHEN r.id IS NOT NULL AND r.conversation_id IS NULL THEN r.created_by END AS owner
         FROM test_runs t
         LEFT JOIN conversations c ON c.id = t.conversation_id
         LEFT JOIN agent_runs r ON r.id = t.agent_run_id WHERE t.id = ?`,
        id,
      );
    const direct = OF_CONVERSATION[scope];
    if (direct !== undefined)
      return this.#row<{ owner: string | null }>(
        `SELECT c.created_by AS owner FROM ${direct[0]} x
         LEFT JOIN conversations c ON c.id = x.${direct[1]} WHERE x.id = ?`,
        id,
      );
    const parent = OF_PARENT[scope];
    if (parent !== undefined) {
      const row = this.#row<{ parent: string | null }>(
        `SELECT ${parent[1]} AS parent FROM ${parent[0]} WHERE id = ?`,
        id,
      );
      if (row === undefined) return undefined;
      return row.parent === null
        ? { owner: null }
        : (this.ownerOf(parent[2], row.parent) ?? { owner: null });
    }
    if (scope === 'jiraRead') {
      const row = this.#row<{ cid: string | null }>(
        'SELECT conversation_id AS cid FROM jira_issue_reads WHERE id = ?',
        id,
      );
      if (row === undefined) return undefined;
      return row.cid === null
        ? 'shared'
        : (this.ownerOf('conversation', row.cid) ?? { owner: null });
    }
    if (scope === 'acquisition' || scope === 'appBuild') {
      const table = scope === 'acquisition' ? 'account_acquisitions' : 'app_builds';
      const row = this.#row<{ cid: string | null; rid: string | null }>(
        `SELECT conversation_id AS cid, agent_run_id AS rid FROM ${table} WHERE id = ?`,
        id,
      );
      if (row === undefined) return undefined;
      if (row.cid !== null) return this.ownerOf('conversation', row.cid) ?? { owner: null };
      if (row.rid !== null) return this.ownerOf('agentRun', row.rid) ?? { owner: null };
      return 'shared';
    }
    // A composer draft: `conv-<conversation id>`, or a name of the page's own (kept per person
    // on a shared installation, `routes/drafts.ts`).
    if (!id.startsWith(CONVERSATION_DRAFT)) return 'shared';
    return this.ownerOf('conversation', id.slice(CONVERSATION_DRAFT.length)) ?? 'shared';
  }

  /**
   * May `viewer` SEE it? Their own; for an administrator anybody's. Nobody's and unknown ids are
   * "no" for everybody.
   */
  sees(viewer: Viewer, scope: OwnedScope, id: string): boolean {
    const found = this.ownerOf(scope, id);
    if (found === 'shared') return true;
    if (found === undefined || found.owner === null) return false;
    return found.owner === viewer.id || viewer.all;
  }

  /** The person a user id names (for showing whose something is); null when unknown. */
  person(userId: string): { id: string; name: string } | null {
    const row = this.#row<{ name: string }>(
      'SELECT display_name AS name FROM users WHERE id = ?',
      userId,
    );
    return row === undefined ? null : { id: userId, name: row.name };
  }

  /** Whose it is, for showing to an administrator; null for one's own, nobody's and unknown. */
  ownerFor(
    viewer: Viewer | null,
    scope: OwnedScope,
    id: string,
  ): { id: string; name: string } | null {
    if (viewer === null || !viewer.all) return null;
    const found = this.ownerOf(scope, id);
    if (found === undefined || found === 'shared' || found.owner === null) return null;
    return found.owner === viewer.id ? null : this.person(found.owner);
  }

  /** Is it this person's? Somebody else's, nobody's and unknown ids are all "no". */
  owns(userId: string, scope: OwnedScope, id: string): boolean {
    const found = this.ownerOf(scope, id);
    return found === 'shared' || (found !== undefined && found.owner === userId);
  }

  /**
   * Is it the caller's own? On a local Studio everything is; for Studio's own MCP server showing
   * what a signed link names nothing is (whoever holds the link reads it).
   */
  mine(request: FastifyRequest, scope: OwnedScope, id: string): boolean {
    return !this.enforced || (request.actor !== null && this.owns(request.actor.id, scope, id));
  }

  /**
   * The person whose view a list or an answer is narrowed to; null when nothing is narrowed
   * (locally, and for Studio's own MCP server showing what a signed link names).
   */
  viewer(request: FastifyRequest): Viewer | null {
    const actor = request.actor;
    return this.enforced && actor !== null && actor.id !== SERVICE_ACTOR_ID
      ? { id: actor.id, all: actor.admin === true || actor.adminKey?.scope === 'runs:read' }
      : null;
  }

  /** May `viewer` (null: no narrowing) see it? */
  visible(viewer: Viewer | null, scope: OwnedScope, id: string): boolean {
    return viewer === null || this.sees(viewer, scope, id);
  }

  /** Is an event for this viewer? `live`: it is being published now, by the current actor. */
  receives(viewer: Viewer, event: ExecutionEvent, publisher: string | null): boolean {
    const audience = this.audience(event);
    if (audience === 'all') return true;
    if (audience === 'publisher') return publisher === viewer.id;
    return audience.owner !== null && (audience.owner === viewer.id || viewer.all);
  }

  /** Who an event is for (`docs/EVENTS.md`: the envelope ids, then the payload's). */
  audience(event: ExecutionEvent): Audience {
    if (EVENTS_FOR_ALL.has(event.type)) return 'all';
    const payload = event.payload as Record<string, unknown>;
    const of = (scope: OwnedScope, id: string | null): Audience | null => {
      if (id === null) return null;
      const found = this.ownerOf(scope, id);
      if (found === 'shared') return 'all';
      if (found !== undefined) return found;
      if (scope === 'conversation' && this.#recent.has(id)) return { owner: this.#recent.get(id)! };
      return null;
    };
    if (event.type === 'draft.updated') {
      const id = text(payload.draftId);
      return id !== null && id.startsWith(CONVERSATION_DRAFT)
        ? (of('conversation', id.slice(CONVERSATION_DRAFT.length)) ?? 'publisher')
        : 'publisher';
    }
    return (
      of('conversation', text(event.sessionId) ?? text(payload.conversationId)) ??
      of('run', text(event.testRunId)) ??
      of('agentRun', text(event.agentRunId)) ??
      (event.type.startsWith('jira.') ? of('run', text(payload.runId)) : null) ??
      of('graph', text(payload.graphId)) ??
      of('jiraRead', text(payload.readId)) ??
      of('acquisition', text(payload.acquisitionId)) ??
      // Tied to nothing that has an owner (a query typed on the Knowledge page): only whoever
      // caused it sees it.
      'publisher'
    );
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** K-373: set by `registerSecurity`. */
    ownership: Ownership;
    /** `METHOD pattern` of every route registered after `registerSecurity`. */
    routePatterns: string[];
  }
}

/**
 * Narrows a list to what the caller may see; unchanged when nothing is narrowed. `idOf` gives the
 * id of the owned thing an item belongs to (null: the item is the installation's).
 */
export function narrowed<T>(
  request: FastifyRequest,
  scope: OwnedScope,
  items: T[],
  idOf: (item: T) => string | null,
): T[] {
  const ownership = request.server.ownership;
  const viewer = ownership.viewer(request);
  if (viewer === null) return items;
  return items.filter((item) => {
    const id = idOf(item);
    return id === null || ownership.sees(viewer, scope, id);
  });
}

/**
 * K-374: for an administrator, says whose somebody else's conversation or run is. Everybody else
 * (and the administrator's own work) gets the item unchanged.
 */
export function withOwner<T extends { id: string }>(
  request: FastifyRequest,
  scope: 'conversation' | 'run',
  item: T,
): T {
  const ownership = request.server.ownership;
  const owner = ownership.ownerFor(ownership.viewer(request), scope, item.id);
  return owner === null ? item : { ...item, owner };
}

/* ------------------------------------------------------------------------------ routes */

/**
 * Every API route that a person can call, by the ROUTE that answers (its pattern, not the
 * spelling of the path), and what it reaches:
 *
 * - `shared`: the installation's (environments, agents, skills, connections, knowledge,
 *   settings) or the person's own by construction (`/api/me`).
 * - `list`: a list or a total; its handler narrows it to `Ownership.viewer(request)`.
 * - a scope name: the route's `:id` names such a thing. `scope@p.x`, `scope@q.x`,
 *   `scope@b.x`: the id is the path parameter, query field or body field `x`; a trailing `?`
 *   means the field may be absent.
 * - `adminKey`, `adminRead`, `fixesKey`: the door of an administrator's key (K-375, K-398) or
 *   of an external system's (K-446); no person's.
 * - `eventLog`: `?scope=…&id=…` names what is read.
 * - leading `user`: an ordinary user (K-360) may call it; every other route is the installation
 *   owner's.
 * - K-429 (roles on, `STUDIO_DEFAULT_ROLE=tester`), on every route that changes something (not a
 *   GET): `tester`: a Test mühendisi may call it; `admin`: only an administrator. A write route
 *   with neither is CLOSED to a tester (and a test fails until somebody marks it).
 *   `tester:preference`: open for the view preferences only (`testerPreferenceRefusal`).
 *   `adminAny`: an administrator may do this to somebody else's work too (stop a run, save a
 *   valid draft); every other write to somebody else's work stays refused (K-374).
 *   `audit`: a write of a tester-open route that changes what the installation shares; it is
 *   logged like the `admin` routes (`Roles.record`).
 *
 * On a shared installation a `conversationId` in ANY route's query or body must also be the
 * caller's own.
 */
export const ROUTE_SCOPES: Record<string, string> = {
  'GET /api/account-acquisitions': 'list',
  'POST /api/account-acquisitions': 'shared admin',
  'GET /api/account-acquisitions/:id': 'acquisition',
  'GET /api/agent-runs': 'list',
  'GET /api/agent-runs/:id': 'agentRun',
  'POST /api/agent-runs/:id/cancel': 'agentRun tester adminAny',
  'GET /api/agents': 'user shared',
  'POST /api/agents': 'shared admin',
  'DELETE /api/agents/:id': 'shared admin',
  'GET /api/agents/:id': 'shared',
  'PUT /api/agents/:id': 'shared admin',
  'GET /api/agents/:id/diff': 'shared',
  'POST /api/agents/:id/duplicate': 'shared admin',
  'GET /api/agents/:id/performance': 'shared',
  'GET /api/agents/:id/revisions/:revision': 'shared',
  'POST /api/agents/:id/rollback': 'shared admin',
  'GET /api/agents/:id/runs': 'list',
  'POST /api/agents/:id/runs': 'shared workspaceDraft@b.draftId? tester',
  'PUT /api/agents/:id/skills': 'shared admin',
  'POST /api/agents/:id/status': 'shared admin',
  'POST /api/agents/preview': 'shared tester',
  'POST /api/agents/validate': 'shared tester',
  'GET /api/app-builds': 'list',
  'POST /api/app-builds/resolve': 'shared tester',
  'POST /api/app-builds/test': 'shared admin',
  'DELETE /api/app-builds/token': 'shared admin',
  'PUT /api/app-builds/token': 'shared admin',
  'POST /api/compositions': 'shared tester',
  'GET /api/compositions/:id': 'composition',
  'POST /api/compositions/:id/cancel': 'composition tester',
  'POST /api/compositions/:id/conflicts/:conflictId/resolve': 'composition tester',
  'POST /api/compositions/:id/customize': 'composition tester',
  'GET /api/conversations': 'list',
  'POST /api/conversations': 'user shared tester',
  'DELETE /api/conversations/:id': 'conversation tester',
  'GET /api/conversations/:id': 'user conversation',
  'PATCH /api/conversations/:id': 'conversation tester',
  'PUT /api/conversations/:id/agent': 'conversation tester',
  'POST /api/conversations/:id/cancel': 'user conversation tester',
  'GET /api/conversations/:id/compositions': 'conversation',
  'GET /api/conversations/:id/graphs': 'conversation',
  'GET /api/conversations/:id/jira': 'conversation',
  'DELETE /api/conversations/:id/jira/focus': 'conversation tester',
  'GET /api/conversations/:id/messages': 'conversation',
  'POST /api/conversations/:id/messages': 'user conversation tester',
  'GET /api/conversations/:id/messages/:messageId': 'conversation',
  'POST /api/conversations/:id/messages/:messageId/edit': 'conversation tester',
  'POST /api/conversations/:id/messages/:messageId/retry': 'conversation tester',
  'GET /api/conversations/:id/outcome': 'user conversation',
  'GET /api/conversations/:id/workspace': 'user conversation',
  'GET /api/conversations/:id/workspace-view': 'conversation',
  'GET /api/device-bridge': 'user shared',
  'GET /api/device-bridge/apps/:id': 'door',
  'DELETE /api/device-bridge/computers/:computerId': 'shared tester',
  'POST /api/device-bridge/exec': 'door',
  'GET /api/device-bridge/install/mac': 'door',
  'GET /api/device-bridge/install/windows': 'door',
  'GET /api/device-bridge/next': 'door',
  'POST /api/device-bridge/results/:id': 'door',
  'POST /api/device-bridge/sessions': 'door',
  'DELETE /api/device-bridge/sessions/current': 'door',
  'PUT /api/device-bridge/state': 'door',
  'GET /api/devices/android': 'shared',
  'POST /api/devices/android/connect': 'shared admin',
  'POST /api/devices/android/disconnect': 'shared admin',
  'DELETE /api/drafts/:id': 'draft tester',
  'GET /api/drafts/:id': 'draft',
  'PUT /api/drafts/:id': 'draft tester',
  // K-375: the door of an administrator's key; no signed-in person passes it.
  'GET /api/admin/vault/environments': 'adminKey',
  'GET /api/admin/vault/environments/:id/names': 'adminKey',
  'DELETE /api/admin/vault/environments/:id/secrets/:name': 'adminKey',
  'PUT /api/admin/vault/environments/:id/secrets/:name': 'adminKey',
  'GET /api/me/admin-keys': 'shared',
  'POST /api/me/admin-keys': 'shared admin',
  'DELETE /api/me/admin-keys/:id': 'shared admin',
  'GET /api/environments': 'user shared',
  'POST /api/environments': 'shared admin',
  'DELETE /api/environments/:id': 'shared admin',
  'PUT /api/environments/:id': 'shared admin',
  'GET /api/environments/:id/secrets': 'shared',
  'DELETE /api/environments/:id/secrets/:name': 'shared admin',
  'PUT /api/environments/:id/secrets/:name': 'shared admin',
  'GET /api/event-log': 'eventLog',
  'GET /api/events': 'list',
  'GET /api/evidence/:id': 'evidence',
  'GET /api/evidence/:id/content': 'evidence',
  'GET /api/brand': 'shared',
  'GET /api/execution/policy': 'shared',
  'GET /api/graph-policy': 'shared',
  'GET /api/graphs/:id': 'graph',
  'POST /api/graphs/:id/cancel': 'graph tester',
  'GET /api/graphs/:id/live': 'graph',
  'POST /api/graphs/:id/start': 'graph tester',
  'PUT /api/graphs/:id/tasks/:taskId/agent': 'graph tester',
  'GET /api/health': 'user shared',
  'GET /api/system/capacity': 'user shared',
  'POST /api/jira/approvals/:id/execute': 'approval tester',
  'GET /api/jira/connections': 'shared',
  'POST /api/jira/connections': 'shared admin',
  'DELETE /api/jira/connections/:id': 'shared admin',
  'GET /api/jira/connections/:id': 'shared',
  'PATCH /api/jira/connections/:id': 'shared admin',
  'POST /api/jira/connections/:id/check': 'shared admin',
  'PUT /api/jira/connections/:id/credential': 'shared admin',
  'GET /api/jira/connections/:id/fields': 'shared',
  'GET /api/jira/connections/:id/issues/:key/reads': 'list',
  'GET /api/jira/connections/:id/projects': 'shared',
  'GET /api/jira/defect-drafts': 'list run@q.runId?',
  'POST /api/jira/defect-drafts': 'run@b.runId tester',
  'GET /api/jira/defect-drafts/:id': 'defectDraft',
  'PATCH /api/jira/defect-drafts/:id': 'defectDraft tester',
  'GET /api/jira/defect-drafts/:id/approvals': 'defectDraft',
  'POST /api/jira/defect-drafts/:id/approvals': 'defectDraft tester',
  'POST /api/jira/defect-drafts/:id/cancel': 'defectDraft tester',
  'POST /api/jira/defect-drafts/:id/write-preview': 'defectDraft tester',
  'GET /api/jira/issues/:key/regression-candidates': 'list',
  'POST /api/jira/issues/read': 'shared tester',
  'POST /api/jira/issues/related': 'shared tester',
  'GET /api/jira/reads/:id': 'jiraRead',
  'GET /api/jira/reads/:id/diff': 'jiraRead',
  'GET /api/jira/reads/:id/source': 'jiraRead',
  'POST /api/jira/resolve': 'shared tester',
  'GET /api/knowledge/conversations/:id': 'conversation',
  'PUT /api/knowledge/conversations/:id': 'conversation tester',
  'GET /api/knowledge/documents': 'shared',
  'GET /api/knowledge/documents/content': 'shared',
  'POST /api/knowledge/documents/delete': 'shared admin',
  'POST /api/knowledge/documents/include': 'shared admin',
  'POST /api/knowledge/explore': 'shared tester',
  'GET /api/knowledge/gateway/bank-states': 'shared',
  'GET /api/knowledge/gateway/banks': 'shared',
  'GET /api/knowledge/gateway/document': 'shared',
  'GET /api/knowledge/gateway/searches': 'shared',
  'GET /api/knowledge/gateway/status': 'shared',
  'GET /api/knowledge/health': 'shared',
  'PUT /api/knowledge/profile': 'shared admin',
  'POST /api/knowledge/recall': 'shared tester',
  'POST /api/knowledge/reflect': 'shared tester',
  'GET /api/knowledge/runs': 'shared',
  'GET /api/knowledge/runs/:id': 'shared',
  'POST /api/knowledge/runs/:id/cancel': 'shared admin',
  'POST /api/knowledge/runs/:id/resume': 'shared admin',
  'GET /api/knowledge/settings': 'shared',
  'PUT /api/knowledge/settings': 'shared admin',
  'GET /api/knowledge/skills': 'shared',
  'PUT /api/knowledge/skills/:name': 'shared admin',
  'GET /api/knowledge/sources': 'shared',
  'POST /api/knowledge/sources': 'shared admin',
  'DELETE /api/knowledge/sources/:id': 'shared admin',
  'GET /api/knowledge/sources/:id': 'shared',
  'PATCH /api/knowledge/sources/:id': 'shared admin',
  'POST /api/knowledge/sources/:id/preview': 'shared admin',
  'POST /api/knowledge/sources/:id/sync': 'shared admin',
  'GET /api/knowledge/trace/document': 'list',
  'GET /api/knowledge/trace/scenario': 'workspaceDraft@q.draftId',
  'GET /api/knowledge/usage': 'list agentRun@q.agentRunId?',
  'GET /api/mcp-connections': 'shared',
  'POST /api/mcp-connections': 'shared admin',
  'DELETE /api/mcp-connections/:id': 'shared admin',
  'GET /api/mcp-connections/:id': 'shared',
  'PUT /api/mcp-connections/:id': 'shared admin',
  'DELETE /api/mcp-connections/:id/secrets/:name': 'shared admin',
  'PUT /api/mcp-connections/:id/secrets/:name': 'shared admin',
  'POST /api/mcp-connections/:id/test': 'shared admin',
  'GET /api/me': 'user shared',
  'DELETE /api/me/claude-account': 'user shared tester',
  'GET /api/me/claude-account': 'shared',
  'PUT /api/me/claude-account': 'user shared tester',
  'DELETE /api/me/mcp-key': 'shared tester',
  'GET /api/me/mcp-key': 'shared',
  'POST /api/me/mcp-key': 'shared tester',
  'GET /api/meta': 'shared',
  'POST /api/orchestration/select': 'shared tester',
  'GET /api/preferences/:scope': 'shared',
  'DELETE /api/preferences/:scope/:key': 'shared tester:preference',
  'PUT /api/preferences/:scope/:key': 'shared tester:preference',
  'GET /api/providers': 'shared',
  'PUT /api/providers/anthropic-api/credential': 'shared admin',
  'DELETE /api/providers/anthropic-api/credential': 'shared admin',
  'POST /api/providers/:kind/check': 'shared tester',
  'POST /api/providers/:kind/test': 'shared tester',
  'GET /api/external/person': 'shared',
  'GET /api/questions/:id': 'user question',
  'POST /api/questions/:id/answer': 'user question tester',
  'POST /api/questions/:id/dismiss': 'question tester',
  'GET /api/ready': 'shared',
  'GET /api/reviews/:id': 'review',
  'PUT /api/selections/:id/agents/:agentId': 'workspaceDraft tester',
  'DELETE /api/skill-sessions': 'shared admin',
  'GET /api/skill-sessions': 'shared',
  'DELETE /api/skill-sessions/:key': 'shared admin',
  // K-438: one Slack connection for the installation; every write is an administrator's.
  'GET /api/slack': 'shared',
  'PUT /api/slack/allowed': 'shared admin',
  'GET /api/slack/manifest': 'shared',
  'POST /api/slack/test': 'shared admin',
  'DELETE /api/slack/tokens': 'shared admin',
  'PUT /api/slack/tokens': 'shared admin',
  'GET /api/skills': 'shared',
  'POST /api/skills': 'shared admin',
  'DELETE /api/skills/:name': 'shared admin',
  'GET /api/skills/:name': 'shared',
  'PUT /api/skills/:name': 'shared admin',
  'POST /api/skills/:name/archive': 'shared admin',
  'GET /api/skills/:name/diff': 'shared',
  'POST /api/skills/:name/duplicate': 'shared admin',
  'GET /api/skills/:name/export': 'shared',
  'GET /api/skills/:name/file': 'shared',
  'GET /api/skills/:name/revisions/:revision': 'shared',
  'POST /api/skills/:name/rollback': 'shared admin',
  'POST /api/skills/import': 'shared admin',
  'POST /api/skills/preview-edit': 'shared tester',
  'POST /api/skills/standard-proposals': 'shared tester',
  'POST /api/skills/validate': 'shared tester',
  'GET /api/sources': 'shared',
  'POST /api/sources/:provider/test': 'shared admin',
  'DELETE /api/sources/:provider/token': 'shared admin',
  'PUT /api/sources/:provider/token': 'shared admin',
  'GET /api/test-apps': 'user shared',
  'DELETE /api/test-apps/:id': 'shared tester',
  'POST /api/test-apps/uploads': 'shared tester',
  'PUT /api/test-apps/uploads/:id/:n': 'shared tester',
  'POST /api/test-apps/uploads/:id/complete': 'shared tester audit',
  'GET /api/test-runs': 'user list conversation@q.conversationId?',
  'GET /api/test-runs/:id': 'user run',
  'GET /api/test-runs/:id/assertions': 'user run',
  'POST /api/test-runs/:id/cases/:caseId/retract': 'run tester',
  'GET /api/test-runs/:id/compare/:other': 'run run@p.other',
  'GET /api/test-runs/:id/evidence': 'user run',
  'GET /api/test-runs/:id/fix': 'user run',
  'POST /api/test-runs/:id/fix': 'user run tester',
  'POST /api/test-runs/:id/fix/cancel': 'user run tester',
  'GET /api/test-runs/:id/frame': 'run',
  'GET /api/test-runs/:id/instructions': 'run',
  'POST /api/test-runs/:id/instructions': 'run tester',
  'GET /api/test-runs/:id/jira': 'run',
  'POST /api/test-runs/:id/jira/recheck': 'run tester',
  'POST /api/test-runs/:id/pause': 'run tester',
  'GET /api/test-runs/:id/report': 'run',
  'GET /api/test-runs/:id/report.html': 'run',
  'GET /api/test-runs/:id/report.json': 'user run',
  'GET /api/test-runs/:id/report/narrative': 'run',
  'POST /api/test-runs/:id/report/narrative': 'run tester',
  'POST /api/test-runs/:id/rerun': 'run tester',
  'GET /api/test-runs/:id/rerun-plan': 'run',
  'POST /api/test-runs/:id/resume': 'run tester',
  'GET /api/test-runs/:id/reviews': 'run',
  'POST /api/test-runs/:id/reviews': 'run tester',
  'GET /api/test-runs/:id/snapshot': 'run',
  'GET /api/test-runs/:id/snapshot/definitions/:kind/:name': 'run',
  'GET /api/test-runs/:id/steps': 'user run',
  'POST /api/test-runs/:id/stop': 'run tester adminAny',
  'GET /api/test-runs/:id/summary': 'user run',
  'GET /api/test-runs/facets': 'list',
  'GET /api/tools': 'shared',
  'GET /api/workspace-drafts/:id': 'workspaceDraft',
  'PUT /api/workspace-drafts/:id': 'workspaceDraft tester',
  'POST /api/workspace-drafts/:id/discard': 'workspaceDraft tester',
  'GET /api/workspace-drafts/:id/proposals': 'workspaceDraft',
  'POST /api/workspace-drafts/:id/proposals/:proposalId/decide': 'workspaceDraft tester',
  'GET /api/workspace-drafts/:id/revisions': 'workspaceDraft',
  'POST /api/workspace-drafts/:id/save': 'workspaceDraft admin adminAny',
  'DELETE /api/workspace-layouts': 'shared admin',
  'GET /api/workspace-layouts': 'shared',
};

/**
 * K-398: what a `runs:read` key reads. Each of these routes answers a second time under
 * `/api/admin/read` (the same handler, the same masking; `http/security.ts` registers it), and
 * only there: test runs with their reports and evidence, the agents' steps, a run's events. No
 * conversation, no vault, no setting, no live picture, nothing that changes anything.
 */
export const ADMIN_READ_PREFIX = `${API_PREFIX}/admin/read`;
const ADMIN_READ = [
  '/test-runs',
  '/test-runs/:id',
  '/test-runs/:id/assertions',
  '/test-runs/:id/evidence',
  '/test-runs/:id/report',
  '/test-runs/:id/report.html',
  '/test-runs/:id/report.json',
  '/test-runs/:id/snapshot',
  '/test-runs/:id/steps',
  '/test-runs/:id/summary',
  '/evidence/:id',
  '/evidence/:id/content',
  '/agent-runs',
  '/agent-runs/:id',
  '/event-log',
  // K-419: numbers only (memory, counts); the people who size the pod read it with this key.
  '/system/capacity',
  // K-424: bank names, codes and times of the last searches; no question, nothing found, no person.
  '/knowledge/gateway/searches',
];
/** The address under which a `runs:read` key reads this route; null: the key does not read it. */
export const adminReadUrl = (method: string, url: string): string | null =>
  method === 'GET' && url.startsWith(`${API_PREFIX}/`) && ADMIN_READ.includes(url.slice(4))
    ? ADMIN_READ_PREFIX + url.slice(API_PREFIX.length)
    : null;
for (const path of ADMIN_READ)
  ROUTE_SCOPES[`GET ${ADMIN_READ_PREFIX}${path}`] =
    `adminRead ${ROUTE_SCOPES[`GET ${API_PREFIX}${path}`]!.replace(/^user /, '')}`;

/**
 * K-446: where the company's development agent reads fix requests with its key (`fixes:write`):
 * the requests sent to it and their findings, never another run. A key that only starts tests has
 * no business here (K-456).
 */
export const FIXES_PREFIX = `${API_PREFIX}/external/fixes`;
for (const route of [
  `GET ${FIXES_PREFIX}`,
  `POST ${FIXES_PREFIX}`,
  `GET ${FIXES_PREFIX}/:id`,
  `POST ${FIXES_PREFIX}/:id`,
  `GET ${FIXES_PREFIX}/:id/brief`,
  `GET ${FIXES_PREFIX}/:id/evidence/:evidenceId`,
])
  ROUTE_SCOPES[route] = 'fixesKey';

interface Check {
  scope: OwnedScope;
  from: 'params' | 'query' | 'body';
  field: string;
  optional: boolean;
}
interface Rule {
  user: boolean;
  eventLog: boolean;
  /** The scope an administrator's key needs here; null: a person's route. */
  adminKey: AdminKeyScope | null;
  /** K-379: a route outside the sign-in that proves itself (the device bridge's door). */
  door: boolean;
  /** K-429: what a Test mühendisi may do here; null: nobody marked the route (closed to one). */
  role: 'tester' | 'admin' | null;
  /** K-429: open to a Test mühendisi for the view preferences only. */
  preference: boolean;
  /** K-429: an administrator may do this to somebody else's work too. */
  adminAny: boolean;
  /** K-429: a tester-open write that changes what the installation shares (logged). */
  audit: boolean;
  checks: Check[];
}

const FROM = { p: 'params', q: 'query', b: 'body' } as const;

function parseRule(spec: string): Rule {
  const rule: Rule = {
    user: false,
    eventLog: false,
    adminKey: null,
    door: false,
    role: null,
    preference: false,
    adminAny: false,
    audit: false,
    checks: [],
  };
  for (const word of spec.split(' ')) {
    if (word === 'user') rule.user = true;
    else if (word === 'eventLog') rule.eventLog = true;
    else if (word === 'adminKey') rule.adminKey = 'vault:write';
    else if (word === 'adminRead') rule.adminKey = 'runs:read';
    else if (word === 'fixesKey') rule.adminKey = 'fixes:write';
    else if (word === 'door') rule.door = true;
    else if (word === 'tester' || word === 'admin') rule.role = word;
    else if (word === 'tester:preference') {
      rule.role = 'tester';
      rule.preference = true;
    } else if (word === 'adminAny') rule.adminAny = true;
    else if (word === 'audit') rule.audit = true;
    else if (word !== 'shared' && word !== 'list') {
      const optional = word.endsWith('?');
      const [scope, where = 'p.id'] = (optional ? word.slice(0, -1) : word).split('@');
      const [from, field] = where.split('.') as [keyof typeof FROM, string];
      rule.checks.push({ scope: scope as OwnedScope, from: FROM[from], field, optional });
    }
  }
  return rule;
}

const RULES = new Map(
  Object.entries(ROUTE_SCOPES).map(([route, spec]) => [route, parseRule(spec)]),
);

/** K-429: a table of rules from specs, for the test of a route nobody marked for a role. */
export const rulesOf = (scopes: Record<string, string>): ReadonlyMap<string, Rule> =>
  new Map(Object.entries(scopes).map(([route, spec]) => [route, parseRule(spec)]));

/** Is this route (`METHOD pattern`) in the table? For the test that walks every route. */
export const isClassifiedRoute = (route: string): boolean => RULES.has(route);

/**
 * K-429: what the table says about a Test mühendisi on this route: `tester` (open), `admin`
 * (closed), null (a write nobody marked: closed, and a test fails), `read` (a GET: roles do not
 * narrow reads), `none` (a key's or the bridge's door: no person's route). Undefined: no such route.
 */
export function testerMarkOf(
  route: string,
): 'tester' | 'admin' | 'read' | 'none' | null | undefined {
  const rule = RULES.get(route);
  if (rule === undefined) return undefined;
  if (rule.adminKey !== null || rule.door) return 'none';
  return route.startsWith('GET ') ? 'read' : rule.role;
}

/** K-429: the caller's role at the gate, and where the gate's audit line goes. */
export interface RoleCheck {
  /** Undefined: roles are off (`STUDIO_DEFAULT_ROLE` unset) and nothing of them applies. */
  role?: StudioRole | undefined;
  /** A role refusal, or a write to what the installation shares that goes on. */
  audit?: ((event: 'refused' | 'shared_write', route: string) => void) | undefined;
}

/**
 * K-429: the two preference routes for a Test mühendisi. Open: the known view preferences (the
 * sidebar, the workspace layout) and the preferences of their own conversation. Any other key
 * could be read by something as a setting of the installation: an administrator's.
 */
function testerPreferenceRefusal(
  ownership: Ownership,
  request: FastifyRequest,
  viewer: Viewer,
): Error | null {
  const scope = field(request, 'params', 'scope');
  const key = field(request, 'params', 'key');
  if (typeof scope !== 'string' || typeof key !== 'string') return new RoleForbiddenError();
  const conversationId = conversationOfPreferenceScope(scope);
  if (conversationId !== null)
    return ownership.owns(viewer.id, 'conversation', conversationId) ? null : new NotFoundError();
  return Object.values(PREFERENCE_KEYS).some((known) => known.scope === scope && known.key === key)
    ? null
    : new RoleForbiddenError();
}

const field = (request: FastifyRequest, from: Check['from'], name: string): unknown =>
  (request[from] as Record<string, unknown> | null | undefined)?.[name];

/**
 * Null when the request may go on; else the refusal. `restricted`: an ordinary user (K-360),
 * in every mode. Otherwise a signed-in person on a shared installation. `roles` (K-429): the
 * caller's role when the installation has roles; a Test mühendisi changes only what is marked
 * `tester`. `rules`: the table; another one only in tests.
 */
export function routeRefusal(
  ownership: Ownership,
  request: FastifyRequest,
  viewer: Viewer,
  restricted: boolean,
  roles: RoleCheck = {},
  rules: ReadonlyMap<string, Rule> = RULES,
): Error | null {
  const pattern = request.routeOptions.url;
  const reading = request.method === 'GET' || request.method === 'HEAD';
  const route = `${reading ? 'GET' : request.method} ${pattern ?? ''}`;
  const rule = pattern === undefined ? undefined : rules.get(route);
  // K-375: the key's door is no person's, whoever they are.
  if (rule !== undefined && rule.adminKey !== null)
    return new ForbiddenError('Bu yol yalnız yönetici anahtarıyla açılır.');
  // K-379: the bridge's door is a computer's, never a signed-in person's.
  if (rule?.door === true) return new ForbiddenError('Bu yol yalnız cihaz köprüsüne açıktır.');
  if (rule === undefined || (restricted && !rule.user))
    return new ForbiddenError(
      restricted
        ? 'Bu işlem kayıtlı kullanıcıya kapalı (yalnız kurulum sahibi).'
        : 'Bu işlem bu kurulumda kapalı.',
    );
  // K-429: closed unless marked, so a route added later is an administrator's until somebody
  // decides otherwise. Said before anything about the thing the request names.
  if (roles.role === 'tester' && !reading) {
    const refused =
      rule.role !== 'tester'
        ? new RoleForbiddenError()
        : rule.preference
          ? testerPreferenceRefusal(ownership, request, viewer)
          : null;
    if (refused instanceof RoleForbiddenError) roles.audit?.('refused', route);
    if (refused !== null) return refused;
  }
  // K-429: an administrator stops somebody else's run and saves somebody else's valid draft.
  let others = false;
  const refusal = workRefusal(
    ownership,
    request,
    rule,
    viewer,
    restricted,
    roles.role === 'admin' && rule.adminAny ? () => (others = true) : null,
  );
  if (
    refusal === null &&
    roles.role !== undefined &&
    !reading &&
    (rule.role === 'admin' || rule.audit || others)
  )
    roles.audit?.('shared_write', route);
  return refusal;
}

/**
 * K-429: is this request an administrator's, on work that is somebody else's? Only with roles
 * on, where the gate lets it through for the routes marked `adminAny` (stop a run, cancel an
 * agent run). A route asks so that what it records does not read as the owner's own act.
 */
export function byAdministrator(request: FastifyRequest, scope: OwnedScope, id: string): boolean {
  const actor = request.actor;
  const ownership = request.server.ownership;
  return (
    ownership.enforced &&
    actor !== null &&
    actor.role === 'admin' &&
    !ownership.owns(actor.id, scope, id)
  );
}

/**
 * K-375, K-398: null when this administrator's key opens the route, else the refusal. A reading
 * key sees what the administrator would see on the web: everybody's runs, nobody's not. A
 * conversation's own events are not among them.
 */
export function adminKeyRefusal(
  ownership: Ownership,
  request: FastifyRequest,
  key: { userId: string; scope: AdminKeyScope },
): Error | null {
  const rule = RULES.get(`${request.method} ${request.routeOptions.url ?? ''}`);
  if (rule === undefined || rule.adminKey !== key.scope)
    return new ForbiddenError(
      rule?.adminKey === 'fixes:write' && key.scope === 'tests:run'
        ? 'Bu anahtar yalnız test başlatır; düzeltme istekleri için "geliştirme ajanı" amacıyla üretilmiş bir anahtar gerekir.'
        : 'Bu işlem yönetici anahtarına kapalı.',
    );
  // Their doors name no work of a person's in the route: a vault, or a fix request (K-446).
  if (key.scope === 'vault:write' || key.scope === 'fixes:write') return null;
  if (rule.eventLog && field(request, 'query', 'scope') === 'conversation')
    return new ForbiddenError('Sohbet olayları yönetici anahtarına kapalı.');
  return workRefusal(ownership, request, rule, { id: key.userId, all: true }, false, null);
}

/** Null when everything the request names is `viewer`'s to see (or to change), else the refusal. */
function workRefusal(
  ownership: Ownership,
  request: FastifyRequest,
  rule: Rule,
  viewer: Viewer,
  restricted: boolean,
  /** K-429: called when an administrator's write to somebody else's work is let through. */
  adminAny: (() => void) | null,
): Error | null {
  const reading = request.method === 'GET' || request.method === 'HEAD';
  // Somebody else's (or nobody's) work looks like it does not exist. K-374: an administrator
  // sees it, and is told so when trying to change it.
  const refusal = (scope: OwnedScope, id: unknown): Error | null => {
    if (typeof id !== 'string') return new NotFoundError();
    if (ownership.owns(viewer.id, scope, id)) return null;
    if (!viewer.all || !ownership.sees(viewer, scope, id)) return new NotFoundError();
    if (reading) return null;
    if (adminAny !== null) {
      adminAny();
      return null;
    }
    return new ForbiddenError('Bu başkasının işi: yönetici olarak yalnız görüntüleyebilirsin.');
  };
  for (const check of rule.checks) {
    const id = field(request, check.from, check.field);
    if (id === undefined && check.optional && !(restricted && check.from === 'query')) continue;
    const refused = refusal(check.scope, id);
    if (refused !== null) return refused;
  }
  if (restricted) return null;
  if (rule.eventLog) {
    const scope = field(request, 'query', 'scope');
    const id = field(request, 'query', 'id');
    const named: OwnedScope =
      scope === 'conversation' ? 'conversation' : scope === 'run' ? 'run' : 'agentRun';
    const refused = typeof id === 'string' ? refusal(named, id) : null;
    if (refused !== null) return refused;
  }
  for (const from of ['query', 'body'] as const) {
    const id = field(request, from, 'conversationId');
    const refused = typeof id === 'string' ? refusal('conversation', id) : null;
    if (refused !== null) return refused;
  }
  return null;
}
