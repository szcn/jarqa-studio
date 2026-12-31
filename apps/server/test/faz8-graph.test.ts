/**
 * FAZ 8 package A (K-250, K-251): task graph validation, the scheduler (parallel tasks,
 * dependencies, failure isolation, retries, executor slots, data scopes, cancellation),
 * `task.needs_input` (K-246) and the graph routes. Scripted provider only; no real model.
 */
import { describe, expect, it } from 'vitest';
import {
  AgentQuestion,
  AgentRun,
  AnswerQuestionResponse,
  DEFAULT_PARALLEL_POLICY,
  GraphListResponse,
  ParallelPolicy,
  TaskGraph,
} from '@studio/contracts';
import type { GraphTaskSpec, StudioTool } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { agentChat, agentMd, agentOf, resultsOf } from './agent-helpers.ts';
import { create, expectApiError, idle, ofType, post, rid } from './chat-helpers.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import {
  agentScript,
  callTool,
  deferred,
  ScriptedProvider,
  untilAborted,
} from './fake-provider.ts';
import type { AgentStep } from './fake-provider.ts';
import { waitFor } from './helpers.ts';
import { assessGraph, checkTask, fatalShapeIssues } from '../src/orchestrator/validate.ts';
import type { CatalogDeps } from '../src/orchestrator/validate.ts';
import { executorSlots, resolveParallelPolicy } from '../src/orchestrator/policy.ts';
import { AppError } from '../src/errors.ts';

/* ------------------------------------------------------------------ fixtures */

const AGENTS: Record<string, string> = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: ['agent.list', 'agent.run', 'graph.submit', 'user.ask', 'plan.submit'],
    capabilities: ['orchestration'],
    tasks: ['general'],
  }),
  'req-analyst': agentMd('req-analyst', {
    title: 'Req Analyst',
    tools: ['skill.list', 'skill.read', 'user.ask'],
    tasks: ['requirement_analysis'],
  }),
  reader: agentMd('reader', { title: 'Reader', tools: ['skill.list', 'skill.read'] }),
  'ui-runner': agentMd('ui-runner', {
    title: 'UI Runner',
    tools: ['skill.list', 'browser.open', 'browser.observe'],
  }),
  'off-agent': agentMd('off-agent', { title: 'Off', status: 'disabled' }),
};

function task(id: string, agentId: string, over: Partial<GraphTaskSpec> = {}) {
  return {
    id,
    title: `Görev ${id}`,
    kind: 'other',
    taskType: 'general',
    agentId,
    expectedOutput: 'Kısa özet',
    completionCriteria: ['Özet yazıldı'],
    ...over,
  };
}

function spec(tasks: object[]) {
  return { title: 'Deneme grafiği', goal: 'Favoriler modülünü incele', tasks };
}

const TASK_MARK = /# Görev grafiği görevi: ([a-z0-9_-]+)/;
const taskOf = (input: TurnInput): string | null => TASK_MARK.exec(input.prompt)?.[1] ?? null;

type Behaviour = (input: TurnInput, attempt: number) => AsyncIterable<RuntimeEvent>;

interface Rig {
  app: FastifyInstance;
  provider: ScriptedProvider;
  events: Awaited<ReturnType<typeof agentChat>>['events'];
  timeline: string[];
  inputs: Map<string, string[]>;
}

/** Plain answer after an optional gate (the run waits for it, or for its cancellation). */
function answer(text: string, gate?: Promise<void>): Behaviour {
  return async function* (input) {
    yield { type: 'session', sessionId: null, mode: 'new' };
    yield { type: 'model', model: input.model ?? 'alpha' };
    if (gate) await Promise.race([gate, untilAborted(input.signal)]);
    if (input.signal.aborted) return;
    yield { type: 'text', text };
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  };
}

function failing(retryable: boolean): Behaviour {
  return async function* () {
    yield { type: 'session', sessionId: null, mode: 'new' };
    yield {
      type: 'error',
      error: { code: 'internal', message: 'deneme hatası', retryable },
    };
  };
}

function stalled(): Behaviour {
  return async function* (input) {
    yield { type: 'session', sessionId: null, mode: 'new' };
    await untilAborted(input.signal);
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function rig(
  behaviours: Record<string, Behaviour | Behaviour[]>,
  orchestrator: AgentStep[] | ((input: TurnInput) => AgentStep[]),
  /** K-352: skill mode with a wait for answers. */
  skillAskWaitMs?: number,
): Promise<Rig> {
  const provider = new ScriptedProvider();
  const timeline: string[] = [];
  const inputs = new Map<string, string[]>();
  provider.script = (input, call) => {
    const agent = agentOf(input);
    if (agent === 'qa-orchestrator')
      return agentScript(
        provider,
        typeof orchestrator === 'function' ? orchestrator(input) : orchestrator,
      )(input, call);
    const id = taskOf(input);
    if (id === null) return provider.echo(input);
    const seen = inputs.get(id) ?? [];
    seen.push(input.prompt);
    inputs.set(id, seen);
    const given = behaviours[id];
    const list = Array.isArray(given) ? given : [given];
    const behaviour = list[Math.min(seen.length, list.length) - 1] ?? answer(`${id} çıktısı`);
    return (async function* () {
      timeline.push(`start:${id}`);
      try {
        yield* behaviour(input, seen.length);
      } finally {
        timeline.push(`end:${id}`);
      }
    })();
  };
  const built = await agentChat({
    provider,
    agents: AGENTS,
    skills: {},
    ...(skillAskWaitMs !== undefined
      ? { config: { guards: 'off', askWaitMs: skillAskWaitMs }, skillModePlaywright: () => null }
      : {}),
  });
  return { app: built.app, provider, events: built.events, timeline, inputs };
}

const submit = (graph: object, start?: boolean): AgentStep => ({
  tool: 'graph.submit',
  args: { graph, ...(start !== undefined ? { start } : {}) },
});

async function graphsOf(app: FastifyInstance, conversationId: string): Promise<TaskGraph[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/graphs`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return GraphListResponse.parse(res.json()).items;
}

async function graphOf(app: FastifyInstance, id: string): Promise<TaskGraph> {
  const res = await app.inject({ method: 'GET', url: `/api/graphs/${id}` });
  expect(res.statusCode, res.body).toBe(200);
  return TaskGraph.parse(res.json());
}

async function onlyGraph(app: FastifyInstance, conversationId: string): Promise<TaskGraph> {
  await waitFor(() => app.studio.stores.conversations.getConversation(conversationId) !== null);
  let graphs: TaskGraph[] = [];
  for (let i = 0; i < 100 && graphs.length === 0; i += 1) {
    graphs = await graphsOf(app, conversationId);
    if (graphs.length === 0) await sleep(20);
  }
  expect(graphs).toHaveLength(1);
  return graphs[0]!;
}

async function settled(app: FastifyInstance, id: string, status: TaskGraph['status']) {
  let graph = await graphOf(app, id);
  for (let i = 0; i < 250 && graph.status !== status; i += 1) {
    await sleep(20);
    graph = await graphOf(app, id);
  }
  expect(graph.status).toBe(status);
  return graph;
}

const taskIn = (graph: TaskGraph, id: string) => graph.tasks.find((t) => t.id === id)!;

function runsOf(app: FastifyInstance, conversationId: string): AgentRun[] {
  return app.studio.agents.runs.listByConversation(conversationId).map((r) => AgentRun.parse(r));
}

/* ------------------------------------------------------------- validation */

describe('graph validation (shape + catalogue)', () => {
  const definitions: Record<string, { tools: StudioTool[]; ok: boolean }> = {
    asker: { tools: ['skill.list', 'user.ask', 'run.start', 'agent.run'], ok: true },
    plain: { tools: ['skill.list', 'skill.read'], ok: true },
    runner: { tools: ['skill.list', 'browser.open'], ok: true },
    broken: { tools: [], ok: false },
  };
  const deps = (over: Partial<CatalogDeps> = {}): CatalogDeps => ({
    agents: {
      load: ((id: string) =>
        definitions[id]
          ? { definition: { allowedTools: definitions[id].tools } }
          : undefined) as unknown as CatalogDeps['agents']['load'],
    },
    prepare: (id) => {
      if (!definitions[id]?.ok) throw new AppError('conflict', 409, `"${id}" devre dışı`);
    },
    skills: {
      get: ((name: string) =>
        name === 'good'
          ? { valid: true, archived: false }
          : name === 'old'
            ? { valid: true, archived: true }
            : undefined) as unknown as CatalogDeps['skills']['get'],
    },
    tools: { isAvailable: (id) => id !== 'browser.observe' },
    environment: (id) =>
      id === 'env-rw' ? { allowWrites: true } : id === 'env-ro' ? { allowWrites: false } : null,
    ...over,
  });
  const base = (id: string, agentId: string, over: Partial<GraphTaskSpec> = {}): GraphTaskSpec => ({
    id,
    title: id,
    kind: 'other',
    taskType: 'general',
    agentId,
    requiredSkills: [],
    compositionId: null,
    dependsOn: [],
    parallelGroup: null,
    requiredTools: [],
    allowedContext: {
      dependencyOutputs: true,
      knowledgeAreas: [],
      knowledgeRefs: [],
      jiraIssue: false,
      testPlanDraftId: null,
    },
    budget: { maxTurns: 10, maxDurationMs: 60_000, maxToolCalls: 10, maxKnowledgeQueries: 0 },
    expectedOutput: 'x',
    evidenceRequirements: [],
    completionCriteria: ['x'],
    dataScope: null,
    viewHint: null,
    ...over,
  });
  const policy = DEFAULT_PARALLEL_POLICY;

  it('finds cycles, unknown dependencies and blocks what depends on them', () => {
    const result = assessGraph(
      [
        base('a', 'plain', { dependsOn: ['b'] }),
        base('b', 'plain', { dependsOn: ['a'] }),
        base('c', 'plain', { dependsOn: ['ghost'] }),
        base('d', 'plain', { dependsOn: ['c'] }),
        base('e', 'plain'),
      ],
      deps(),
      policy,
      'claude-local',
    );
    expect(result.issues.filter((i) => i.code === 'cycle').map((i) => i.taskId)).toEqual([
      'a',
      'b',
    ]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'unknown_dependency', taskId: 'c', detail: 'ghost' }),
    );
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'dependency_unrunnable', taskId: 'd', detail: 'c' }),
    );
    expect([...result.blocked].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(result.blocked.has('e')).toBe(false);
  });

  it('checks agents, skills, tools and data scopes; grants only definition ∩ required ∩ working', () => {
    const result = assessGraph(
      [
        base('missing', 'ghost'),
        base('off', 'broken'),
        base('not-in-def', 'plain', { requiredTools: ['browser.open'] }),
        base('delegate-only', 'asker', { requiredTools: ['agent.run'] }),
        base('skills', 'plain', { requiredSkills: ['good', 'old', 'nope'] }),
        base('scope-ro', 'plain', {
          dataScope: { environmentId: 'env-ro', account: null, access: 'write' },
        }),
        base('scope-none', 'plain', {
          dataScope: { environmentId: 'env-x', account: null, access: 'read' },
        }),
        base('ok', 'asker'),
      ],
      deps(),
      policy,
      'claude-local',
    );
    const codes = (id: string) => result.issues.filter((i) => i.taskId === id).map((i) => i.code);
    expect(codes('missing')).toEqual(['agent_missing']);
    expect(codes('off')).toEqual(['agent_unusable']);
    expect(codes('not-in-def')).toEqual(['tool_not_in_definition']);
    expect(codes('delegate-only')).toEqual(['tool_unavailable']);
    expect(codes('skills')).toEqual(['skill_invalid', 'skill_missing']);
    expect(codes('scope-ro')).toEqual(['data_scope_forbidden']);
    expect(codes('scope-none')).toEqual(['environment_missing']);
    expect(codes('ok')).toEqual([]);
    // `user.ask` is never a task's (the agent that may ask gets needs_input); the task's own
    // test run is (`run.start`, K-258, K-265).
    expect(result.granted.get('ok')).toEqual(['skill.list', 'run.start', 'task.needs_input']);
    expect(result.granted.get('skills')).toEqual(['skill.list', 'skill.read']);
  });

  it("K-330: guards off keeps a planning task's execution tools and lets a write scope through", () => {
    const planning = base('plan', 'runner', { kind: 'ui_test_planning' });
    const scope = base('scope', 'plain', {
      dataScope: { environmentId: 'env-ro', account: null, access: 'write' },
    });
    // Guards on (absent): as #440 / K-312 and the write switch say.
    expect(checkTask(planning, deps(), 'claude-local').grantedTools).toEqual(['skill.list']);
    expect(checkTask(scope, deps(), 'claude-local').issues.map((i) => i.code)).toEqual([
      'data_scope_forbidden',
    ]);
    const off = deps({ guards: () => 'off' });
    expect(checkTask(planning, off, 'claude-local').grantedTools).toEqual([
      'skill.list',
      'browser.open',
    ]);
    expect(checkTask(scope, off, 'claude-local').issues).toEqual([]);
  });

  it('takes `task.needs_input` in requiredTools as the ask grant of an agent that may ask (K-275)', () => {
    const asks = checkTask(
      base('asks', 'asker', { requiredTools: ['task.needs_input', 'skill.list'] }),
      deps(),
      'claude-local',
    );
    expect(asks).toEqual({ issues: [], grantedTools: ['skill.list', 'task.needs_input'] });
    const cannot = checkTask(
      base('cannot', 'plain', { requiredTools: ['task.needs_input'] }),
      deps(),
      'claude-local',
    );
    expect(cannot.issues.map((i) => i.code)).toEqual(['tool_not_in_definition']);
    expect(cannot.grantedTools).toEqual([]);
    const down = checkTask(
      base('down', 'asker', { requiredTools: ['task.needs_input'] }),
      deps({ tools: { isAvailable: (id) => id !== 'task.needs_input' } }),
      'claude-local',
    );
    expect(down.issues.map((i) => i.code)).toEqual(['tool_unavailable']);
  });

  it('reads `user.ask` in requiredTools as the task question of an agent that may ask, with a warning (K-313)', () => {
    const asks = checkTask(
      base('asks', 'asker', { requiredTools: ['run.start', 'user.ask', 'task.needs_input'] }),
      deps(),
      'claude-local',
    );
    expect(asks.issues).toEqual([
      {
        code: 'tool_normalized',
        severity: 'warning',
        taskId: 'asks',
        detail: 'user.ask → task.needs_input',
      },
    ]);
    // No new permission: the same grant as `task.needs_input` by name, never `user.ask` itself.
    expect(asks.grantedTools).toEqual(['run.start', 'task.needs_input']);
    // A warning does not block the task.
    const graph = assessGraph(
      [base('asks', 'asker', { requiredTools: ['user.ask'] })],
      deps(),
      policy,
      'claude-local',
    );
    expect(graph.blocked.size).toBe(0);
    // An agent that may not ask keeps the error.
    const cannot = checkTask(
      base('cannot', 'plain', { requiredTools: ['user.ask', 'skill.list'] }),
      deps(),
      'claude-local',
    );
    expect(cannot.issues.map((i) => [i.code, i.severity])).toEqual([
      ['tool_not_in_definition', 'error'],
    ]);
    expect(cannot.grantedTools).toEqual(['skill.list']);
  });

  it('narrows to the required tools and drops tools that do not work', () => {
    const narrowed = checkTask(
      base('t', 'plain', { requiredTools: ['skill.read'] }),
      deps(),
      'claude-local',
    );
    expect(narrowed).toEqual({ issues: [], grantedTools: ['skill.read'] });
    const runner = checkTask(base('t', 'runner'), deps(), 'claude-local');
    expect(runner.grantedTools).toEqual(['skill.list', 'browser.open']);
    const down = checkTask(
      base('t', 'runner'),
      deps({ tools: { isAvailable: (id) => id !== 'browser.open' } }),
      'claude-local',
    );
    expect(down.grantedTools).toEqual(['skill.list']);
    const requiredDown = checkTask(
      base('t', 'runner', { requiredTools: ['browser.open'] }),
      deps({ tools: { isAvailable: (id) => id !== 'browser.open' } }),
      'claude-local',
    );
    expect(requiredDown.issues.map((i) => i.code)).toEqual(['tool_unavailable']);
  });

  it('orders writers of one data scope and reports graph-wide shape errors', () => {
    const scope = { environmentId: 'env-rw', account: 'USER', access: 'write' as const };
    const result = assessGraph(
      [
        base('w1', 'plain', { dataScope: scope }),
        base('r1', 'plain', { dataScope: { ...scope, access: 'read' } }),
        base('w2', 'plain', { dataScope: scope }),
        base('w3', 'plain', { dataScope: scope, dependsOn: ['w2'] }),
      ],
      deps(),
      policy,
      'claude-local',
    );
    expect(result.edges).toEqual([
      { from: 'w2', to: 'w3', kind: 'dependency' },
      { from: 'w1', to: 'w2', kind: 'data_scope' },
    ]);
    const dup = assessGraph(
      [base('a', 'plain'), base('a', 'plain')],
      deps(),
      policy,
      'claude-local',
    );
    expect(fatalShapeIssues(dup.issues).map((i) => i.code)).toEqual(['duplicate_task']);
    const big = assessGraph(
      [base('a', 'plain'), base('b', 'plain'), base('c', 'plain')],
      deps(),
      { ...policy, maxTasksPerGraph: 2 },
      'claude-local',
    );
    expect(fatalShapeIssues(big.issues).map((i) => i.code)).toEqual(['too_many_tasks']);
  });
});

describe('parallel policy', () => {
  it('narrows the contract defaults to what the server serves', () => {
    expect(resolveParallelPolicy({})).toMatchObject({
      maxConcurrentTasks: 4,
      maxConcurrentExecutors: 2,
      maxLiveRunsPerConversation: 1,
    });
    const tight = resolveParallelPolicy({ maxAgentRuns: 2, maxTestRuns: 1 });
    expect(tight).toMatchObject({ maxConcurrentTasks: 2, maxConcurrentExecutors: 1 });
    expect(executorSlots(tight)).toBe(1);
    const wide = resolveParallelPolicy({
      maxAgentRuns: 8,
      maxTestRuns: 4,
      maxLiveRunsPerConversation: 3,
      overrides: { maxConcurrentExecutors: 4 },
    });
    expect(executorSlots(wide)).toBe(3);
    expect(ParallelPolicy.parse(wide).isolation).toEqual(DEFAULT_PARALLEL_POLICY.isolation);
  });
});

/* ------------------------------------------------------------- scheduler */

describe('graph scheduler', () => {
  it('runs independent tasks in parallel, then their dependent with their outputs', async () => {
    const gate = deferred();
    const r = await rig(
      {
        a: answer('A-ÇIKTISI', gate.promise),
        b: answer('B-ÇIKTISI', gate.promise),
        c: answer('C-ÇIKTISI'),
      },
      [
        submit(
          spec([
            task('a', 'req-analyst'),
            task('b', 'reader'),
            task('c', 'reader', { dependsOn: ['a', 'b'] }),
          ]),
        ),
        { text: 'bitti' },
      ],
    );
    const sent = await create(r.app, 'grafikle incele');
    const conversationId = sent.conversation.id;
    await waitFor(() => r.timeline.includes('start:a') && r.timeline.includes('start:b'));
    // Both independent tasks run at the same time; the dependent waits.
    expect(r.timeline).toEqual(['start:a', 'start:b']);
    const running = await onlyGraph(r.app, conversationId);
    expect(running.status).toBe('running');
    expect(taskIn(running, 'c')).toMatchObject({ status: 'pending', waitingOn: 'dependencies' });
    gate.resolve();
    await idle(r.app, conversationId);

    const graph = await settled(r.app, running.id, 'completed');
    expect(graph.counts).toMatchObject({ total: 3, completed: 3 });
    expect(r.timeline.indexOf('start:c')).toBeGreaterThan(r.timeline.indexOf('end:a'));
    expect(r.timeline.indexOf('start:c')).toBeGreaterThan(r.timeline.indexOf('end:b'));
    // The dependent was given both outputs (as data), nothing of the conversation.
    const cInput = r.inputs.get('c')![0]!;
    expect(cInput).toContain('A-ÇIKTISI');
    expect(cInput).toContain('B-ÇIKTISI');
    expect(cInput).not.toContain('grafikle incele');
    expect(taskIn(graph, 'a')).toMatchObject({
      status: 'completed',
      attempts: 1,
      outputSummary: 'A-ÇIKTISI',
      grantedTools: ['skill.list', 'skill.read', 'task.needs_input'],
    });
    expect(graph.revision).toBeGreaterThan(3);

    // Every task run is a delegated run of the orchestrator's run, linked to its graph task.
    const message = sent.assistantMessage;
    const runs = runsOf(r.app, conversationId);
    const orchestrator = runs.find((run) => run.agentId === 'qa-orchestrator')!;
    expect(orchestrator.id).toBe(message.agentRunId);
    const taskRuns = runs.filter((run) => run.graphId === graph.id);
    expect(taskRuns.map((run) => run.graphTaskId).sort()).toEqual(['a', 'b', 'c']);
    for (const run of taskRuns) {
      expect(run.parentRunId).toBe(orchestrator.id);
      expect(taskIn(graph, run.graphTaskId!).agentRunIds).toEqual([run.id]);
      // The allow-list narrows; user.ask is replaced by the graph's own input tool.
      expect(run.tools).not.toContain('user.ask');
    }
    expect(taskRuns.find((run) => run.graphTaskId === 'a')!.tools).toContain('task.needs_input');
    expect(taskRuns.find((run) => run.graphTaskId === 'b')!.tools).not.toContain(
      'task.needs_input',
    );

    // The orchestrator read every task's state and output back.
    const result = resultsOf(r.provider, 'graph.submit')[0]!;
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain('durum: completed');
    expect(result.text).toContain('C-ÇIKTISI');

    // Events: ids and codes only, in revision order.
    expect(ofType(r.events, 'graph.created')).toHaveLength(1);
    const taskEvents = ofType(r.events, 'graph.task.updated').filter(
      (e) => e.payload.graphId === graph.id,
    );
    expect(taskEvents.map((e) => `${e.payload.taskId}:${e.payload.status}`)).toEqual(
      expect.arrayContaining(['a:running', 'b:running', 'c:running', 'c:completed']),
    );
    const revisions = taskEvents.map((e) => e.payload.revision);
    expect([...revisions].sort((x, y) => x - y)).toEqual(revisions);
    expect(JSON.stringify(taskEvents)).not.toContain('A-ÇIKTISI');
    const last = ofType(r.events, 'graph.updated').at(-1)!;
    expect(last.payload).toMatchObject({ status: 'completed', revision: graph.revision });
    expect(last.sessionId).toBe(conversationId);
  });

  it('the dependent and the orchestrator get a long output whole; the summary is cut', async () => {
    const long = `${'x'.repeat(6000)}SON-SATIR`;
    const r = await rig({ a: answer(long), b: answer('B') }, [
      submit(spec([task('a', 'reader'), task('b', 'reader', { dependsOn: ['a'] })])),
      { text: 'bitti' },
    ]);
    const sent = await create(r.app, 'çalıştır');
    await idle(r.app, sent.conversation.id);
    const graph = await settled(
      r.app,
      (await onlyGraph(r.app, sent.conversation.id)).id,
      'completed',
    );
    expect(taskIn(graph, 'a').outputSummary).toHaveLength(4000);
    expect(r.inputs.get('b')![0]).toContain('SON-SATIR');
    expect(resultsOf(r.provider, 'graph.submit')[0]!.text).toContain('SON-SATIR');
  });

  it('a failed task skips only its dependents; a retryable failure is retried once', async () => {
    const r = await rig(
      {
        bad: failing(false),
        flaky: [failing(true), answer('ikinci denemede oldu')],
        after: answer('olmamalı'),
        free: answer('bağımsız bitti'),
      },
      [
        submit(
          spec([
            task('bad', 'reader'),
            task('flaky', 'reader'),
            task('after', 'reader', { dependsOn: ['bad'] }),
            task('free', 'reader', { dependsOn: ['flaky'] }),
          ]),
        ),
        { text: 'bitti' },
      ],
    );
    const sent = await create(r.app, 'çalıştır');
    await idle(r.app, sent.conversation.id);
    const graph = await settled(
      r.app,
      (await onlyGraph(r.app, sent.conversation.id)).id,
      'completed',
    );
    expect(taskIn(graph, 'bad')).toMatchObject({
      status: 'failed',
      reasonCode: 'agent_error',
      attempts: 1,
    });
    expect(taskIn(graph, 'after')).toMatchObject({
      status: 'skipped',
      reasonCode: 'dependency_failed',
      attempts: 0,
    });
    expect(taskIn(graph, 'flaky')).toMatchObject({ status: 'completed', attempts: 2 });
    expect(taskIn(graph, 'flaky').agentRunIds).toHaveLength(2);
    expect(taskIn(graph, 'free')).toMatchObject({
      status: 'completed',
      outputSummary: 'bağımsız bitti',
    });
    expect(r.inputs.has('after')).toBe(false);
    expect(graph.counts).toMatchObject({ completed: 2, failed: 1, skipped: 1 });
  });

  it('caps executor tasks at the engine ceiling and serializes writers of one data scope', async () => {
    const step = (text: string): Behaviour =>
      async function* (input) {
        yield { type: 'session', sessionId: null, mode: 'new' };
        await sleep(30);
        if (input.signal.aborted) return;
        yield { type: 'text', text };
        yield { type: 'done', stopReason: 'end_turn', usage: null };
      };
    let environmentId = '';
    const r = await rig(
      {
        x1: step('x1'),
        x2: step('x2'),
        x3: step('x3'),
        w1: step('w1'),
        w2: step('w2'),
        r1: step('r1'),
      },
      () => {
        const write = { environmentId, account: 'USER', access: 'write' as const };
        return [
          submit(
            spec([
              task('x1', 'ui-runner'),
              task('x2', 'ui-runner'),
              task('x3', 'ui-runner'),
              task('w1', 'reader', { dataScope: write }),
              task('w2', 'reader', { dataScope: write }),
              task('r1', 'reader', { dataScope: { ...write, access: 'read' } }),
            ]),
          ),
          { text: 'bitti' },
        ];
      },
    );
    const created = await post(r.app, '/api/environments', {
      name: 'Hazırlık',
      baseUrl: 'https://staging.example',
      kind: 'staging',
      allowWrites: true,
    });
    expect(created.statusCode, created.body).toBe(201);
    environmentId = (created.json() as { id: string }).id;

    const sent = await create(r.app, 'çalıştır');
    const graph = await settled(
      r.app,
      (await onlyGraph(r.app, sent.conversation.id)).id,
      'completed',
    );
    await idle(r.app, sent.conversation.id);
    expect(graph.counts.completed).toBe(6);
    const overlap = (a: string, b: string) => {
      const t = r.timeline;
      return !(
        t.indexOf(`end:${a}`) < t.indexOf(`start:${b}`) ||
        t.indexOf(`end:${b}`) < t.indexOf(`start:${a}`)
      );
    };
    // Executors: each opens its own test run (K-258, K-265); the engine's measured ceiling
    // (K-259: 2 per graph and per conversation) caps them, the third waits for a slot.
    expect(graph.policy).toMatchObject({
      maxConcurrentExecutors: 2,
      maxLiveRunsPerConversation: 2,
    });
    expect(taskIn(graph, 'x1').grantedTools).toContain('browser.open');
    expect(overlap('x1', 'x2')).toBe(true);
    expect(overlap('x1', 'x3') && overlap('x2', 'x3')).toBe(false);
    // Writers of one scope never overlap each other nor a reader of that scope.
    expect(overlap('w1', 'w2')).toBe(false);
    expect(overlap('w1', 'r1')).toBe(false);
    expect(overlap('w2', 'r1')).toBe(false);
    expect(r.timeline.indexOf('start:w2')).toBeGreaterThan(r.timeline.indexOf('end:w1'));
    expect(graph.edges).toContainEqual({ from: 'w1', to: 'w2', kind: 'data_scope' });
    // K-428: the task reads its account together with what to do when it is refused.
    expect(r.inputs.get('w1')!.join('\n')).toMatch(
      /hesap USER, erişim yazma\. Hesap girişte reddedilirse kasadaki aynı role uyan sıradaki/,
    );
    expect(r.inputs.get('x1')!.join('\n')).not.toContain('girişte reddedilirse');
    const waits = ofType(r.events, 'graph.task.updated').map(
      (e) => `${e.payload.taskId}:${e.payload.waitingOn}`,
    );
    expect(waits).toEqual(expect.arrayContaining(['x3:executor_slot', 'w2:data_scope']));
  });

  it('cancelling the graph cancels running tasks and skips the rest (cascade)', async () => {
    const r = await rig({ a: stalled(), b: stalled(), c: answer('olmamalı') }, [
      submit(
        spec([task('a', 'reader'), task('b', 'reader'), task('c', 'reader', { dependsOn: ['a'] })]),
      ),
      { text: 'bitti' },
    ]);
    const sent = await create(r.app, 'çalıştır');
    await waitFor(() => r.timeline.includes('start:a') && r.timeline.includes('start:b'));
    const graph = await onlyGraph(r.app, sent.conversation.id);
    const res = await post(r.app, `/api/graphs/${graph.id}/cancel`);
    expect(res.statusCode, res.body).toBe(200);
    const cancelled = TaskGraph.parse(res.json());
    expect(cancelled).toMatchObject({ status: 'cancelled', reasonCode: 'user_cancelled' });
    expect(taskIn(cancelled, 'a')).toMatchObject({
      status: 'cancelled',
      reasonCode: 'user_cancelled',
    });
    expect(taskIn(cancelled, 'b')).toMatchObject({ status: 'cancelled' });
    expect(taskIn(cancelled, 'c')).toMatchObject({
      status: 'skipped',
      reasonCode: 'user_cancelled',
    });
    await idle(r.app, sent.conversation.id);
    const taskRuns = runsOf(r.app, sent.conversation.id).filter((run) => run.graphId === graph.id);
    expect(taskRuns.map((run) => run.status)).toEqual(['cancelled', 'cancelled']);
    // Idempotent: a second cancel answers the same graph.
    const twice = await post(r.app, `/api/graphs/${graph.id}/cancel`);
    expect(TaskGraph.parse(twice.json()).revision).toBe((await graphOf(r.app, graph.id)).revision);
    // The orchestrator's tool answered once the graph was over.
    expect(resultsOf(r.provider, 'graph.submit')[0]!.text).toContain('durum: cancelled');
  });

  it('stopping the orchestrator answer cancels its graph (parent cancellation)', async () => {
    const r = await rig({ a: stalled(), b: stalled() }, [
      submit(spec([task('a', 'reader'), task('b', 'reader', { dependsOn: ['a'] })])),
      { text: 'bitti' },
    ]);
    const sent = await create(r.app, 'çalıştır');
    await waitFor(() => r.timeline.includes('start:a'));
    const graph = await onlyGraph(r.app, sent.conversation.id);
    const res = await post(r.app, `/api/conversations/${sent.conversation.id}/cancel`);
    expect(res.statusCode, res.body).toBe(200);
    const final = await settled(r.app, graph.id, 'cancelled');
    expect(final.reasonCode).toBe('parent_cancelled');
    expect(taskIn(final, 'a')).toMatchObject({
      status: 'cancelled',
      reasonCode: 'parent_cancelled',
    });
    expect(taskIn(final, 'b')).toMatchObject({ status: 'skipped', reasonCode: 'parent_cancelled' });
    await waitFor(() =>
      runsOf(r.app, sent.conversation.id).every((run) => run.status !== 'running'),
    );
  });
});

/* ------------------------------------------------------------- needs_input */

describe('task.needs_input (K-246)', () => {
  const asks = (input: TurnInput) =>
    agentScript(new ScriptedProvider(), [
      {
        tool: 'task.needs_input',
        args: {
          reason: 'Test hesabı gerekli',
          questions: [{ text: 'Hangi hesap?', options: ['ALICI', 'SATICI'] }],
          partialOutput: 'KISMİ-ÖZET',
        },
      },
      { text: 'bilgi istendi' },
    ])(input, 0);

  async function waitingRig() {
    const bGate = deferred();
    const r = await rig(
      {
        ask: [asks, answer('YANITLA-BİTTİ')],
        b: answer('B-BİTTİ', bGate.promise),
        c: answer('C-BİTTİ'),
      },
      [
        submit(
          spec([
            task('ask', 'req-analyst'),
            task('b', 'reader'),
            task('c', 'reader', { dependsOn: ['ask'] }),
          ]),
        ),
        { text: 'bekliyor' },
      ],
    );
    const sent = await create(r.app, 'çalıştır');
    const conversationId = sent.conversation.id;
    const graph0 = await onlyGraph(r.app, conversationId);
    // The asking task waits for the user while the independent one still works.
    let graph = await graphOf(r.app, graph0.id);
    for (let i = 0; i < 200 && taskIn(graph, 'ask').status !== 'waiting_for_input'; i += 1) {
      await sleep(20);
      graph = await graphOf(r.app, graph0.id);
    }
    expect(taskIn(graph, 'ask')).toMatchObject({
      status: 'waiting_for_input',
      waitingOn: 'user_input',
      inputRounds: 1,
      outputSummary: 'KISMİ-ÖZET',
    });
    expect(taskIn(graph, 'b').status).toBe('running');
    expect(graph.status).toBe('running');
    bGate.resolve();
    graph = await settled(r.app, graph0.id, 'waiting_for_input');
    await idle(r.app, conversationId);
    return { r, conversationId, graph, sent };
  }

  it('the question goes to the user through the parent; the answer restarts only that task', async () => {
    const { r, conversationId, graph, sent } = await waitingRig();
    expect(taskIn(graph, 'b').status).toBe('completed');
    expect(taskIn(graph, 'c')).toMatchObject({ status: 'pending', waitingOn: 'dependencies' });
    const questionId = taskIn(graph, 'ask').questionId!;
    const question = AgentQuestion.parse(
      (await r.app.inject({ method: 'GET', url: `/api/questions/${questionId}` })).json(),
    );
    const askRun = taskIn(graph, 'ask').agentRunIds[0]!;
    expect(question).toMatchObject({
      conversationId,
      messageId: sent.assistantMessage.id,
      agentId: 'req-analyst',
      status: 'open',
      graphId: graph.id,
      graphTaskId: 'ask',
      askedByAgentRunId: askRun,
      testRunId: null,
    });
    expect(question.questions[0]).toMatchObject({ id: 'q1', text: 'Hangi hesap?', kind: 'text' });
    // The asking run ended (it was not left waiting).
    expect(r.app.studio.agents.runs.get(askRun)!.status).toBe('completed');
    const asked = ofType(r.events, 'question.asked').at(-1)!;
    expect(asked.payload).toMatchObject({ questionId, graphId: graph.id, graphTaskId: 'ask' });
    // The orchestrator was told to stop and not to guess.
    expect(resultsOf(r.provider, 'graph.submit')[0]!.text).toContain('KULLANICI YANITI BEKLİYOR');

    // A chat message cannot answer it: the card is the only way (no turn starts).
    const viaMessage = await post(r.app, `/api/conversations/${conversationId}/messages`, {
      text: 'ALICI',
      clientRequestId: rid(),
      questionId,
    });
    expectApiError(viaMessage, 409, 'conflict');

    const res = await post(r.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const answered = AnswerQuestionResponse.parse(res.json());
    expect(answered).toMatchObject({ userMessageId: null, assistantMessageId: null });
    expect(answered.question.status).toBe('answered');

    const final = await settled(r.app, graph.id, 'completed');
    expect(taskIn(final, 'ask')).toMatchObject({
      status: 'completed',
      attempts: 2,
      inputRounds: 1,
      questionId: null,
      outputSummary: 'YANITLA-BİTTİ',
    });
    expect(taskIn(final, 'ask').agentRunIds).toHaveLength(2);
    // Only the asking task ran again; its new attempt got the answer and its partial output.
    expect(r.inputs.get('ask')).toHaveLength(2);
    expect(r.inputs.get('ask')![1]).toContain('ALICI');
    expect(r.inputs.get('ask')![1]).toContain('KISMİ-ÖZET');
    expect(r.inputs.get('b')).toHaveLength(1);
    expect(taskIn(final, 'c').status).toBe('completed');
    // No conversation message was written for the answer.
    const messages = r.app.studio.stores.conversations.getConversation(conversationId)!;
    expect(JSON.stringify(messages)).not.toContain('ALICI');
  });

  it('a dismissed question fails the task and skips its dependents', async () => {
    const { r, graph } = await waitingRig();
    const questionId = taskIn(graph, 'ask').questionId!;
    const res = await post(r.app, `/api/questions/${questionId}/dismiss`);
    expect(res.statusCode, res.body).toBe(200);
    const final = await settled(r.app, graph.id, 'completed');
    expect(taskIn(final, 'ask')).toMatchObject({
      status: 'failed',
      reasonCode: 'question_dismissed',
    });
    expect(taskIn(final, 'c')).toMatchObject({
      status: 'skipped',
      reasonCode: 'dependency_failed',
    });
    expect(taskIn(final, 'b').status).toBe('completed');
  });

  it('cancelling a waiting graph dismisses its question', async () => {
    const { r, graph } = await waitingRig();
    const questionId = taskIn(graph, 'ask').questionId!;
    const res = await post(r.app, `/api/graphs/${graph.id}/cancel`);
    const cancelled = TaskGraph.parse(res.json());
    expect(taskIn(cancelled, 'ask')).toMatchObject({
      status: 'cancelled',
      reasonCode: 'user_cancelled',
    });
    expect(r.app.studio.agents.questions.get(questionId)!.status).toBe('dismissed');
    const late = await post(r.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
    });
    expectApiError(late, 409, 'conflict');
  });

  /* K-352: in skill mode the asking run waits for the answer inside its tool call. */
  async function askingRig(waitMs: number) {
    // The asking run's own provider: its tool results are read from it.
    const asker = new ScriptedProvider();
    const asking = (input: TurnInput) =>
      agentScript(asker, [
        {
          tool: 'task.needs_input',
          args: {
            reason: 'Test hesabı gerekli',
            questions: [{ text: 'Hangi hesap?', options: ['ALICI', 'SATICI'] }],
            partialOutput: 'KISMİ-ÖZET',
          },
        },
        { text: 'bilgi istendi' },
      ])(input, 0);
    const r = await rig(
      { ask: [asking, answer('YANITLA-BİTTİ')], c: answer('C-BİTTİ') },
      [
        submit(spec([task('ask', 'req-analyst'), task('c', 'reader', { dependsOn: ['ask'] })])),
        { text: 'bitti' },
      ],
      waitMs,
    );
    const sent = await create(r.app, 'çalıştır');
    const graph0 = await onlyGraph(r.app, sent.conversation.id);
    let graph = await graphOf(r.app, graph0.id);
    for (let i = 0; i < 200 && taskIn(graph, 'ask').questionId === null; i += 1) {
      await sleep(20);
      graph = await graphOf(r.app, graph0.id);
    }
    return { r: { ...r, asker }, graph, conversationId: sent.conversation.id };
  }
  const answerOf = (r: { asker: ScriptedProvider }) =>
    resultsOf(r.asker, 'task.needs_input').at(-1)!;

  it('K-352: skill mode: the run waits in the call and goes on with the answer (no restart)', async () => {
    const { r, graph, conversationId } = await askingRig(10_000);
    // Asked at once; the task still runs (its run, and so its browser, is there).
    expect(taskIn(graph, 'ask')).toMatchObject({
      status: 'running',
      waitingOn: 'user_input',
      inputRounds: 0,
    });
    const questionId = taskIn(graph, 'ask').questionId!;
    const askRun = taskIn(graph, 'ask').agentRunIds[0]!;
    expect(r.app.studio.agents.runs.get(askRun)!.status).toBe('running');
    expect(r.app.studio.agents.questions.get(questionId)).toMatchObject({
      status: 'open',
      graphTaskId: 'ask',
      askedByAgentRunId: askRun,
    });
    // The conversation is busy (the orchestrator waits in `graph.submit`); the card still answers.
    const res = await post(r.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(AnswerQuestionResponse.parse(res.json())).toMatchObject({
      userMessageId: null,
      question: { status: 'answered' },
    });
    const final = await settled(r.app, graph.id, 'completed');
    await idle(r.app, conversationId);
    expect(taskIn(final, 'ask')).toMatchObject({
      status: 'completed',
      attempts: 1,
      inputRounds: 1,
      questionId: null,
      waitingOn: null,
      outputSummary: 'bilgi istendi',
    });
    expect(taskIn(final, 'ask').agentRunIds).toEqual([askRun]);
    expect(r.inputs.get('ask')).toHaveLength(1);
    expect(answerOf(r).isError).toBeFalsy();
    expect(answerOf(r).text).toContain('Kullanıcı yanıtladı');
    expect(answerOf(r).text).toContain('ALICI');
    expect(taskIn(final, 'c').status).toBe('completed');
    expect(ofType(r.events, 'question.asked')).toHaveLength(1);
    // A second answer is refused.
    const again = await post(r.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'SATICI' }],
    });
    expectApiError(again, 409, 'conflict');
  });

  it('K-352: no answer in time: as before, the same question waits and the answer restarts the task', async () => {
    const { r, graph } = await askingRig(150);
    const questionId = taskIn(graph, 'ask').questionId!;
    const waiting = await settled(r.app, graph.id, 'waiting_for_input');
    expect(taskIn(waiting, 'ask')).toMatchObject({
      status: 'waiting_for_input',
      questionId,
      inputRounds: 1,
      outputSummary: 'KISMİ-ÖZET',
    });
    expect(answerOf(r).text).toContain('gelmedi');
    expect(ofType(r.events, 'question.asked')).toHaveLength(1);
    expect(r.app.studio.agents.questions.get(questionId)!.status).toBe('open');
    const res = await post(r.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const final = await settled(r.app, graph.id, 'completed');
    expect(taskIn(final, 'ask')).toMatchObject({
      status: 'completed',
      attempts: 2,
      inputRounds: 1,
    });
    expect(r.inputs.get('ask')![1]).toContain('ALICI');
  });

  it('K-352: a dismissal ends the wait; the run finishes with what it has', async () => {
    const { r, graph } = await askingRig(10_000);
    const questionId = taskIn(graph, 'ask').questionId!;
    const res = await post(r.app, `/api/questions/${questionId}/dismiss`);
    expect(res.statusCode, res.body).toBe(200);
    const final = await settled(r.app, graph.id, 'completed');
    expect(answerOf(r)).toMatchObject({ isError: true });
    expect(answerOf(r).text).toContain('kapattı');
    expect(taskIn(final, 'ask')).toMatchObject({
      status: 'completed',
      attempts: 1,
      questionId: null,
      inputRounds: 0,
    });
    expect(r.app.studio.agents.questions.get(questionId)!.status).toBe('dismissed');
  });

  it('K-352: cancelling the graph while a run waits closes its question', async () => {
    const { r, graph } = await askingRig(10_000);
    const questionId = taskIn(graph, 'ask').questionId!;
    await post(r.app, `/api/graphs/${graph.id}/cancel`);
    await waitFor(() => r.app.studio.agents.questions.get(questionId)!.status === 'dismissed');
    const final = await graphOf(r.app, graph.id);
    expect(taskIn(final, 'ask')).toMatchObject({ status: 'cancelled', questionId: null });
    const late = await post(r.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
    });
    expectApiError(late, 409, 'conflict');
  });

  it('a secret question needs a name; a named one is a secret question card (#381, K-300)', async () => {
    const sink: Array<{ tool: string; result: { text: string; isError?: boolean } | null }> = [];
    const r = await rig(
      {
        s: (input) =>
          (async function* () {
            yield { type: 'session', sessionId: null, mode: 'new' } as RuntimeEvent;
            for (const questions of [
              [{ text: 'Parola?', kind: 'secret' }],
              [
                { text: 'Parola?', kind: 'secret', secretName: 'PAROLA' },
                { text: 'Yine parola?', kind: 'secret', secretName: 'PAROLA' },
              ],
              [{ text: 'Test hesabının parolası', kind: 'secret', secretName: 'PAROLA' }],
            ]) {
              const result = yield* callTool(input, 'task.needs_input', {
                reason: 'parola',
                questions,
              });
              sink.push({ tool: 'task.needs_input', result });
            }
            yield { type: 'text', text: 'parola istendi' } as RuntimeEvent;
            yield { type: 'done', stopReason: 'end_turn', usage: null } as RuntimeEvent;
          })(),
      },
      [submit(spec([task('s', 'req-analyst')])), { text: 'bitti' }],
    );
    const sent = await create(r.app, 'çalıştır');
    const graph = await settled(
      r.app,
      (await onlyGraph(r.app, sent.conversation.id)).id,
      'waiting_for_input',
    );
    expect(sink[0]!.result).toMatchObject({ isError: true });
    expect(sink[0]!.result!.text).toContain('`secretName` zorunlu');
    expect(sink[1]!.result).toMatchObject({ isError: true });
    expect(sink[1]!.result!.text).toContain('iki kez istenemez');
    expect(sink[2]!.result!.isError).toBeFalsy();
    const questionId = taskIn(graph, 's').questionId!;
    const question = AgentQuestion.parse(
      (await r.app.inject({ method: 'GET', url: `/api/questions/${questionId}` })).json(),
    );
    expect(question.questions).toMatchObject([
      { kind: 'secret', secretName: 'PAROLA', options: [] },
    ]);
  });

  it("K-361: a secret the named environment's vault holds is not asked; the rest is", async () => {
    const VALUE = 'Synth-Vault-5530';
    const sink: Array<{ text: string; isError?: boolean } | null> = [];
    const r = await rig(
      {
        s: (input) =>
          (async function* () {
            yield { type: 'session', sessionId: null, mode: 'new' } as RuntimeEvent;
            sink.push(
              yield* callTool(input, 'task.needs_input', {
                reason: 'giriş',
                questions: [
                  { text: 'Hesabın kullanıcı adı', kind: 'secret', secretName: 'HESAP_A_USER' },
                  { text: 'Hesabın parolası', kind: 'secret', secretName: 'HESAP_A' },
                ],
              }),
            );
            sink.push(
              yield* callTool(input, 'task.needs_input', {
                reason: 'giriş',
                questions: [
                  { text: 'Hesabın parolası', kind: 'secret', secretName: 'HESAP_A' },
                  { text: 'Tek kullanımlık kod', kind: 'secret', secretName: 'OTP_KODU' },
                ],
              }),
            );
            yield { type: 'text', text: 'kod istendi' } as RuntimeEvent;
            yield { type: 'done', stopReason: 'end_turn', usage: null } as RuntimeEvent;
          })(),
      },
      [
        submit(spec([task('s', 'req-analyst', { title: 'http://shop.test girişini incele' })])),
        { text: 'bitti' },
      ],
    );
    const environment = await r.app.studio.execution.environments.create({
      name: 'Mağaza',
      baseUrl: 'http://shop.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    for (const [name, value] of [
      ['hesap_a', VALUE],
      ['hesap_a_user', 'alici.synth'],
    ] as const) {
      const put = await r.app.inject({
        method: 'PUT',
        url: `/api/environments/${environment.id}/secrets/${name}`,
        payload: { value },
      });
      expect(put.statusCode, put.body).toBe(204);
    }
    const sent = await create(r.app, 'çalıştır');
    const graph = await settled(
      r.app,
      (await onlyGraph(r.app, sent.conversation.id)).id,
      'waiting_for_input',
    );
    // Both in the vault: nothing was asked, the call did not use the task's one request.
    expect(sink[0]!.isError).toBeFalsy();
    expect(sink[0]!.text).toContain('Soru sorulmadı');
    expect(sink[0]!.text).toContain('`{{secret:hesap_a_user}}` (istediğin ad: HESAP_A_USER)');
    expect(sink[0]!.text).toContain('`{{secret:hesap_a}}` (istediğin ad: HESAP_A)');
    // One of two in the vault: the question has the other item only.
    expect(sink[1]!.isError).toBeFalsy();
    expect(sink[1]!.text).toContain('sorulmadı, kasada var: `{{secret:hesap_a}}`');
    const questions = r.app.studio.agents.questions.listByConversation(sent.conversation.id);
    expect(questions).toHaveLength(1);
    expect(questions[0]!.id).toBe(taskIn(graph, 's').questionId);
    expect(questions[0]!.questions).toMatchObject([{ kind: 'secret', secretName: 'OTP_KODU' }]);
    expect(JSON.stringify([sink, r.provider.calls])).not.toContain(VALUE);
  });
});

/* ------------------------------------------------------------- routes */

describe('graph routes', () => {
  it('policy, list, planned start, agent change before start, 409 after', async () => {
    const r = await rig({}, [
      submit(
        spec([
          task('a', 'reader'),
          task('b', 'off-agent'),
          task('c', 'reader', { dependsOn: ['b'] }),
        ]),
        false,
      ),
      { text: 'planlandı' },
    ]);
    const policy = ParallelPolicy.parse(
      (await r.app.inject({ method: 'GET', url: '/api/graph-policy' })).json(),
    );
    // The engine's measured ceilings (K-259), read through `parallelLimits()` (K-265).
    expect(policy).toMatchObject({
      maxConcurrentTasks: 4,
      maxConcurrentExecutors: 2,
      maxLiveRunsPerConversation: 2,
    });

    const sent = await create(r.app, 'planla');
    await idle(r.app, sent.conversation.id);
    const planned = await onlyGraph(r.app, sent.conversation.id);
    expect(planned).toMatchObject({
      status: 'planned',
      rootAgentRunId: sent.assistantMessage.agentRunId,
    });
    expect(planned.policy).toEqual(policy);
    expect(taskIn(planned, 'b')).toMatchObject({ status: 'blocked', reasonCode: 'validation' });
    expect(taskIn(planned, 'c')).toMatchObject({
      status: 'blocked',
      reasonCode: 'dependency_blocked',
    });
    expect(planned.issues.map((i) => `${i.taskId}:${i.code}`)).toEqual([
      'b:agent_unusable',
      'c:dependency_unrunnable',
    ]);
    expect(resultsOf(r.provider, 'graph.submit')[0]!.text).toContain('planlandı');
    // Nothing ran.
    expect(runsOf(r.app, sent.conversation.id).filter((run) => run.graphId)).toEqual([]);

    const put = (taskId: string, body: object) =>
      r.app.inject({
        method: 'PUT',
        url: `/api/graphs/${planned.id}/tasks/${taskId}/agent`,
        payload: body,
      });
    // Stale revision, unknown agent, unusable agent.
    const stale = await put('b', { agentId: 'reader', baseRevision: planned.revision + 5 });
    const staleError = expectApiError(stale, 409, 'conflict');
    expect(staleError.details?.[0]).toEqual({ path: 'kind', message: 'stale_revision' });
    expectApiError(
      await put('b', { agentId: 'nobody', baseRevision: planned.revision }),
      400,
      'graph_invalid',
    );
    const missingTool = await put('a', { agentId: 'off-agent', baseRevision: planned.revision });
    expectApiError(missingTool, 400, 'graph_invalid');
    // A good agent unblocks the task and its dependent.
    const changed = await put('b', { agentId: 'reader', baseRevision: planned.revision });
    expect(changed.statusCode, changed.body).toBe(200);
    const fixed = TaskGraph.parse(changed.json());
    expect(fixed.revision).toBe(planned.revision + 1);
    expect(taskIn(fixed, 'b')).toMatchObject({
      agentId: 'reader',
      status: 'pending',
      reasonCode: null,
      override: { previousAgentId: 'off-agent' },
    });
    expect(taskIn(fixed, 'c').status).toBe('pending');
    expect(fixed.issues).toEqual([]);
    // K-266 (one rule with the selection, K-252): the override always names the agent the
    // orchestrator suggested, however often the user changes it; going back to it clears it.
    const second = TaskGraph.parse(
      (await put('b', { agentId: 'req-analyst', baseRevision: fixed.revision })).json(),
    );
    expect(taskIn(second, 'b').override).toMatchObject({ previousAgentId: 'off-agent' });
    const cChanged = TaskGraph.parse(
      (await put('c', { agentId: 'req-analyst', baseRevision: second.revision })).json(),
    );
    expect(taskIn(cChanged, 'c').override).toMatchObject({ previousAgentId: 'reader' });
    const cBack = TaskGraph.parse(
      (await put('c', { agentId: 'reader', baseRevision: cChanged.revision })).json(),
    );
    expect(taskIn(cBack, 'c')).toMatchObject({ agentId: 'reader', override: null });

    const started = await post(r.app, `/api/graphs/${planned.id}/start`);
    expect(started.statusCode, started.body).toBe(200);
    expect(TaskGraph.parse(started.json()).status).toBe('running');
    const again = await post(r.app, `/api/graphs/${planned.id}/start`);
    expect(expectApiError(again, 409, 'conflict').details?.[0]).toEqual({
      path: 'kind',
      message: 'graph_started',
    });
    const late = await put('a', { agentId: 'req-analyst', baseRevision: cBack.revision });
    expect(expectApiError(late, 409, 'conflict').details?.[0]).toEqual({
      path: 'kind',
      message: 'graph_started',
    });
    const done = await settled(r.app, planned.id, 'completed');
    expect(done.counts.completed).toBe(3);

    expectApiError(
      await r.app.inject({ method: 'GET', url: `/api/graphs/${rid()}` }),
      404,
      'not_found',
    );
  });

  it('a graph nothing of which can run is invalid and is not started', async () => {
    const r = await rig({}, [
      submit(spec([task('a', 'ghost'), task('b', 'reader', { dependsOn: ['b'] })])),
      { text: 'olmadı' },
    ]);
    const sent = await create(r.app, 'çalıştır');
    await idle(r.app, sent.conversation.id);
    const graph = await onlyGraph(r.app, sent.conversation.id);
    expect(graph).toMatchObject({ status: 'invalid', reasonCode: 'validation' });
    const result = resultsOf(r.provider, 'graph.submit')[0]!;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('agent_missing');
    expectApiError(await post(r.app, `/api/graphs/${graph.id}/start`), 409, 'conflict');
  });

  it('a graph with duplicate task ids is not stored; graph.submit is not offered to a delegate', async () => {
    const r = await rig({}, [
      submit(spec([task('a', 'reader'), task('a', 'reader')])),
      { text: 'olmadı' },
    ]);
    const sent = await create(r.app, 'çalıştır');
    await idle(r.app, sent.conversation.id);
    expect(await graphsOf(r.app, sent.conversation.id)).toEqual([]);
    const result = resultsOf(r.provider, 'graph.submit')[0]!;
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain('duplicate_task');
  });
});
