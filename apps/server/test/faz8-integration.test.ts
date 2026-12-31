/**
 * FAZ 8 integration (K-265): packages A (graph scheduler), C (composition), E (live view and
 * Workspace Agent), F (independent review) and G (a run per task, data-scope lock, reverify)
 * wired together. Scripted provider; the execution engine, its HTTP engine, the stores and the
 * routes are real, against a tiny HTTP target the test serves on an ephemeral loopback port.
 * Only the browser engine is a fake (no browser step runs here).
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  AgentQuestion,
  ComposedSkill,
  GraphLiveView,
  isRunTerminal,
  ReviewReport,
  TaskGraph,
  WorkspaceViewSuggestion,
} from '@studio/contracts';
import type { GraphTaskSpec, TestRun } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { agentChat, agentMd, agentOf } from './agent-helpers.ts';
import { create, createDone, idle, ofType, post, rid, send, sendDone } from './chat-helpers.ts';
import { FakeBrowser } from './execution-fakes.ts';
import { agentScript, callTool, untilAborted } from './fake-provider.ts';
import type { AgentStep, ScriptedProvider } from './fake-provider.ts';
import { onCleanup, waitFor } from './helpers.ts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';
import { skillMd } from './skill-fixtures.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';

/* ------------------------------------------------------------------ target */

/** The application under test: every path answers 200 JSON; `hold` keeps requests open. */
interface Target {
  url: string;
  hold: boolean;
  pending: number;
  hits: string[];
  release(): void;
}

async function target(): Promise<Target> {
  const waiting: Array<() => void> = [];
  const state: Target = {
    url: '',
    hold: false,
    pending: 0,
    hits: [],
    release() {
      state.hold = false;
      for (const go of waiting.splice(0)) go();
    },
  };
  const server = createServer((req, res) => {
    state.hits.push(req.url ?? '');
    const answer = () => {
      state.pending -= 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    };
    state.pending += 1;
    if (state.hold) waiting.push(answer);
    else answer();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onCleanup(() => {
    state.release();
    server.closeAllConnections();
    server.close();
  });
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}

/* ------------------------------------------------------------------ fixtures */

const AGENTS: Record<string, string> = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: ['agent.list', 'agent.run', 'graph.submit', 'user.ask', 'plan.submit'],
    capabilities: ['orchestration'],
    tasks: ['general'],
  }),
  'api-runner': agentMd('api-runner', {
    title: 'API Runner',
    tools: ['run.start', 'run.case', 'http.request', 'run.finish', 'user.ask'],
    capabilities: ['api_testing'],
    tasks: ['api_test'],
  }),
  analyst: agentMd('analyst', {
    title: 'Analyst',
    tools: ['skill.list', 'skill.read'],
    tasks: ['general'],
  }),
  'knowledge-analyst': agentMd('knowledge-analyst', {
    title: 'Knowledge Analyst',
    tools: ['skill.list', 'knowledge.recall'],
    tasks: ['general'],
  }),
  'qa-reviewer': agentMd('qa-reviewer', {
    title: 'QA Reviewer',
    tools: ['skill.list', 'run.read', 'review.submit', 'review.reverify'],
    capabilities: ['independent_review'],
    tasks: ['qa_review'],
  }),
  'skill-architect': agentMd('skill-architect', {
    title: 'Skill Architect',
    tools: ['skill.list', 'skill.read', 'skill.compose'],
    capabilities: ['skill_authoring'],
    tasks: ['skill_generation'],
  }),
};

const SKILLS = {
  'api-checks': skillMd('api-checks', {
    title: 'API Checks',
    body: 'API uçlarını sına.',
    extra: '  studio-task-types: "api_test"\n',
  }),
};

const TASK_MARK = /# Görev grafiği görevi: ([a-z0-9_-]+)/;
const taskOf = (input: TurnInput): string | null => TASK_MARK.exec(input.prompt)?.[1] ?? null;

type Play = (input: TurnInput) => AsyncIterable<RuntimeEvent>;

interface World {
  app: FastifyInstance;
  provider: ScriptedProvider;
  events: Awaited<ReturnType<typeof agentChat>>['events'];
  target: Target;
  environmentId: string;
  /** Per graph task: one play per attempt (the last repeats). */
  tasks: Record<string, Play[]>;
  inputs: Map<string, string[]>;
  /** The orchestrator's next turn; null answers with an echo. */
  orchestrator: AgentStep[] | null;
  reviewer: AgentStep[] | null;
  architect: ((input: TurnInput) => AgentStep[]) | null;
}

/** Company knowledge on, against a fake Hindsight (synthetic documents only). */
function knowledgeOptions(hs: FakeHindsight) {
  return {
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off' as const,
        gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'] },
      },
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: new FakeProbe(),
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  };
}

async function world(hs?: FakeHindsight): Promise<World> {
  const t = await target();
  const built = await agentChat({
    agents: AGENTS,
    skills: SKILLS,
    // The real HTTP engine (default); a fake browser; the target is reachable.
    execution: { browser: new FakeBrowser(), probe: () => Promise.resolve(true) },
    ...(hs ? knowledgeOptions(hs) : {}),
  });
  const w: World = {
    app: built.app,
    provider: built.provider,
    events: built.events,
    target: t,
    environmentId: '',
    tasks: {},
    inputs: new Map(),
    orchestrator: null,
    reviewer: null,
    architect: null,
  };
  const provider = built.provider;
  provider.script = (input, call) => {
    const agent = agentOf(input);
    const taskId = taskOf(input);
    if (taskId !== null) {
      const seen = w.inputs.get(taskId) ?? [];
      seen.push(input.prompt);
      w.inputs.set(taskId, seen);
      const plays = w.tasks[taskId] ?? [];
      const play = plays[Math.min(seen.length, plays.length) - 1];
      if (play) return play(input);
      return agentScript(provider, [{ text: `${taskId}-ÇIKTI` }])(input, call);
    }
    if (agent === 'qa-orchestrator' && w.orchestrator) {
      const steps = w.orchestrator;
      w.orchestrator = null;
      return agentScript(provider, steps)(input, call);
    }
    if (agent === 'qa-reviewer' && w.reviewer)
      return agentScript(provider, w.reviewer)(input, call);
    if (agent === 'skill-architect' && w.architect)
      return agentScript(provider, w.architect(input))(input, call);
    return provider.echo(input);
  };
  const env = await built.app.studio.execution.environments.create({
    name: 'Yerel hedef',
    baseUrl: t.url,
    extraOrigins: [],
    kind: 'local',
    allowWrites: true,
  });
  w.environmentId = env.id;
  return w;
}

/** A play: these tool calls in order, then (optionally) wait until the run is cancelled. */
function play(provider: ScriptedProvider, steps: AgentStep[], stall = false): Play {
  return async function* (input) {
    yield { type: 'session', sessionId: null, mode: 'new' };
    yield { type: 'model', model: input.model ?? 'alpha' };
    for (const step of steps) {
      if (input.signal.aborted) return;
      if ('text' in step) yield { type: 'text', text: step.text };
      else if ('tool' in step)
        yield* callTool(input, step.tool, step.args ?? {}, provider.toolResults);
    }
    if (stall) {
      await untilAborted(input.signal);
      return;
    }
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  };
}

const runStart = (w: World, label: string): AgentStep => ({
  tool: 'run.start',
  args: { title: `${label} koşusu`, baseUrl: w.target.url },
});

/** One API case against the target, closed. */
const apiCase = (label: string): AgentStep[] => [
  {
    tool: 'run.case',
    args: {
      action: 'begin',
      title: `${label} isteği`,
      kind: 'api',
      technique: 'positive',
      requirement: 'Uç 200 döner',
      expected: '200 döner',
    },
  },
  {
    tool: 'http.request',
    args: {
      description: `${label} ucu`,
      request: { method: 'GET', url: `/api/${label}` },
      assertions: [{ type: 'status', expected: 200 }],
    },
  },
  { tool: 'run.case', args: { action: 'end' } },
];

/** An executor task: opens its own run, one API case, closes the run. */
const executor = (w: World, label: string): Play =>
  play(w.provider, [
    runStart(w, label),
    ...apiCase(label),
    { tool: 'run.finish', args: { summary: `${label} sınandı` } },
    { text: `${label}-BİTTİ` },
  ]);

/**
 * A task that only reads the environment. G's engine gives a task WITHOUT a declared scope the
 * most cautious one (the whole environment, writing where writes are allowed: K-258), so
 * executors that may run side by side declare that they only read.
 */
const reads = (w: World) => ({
  dataScope: { environmentId: w.environmentId, account: null, access: 'read' as const },
});

const CONTEXT = {
  dependencyOutputs: true,
  knowledgeAreas: [],
  knowledgeRefs: [],
  jiraIssue: false,
  testPlanDraftId: null,
};

function task(id: string, agentId: string, over: Partial<GraphTaskSpec> = {}) {
  return {
    id,
    title: `Görev ${id}`,
    kind: agentId === 'api-runner' ? 'execution' : 'other',
    taskType: agentId === 'api-runner' ? 'api_test' : 'general',
    agentId,
    expectedOutput: 'Kısa özet',
    completionCriteria: ['Özet yazıldı'],
    ...over,
  };
}

const submit = (tasks: object[], goal = 'Uçları sına'): AgentStep[] => [
  {
    tool: 'graph.submit',
    args: { graph: { title: 'Bütünleşme grafiği', goal, tasks } },
  },
  { text: 'grafik bitti' },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function graphOf(app: FastifyInstance, id: string): Promise<TaskGraph> {
  const res = await app.inject({ method: 'GET', url: `/api/graphs/${id}` });
  expect(res.statusCode, res.body).toBe(200);
  return TaskGraph.parse(res.json());
}

async function onlyGraph(app: FastifyInstance, conversationId: string): Promise<TaskGraph> {
  let items: TaskGraph[] = [];
  for (let i = 0; i < 250 && items.length === 0; i += 1) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/graphs`,
    });
    items = (res.json() as { items: unknown[] }).items.map((g) => TaskGraph.parse(g));
    if (items.length === 0) await sleep(20);
  }
  expect(items).toHaveLength(1);
  return items[0]!;
}

async function settled(app: FastifyInstance, id: string, status: TaskGraph['status']) {
  let graph = await graphOf(app, id);
  for (let i = 0; i < 400 && graph.status !== status; i += 1) {
    await sleep(20);
    graph = await graphOf(app, id);
  }
  expect(graph.status).toBe(status);
  return graph;
}

const taskIn = (graph: TaskGraph, id: string) => graph.tasks.find((t) => t.id === id)!;
const testRun = (w: World, id: string): TestRun => w.app.studio.execution.runs.get(id);
const ms = (iso: string | null) => Date.parse(iso ?? '');

const RULE = 'Favori kuralı: en fazla 500 ilan favoriye eklenir.';
const DEFECT = 'Favori hata kaydı: 501. ilan eklenince sayfa çöküyordu.';

/** A fake Hindsight with one synthetic business rule and one past defect. */
function favoriteHindsight(): FakeHindsight {
  const hs = new FakeHindsight();
  const doc = (id: string, text: string, area: string, metadata: Record<string, string>) =>
    [
      id,
      {
        id,
        text,
        context: null,
        metadata: { ...metadata, area },
        tags: [`area:${area}`],
        timestamp: null,
      },
    ] as [string, FakeDoc];
  hs.banks.set('ext-jira-sentetik', {
    settings: {},
    docs: new Map([
      doc('jira/s0a1b2c3d/30001', RULE, 'business_rules', {
        source_type: 'jira',
        title: 'FAV-1 Favori sınırı',
        issue_type: 'Story',
        has_acceptance_criteria: 'true',
        status_category: 'In Progress',
      }),
      doc('jira/s0a1b2c3d/30002', DEFECT, 'historical_defects', {
        source_type: 'jira',
        title: 'FAV-2 Favori çökmesi',
        issue_type: 'Bug',
        status_category: 'Done',
        resolution: 'Fixed',
      }),
    ]),
  });
  return hs;
}

/* ------------------------------------------------------------------ tests */

describe('FAZ 8 integration: graph tasks own their test runs (K-265)', () => {
  it('two executor tasks run in parallel, each with its own run; the live view and the Workspace Agent see both; the analysis task reads them; an independent review re-verifies through the engine', async () => {
    const w = await world();
    w.tasks = { x1: [executor(w, 'x1')], x2: [executor(w, 'x2')] };
    w.orchestrator = submit([
      task('x1', 'api-runner', reads(w)),
      task('x2', 'api-runner', reads(w)),
      task('a1', 'analyst', { dependsOn: ['x1', 'x2'] }),
    ]);
    // Both executors' requests are held open at the target: they can only both be there at once
    // if the two tasks (and their two test runs) are live in parallel.
    w.target.hold = true;
    const sent = await create(w.app, 'uçları paralel sına');
    const conversationId = sent.conversation.id;
    await waitFor(() => w.target.pending === 2, 10_000);
    const graph0 = await onlyGraph(w.app, conversationId);

    // §11 live view: both executor tasks running, each with its OWN test run.
    let live: GraphLiveView | null = null;
    for (let i = 0; i < 100; i += 1) {
      const res = await w.app.inject({ method: 'GET', url: `/api/graphs/${graph0.id}/live` });
      expect(res.statusCode, res.body).toBe(200);
      live = GraphLiveView.parse(res.json());
      const both = ['x1', 'x2'].every(
        (id) => (live!.tasks.find((t) => t.taskId === id)?.testRunId ?? null) !== null,
      );
      if (both) break;
      await sleep(20);
    }
    const liveTask = (id: string) => live!.tasks.find((t) => t.taskId === id)!;
    expect(liveTask('x1')).toMatchObject({ status: 'running', kind: 'execution' });
    expect(liveTask('x2')).toMatchObject({ status: 'running', kind: 'execution' });
    expect(liveTask('x1').testRunId).not.toBe(liveTask('x2').testRunId);
    expect(liveTask('x1').agentRunId).not.toBeNull();
    expect(liveTask('a1')).toMatchObject({ status: 'pending', waitingFor: ['x1', 'x2'] });
    expect(live!.counts.running).toBe(2);
    // §10 Workspace Agent: two active tasks of a live graph → parallel execution.
    const view = await w.app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/workspace-view`,
    });
    expect(view.statusCode, view.body).toBe(200);
    expect(WorkspaceViewSuggestion.parse(view.json())).toMatchObject({
      view: 'parallel_execution',
      reason: 'graph_parallel',
    });

    w.target.release();
    const graph = await settled(w.app, graph0.id, 'completed');
    await idle(w.app, conversationId);

    // Each executor task has its own run, verdict and evidence (graphRuns → GraphTask).
    const x1 = taskIn(graph, 'x1');
    const x2 = taskIn(graph, 'x2');
    const runs = [x1, x2].map((t) => testRun(w, t.testRunId!));
    expect(runs.map((r) => [r.graphId, r.graphTaskId, r.state, r.conversationId])).toEqual([
      [graph.id, 'x1', 'completed', conversationId],
      [graph.id, 'x2', 'completed', conversationId],
    ]);
    // Owned by the task's own agent run, not by the orchestrator (K-265).
    expect(runs[0]!.agentRunId).toBe(x1.agentRunIds[0]);
    expect(runs[1]!.agentRunId).toBe(x2.agentRunIds[0]);
    expect(runs[0]!.agentRunId).not.toBe(graph.rootAgentRunId);
    // The two runs' intervals overlap.
    const [r1, r2] = runs as [TestRun, TestRun];
    const overlapMs =
      Math.min(ms(r1.finishedAt), ms(r2.finishedAt)) - Math.max(ms(r1.startedAt), ms(r2.startedAt));
    expect(overlapMs).toBeGreaterThan(0);
    for (const t of [x1, x2]) {
      expect(t.verdict).toBe('passed');
      expect(t.evidence.count).toBeGreaterThan(0);
    }
    // The analysis task ran after both and got their run ids with their outputs.
    const a1Input = w.inputs.get('a1')![0]!;
    expect(a1Input).toContain(`testRun="${x1.testRunId}"`);
    expect(a1Input).toContain('x2-BİTTİ');
    expect(taskIn(graph, 'a1').status).toBe('completed');
    expect(taskIn(graph, 'a1').testRunId).toBeNull();
    // After the graph: the live view still answers from the records; the run ids stay.
    const after = GraphLiveView.parse(
      (await w.app.inject({ method: 'GET', url: `/api/graphs/${graph.id}/live` })).json(),
    );
    expect(after.tasks.find((t) => t.taskId === 'x1')!.testRunId).toBe(x1.testRunId);

    // F ↔ G: an independent review of x1's run; `review.reverify` replays through the engine.
    const caseId = w.app.studio.execution.runs.detail(x1.testRunId!).cases[0]!.id;
    const hitsBefore = w.target.hits.length;
    w.reviewer = [
      { tool: 'run.read', args: { runId: x1.testRunId, include: ['summary', 'cases'] } },
      {
        tool: 'review.reverify',
        args: { testRunId: x1.testRunId, caseIds: [caseId], reason: 'Sonuç tekrarlanabilir mi' },
      },
      {
        tool: 'review.submit',
        args: {
          testRunId: x1.testRunId,
          checked: ['assertion_validity', 'evidence_completeness'],
          findings: [],
          cases: [{ caseId, verdict: 'confirmed', reason: 'Yeniden doğrulamada aynı sonuç' }],
          summary: 'İnceleme özeti',
        },
      },
      { text: 'İnceleme gönderildi.' },
    ];
    const res = await post(w.app, `/api/test-runs/${x1.testRunId}/reviews`, {
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(202);
    const started = ReviewReport.parse(res.json());
    await waitFor(() => w.app.studio.review.get(started.id).status !== 'running', 10_000);
    const report = ReviewReport.parse(
      (await w.app.inject({ method: 'GET', url: `/api/reviews/${started.id}` })).json(),
    );
    expect(report.status).toBe('submitted');
    expect(report.verdict).not.toBeNull();
    expect(report.reverify).toHaveLength(1);
    expect(report.reverify[0]).toMatchObject({
      status: 'done',
      refusedCode: null,
      caseIds: [caseId],
    });
    expect(report.reverify[0]!.results).toEqual([
      expect.objectContaining({ caseId, reproducibility: 'consistent' }),
    ]);
    // The replay reached the real target (model-free, through the HTTP engine).
    expect(w.target.hits.length).toBeGreaterThan(hitsBefore);
    expect(w.target.hits.slice(hitsBefore).every((p) => p === '/api/x1')).toBe(true);
    // #355: package B's verified history reads F's real report shape (`report_json.cases[]`).
    expect(w.app.studio.agents.history.performance('api-runner').reviews).toEqual({
      confirmed: 1,
      disputed: 0,
      inconclusive: 0,
    });
    // The source run's engine result is untouched (K-052).
    expect(testRun(w, x1.testRunId!).result).toBe('passed');
  }, 30_000);

  it('writers of one data scope are serialized by the lock and release it', async () => {
    const w = await world();
    const write = { environmentId: w.environmentId, account: 'USER', access: 'write' as const };
    w.tasks = { w1: [executor(w, 'w1')], w2: [executor(w, 'w2')] };
    w.orchestrator = submit([
      task('w1', 'api-runner', { dataScope: write }),
      task('w2', 'api-runner', { dataScope: write }),
    ]);
    w.target.hold = true;
    const sent = await create(w.app, 'yazan iki görev');
    await waitFor(() => w.target.pending === 1, 10_000);
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    // While w1 holds the scope, w2 has not started (no second request, no second run).
    await sleep(150);
    expect(w.target.pending).toBe(1);
    const mid = await graphOf(w.app, graph0.id);
    expect(taskIn(mid, 'w2').status).not.toBe('running');
    expect(taskIn(mid, 'w2').testRunId).toBeNull();
    w.target.release();
    const graph = await settled(w.app, graph0.id, 'completed');
    await idle(w.app, sent.conversation.id);
    const [a, b] = ['w1', 'w2'].map((id) => testRun(w, taskIn(graph, id).testRunId!)) as [
      TestRun,
      TestRun,
    ];
    expect(a.dataScope).toEqual(write);
    expect(b.dataScope).toEqual(write);
    // No overlap: the second writer's run starts after the first one's ended.
    expect(ms(b.startedAt)).toBeGreaterThanOrEqual(ms(a.finishedAt));
    const waits = ofType(w.events, 'graph.task.updated').map(
      (e) => `${e.payload.taskId}:${e.payload.waitingOn}`,
    );
    expect(waits).toContain('w2:data_scope');
    // The lock is free again.
    const probe = { graphId: graph.id, graphTaskId: 'probe', dataScope: write };
    expect(w.app.studio.execution.runs.tryAcquireDataScope(probe)).toBe(true);
    w.app.studio.execution.runs.releaseDataScope(probe);
  }, 30_000);

  it('cancelling the graph cascades to the live test runs of its tasks', async () => {
    const w = await world();
    const stalls = (label: string): Play => play(w.provider, [runStart(w, label)], true);
    w.tasks = { c1: [stalls('c1')], c2: [stalls('c2')] };
    w.orchestrator = submit([
      task('c1', 'api-runner', reads(w)),
      task('c2', 'api-runner', reads(w)),
    ]);
    const sent = await create(w.app, 'iptal edilecek');
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    let graph = await graphOf(w.app, graph0.id);
    for (let i = 0; i < 250; i += 1) {
      if (['c1', 'c2'].every((id) => taskIn(graph, id).testRunId !== null)) break;
      await sleep(20);
      graph = await graphOf(w.app, graph0.id);
    }
    const ids = ['c1', 'c2'].map((id) => taskIn(graph, id).testRunId!);
    expect(ids.every((id) => !isRunTerminal(testRun(w, id).state))).toBe(true);
    const res = await post(w.app, `/api/graphs/${graph.id}/cancel`);
    expect(res.statusCode, res.body).toBe(200);
    expect(TaskGraph.parse(res.json()).status).toBe('cancelled');
    await waitFor(() => ids.every((id) => isRunTerminal(testRun(w, id).state)), 10_000);
    expect(ids.map((id) => testRun(w, id).state)).toEqual(['cancelled', 'cancelled']);
    await idle(w.app, sent.conversation.id);
  }, 30_000);

  it('a task restarted after needs_input gets a fresh test run (#352)', async () => {
    const w = await world();
    w.tasks = {
      ask: [
        play(w.provider, [
          runStart(w, 'ask'),
          ...apiCase('ask'),
          {
            tool: 'task.needs_input',
            args: {
              reason: 'Test hesabı gerekli',
              questions: [{ text: 'Hangi hesap?', options: ['ALICI', 'SATICI'] }],
              partialOutput: 'KISMİ',
            },
          },
          { text: 'bilgi istendi' },
        ]),
        executor(w, 'ask'),
      ],
    };
    w.orchestrator = submit([task('ask', 'api-runner', reads(w))]);
    const sent = await create(w.app, 'soran görev');
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    const waiting = await settled(w.app, graph0.id, 'waiting_for_input');
    await idle(w.app, sent.conversation.id);
    const first = taskIn(waiting, 'ask').testRunId!;
    expect(first).not.toBeNull();
    // The asking attempt ended; its run did not stay live for the next attempt to join.
    expect(isRunTerminal(testRun(w, first).state)).toBe(true);
    const questionId = taskIn(waiting, 'ask').questionId!;
    AgentQuestion.parse(
      (await w.app.inject({ method: 'GET', url: `/api/questions/${questionId}` })).json(),
    );
    const answered = await post(w.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'ALICI' }],
      clientRequestId: rid(),
    });
    expect(answered.statusCode, answered.body).toBe(200);
    const graph = await settled(w.app, graph0.id, 'completed');
    const ask = taskIn(graph, 'ask');
    expect(ask).toMatchObject({ status: 'completed', attempts: 2, verdict: 'passed' });
    expect(ask.testRunId).not.toBe(first);
    const fresh = testRun(w, ask.testRunId!);
    expect(fresh).toMatchObject({ graphTaskId: 'ask', state: 'completed' });
    expect(fresh.agentRunId).toBe(ask.agentRunIds[1]);
    // The second attempt's run.start opened a new run rather than joining the old one.
    const startText = w.provider.toolResults.filter((r) => r.tool === 'run.start').at(-1)!.result!
      .text;
    expect(startText).toContain('Koşu açıldı');
    expect(
      w.app.studio.execution.runs
        .graphRuns(graph.id, 'ask')
        .map((r) => r.id)
        .sort(),
    ).toEqual([first, ask.testRunId].sort());
  }, 30_000);

  it('a composition-linked task runs with its skills pinned (library name@rev, draft:<id>@<n>)', async () => {
    const w = await world();
    w.architect = (input) => {
      const compositionId = /compositionId\): ([0-9a-f-]{36})/.exec(input.prompt)![1]!;
      const targetName = /SKILL\.md name\): ([a-z0-9-]+)/.exec(input.prompt)![1]!;
      return [
        {
          tool: 'skill.compose',
          args: {
            compositionId,
            targetName,
            rules: [
              {
                id: 'R1',
                text: 'Uç 200 döner',
                section: 'workflow',
                mandatory: true,
                sources: [{ kind: 'user' }],
              },
            ],
            markdown: `---
name: ${targetName}
description: Göreve özel bileşik skill. Testlerde kullanılır.
metadata:
  studio-title: Bileşik
  studio-version: "1.0.0"
---

# Bileşik

## Amaç
Görev için bileşik skill.

## İş akışı
1. **Uç 200 döner** (zorunlu) — İsteği gönder.

## Kurallar
- Uç 200 döner
`,
          },
        },
        { text: 'tamam' },
      ];
    };
    const conversationId = (await createDone(w.app, 'merhaba')).conversation.id;
    const composed = await post(w.app, '/api/compositions', {
      conversationId,
      task: 'Uçları sına; bileşik skill hazırla.',
    });
    expect(composed.statusCode, composed.body).toBe(202);
    const compositionId = ComposedSkill.parse(composed.json()).id;
    let composition = ComposedSkill.parse(composed.json());
    for (let i = 0; i < 250 && composition.status === 'running'; i += 1) {
      await sleep(20);
      composition = ComposedSkill.parse(
        (await w.app.inject({ method: 'GET', url: `/api/compositions/${compositionId}` })).json(),
      );
    }
    expect(composition.status).toBe('ready');

    w.orchestrator = submit([
      task('p1', 'analyst', { compositionId, requiredSkills: ['api-checks'] }),
    ]);
    await sendDone(w.app, conversationId, 'bileşik skill ile çalış');
    const graph0 = await onlyGraph(w.app, conversationId);
    const graph = await settled(w.app, graph0.id, 'completed');
    const p1 = taskIn(graph, 'p1');
    expect(p1.pinnedSkills).toEqual([
      expect.objectContaining({ source: 'library', name: 'api-checks', revision: 1 }),
      expect.objectContaining({
        source: 'draft',
        name: composition.targetName,
        draftId: composition.draftId,
      }),
    ]);
    // The task's run got exactly those skills, by name.
    const run = w.app.studio.agents.runs.get(p1.agentRunIds[0]!)!;
    expect(run.skills.map((skill) => skill.name)).toEqual(['api-checks', composition.targetName]);
    // A later edit of the draft does not change what the task was pinned to.
    const pin = p1.pinnedSkills[1]!;
    expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);

  it('FAZ 8 fix #422: a composition whose mandatory line was deleted by a direct PUT is not pinned for a task', async () => {
    const w = await world();
    const markdown = (targetName: string) => `---
name: ${targetName}
description: Göreve özel bileşik skill. Testlerde kullanılır.
metadata:
  studio-title: Bileşik
  studio-version: "1.0.0"
---

# Bileşik

## Amaç
Görev için bileşik skill.

## İş akışı
1. **Uç 200 döner** (zorunlu) — İsteği gönder.

## Kurallar
- Yanıt süresi kaydedilir
`;
    w.architect = (input) => {
      const compositionId = /compositionId\): ([0-9a-f-]{36})/.exec(input.prompt)![1]!;
      const targetName = /SKILL\.md name\): ([a-z0-9-]+)/.exec(input.prompt)![1]!;
      return [
        {
          tool: 'skill.compose',
          args: {
            compositionId,
            targetName,
            rules: [
              {
                id: 'R1',
                text: 'Uç 200 döner',
                section: 'workflow',
                mandatory: true,
                sources: [{ kind: 'user' }],
              },
              {
                id: 'R2',
                text: 'Yanıt süresi kaydedilir',
                section: 'rules',
                mandatory: false,
                sources: [{ kind: 'user' }],
              },
            ],
            markdown: markdown(targetName),
          },
        },
        { text: 'tamam' },
      ];
    };
    const conversationId = (await createDone(w.app, 'merhaba')).conversation.id;
    const composed = await post(w.app, '/api/compositions', {
      conversationId,
      task: 'Uçları sına; bileşik skill hazırla.',
    });
    expect(composed.statusCode, composed.body).toBe(202);
    const compositionId = ComposedSkill.parse(composed.json()).id;
    let composition = ComposedSkill.parse(composed.json());
    for (let i = 0; i < 250 && composition.status === 'running'; i += 1) {
      await sleep(20);
      composition = ComposedSkill.parse(
        (await w.app.inject({ method: 'GET', url: `/api/compositions/${compositionId}` })).json(),
      );
    }
    expect(composition.status).toBe('ready');
    // The user deletes the mandatory step's line by hand.
    const draft = w.app.studio.agents.drafts.get(composition.draftId!);
    const put = await w.app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: {
        content: draft.content.replace('1. **Uç 200 döner** (zorunlu) — İsteği gönder.\n', ''),
        baseIteration: draft.iteration,
      },
    });
    expect(put.statusCode, put.body).toBe(200);
    composition = ComposedSkill.parse(
      (await w.app.inject({ method: 'GET', url: `/api/compositions/${compositionId}` })).json(),
    );
    expect(composition.status).toBe('needs_resolution');
    expect(composition.quality!.mandatory.missingRules).toEqual(['R1']);

    w.orchestrator = submit([task('p1', 'analyst', { compositionId })]);
    await sendDone(w.app, conversationId, 'bileşik skill ile çalış');
    const graph0 = await onlyGraph(w.app, conversationId);
    const graph = await settled(w.app, graph0.id, 'completed');
    const p1 = taskIn(graph, 'p1');
    // The pin refused the text without its mandatory line: the task never ran with it.
    expect(p1).toMatchObject({ status: 'failed', reasonCode: 'validation', agentRunIds: [] });
  }, 30_000);
  it('two tasks with knowledge areas get their slices from ONE briefing; they do not recall again (K-255)', async () => {
    const hs = favoriteHindsight();
    const w = await world(hs);
    const seen = new Map<string, string>();
    let recallsAtFirstTask = -1;
    const reads = (id: string): Play =>
      async function* (input) {
        if (recallsAtFirstTask < 0) recallsAtFirstTask = hs.recalls().length;
        seen.set(id, input.profile?.systemPrompt ?? '');
        yield* play(w.provider, [{ text: `${id}-ÇIKTI` }])(input);
      };
    w.tasks = { rules: [reads('rules')], defects: [reads('defects')] };
    w.orchestrator = submit(
      [
        task('rules', 'knowledge-analyst', {
          allowedContext: { ...CONTEXT, knowledgeAreas: ['business_rules'] },
        }),
        task('defects', 'knowledge-analyst', {
          allowedContext: { ...CONTEXT, knowledgeAreas: ['historical_defects'] },
        }),
      ],
      'Favori ilan sınırını ve geçmiş favori hatalarını incele.',
    );
    const sent = await create(w.app, 'favori sınırını incele');
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    let graph = await settled(w.app, graph0.id, 'completed');
    await idle(w.app, sent.conversation.id);
    // ONE briefing for the graph; both tasks took their slice from it.
    for (let i = 0; i < 50 && (graph.knowledge?.reusedByTasks ?? 0) < 2; i += 1) {
      await sleep(20);
      graph = await graphOf(w.app, graph.id);
    }
    expect(graph.knowledge).toMatchObject({ status: 'ready', queries: 1, reusedByTasks: 2 });
    expect(seen.get('rules')).toContain(RULE);
    expect(seen.get('rules')).not.toContain(DEFECT);
    expect(seen.get('defects')).toContain(DEFECT);
    expect(seen.get('defects')).not.toContain(RULE);
    expect(seen.get('rules')).toContain('BİR KEZ getirildi');
    // The briefing's recall happened before the first task; no task asked Hindsight again.
    expect(recallsAtFirstTask).toBeGreaterThan(0);
    expect(hs.recalls().length).toBe(recallsAtFirstTask);
    // The briefing (company text) is released with the graph; only counts are stored.
    expect(w.app.studio.knowledge!.flow.briefing(graph.id)).toBeNull();
    expect(JSON.stringify(graph)).not.toContain('500 ilan');
  }, 30_000);
  it("a task's own knowledge queries are capped by its budget (#360)", async () => {
    const w = await world(favoriteHindsight());
    const recall = { tool: 'knowledge.recall', args: { query: 'favori ilan sınırı' } };
    w.tasks = { q: [play(w.provider, [recall, recall, { text: 'q-ÇIKTI' }])] };
    w.orchestrator = submit([
      task('q', 'knowledge-analyst', {
        budget: { maxTurns: 10, maxDurationMs: 60_000, maxToolCalls: 10, maxKnowledgeQueries: 1 },
      }),
    ]);
    const sent = await create(w.app, 'bütçeli görev');
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    await settled(w.app, graph0.id, 'completed');
    await idle(w.app, sent.conversation.id);
    const results = w.provider.toolResults.filter((r) => r.tool === 'knowledge.recall');
    expect(results).toHaveLength(2);
    expect(results[0]!.result!.isError).toBeFalsy();
    expect(results[1]!.result).toMatchObject({ isError: true });
    expect(results[1]!.result!.text).toContain('bilgi sorgusu hakkı doldu (1)');
  }, 30_000);

  it("FAZ 8 fix #425: a task's own recall is narrowed to its knowledge areas", async () => {
    const hs = favoriteHindsight();
    const w = await world(hs);
    const outside = {
      tool: 'knowledge.recall',
      args: { query: 'geçmiş favori hataları', areas: ['historical_defects'] },
    };
    const inside = { tool: 'knowledge.recall', args: { query: 'favori ekleme kuralı sınır' } };
    w.tasks = { q: [play(w.provider, [outside, inside, { text: 'q-ÇIKTI' }])] };
    w.orchestrator = submit([
      task('q', 'knowledge-analyst', {
        allowedContext: { ...CONTEXT, knowledgeAreas: ['business_rules'] },
      }),
    ]);
    const sent = await create(w.app, 'alanı sınırlı görev');
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    await settled(w.app, graph0.id, 'completed');
    await idle(w.app, sent.conversation.id);
    const results = w.provider.toolResults.filter((r) => r.tool === 'knowledge.recall');
    expect(results).toHaveLength(2);
    expect(results[0]!.result).toMatchObject({ isError: true });
    expect(results[0]!.result!.text).toContain('yalnız şu bilgi alanlarında sorabilir');
    expect(results[1]!.result!.isError).toBeFalsy();
    // The task's own query asked Hindsight in its area only.
    const own = hs
      .recalls()
      .map((c) => JSON.stringify(c.body))
      .filter((body) => body.includes('kural'));
    expect(own.length).toBeGreaterThan(0);
    for (const body of own) {
      expect(body).toContain('area:business_rules');
      expect(body).not.toContain('area:historical_defects');
    }
  }, 30_000);
});

/* ------------------------------------------------------------------ #381 (K-300) */

const GRAPH_SECRET = 'Gizli-Parola-381';

/** One API case whose request carries the graph's secret (by reference only). */
const secretCase = (label: string): AgentStep[] => [
  {
    tool: 'run.case',
    args: {
      action: 'begin',
      title: `${label} girişli istek`,
      kind: 'api',
      technique: 'positive',
      requirement: 'Oturumlu uç 200 döner',
      expected: '200 döner',
    },
  },
  {
    tool: 'http.request',
    args: {
      description: `${label} oturumlu uç`,
      request: { method: 'GET', url: `/api/login/${label}?p={{secret:PAROLA}}` },
      assertions: [{ type: 'status', expected: 200 }],
    },
  },
  { tool: 'run.case', args: { action: 'end' } },
];

const secretExecutor = (w: World, label: string): Play =>
  play(w.provider, [
    runStart(w, label),
    ...secretCase(label),
    { tool: 'run.finish', args: { summary: `${label} sınandı` } },
    { text: `${label}-BİTTİ` },
  ]);

/** Every row of every table, as text: the secret must be in none of them. */
function databaseText(app: FastifyInstance): string {
  const db = app.studio.database.sqlite;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  return tables
    .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
    .join('\n');
}

describe('FAZ 8 fix #381 (K-300): the tasks of a graph share its secrets', () => {
  it("a task asks for the test account's password; every run of the graph uses it, nobody sees it", async () => {
    const w = await world();
    w.tasks = {
      ui: [
        play(w.provider, [
          {
            tool: 'task.needs_input',
            args: {
              reason: 'Oturum gerekiyor',
              questions: [
                { text: 'Test hesabının parolası', kind: 'secret', secretName: 'PAROLA' },
              ],
              partialOutput: null,
            },
          },
          { text: 'parola istendi' },
        ]),
        secretExecutor(w, 'ui'),
      ],
      api: [secretExecutor(w, 'api')],
    };
    w.orchestrator = submit([
      task('ui', 'api-runner', reads(w)),
      task('api', 'api-runner', { ...reads(w), dependsOn: ['ui'] }),
    ]);
    const sent = await create(w.app, 'oturumlu uçları sına');
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    const waiting = await settled(w.app, graph0.id, 'waiting_for_input');
    await idle(w.app, sent.conversation.id);
    const asked = w.provider.toolResults.find((r) => r.tool === 'task.needs_input')!.result!;
    expect(asked.isError, asked.text).toBeFalsy();
    const questionId = taskIn(waiting, 'ui').questionId!;
    const question = AgentQuestion.parse(
      (await w.app.inject({ method: 'GET', url: `/api/questions/${questionId}` })).json(),
    );
    expect(question.questions[0]).toMatchObject({ kind: 'secret', secretName: 'PAROLA' });

    const answered = await post(w.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: GRAPH_SECRET }],
      clientRequestId: rid(),
    });
    expect(answered.statusCode, answered.body).toBe(200);
    const graph = await settled(w.app, graph0.id, 'completed');
    expect(taskIn(graph, 'ui')).toMatchObject({ status: 'completed', verdict: 'passed' });
    expect(taskIn(graph, 'api')).toMatchObject({ status: 'completed', verdict: 'passed' });

    // Both runs sent the real value to the target: the task that asked and the one after it.
    expect(w.target.hits).toContain(`/api/login/ui?p=${GRAPH_SECRET}`);
    expect(w.target.hits).toContain(`/api/login/api?p=${GRAPH_SECRET}`);
    // The restarted attempt is told THAT it was given, and every task sees the name only.
    expect(w.inputs.get('ui')!.at(-1)).toContain('Gizli girdi verildi: PAROLA');
    expect(w.inputs.get('api')!.at(-1)).toContain('{{secret:PAROLA}}');
    // A task without the password is told to ask for it rather than close its cases blocked.
    expect(w.inputs.get('ui')![0]).toContain("`task.needs_input` ile `kind: 'secret'` olarak iste");
    // The value is nowhere: model input, tool results, events, the database.
    const prompts = [...w.inputs.values()].flat().join('\n');
    expect(prompts).not.toContain(GRAPH_SECRET);
    expect(JSON.stringify(w.provider.toolResults)).not.toContain(GRAPH_SECRET);
    expect(JSON.stringify(w.events)).not.toContain(GRAPH_SECRET);
    expect(databaseText(w.app)).not.toContain(GRAPH_SECRET);
    // The graph is over: its secrets are gone.
    expect(w.app.studio.execution.runs.graphSecretNames(graph.id)).toEqual([]);
  }, 30_000);

  it('a password the user does not have: the asking task goes on, no task of the graph is told to ask again', async () => {
    const w = await world();
    w.tasks = {
      ui: [
        play(w.provider, [
          {
            tool: 'task.needs_input',
            args: {
              reason: 'Oturum gerekiyor',
              questions: [
                { text: 'Test hesabının parolası', kind: 'secret', secretName: 'PAROLA' },
              ],
              partialOutput: null,
            },
          },
          { text: 'parola istendi' },
        ]),
        play(w.provider, [{ text: 'ui-ENGELLİ' }]),
      ],
      api: [play(w.provider, [{ text: 'api-ENGELLİ' }])],
    };
    w.orchestrator = submit([
      task('ui', 'api-runner', reads(w)),
      task('api', 'api-runner', { ...reads(w), dependsOn: ['ui'] }),
    ]);
    const sent = await create(w.app, 'oturumlu uçları sına');
    const graph0 = await onlyGraph(w.app, sent.conversation.id);
    const waiting = await settled(w.app, graph0.id, 'waiting_for_input');
    await idle(w.app, sent.conversation.id);
    const answered = await post(
      w.app,
      `/api/questions/${taskIn(waiting, 'ui').questionId!}/answer`,
      { answers: [{ id: 'q1', declined: true }], clientRequestId: rid() },
    );
    expect(answered.statusCode, answered.body).toBe(200);
    expect(answered.json()).toMatchObject({
      question: { status: 'answered', questions: [{ id: 'q1', declined: true }] },
      userMessageId: null,
      assistantMessageId: null,
    });
    await waitFor(() => w.inputs.get('api') !== undefined);
    expect(w.app.studio.execution.runs.graphSecretNames(graph0.id)).toEqual([]);
    // The restarted attempt reads the answer; the task after it only the graph's note.
    expect(w.inputs.get('ui')!.at(-1)).toContain('Gizli girdi verilmedi: PAROLA');
    expect(w.inputs.get('ui')![0]).not.toContain('kendisinde olmadığını söyledi: PAROLA');
    for (const input of [w.inputs.get('ui')!.at(-1)!, w.inputs.get('api')!.at(-1)!]) {
      expect(input).toContain('kendisinde olmadığını söyledi: PAROLA');
      // The general rule ("ask for the password before you close them blocked") yields to it.
      expect(input).toContain('kullanıcı onu veremeyeceğini söylemediyse');
    }
  }, 30_000);

  it('a secret parked for the conversation reaches every task run of the graph, not only the first', async () => {
    const w = await world();
    w.tasks = { a: [secretExecutor(w, 'a')], b: [secretExecutor(w, 'b')] };
    const first = await createDone(w.app, 'hazırlık');
    const conversationId = first.conversation.id;
    const questionId = randomUUID();
    w.app.studio.database.sqlite
      .prepare(
        `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
         VALUES (?, ?, 'm', 'a', '[]', 'open', ?)`,
      )
      .run(questionId, conversationId, new Date().toISOString());
    await w.app.studio.execution.runs.resumeAfterInput(questionId, [
      { id: 'q1', kind: 'secret', value: GRAPH_SECRET, secretName: 'PAROLA' },
    ]);
    w.orchestrator = submit([
      task('a', 'api-runner', reads(w)),
      task('b', 'api-runner', { ...reads(w), dependsOn: ['a'] }),
    ]);
    await send(w.app, conversationId, 'iki görev');
    const graph0 = await onlyGraph(w.app, conversationId);
    const graph = await settled(w.app, graph0.id, 'completed');
    await idle(w.app, conversationId);
    expect(taskIn(graph, 'a').verdict).toBe('passed');
    expect(taskIn(graph, 'b').verdict).toBe('passed');
    expect(w.target.hits).toContain(`/api/login/a?p=${GRAPH_SECRET}`);
    expect(w.target.hits).toContain(`/api/login/b?p=${GRAPH_SECRET}`);
  }, 30_000);
});
