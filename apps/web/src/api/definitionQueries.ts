import type { AgentDetail, AgentStatus, ExecutionEvent, SkillDetail } from '@studio/contracts';
import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { agentsApi } from './agents';
import { compositionsApi } from './compositions';
import { queryClient } from './queries';
import { questionsApi } from './questions';
import { skillsApi } from './skills';
import { toolsApi } from './tools';
import { workspaceDraftsApi } from './workspaceDrafts';

/**
 * Query keys of everything FAZ 3 reads: skills, agents, runs, tools, conversation drafts and
 * questions. All of them start with `definitions`, and a key is a prefix of the keys below it
 * (`skill(name)` covers that skill's revisions, diffs and files), so one invalidation reaches
 * a whole subtree.
 */
export const definitionKeys = {
  all: ['definitions'] as const,

  skills: ['definitions', 'skills'] as const,
  skillLists: ['definitions', 'skills', 'list'] as const,
  skillList: (archived = false) => ['definitions', 'skills', 'list', { archived }] as const,
  skill: (name: string) => ['definitions', 'skills', 'detail', name] as const,
  skillRevision: (name: string, revision: number) =>
    ['definitions', 'skills', 'detail', name, 'revision', revision] as const,
  skillDiff: (name: string, from: number, to: number) =>
    ['definitions', 'skills', 'detail', name, 'diff', from, to] as const,
  skillFile: (name: string, path: string) =>
    ['definitions', 'skills', 'detail', name, 'file', path] as const,

  agents: ['definitions', 'agents'] as const,
  agentLists: ['definitions', 'agents', 'list'] as const,
  agentList: (status: AgentStatus | null = null) =>
    ['definitions', 'agents', 'list', { status }] as const,
  agent: (id: string) => ['definitions', 'agents', 'detail', id] as const,
  agentRevision: (id: string, revision: number) =>
    ['definitions', 'agents', 'detail', id, 'revision', revision] as const,
  agentDiff: (id: string, from: number, to: number) =>
    ['definitions', 'agents', 'detail', id, 'diff', from, to] as const,

  runs: ['definitions', 'runs'] as const,
  agentRuns: (agentId: string) => ['definitions', 'runs', 'agent', agentId] as const,
  conversationRuns: (conversationId: string) =>
    ['definitions', 'runs', 'conversation', conversationId] as const,
  run: (runId: string) => ['definitions', 'runs', 'run', runId] as const,

  tools: ['definitions', 'tools'] as const,

  conversationWorkspace: (conversationId: string) =>
    ['definitions', 'workspace', conversationId] as const,
  draft: (draftId: string) => ['definitions', 'drafts', draftId] as const,
  /** Below `draft`, so `workspace.draft.updated` makes it stale with the draft. */
  draftRevisions: (draftId: string) => ['definitions', 'drafts', draftId, 'revisions'] as const,
  question: (questionId: string) => ['definitions', 'questions', questionId] as const,

  /** FAZ 8 §8: below `draft`, so `workspace.draft.updated` makes them stale with the draft. */
  draftProposals: (draftId: string) => ['definitions', 'drafts', draftId, 'proposals'] as const,
  /** FAZ 8 §7: a skill composition. */
  composition: (compositionId: string) => ['definitions', 'compositions', compositionId] as const,
};

/* ---- Hooks ---- */

/**
 * Every hook reads the app's one cache directly (no provider needed, so a workspace panel can
 * use them as well as a page), only while the server is reachable, and never retries by
 * itself. A null argument means "nothing selected": the query stays idle. Freshness comes from
 * `startDefinitionSync`, which invalidates on the server's events; tests reset the cache with
 * `queryClient.clear()`.
 */
function useDefinitionQuery<T>(queryKey: QueryKey, queryFn: () => Promise<T>, enabled = true) {
  const online = useConnection(isOnline);
  return useQuery(
    { queryKey, queryFn, enabled: online && enabled, retry: false, staleTime: 0 },
    queryClient,
  );
}

const NONE = ['definitions', 'none'] as const;

export function useSkills(params: { archived?: boolean } = {}) {
  const archived = params.archived ?? false;
  return useDefinitionQuery(definitionKeys.skillList(archived), () => skillsApi.list({ archived }));
}

/** The skill with its `SKILL.md` text, parsed document, issues, files and revision list. */
export function useSkill(name: string | null) {
  return useDefinitionQuery(
    name === null ? NONE : definitionKeys.skill(name),
    () => skillsApi.get(name!),
    name !== null,
  );
}

/** The text of one saved revision. */
export function useSkillRevision(name: string | null, revision: number | null) {
  const enabled = name !== null && revision !== null;
  return useDefinitionQuery(
    enabled ? definitionKeys.skillRevision(name, revision) : NONE,
    () => skillsApi.revision(name!, revision!),
    enabled,
  );
}

export function useSkillDiff(name: string | null, from: number | null, to: number | null) {
  const enabled = name !== null && from !== null && to !== null;
  return useDefinitionQuery(
    enabled ? definitionKeys.skillDiff(name, from, to) : NONE,
    () => skillsApi.diff(name!, from!, to!),
    enabled,
  );
}

export function useSkillFile(name: string | null, path: string | null) {
  const enabled = name !== null && path !== null;
  return useDefinitionQuery(
    enabled ? definitionKeys.skillFile(name, path) : NONE,
    () => skillsApi.file(name!, path!),
    enabled,
  );
}

/** Agents and the tool catalogue. Without `status`: the agents that are not archived. */
export function useAgents(params: { status?: AgentStatus } = {}) {
  const { status } = params;
  return useDefinitionQuery(definitionKeys.agentList(status ?? null), () =>
    agentsApi.list(status === undefined ? {} : { status }),
  );
}

export function useAgent(id: string | null) {
  return useDefinitionQuery(
    id === null ? NONE : definitionKeys.agent(id),
    () => agentsApi.get(id!),
    id !== null,
  );
}

export function useAgentRevision(id: string | null, revision: number | null) {
  const enabled = id !== null && revision !== null;
  return useDefinitionQuery(
    enabled ? definitionKeys.agentRevision(id, revision) : NONE,
    () => agentsApi.revision(id!, revision!),
    enabled,
  );
}

export function useAgentDiff(id: string | null, from: number | null, to: number | null) {
  const enabled = id !== null && from !== null && to !== null;
  return useDefinitionQuery(
    enabled ? definitionKeys.agentDiff(id, from, to) : NONE,
    () => agentsApi.diff(id!, from!, to!),
    enabled,
  );
}

/** The runs of one agent (trial tasks and conversation runs alike). */
export function useAgentRuns(agentId: string | null) {
  return useDefinitionQuery(
    agentId === null ? NONE : definitionKeys.agentRuns(agentId),
    () => agentsApi.listRuns(agentId!),
    agentId !== null,
  );
}

export function useAgentRun(runId: string | null) {
  return useDefinitionQuery(
    runId === null ? NONE : definitionKeys.run(runId),
    () => agentsApi.getRun(runId!),
    runId !== null,
  );
}

export function useTools() {
  return useDefinitionQuery(definitionKeys.tools, () => toolsApi.list());
}

/** A conversation's drafts, all its questions and its agent runs. */
export function useConversationWorkspace(conversationId: string | null) {
  return useDefinitionQuery(
    conversationId === null ? NONE : definitionKeys.conversationWorkspace(conversationId),
    () => workspaceDraftsApi.forConversation(conversationId!),
    conversationId !== null,
  );
}

export function useWorkspaceDraft(draftId: string | null) {
  return useDefinitionQuery(
    draftId === null ? NONE : definitionKeys.draft(draftId),
    () => workspaceDraftsApi.get(draftId!),
    draftId !== null,
  );
}

/** The kept versions of a draft, newest first (`GET /api/workspace-drafts/:id/revisions`). */
export function useWorkspaceDraftRevisions(draftId: string | null) {
  return useDefinitionQuery(
    draftId === null ? NONE : definitionKeys.draftRevisions(draftId),
    async () => (await workspaceDraftsApi.revisions(draftId!)).items,
    draftId !== null,
  );
}

/** What agents proposed for a draft (FAZ 8 §8). Idle unless `enabled`. */
export function useDraftProposals(draftId: string | null, enabled = true) {
  return useDefinitionQuery(
    draftId === null ? NONE : definitionKeys.draftProposals(draftId),
    async () => (await workspaceDraftsApi.proposals(draftId!)).items,
    draftId !== null && enabled,
  );
}

export function useComposition(compositionId: string | null) {
  return useDefinitionQuery(
    compositionId === null ? NONE : definitionKeys.composition(compositionId),
    () => compositionsApi.get(compositionId!),
    compositionId !== null,
  );
}

export function useQuestion(questionId: string | null) {
  return useDefinitionQuery(
    questionId === null ? NONE : definitionKeys.question(questionId),
    () => questionsApi.get(questionId!),
    questionId !== null,
  );
}

/* ---- After a write ---- */

/**
 * Folds the answer of a skill write (save, rollback, archive, duplicate, import) into the
 * cache at once, without waiting for `skill.changed`. Lists and agents are read again, because
 * both carry facts derived from skills.
 */
export function applySkillDetail(detail: SkillDetail, client: QueryClient = queryClient): void {
  const key = definitionKeys.skill(detail.skill.name);
  client.setQueryData(key, detail);
  // Revisions, diffs and files below the detail may be stale; the detail itself is fresh.
  void client.invalidateQueries({
    queryKey: key,
    predicate: (query) => query.queryKey.length > key.length,
  });
  void client.invalidateQueries({ queryKey: definitionKeys.skillLists });
  void client.invalidateQueries({ queryKey: definitionKeys.agents });
}

/** The same for an agent write (save, status, skill assignment, rollback, duplicate). */
export function applyAgentDetail(detail: AgentDetail, client: QueryClient = queryClient): void {
  const key = definitionKeys.agent(detail.agent.id);
  client.setQueryData(key, detail);
  void client.invalidateQueries({
    queryKey: key,
    predicate: (query) => query.queryKey.length > key.length,
  });
  void client.invalidateQueries({ queryKey: definitionKeys.agentLists });
  void client.invalidateQueries({ queryKey: definitionKeys.skillLists });
}

/* ---- Event sync ---- */

/**
 * The query keys an event makes stale. Events carry no content (a definition is always read
 * again from REST), so the whole job is knowing what to read again:
 * - `skill.changed`: that skill, the skill lists, and agents (their `missingSkills` and a
 *   skill's `assignedAgents` are derived from each other)
 * - `agent.changed`: that agent, the agent lists, and the skill lists
 * - `agent.run.*`: the run, its agent's and its conversation's runs, the conversation workspace
 * - `tool.*` of a run outside a conversation: the run (its `toolCalls`)
 * - `app.build.changed`: the run whose `app.acquire` call it is (the call's `outcome`)
 * - `workspace.draft.updated`: the draft and its conversation workspace
 * - `question.asked` / `question.answered`: the question and its conversation workspace
 * - `composition.updated`: that composition and its skill draft (FAZ 8)
 * - `workspace.draft.proposal.updated`: the draft's proposals and the draft (`openProposals`)
 * The task graph a composition reads its pinned versions from is `api/graphs.ts`'s own key,
 * kept fresh by `startGraphSync` (`graph.*`): not handled here.
 */
export function staleKeysForEvent(event: ExecutionEvent): QueryKey[] {
  switch (event.type) {
    case 'skill.changed':
      return [
        definitionKeys.skill(event.payload.name),
        definitionKeys.skillLists,
        definitionKeys.agents,
      ];
    case 'agent.changed':
      return [
        definitionKeys.agent(event.payload.agentId),
        definitionKeys.agentLists,
        definitionKeys.skillLists,
      ];
    case 'agent.run.started':
    case 'agent.run.completed':
    case 'agent.run.failed':
    case 'agent.run.cancelled': {
      const { runId, agentId, conversationId } = event.payload;
      return [
        definitionKeys.run(runId),
        definitionKeys.agentRuns(agentId),
        ...(conversationId === null
          ? []
          : [
              definitionKeys.conversationRuns(conversationId),
              definitionKeys.conversationWorkspace(conversationId),
            ]),
      ];
    }
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed':
    case 'tool.denied':
      return event.payload.runId === null ? [] : [definitionKeys.run(event.payload.runId)];
    case 'app.build.changed':
      return event.payload.agentRunId === null
        ? []
        : [definitionKeys.run(event.payload.agentRunId)];
    case 'workspace.draft.updated':
      return [
        definitionKeys.draft(event.payload.draftId),
        definitionKeys.conversationWorkspace(event.payload.conversationId),
      ];
    case 'question.asked':
    case 'question.answered':
      return [
        definitionKeys.question(event.payload.questionId),
        definitionKeys.conversationWorkspace(event.payload.conversationId),
      ];
    case 'composition.updated':
      return [
        definitionKeys.composition(event.payload.compositionId),
        ...(event.payload.draftId === null ? [] : [definitionKeys.draft(event.payload.draftId)]),
      ];
    case 'workspace.draft.proposal.updated':
      return [definitionKeys.draft(event.payload.draftId)];
    default:
      return [];
  }
}

type DefinitionMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * The one subscription that keeps FAZ 3 queries fresh: each event invalidates what it made
 * stale, and everything is invalidated when events may have been missed (reconnect, gap) or
 * another server process answers. Only mounted queries are fetched again; nothing is sent.
 */
export function startDefinitionSync(
  monitor: DefinitionMonitor,
  client: QueryClient = queryClient,
): () => void {
  const invalidateAll = () => void client.invalidateQueries({ queryKey: definitionKeys.all });
  const stops = [
    monitor.onEvent((event) => {
      for (const queryKey of staleKeysForEvent(event)) void client.invalidateQueries({ queryKey });
    }),
    monitor.onSyncNeeded(invalidateAll),
    monitor.onBootChanged(invalidateAll),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
