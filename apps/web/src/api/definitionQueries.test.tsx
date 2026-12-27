import { ExecutionEvent, type ExecutionEventInput } from '@studio/contracts';
import { QueryClient } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import {
  agentDetail,
  agentRun,
  agentSummary,
  conversationWorkspace,
  skillDetail,
  skillSummary,
  toolInfo,
} from '../test/definitions';
import { agentsApi } from './agents';
import {
  applyAgentDetail,
  applySkillDetail,
  definitionKeys,
  staleKeysForEvent,
  startDefinitionSync,
  useAgent,
  useAgentRuns,
  useAgents,
  useConversationWorkspace,
  useSkill,
  useSkillRevision,
  useSkills,
  useTools,
} from './definitionQueries';
import { queryClient } from './queries';
import { skillsApi } from './skills';
import { toolsApi } from './tools';
import { workspaceDraftsApi } from './workspaceDrafts';

let sequence = 0;
/** A contract-valid event, as the monitor would hand it to a listener. */
function event(input: ExecutionEventInput): ExecutionEvent {
  sequence += 1;
  return ExecutionEvent.parse({
    v: 1,
    id: `e${sequence}`,
    timestamp: '2026-12-19T08:00:00.000Z',
    sequence,
    sessionId: null,
    runId: null,
    agentId: null,
    stepId: null,
    ...input,
  });
}

function fakeMonitor() {
  const listeners = {
    event: new Set<(event: ExecutionEvent) => void>(),
    sync: new Set<() => void>(),
    boot: new Set<() => void>(),
  };
  const subscribe =
    <T,>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => void set.delete(listener);
    };
  return {
    listeners,
    monitor: {
      onEvent: subscribe(listeners.event),
      onSyncNeeded: subscribe(listeners.sync),
      onBootChanged: subscribe(listeners.boot),
    } as unknown as Parameters<typeof startDefinitionSync>[0],
    emit: (value: ExecutionEvent) => listeners.event.forEach((listener) => listener(value)),
  };
}

const online = () =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });

beforeEach(online);
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  useConnection.setState(initialConnectionState);
});

describe('definition query keys', () => {
  it('nests every key under `definitions`, and details under their skill or agent', () => {
    const under = (key: readonly unknown[], parent: readonly unknown[]) =>
      parent.every((part, index) => key[index] === part);
    expect(under(definitionKeys.skillRevision('s', 2), definitionKeys.skill('s'))).toBe(true);
    expect(under(definitionKeys.skillDiff('s', 1, 2), definitionKeys.skill('s'))).toBe(true);
    expect(under(definitionKeys.skillFile('s', 'a.md'), definitionKeys.skill('s'))).toBe(true);
    expect(under(definitionKeys.agentDiff('a', 1, 2), definitionKeys.agent('a'))).toBe(true);
    expect(under(definitionKeys.skill('s'), definitionKeys.skill('s2'))).toBe(false);
    for (const key of [
      definitionKeys.skillList(true),
      definitionKeys.agentList('archived'),
      definitionKeys.agentRuns('a'),
      definitionKeys.run('r'),
      definitionKeys.tools,
      definitionKeys.conversationWorkspace('c'),
      definitionKeys.draft('d'),
      definitionKeys.question('q'),
    ]) {
      expect(under(key, definitionKeys.all)).toBe(true);
    }
    // A list is not below a detail and the other way round.
    expect(under(definitionKeys.skillList(), definitionKeys.skill('list'))).toBe(false);
  });
});

describe('definition hooks', () => {
  it('reads the skill list, one skill and a revision through the api', async () => {
    const list = vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [skillSummary('a')] });
    const get = vi.spyOn(skillsApi, 'get').mockResolvedValue(skillDetail('a'));
    const revision = vi
      .spyOn(skillsApi, 'revision')
      .mockResolvedValue({ revision: 1, markdown: 'x' });

    const skills = renderHook(() => useSkills({ archived: true }));
    const skill = renderHook(() => useSkill('a'));
    const rev = renderHook(() => useSkillRevision('a', 1));
    await waitFor(() => expect(skills.result.current.data?.items[0]?.name).toBe('a'));
    await waitFor(() => expect(skill.result.current.data?.skill.name).toBe('a'));
    await waitFor(() => expect(rev.result.current.data?.markdown).toBe('x'));
    expect(list).toHaveBeenCalledWith({ archived: true });
    expect(get).toHaveBeenCalledWith('a');
    expect(revision).toHaveBeenCalledWith('a', 1);
  });

  it('reads agents, one agent, its runs, the tools and a conversation workspace', async () => {
    vi.spyOn(agentsApi, 'list').mockResolvedValue({
      items: [agentSummary('x')],
      tools: [],
      defaultAgentId: null,
    });
    vi.spyOn(agentsApi, 'get').mockResolvedValue(agentDetail('x'));
    vi.spyOn(agentsApi, 'listRuns').mockResolvedValue({ items: [agentRun('r1')] });
    vi.spyOn(toolsApi, 'list').mockResolvedValue({ items: [toolInfo()] });
    vi.spyOn(workspaceDraftsApi, 'forConversation').mockResolvedValue(conversationWorkspace());

    const agents = renderHook(() => useAgents({ status: 'disabled' }));
    const agent = renderHook(() => useAgent('x'));
    const runs = renderHook(() => useAgentRuns('x'));
    const tools = renderHook(() => useTools());
    const workspace = renderHook(() => useConversationWorkspace('c1'));
    await waitFor(() => expect(agents.result.current.data?.items[0]?.id).toBe('x'));
    await waitFor(() => expect(agent.result.current.data?.agent.id).toBe('x'));
    await waitFor(() => expect(runs.result.current.data?.items[0]?.id).toBe('r1'));
    await waitFor(() => expect(tools.result.current.data?.items).toHaveLength(1));
    await waitFor(() => expect(workspace.result.current.data?.drafts).toEqual([]));
    expect(agentsApi.list).toHaveBeenCalledWith({ status: 'disabled' });
    expect(workspaceDraftsApi.forConversation).toHaveBeenCalledWith('c1');
  });

  it('stays idle without a selection and while the server is unreachable', async () => {
    const get = vi.spyOn(skillsApi, 'get').mockResolvedValue(skillDetail('a'));
    const none = renderHook(() => useSkill(null));
    expect(none.result.current.fetchStatus).toBe('idle');

    useConnection.setState(initialConnectionState);
    const offline = renderHook(() => useSkill('a'));
    expect(offline.result.current.fetchStatus).toBe('idle');
    expect(get).not.toHaveBeenCalled();

    online();
    await waitFor(() => expect(offline.result.current.data?.skill.name).toBe('a'));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('surfaces a failed read as an error without retrying', async () => {
    const get = vi.spyOn(agentsApi, 'get').mockRejectedValue(new Error('gone'));
    const agent = renderHook(() => useAgent('x'));
    await waitFor(() => expect(agent.result.current.isError).toBe(true));
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('staleKeysForEvent', () => {
  it('maps each FAZ 3 event to the queries it makes stale', () => {
    const run = {
      runId: 'r1',
      agentId: 'ajan',
      conversationId: 'c1',
      messageId: 'm1',
      parentRunId: null,
    };
    expect(
      staleKeysForEvent(event({ type: 'skill.changed', payload: { name: 's', revision: 2 } })),
    ).toEqual([definitionKeys.skill('s'), definitionKeys.skillLists, definitionKeys.agents]);
    expect(
      staleKeysForEvent(
        event({ type: 'agent.changed', payload: { agentId: 'ajan', revision: null } }),
      ),
    ).toEqual([definitionKeys.agent('ajan'), definitionKeys.agentLists, definitionKeys.skillLists]);

    const runKeys = [
      definitionKeys.run('r1'),
      definitionKeys.agentRuns('ajan'),
      definitionKeys.conversationRuns('c1'),
      definitionKeys.conversationWorkspace('c1'),
    ];
    expect(staleKeysForEvent(event({ type: 'agent.run.started', payload: run }))).toEqual(runKeys);
    expect(staleKeysForEvent(event({ type: 'agent.run.completed', payload: run }))).toEqual(
      runKeys,
    );
    expect(
      staleKeysForEvent(
        event({
          type: 'agent.run.failed',
          payload: { ...run, error: { code: 'internal', message: 'x', retryable: false } },
        }),
      ),
    ).toEqual(runKeys);
    // A run outside a conversation touches no conversation query.
    expect(
      staleKeysForEvent(
        event({
          type: 'agent.run.cancelled',
          payload: { ...run, conversationId: null, messageId: null, reason: 'user' },
        }),
      ),
    ).toEqual([definitionKeys.run('r1'), definitionKeys.agentRuns('ajan')]);

    expect(
      staleKeysForEvent(
        event({
          type: 'workspace.draft.updated',
          payload: {
            draftId: 'd1',
            conversationId: 'c1',
            kind: 'skill',
            iteration: 2,
            status: 'draft',
          },
        }),
      ),
    ).toEqual([definitionKeys.draft('d1'), definitionKeys.conversationWorkspace('c1')]);
    const questionKeys = [
      definitionKeys.question('q1'),
      definitionKeys.conversationWorkspace('c1'),
    ];
    expect(
      staleKeysForEvent(
        event({
          type: 'question.asked',
          payload: { questionId: 'q1', conversationId: 'c1', messageId: 'm1', testRunId: null },
        }),
      ),
    ).toEqual(questionKeys);
    expect(
      staleKeysForEvent(
        event({
          type: 'question.answered',
          payload: { questionId: 'q1', conversationId: 'c1', status: 'dismissed', testRunId: null },
        }),
      ),
    ).toEqual(questionKeys);
  });

  it('refreshes a run on its tool events, and ignores chat tool events and other events', () => {
    const tool = { conversationId: null, messageId: null, toolUseId: 't1', tool: 'skill.read' };
    expect(
      staleKeysForEvent(
        event({ type: 'tool.started', payload: { ...tool, runId: 'r1', summary: 's' } }),
      ),
    ).toEqual([definitionKeys.run('r1')]);
    expect(
      staleKeysForEvent(
        event({
          type: 'tool.denied',
          payload: { ...tool, runId: null, conversationId: 'c1', messageId: 'm1', reason: 'x' },
        }),
      ),
    ).toEqual([]);
    expect(
      staleKeysForEvent(event({ type: 'conversation.updated', payload: { conversationId: 'c1' } })),
    ).toEqual([]);
  });
});

describe('startDefinitionSync', () => {
  function seeded() {
    const client = new QueryClient();
    const keys = {
      skillA: definitionKeys.skill('a'),
      skillARevision: definitionKeys.skillRevision('a', 1),
      skillB: definitionKeys.skill('b'),
      skillList: definitionKeys.skillList(),
      agentX: definitionKeys.agent('x'),
      agentList: definitionKeys.agentList(),
      tools: definitionKeys.tools,
      draft: definitionKeys.draft('d1'),
      workspace: definitionKeys.conversationWorkspace('c1'),
      otherWorkspace: definitionKeys.conversationWorkspace('c2'),
      unrelated: ['providers', 'boot-1'] as const,
    };
    for (const key of Object.values(keys)) client.setQueryData(key, { seeded: true });
    const stale = () =>
      Object.entries(keys)
        .filter(([, key]) => client.getQueryState(key)?.isInvalidated === true)
        .map(([name]) => name)
        .sort();
    return { client, stale };
  }

  it('invalidates exactly what a skill change made stale', () => {
    const { client, stale } = seeded();
    const { monitor, emit } = fakeMonitor();
    startDefinitionSync(monitor, client);
    emit(event({ type: 'skill.changed', payload: { name: 'a', revision: 2 } }));
    expect(stale()).toEqual(['agentList', 'agentX', 'skillA', 'skillARevision', 'skillList']);
  });

  it('invalidates the draft and its conversation workspace only', () => {
    const { client, stale } = seeded();
    const { monitor, emit } = fakeMonitor();
    startDefinitionSync(monitor, client);
    emit(
      event({
        type: 'workspace.draft.updated',
        payload: {
          draftId: 'd1',
          conversationId: 'c1',
          kind: 'plan',
          iteration: 1,
          status: 'draft',
        },
      }),
    );
    expect(stale()).toEqual(['draft', 'workspace']);
  });

  it('invalidates every definition query, and nothing else, on resync and on a new server process', () => {
    for (const trigger of ['sync', 'boot'] as const) {
      const { client, stale } = seeded();
      const { monitor, listeners } = fakeMonitor();
      startDefinitionSync(monitor, client);
      listeners[trigger].forEach((listener) => listener());
      expect(stale(), trigger).toEqual(
        [
          'agentList',
          'agentX',
          'draft',
          'otherWorkspace',
          'skillA',
          'skillARevision',
          'skillB',
          'skillList',
          'tools',
          'workspace',
        ].sort(),
      );
    }
  });

  it('stops listening when stopped', () => {
    const { client, stale } = seeded();
    const { monitor, emit, listeners } = fakeMonitor();
    const stop = startDefinitionSync(monitor, client);
    stop();
    expect(listeners.event.size + listeners.sync.size + listeners.boot.size).toBe(0);
    emit(event({ type: 'agent.changed', payload: { agentId: 'x', revision: 2 } }));
    expect(stale()).toEqual([]);
  });

  it('refetches a mounted query after its event', async () => {
    const get = vi
      .spyOn(skillsApi, 'get')
      .mockResolvedValueOnce(skillDetail('a'))
      .mockResolvedValueOnce(skillDetail('a', { skill: { revision: 2 } }));
    const { monitor, emit } = fakeMonitor();
    const stop = startDefinitionSync(monitor);
    const skill = renderHook(() => useSkill('a'));
    await waitFor(() => expect(skill.result.current.data?.skill.revision).toBe(1));
    emit(event({ type: 'skill.changed', payload: { name: 'a', revision: 2 } }));
    await waitFor(() => expect(skill.result.current.data?.skill.revision).toBe(2));
    expect(get).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe('applying a write', () => {
  it('puts the saved skill in the cache and marks what derives from it stale', () => {
    const client = new QueryClient();
    client.setQueryData(definitionKeys.skillRevision('a', 1), { seeded: true });
    client.setQueryData(definitionKeys.skillList(), { seeded: true });
    client.setQueryData(definitionKeys.agentList(), { seeded: true });
    const saved = skillDetail('a', { skill: { revision: 2 } });
    applySkillDetail(saved, client);
    expect(client.getQueryData(definitionKeys.skill('a'))).toEqual(saved);
    expect(client.getQueryState(definitionKeys.skill('a'))?.isInvalidated).toBe(false);
    expect(client.getQueryState(definitionKeys.skillRevision('a', 1))?.isInvalidated).toBe(true);
    expect(client.getQueryState(definitionKeys.skillList())?.isInvalidated).toBe(true);
    expect(client.getQueryState(definitionKeys.agentList())?.isInvalidated).toBe(true);
  });

  it('does the same for an agent', () => {
    const client = new QueryClient();
    client.setQueryData(definitionKeys.agentList(), { seeded: true });
    client.setQueryData(definitionKeys.skillList(), { seeded: true });
    const saved = agentDetail('x', { agent: { revision: 3 } });
    applyAgentDetail(saved, client);
    expect(client.getQueryData(definitionKeys.agent('x'))).toEqual(saved);
    expect(client.getQueryState(definitionKeys.agent('x'))?.isInvalidated).toBe(false);
    expect(client.getQueryState(definitionKeys.agentList())?.isInvalidated).toBe(true);
    expect(client.getQueryState(definitionKeys.skillList())?.isInvalidated).toBe(true);
  });
});
