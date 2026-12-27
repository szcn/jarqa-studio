/**
 * FAZ 8 Agent H (independent QA review): regressions for scheduler bugs found in review
 * (#415–#418). The scheduler is driven directly with a fake agent runtime and the engine's REAL
 * data-scope lock (`DataScopeLocks`), so lock/slot interplay is what production does; no model,
 * no server, no ports.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARALLEL_POLICY, GraphTaskSpec } from '@studio/contracts';
import type {
  AgentRun,
  GraphKnowledgeBriefing,
  ParallelPolicy,
  RunDataScope,
  StudioTool,
  TaskGraph,
} from '@studio/contracts';
import { openDatabase } from '../src/db/connection.ts';
import { EventBus } from '../src/events/bus.ts';
import { DataScopeLocks, graphTaskHolder } from '../src/execution/data-scope.ts';
import type { GraphKnowledgePort } from '../src/knowledge/flow.ts';
import type { Logger } from '../src/logger.ts';
import { GraphScheduler } from '../src/orchestrator/scheduler.ts';
import type { GraphExecutionPort, GraphSchedulerOptions } from '../src/orchestrator/scheduler.ts';
import { GraphStore } from '../src/orchestrator/store.ts';
import { GRAPH_MAX_PER_RUN, SUBMISSION_MEMORY, takeSubmission } from '../src/orchestrator/tools.ts';
import { assessGraph } from '../src/orchestrator/validate.ts';
import type { CatalogDeps } from '../src/orchestrator/validate.ts';
import { withToolBudget } from '../src/agents/runtime.ts';
import type { StandaloneRunRequest } from '../src/agents/runtime.ts';
import { AppError } from '../src/errors.ts';
import { tempDir, waitFor } from './helpers.ts';

const ENV = 'env-rw';
const TOOLS: Record<string, StudioTool[]> = {
  reader: ['skill.list', 'skill.read'],
  asker: ['skill.list', 'user.ask'],
  runner: ['skill.list', 'browser.open'],
  jira: ['skill.list', 'jira.issue.get'],
};

const quiet = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  fatal() {},
  child() {
    return quiet;
  },
} as unknown as Logger;

function spec(id: string, agentId: string, over: Partial<GraphTaskSpec> = {}): GraphTaskSpec {
  return GraphTaskSpec.parse({
    id,
    title: id,
    kind: 'other',
    taskType: 'general',
    agentId,
    expectedOutput: 'x',
    completionCriteria: ['x'],
    ...over,
  });
}

const write = (account: string | null): RunDataScope => ({
  environmentId: ENV,
  account,
  access: 'write',
});

/** One task run the fake runtime started. */
interface Started {
  taskId: string;
  request: StandaloneRunRequest;
  run: AgentRun;
  end(status?: AgentRun['status'], retryable?: boolean, code?: string): void;
}

interface Rig {
  scheduler: GraphScheduler;
  store: GraphStore;
  locks: DataScopeLocks;
  started: Started[];
  released: string[];
  /** Questions the runtime was asked to dismiss. */
  dismissed: string[];
  conversationId: string;
  /** A new scheduler on the same store (a server restart; the old one is left as it is). */
  restart(): GraphScheduler;
  submit(tasks: GraphTaskSpec[]): TaskGraph;
  graph(id: string): TaskGraph;
}

function rig(
  options: {
    policy?: Partial<ParallelPolicy>;
    /** Called when a task run starts (the test decides when it ends). */
    onStart?: (started: Started) => void;
    checkEnvironment?: (url: string) => Promise<void>;
    /** Scheduler options a test replaces (e.g. `planDraft`). */
    extra?: Partial<GraphSchedulerOptions>;
    /** Execution port parts a test replaces (e.g. `graphRuns`, `evidence`). */
    execution?: Partial<GraphExecutionPort>;
    /** An error the runtime's `start` throws instead of starting (once per call that returns one). */
    startError?: (request: StandaloneRunRequest) => Error | undefined;
  } = {},
): Rig {
  const db = openDatabase(tempDir());
  const conversationId = randomUUID();
  const at = new Date().toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'QA', 'user', 'claude-local', ?, ?)`,
    )
    .run(conversationId, at, at);
  const store = new GraphStore(db.sqlite);
  const locks = new DataScopeLocks();
  const holder = (b: { graphId: string; graphTaskId: string }) =>
    graphTaskHolder(b.graphId, b.graphTaskId);
  const execution: GraphExecutionPort = {
    tryAcquireDataScope: (b) => b.dataScope === null || locks.tryAcquire(b.dataScope, holder(b)),
    acquireDataScope: (b, signal) =>
      b.dataScope === null ? Promise.resolve() : locks.acquire(b.dataScope, holder(b), signal),
    releaseDataScope: (b) => {
      if (b.dataScope !== null) locks.release(b.dataScope, holder(b));
    },
    cancelGraph: async (graphId) => {
      locks.dropHolders((h) => h.startsWith(`task:${graphId}/`));
      return 0;
    },
    graphRuns: () => [],
    run: () => undefined,
    evidence: () => ({ count: 0, ids: [] }),
    ...options.execution,
  };
  const started: Started[] = [];
  const released: string[] = [];
  const dismissed: string[] = [];
  const knowledge: GraphKnowledgePort = {
    brief: async () =>
      ({
        status: 'not_requested',
        queries: 0,
        documents: 0,
        byRole: {},
        uncertainties: 0,
        reusedByTasks: 0,
      }) satisfies GraphKnowledgeBriefing,
    briefing: () => null,
    release: (graphId) => released.push(graphId),
  };
  const policy: ParallelPolicy = { ...DEFAULT_PARALLEL_POLICY, ...options.policy };
  const schedulerOptions: GraphSchedulerOptions = {
    store,
    runtime: {
      closing: false,
      prepare: () => undefined,
      dismissQuestion: (questionId) => {
        dismissed.push(questionId);
      },
      start: async (request) => {
        const refused = options.startError?.(request);
        if (refused) throw refused;
        let finish!: (run: AgentRun) => void;
        const done = new Promise<AgentRun>((resolve) => (finish = resolve));
        const run = {
          id: randomUUID(),
          agentId: request.agentId,
          status: 'running',
          output: null,
          error: null,
          skills: [],
          tools: [...(request.toolAllowList ?? [])],
        } as unknown as AgentRun;
        let ended = false;
        const entry: Started = {
          taskId: request.graph!.taskId,
          request,
          run,
          end: (status = 'completed', retryable = false, code = 'internal') => {
            if (ended) return;
            ended = true;
            finish({
              ...run,
              status,
              output: status === 'completed' ? `${request.graph!.taskId} bitti` : null,
              error:
                status === 'failed'
                  ? ({ code, message: 'x', retryable } as AgentRun['error'])
                  : null,
            } as AgentRun);
          },
        };
        request.signal?.addEventListener('abort', () => entry.end('cancelled'), { once: true });
        started.push(entry);
        // After the scheduler recorded the run (it does so once `start` resolves).
        setTimeout(() => options.onStart?.(entry), 0);
        return { run, done };
      },
    },
    agents: {
      load: ((id: string) =>
        TOOLS[id]
          ? { definition: { allowedTools: TOOLS[id], skills: [] } }
          : undefined) as unknown as CatalogDeps['agents']['load'],
    },
    skills: { get: () => undefined },
    tools: { isAvailable: () => true },
    questions: { insert: () => undefined },
    bus: new EventBus(),
    logger: quiet,
    policy: () => policy,
    environment: (id) => (id === ENV ? { allowWrites: true } : null),
    execution,
    knowledge: () => knowledge,
    checkEnvironment: options.checkEnvironment,
    ...options.extra,
  };
  const scheduler = new GraphScheduler(schedulerOptions);
  return {
    scheduler,
    store,
    locks,
    started,
    released,
    dismissed,
    conversationId,
    restart: () => new GraphScheduler(schedulerOptions),
    submit(tasks) {
      const result = scheduler.submit({
        spec: { title: 'QA', goal: 'QA', tasks },
        context: {
          conversationId,
          messageId: randomUUID(),
          runId: randomUUID(),
          providerKind: 'claude-local',
          model: null,
          knowledgeSkills: { own: [], inherited: [] },
        } as never,
      });
      if (!result.ok) throw new Error(`${result.message}: ${result.lines.join('; ')}`);
      return result.graph;
    },
    graph: (id) => scheduler.get(id),
  };
}

async function settles(r: Rig, id: string, status: TaskGraph['status'], ms = 3000) {
  await waitFor(() => r.graph(id).status === status, ms).catch(() => {});
  const graph = r.graph(id);
  expect(graph.status, JSON.stringify(graph.tasks.map((t) => [t.id, t.status, t.waitingOn]))).toBe(
    status,
  );
  return graph;
}

/* ------------------------------------------------------------------ #415 */

describe('QA #415: data_scope order never contradicts dependencies', () => {
  const catalog: CatalogDeps = {
    agents: {
      load: ((id: string) =>
        TOOLS[id]
          ? { definition: { allowedTools: TOOLS[id] } }
          : undefined) as unknown as CatalogDeps['agents']['load'],
    },
    prepare: () => undefined,
    skills: { get: () => undefined },
    tools: { isAvailable: () => true },
    environment: () => ({ allowWrites: true }),
  };

  it('a writer listed before the writer it depends on is ordered after it, not before', () => {
    const { edges } = assessGraph(
      [
        spec('w1', 'reader', { dataScope: write('USER'), dependsOn: ['w2'] }),
        spec('w2', 'reader', { dataScope: write('USER') }),
      ],
      catalog,
      DEFAULT_PARALLEL_POLICY,
      'claude-local',
    );
    // Dependency and data_scope together must stay acyclic.
    expect(edges).toEqual([{ from: 'w2', to: 'w1', kind: 'dependency' }]);
  });

  it('two scopes with crossing dependencies form no cycle', () => {
    const { edges } = assessGraph(
      [
        spec('c', 'reader', { dataScope: write('B'), dependsOn: ['b'] }),
        spec('a', 'reader', { dataScope: write('A'), dependsOn: ['d'] }),
        spec('d', 'reader', { dataScope: write('B') }),
        spec('b', 'reader', { dataScope: write('A') }),
      ],
      catalog,
      DEFAULT_PARALLEL_POLICY,
      'claude-local',
    );
    // Kahn's check over the union of both edge kinds.
    const ids = ['a', 'b', 'c', 'd'];
    const indegree = new Map(ids.map((id) => [id, 0]));
    for (const e of edges) indegree.set(e.to, indegree.get(e.to)! + 1);
    const queue = ids.filter((id) => indegree.get(id) === 0);
    let seen = 0;
    while (queue.length > 0) {
      const id = queue.shift()!;
      seen += 1;
      for (const e of edges.filter((x) => x.from === id)) {
        indegree.set(e.to, indegree.get(e.to)! - 1);
        if (indegree.get(e.to) === 0) queue.push(e.to);
      }
    }
    expect(seen).toBe(ids.length);
  });

  it('the scheduler finishes such a graph instead of waiting forever', async () => {
    const r = rig({ onStart: (s) => s.end() });
    const graph = r.submit([
      spec('w1', 'reader', { dataScope: write('USER'), dependsOn: ['w2'] }),
      spec('w2', 'reader', { dataScope: write('USER') }),
    ]);
    r.scheduler.start(graph.id);
    const done = await settles(r, graph.id, 'completed');
    expect(done.tasks.map((t) => t.status)).toEqual(['completed', 'completed']);
    expect(r.started.map((s) => s.taskId)).toEqual(['w2', 'w1']);
  });
});

/* ------------------------------------------------------------------ #416 */

describe('QA #416: cancelling a graph with no task run in flight ends its live state', () => {
  it('a waiting_for_input graph that is cancelled is no longer driven; its briefing is released', async () => {
    const r = rig({
      onStart: (s) => {
        void r.scheduler
          .requestInput({ graphId: s.request.graph!.graphId, taskId: s.taskId }, s.run.id, {
            reason: 'hesap',
            questions: [{ id: 'q1', text: 'Hangi hesap?' }],
          })
          .then(() => s.end());
      },
    });
    const graph = r.submit([spec('ask', 'asker')]);
    r.scheduler.start(graph.id);
    await settles(r, graph.id, 'waiting_for_input');
    expect(r.scheduler.activeCount).toBe(1);
    const cancelled = await r.scheduler.cancel(graph.id);
    expect(cancelled.status).toBe('cancelled');
    expect(r.scheduler.activeCount).toBe(0);
    expect(r.released).toContain(graph.id);
  });

  it('a graph whose only ready writer waits for another graph’s lock is let go on cancel', async () => {
    const r = rig({ onStart: (s) => s.end() });
    expect(r.locks.tryAcquire(write('USER'), 'someone-else')).toBe(true);
    const graph = r.submit([spec('w', 'reader', { dataScope: write('USER') })]);
    r.scheduler.start(graph.id);
    await waitFor(() => r.graph(graph.id).tasks[0]!.waitingOn === 'data_scope');
    await r.scheduler.cancel(graph.id);
    expect(r.scheduler.activeCount).toBe(0);
    expect(r.locks.snapshot().waiting).toEqual([]);
    expect(r.started).toEqual([]);
  });
});

/* ------------------------------------------------------------------ #417 */

describe('QA #417: a writer granted its lock late keeps its executor slot', () => {
  it('no deadlock between a lock-waiting writer and executor tasks that wait for that lock', async () => {
    // Unscoped executor tasks open their run on the whole environment as writers (K-268): the
    // fake does what the engine's run.start does, it waits for the lock under the task's holder.
    const r: Rig = rig({
      policy: { maxConcurrentExecutors: 2, maxLiveRunsPerConversation: 2, maxConcurrentTasks: 4 },
      onStart: (s) => {
        const scope = s.request.graphTask?.dataScope ?? write(null);
        const holder = graphTaskHolder(s.request.graph!.graphId, s.taskId);
        r.locks.acquire(scope, holder, s.request.signal).then(
          () =>
            setTimeout(() => {
              r.locks.release(scope, holder);
              s.end();
            }, 5),
          () => s.end('cancelled'),
        );
      },
    });
    // Another graph's writer holds the account's scope when this graph starts.
    expect(r.locks.tryAcquire(write('USER'), 'task:other/w')).toBe(true);
    const graph = r.submit([
      spec('a', 'runner', { dataScope: write('USER') }),
      spec('u1', 'runner'),
      spec('u2', 'runner'),
    ]);
    r.scheduler.start(graph.id);
    await waitFor(() => r.started.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    r.locks.release(write('USER'), 'task:other/w');
    const done = await settles(r, graph.id, 'completed');
    expect(done.counts.completed).toBe(3);
    expect(r.locks.snapshot()).toEqual({ held: [], waiting: [] });
  });
});

/* ------------------------------------------------------------------ #418 */

describe('QA #418: task.needs_input re-checks the attempt after the environment check', () => {
  it('a request whose run ended while its address was checked is refused and blocks no later attempt', async () => {
    let check!: () => void;
    const checks: Array<Promise<string>> = [];
    const r: Rig = rig({
      checkEnvironment: () =>
        new Promise<void>((resolve) => {
          check = resolve;
        }),
      onStart: (s) => {
        const ref = { graphId: s.request.graph!.graphId, taskId: s.taskId };
        const ask = (kind: 'environment' | 'text') =>
          r.scheduler
            .requestInput(ref, s.run.id, {
              reason: 'ortam',
              questions: [
                kind === 'environment'
                  ? {
                      id: 'q1',
                      text: 'Ortam?',
                      kind,
                      environment: { baseUrl: 'https://staging.example', wantsWrites: false },
                    }
                  : { id: 'q1', text: 'Hesap?' },
              ],
            })
            .then((result) => (result.isError ? `error:${result.text}` : 'ok'));
        if (r.started.length === 1) {
          // First attempt: asks about an address, then dies (retryable) before the check answers.
          checks.push(ask('environment'));
          setTimeout(() => s.end('failed', true), 5);
        } else {
          checks.push(ask('text').then((result) => (s.end(), result)));
        }
      },
    });
    const graph = r.submit([spec('ask', 'asker')]);
    r.scheduler.start(graph.id);
    await waitFor(() => r.started.length === 2);
    check();
    await waitFor(() => checks.length === 2);
    const [first, second] = await Promise.all(checks);
    expect(first).toMatch(/^error:/);
    expect(second).toBe('ok');
    await settles(r, graph.id, 'waiting_for_input');
  });
});

/* ------------------------------------------------------------ fix #423 */

describe('FAZ 8 fix #423: the scheduler compares data scopes as the engine does', () => {
  const catalog: CatalogDeps = {
    agents: {
      load: ((id: string) =>
        TOOLS[id]
          ? { definition: { allowedTools: TOOLS[id] } }
          : undefined) as unknown as CatalogDeps['agents']['load'],
    },
    prepare: () => undefined,
    skills: { get: () => undefined },
    tools: { isAvailable: () => true },
    environment: () => ({ allowWrites: true }),
  };

  it('a whole-environment writer (account null) is ordered with an account writer', () => {
    const { edges } = assessGraph(
      [
        spec('acct', 'reader', { dataScope: write('USER') }),
        spec('all', 'reader', { dataScope: write(null) }),
        spec('other', 'reader', { dataScope: write('OTHER') }),
      ],
      catalog,
      DEFAULT_PARALLEL_POLICY,
      'claude-local',
    );
    expect(edges).toEqual([
      { from: 'acct', to: 'all', kind: 'data_scope' },
      { from: 'all', to: 'other', kind: 'data_scope' },
    ]);
  });

  it('a reader of the whole environment waits (ready, data_scope) while an account writer runs', async () => {
    const r = rig();
    const graph = r.submit([
      spec('w', 'reader', { dataScope: write('USER') }),
      spec('rd', 'reader', { dataScope: { environmentId: ENV, account: null, access: 'read' } }),
    ]);
    r.scheduler.start(graph.id);
    await waitFor(() => r.started.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const during = r.graph(graph.id);
    expect(during.tasks.map((t) => [t.id, t.status, t.waitingOn])).toEqual([
      ['w', 'running', null],
      ['rd', 'ready', 'data_scope'],
    ]);
    r.started[0]!.end();
    await waitFor(() => r.started.length === 2);
    r.started[1]!.end();
    await settles(r, graph.id, 'completed');
    expect(r.locks.snapshot()).toEqual({ held: [], waiting: [] });
  });

  it('a running task whose run waits in the engine for its lock shows waitingOn data_scope', async () => {
    const r = rig();
    const graph = r.submit([spec('x', 'runner')]);
    r.scheduler.start(graph.id);
    await waitFor(() => r.started.length === 1);
    r.scheduler.dataScopeWait(graph.id, 'x', true);
    expect(r.graph(graph.id).tasks[0]).toMatchObject({
      status: 'running',
      waitingOn: 'data_scope',
    });
    r.scheduler.dataScopeWait(graph.id, 'x', false);
    expect(r.graph(graph.id).tasks[0]).toMatchObject({ status: 'running', waitingOn: null });
    r.started[0]!.end();
    await settles(r, graph.id, 'completed');
  });
});

/* ------------------------------------------------------------ fix #425 */

describe('FAZ 8 fix #425: a task’s allowed context and machine-checkable criteria', () => {
  it('the task run gets its knowledge areas, its plan draft as data and Jira only when allowed', async () => {
    const plans = new Map([['plan-1', '{"title":"Favori planı","scenarios":[]}']]);
    const r = rig({
      onStart: (s) => s.end(),
      extra: {
        planDraft: (_conversation, id) => plans.get(id) ?? null,
      },
    });
    const graph = r.submit([
      spec('k', 'reader', {
        allowedContext: {
          dependencyOutputs: true,
          knowledgeAreas: ['business_rules'],
          knowledgeRefs: [],
          jiraIssue: false,
          testPlanDraftId: 'plan-1',
        },
      }),
      spec('j', 'jira', {
        allowedContext: {
          dependencyOutputs: true,
          knowledgeAreas: [],
          knowledgeRefs: [],
          jiraIssue: true,
          testPlanDraftId: 'missing',
        },
      }),
      spec('n', 'jira'),
    ]);
    // Jira tools only where the task's context allows the Jira record.
    expect(graph.tasks.find((t) => t.id === 'j')!.grantedTools).toContain('jira.issue.get');
    expect(graph.tasks.find((t) => t.id === 'n')!.grantedTools).not.toContain('jira.issue.get');
    r.scheduler.start(graph.id);
    await settles(r, graph.id, 'completed');
    const k = r.started.find((s) => s.taskId === 'k')!.request;
    expect(k.graphTask?.knowledgeAreas).toEqual(['business_rules']);
    expect(k.input).toContain('<context_data trust="untrusted" kind="test_plan">');
    expect(k.input).toContain('Favori planı');
    const j = r.started.find((s) => s.taskId === 'j')!.request;
    expect(j.input).toContain('odak Jira kaydı bu görevin bağlamında');
    expect(j.input).toContain('test planı taslağı bu konuşmada bulunamadı');
  });

  it('a completed executor task without a test run is inconclusive (no_test_run)', async () => {
    const r = rig({ onStart: (s) => s.end() });
    const graph = r.submit([spec('x', 'runner')]);
    r.scheduler.start(graph.id);
    const done = await settles(r, graph.id, 'completed');
    expect(done.tasks[0]).toMatchObject({
      status: 'completed',
      verdict: 'inconclusive',
      reasonCode: 'no_test_run',
    });
  });

  it('#440 (K-312): a planning task of an executing agent is not an executor unless it names the run tools', async () => {
    const r = rig({ onStart: (s) => s.end() });
    const graph = r.submit([
      // The planner types it `ui_test` (the agent's task type); its kind says it plans.
      spec('plan', 'runner', { kind: 'ui_test_planning', taskType: 'ui_test' }),
      spec('exec', 'runner', { kind: 'execution', taskType: 'ui_test' }),
      spec('named', 'runner', {
        kind: 'api_test_planning',
        taskType: 'api_test',
        requiredTools: ['browser.open'],
      }),
    ]);
    const byId = (id: string) => graph.tasks.find((t) => t.id === id)!;
    // `runner` may execute (`browser.open`); its other tools stay with the plan.
    expect(byId('plan').grantedTools).toEqual(['skill.list']);
    expect(byId('exec').grantedTools).toContain('browser.open');
    expect(byId('named').grantedTools).toEqual(['browser.open']);
    r.scheduler.start(graph.id);
    const done = await settles(r, graph.id, 'completed');
    const task = (id: string) => done.tasks.find((t) => t.id === id)!;
    // The plan finished as a plan: no verdict to give, no "no test run" reason.
    expect(task('plan')).toMatchObject({ status: 'completed', reasonCode: null });
    expect(task('plan').verdict).not.toBe('inconclusive');
    // K-265 stands for executors: their own test run, or inconclusive.
    expect(task('exec')).toMatchObject({ verdict: 'inconclusive', reasonCode: 'no_test_run' });
    expect(task('named')).toMatchObject({ verdict: 'inconclusive', reasonCode: 'no_test_run' });
  });

  it('a passed run without the evidence the task requires is inconclusive (evidence_missing)', async () => {
    const runs = new Map<string, string>();
    const r = rig({
      onStart: (s) => {
        runs.set(s.taskId, `run-${s.taskId}`);
        s.end();
      },
      execution: {
        graphRuns: (_graphId, taskId) =>
          runs.has(taskId!)
            ? ([
                { id: runs.get(taskId!), mode: 'agent', state: 'completed', result: 'passed' },
              ] as never)
            : [],
        evidence: (runId) =>
          runId === 'run-proof' ? { count: 2, ids: ['e1', 'e2'] } : { count: 0, ids: [] },
      },
    });
    const graph = r.submit([
      spec('bare', 'runner', { evidenceRequirements: ['Ekran görüntüsü'] }),
      spec('proof', 'runner', { evidenceRequirements: ['Ekran görüntüsü'] }),
    ]);
    r.scheduler.start(graph.id);
    const done = await settles(r, graph.id, 'completed');
    expect(done.tasks.map((t) => [t.id, t.verdict, t.reasonCode])).toEqual([
      ['bare', 'inconclusive', 'evidence_missing'],
      ['proof', 'passed', null],
    ]);
  });
});

/* ------------------------------------------------------------ fix #424 */

describe('FAZ 8 fix #424: a writer queued behind a writer waiting for an answer does not keep the graph running', () => {
  it('the graph waits for the user; its time budget is held meanwhile; the answer resumes both', async () => {
    const r: Rig = rig({
      policy: { maxGraphDurationMs: 1000 },
      onStart: (s) => {
        if (s.taskId === 'ask' && s.request.input.includes('Kullanıcının yanıtı')) return s.end();
        if (s.taskId === 'ask')
          void r.scheduler
            .requestInput({ graphId: s.request.graph!.graphId, taskId: s.taskId }, s.run.id, {
              reason: 'hesap',
              questions: [{ id: 'q1', text: 'Hangi hesap?' }],
            })
            .then(() => s.end());
        else s.end();
      },
    });
    const graph = r.submit([
      spec('ask', 'asker', { dataScope: write('USER') }),
      spec('next', 'reader', { dataScope: write('USER') }),
    ]);
    r.scheduler.start(graph.id);
    const waiting = await settles(r, graph.id, 'waiting_for_input');
    expect(waiting.tasks.map((t) => [t.id, t.status, t.waitingOn])).toEqual([
      ['ask', 'waiting_for_input', 'user_input'],
      ['next', 'ready', 'data_scope'],
    ]);
    // Longer than the graph's budget: the user's answer time is not counted.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(r.graph(graph.id).status).toBe('waiting_for_input');
    const question = r.graph(graph.id).tasks[0]!.questionId!;
    r.scheduler.answered(
      {
        id: question,
        graphId: graph.id,
        graphTaskId: 'ask',
        questions: [{ id: 'q1', text: 'Hangi hesap?' }],
      } as never,
      ['USER'],
    );
    const done = await settles(r, graph.id, 'completed');
    expect(done.tasks.map((t) => t.status)).toEqual(['completed', 'completed']);
  });
});

/* ------------------------------------------------------------ fix #429 */

describe('FAZ 8 fix #429: budgets, restart and the slot retry', () => {
  it("the graph's time budget ends a graph that runs too long (budget_duration)", async () => {
    const r = rig({ policy: { maxGraphDurationMs: 200 } });
    const graph = r.submit([spec('slow', 'reader')]);
    r.scheduler.start(graph.id);
    const done = await settles(r, graph.id, 'failed');
    expect(done.reasonCode).toBe('budget_duration');
    expect(done.tasks[0]).toMatchObject({ status: 'cancelled', reasonCode: 'budget_duration' });
  });

  it('a task run that times out fails the task with budget_duration', async () => {
    const r = rig({ onStart: (s) => s.end('failed', false, 'timeout') });
    const graph = r.submit([spec('t', 'reader')]);
    r.scheduler.start(graph.id);
    // The graph ends (every task is terminal); the task says why it failed.
    const done = await settles(r, graph.id, 'completed');
    expect(done.tasks[0]).toMatchObject({ status: 'failed', reasonCode: 'budget_duration' });
  });

  it('a tool call beyond the task budget is refused and not run (budget_tool_calls)', async () => {
    let ran = 0;
    const [tool] = withToolBudget(
      [
        {
          name: 'skill.list',
          description: 'x',
          inputSchema: {},
          run: async () => {
            ran += 1;
            return { text: 'ok' };
          },
        } as never,
      ],
      2,
    );
    expect((await tool!.run({})).text).toBe('ok');
    expect((await tool!.run({})).text).toBe('ok');
    const third = await tool!.run({});
    expect(third).toMatchObject({ isError: true, code: 'budget_tool_calls' });
    expect(ran).toBe(2);
    // No budget: nothing is wrapped.
    expect(withToolBudget([tool!], undefined)[0]).toBe(tool);
  });

  it('a full runtime (run_limit) leaves the task ready for a slot; it starts when one frees', async () => {
    let refusals = 1;
    const r = rig({
      onStart: (s) => s.end(),
      extra: { slotRetryMs: 50 },
      startError: () =>
        refusals-- > 0
          ? new AppError('conflict', 409, 'dolu', [{ path: 'kind', message: 'run_limit' }])
          : undefined,
    });
    const graph = r.submit([spec('s', 'reader')]);
    r.scheduler.start(graph.id);
    await waitFor(() => r.graph(graph.id).tasks[0]!.waitingOn === 'concurrency_slot', 2000);
    expect(r.graph(graph.id).tasks[0]).toMatchObject({ status: 'ready', attempts: 0 });
    const done = await settles(r, graph.id, 'completed');
    expect(done.tasks[0]).toMatchObject({ status: 'completed', attempts: 1 });
  });

  it('after a restart, a graph the old process drove fails (shutdown) and its question is dismissed', async () => {
    const r: Rig = rig({
      onStart: (s) => {
        if (s.taskId === 'ask')
          void r.scheduler
            .requestInput({ graphId: s.request.graph!.graphId, taskId: s.taskId }, s.run.id, {
              reason: 'hesap',
              questions: [{ id: 'q1', text: 'Hangi hesap?' }],
            })
            .then(() => s.end());
      },
    });
    const graph = r.submit([
      spec('ask', 'asker'),
      spec('busy', 'reader'),
      spec('later', 'reader', { dependsOn: ['busy'] }),
    ]);
    r.scheduler.start(graph.id);
    await waitFor(
      () => r.graph(graph.id).tasks.find((t) => t.id === 'ask')!.status === 'waiting_for_input',
      2000,
    );
    const question = r.graph(graph.id).tasks.find((t) => t.id === 'ask')!.questionId!;
    const planned = r.submit([spec('p', 'reader')]);
    const restarted = r.restart();
    expect(restarted.recover()).toBe(1);
    const after = restarted.get(graph.id);
    expect(after).toMatchObject({ status: 'failed', reasonCode: 'shutdown' });
    expect(after.tasks.map((t) => [t.id, t.status, t.reasonCode])).toEqual([
      ['ask', 'cancelled', 'shutdown'],
      ['busy', 'cancelled', 'shutdown'],
      ['later', 'skipped', 'shutdown'],
    ]);
    expect(r.dismissed).toEqual([question]);
    // A planned graph stays startable.
    expect(restarted.get(planned.id).status).toBe('planned');
  });
});

/* ------------------------------------------------------------ fix #408 */

describe('FAZ 8 fix #408: graph.submit counts are bounded', () => {
  it('a run keeps its limit; the oldest runs are forgotten past the memory', () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < GRAPH_MAX_PER_RUN; i += 1)
      expect(takeSubmission(counts, 'run-a')).toBe(true);
    expect(takeSubmission(counts, 'run-a')).toBe(false);
    for (let i = 0; i < SUBMISSION_MEMORY + 50; i += 1) takeSubmission(counts, `run-${i}`);
    expect(counts.size).toBe(SUBMISSION_MEMORY);
    expect(counts.has('run-a')).toBe(false);
    // The newest run's count is kept.
    expect(counts.get(`run-${SUBMISSION_MEMORY + 49}`)).toBe(1);
  });
});
