/**
 * FAZ 8 §6 package B (K-252): intelligent agent selection. Deterministic rationale, verified past
 * performance (counts from seeded runs), selection mode, the user's override (selection and graph
 * task), the new task types' capabilities and expert roles, and the routes. Scripted provider
 * only; the new expert agents are fixtures here (their library files arrive with package F).
 */
import { describe, expect, it } from 'vitest';
import {
  AgentPerformance,
  AgentSelectionRationale,
  EXPERT_ROLES,
  GraphListResponse,
  TaskGraph,
  TaskSelection,
} from '@studio/contracts';
import type { AgentSummary, ProviderKind, StudioTool } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import type BetterSqlite3 from 'better-sqlite3';
import {
  computeSignals,
  expertAgentsFor,
  selectionMode,
  TASK_CAPABILITIES,
  TASK_EXPERT_ROLES,
} from '../src/agents/orchestration.ts';
import type { SelectionOutput } from '../src/agents/orchestration.ts';
import { AgentHistory } from '../src/agents/performance.ts';
import { buildRationale } from '../src/agents/selection-rationale.ts';
import type { RationaleDeps, RationaleInput } from '../src/agents/selection-rationale.ts';
import type { LoadedSkill } from '../src/agents/ports.ts';
import type { TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, agentOf, FIXTURE_SKILLS } from './agent-helpers.ts';
import { skillMd } from './skill-fixtures.ts';
import { createDone, expectApiError, idle, post, rid, send } from './chat-helpers.ts';
import { agentScript, ScriptedProvider } from './fake-provider.ts';
import type { AgentStep } from './fake-provider.ts';

/* ------------------------------------------------------------------ fixtures */

const AGENTS: Record<string, string> = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: ['agent.list', 'agent.run', 'graph.submit', 'user.ask', 'plan.submit'],
    capabilities: ['orchestration', 'task_understanding'],
    tasks: ['general'],
  }),
  'ui-test-expert': agentMd('ui-test-expert', {
    title: 'UI Test Expert',
    tools: ['skill.list', 'skill.read', 'user.ask', 'browser.open'],
    skills: ['form-validation'],
    capabilities: ['ui_testing', 'test_design'],
    tasks: ['ui_test'],
  }),
  'api-test-expert': agentMd('api-test-expert', {
    title: 'API Test Expert',
    tools: ['skill.list', 'skill.read', 'http.request'],
    capabilities: ['api_testing'],
    tasks: ['api_test'],
  }),
  // FAZ 8 package F ships these three; here they are synthetic fixtures with the same ids.
  'business-domain-expert': agentMd('business-domain-expert', {
    title: 'Business Domain Expert',
    tools: ['skill.list', 'skill.read'],
    capabilities: ['domain_knowledge', 'requirement_analysis'],
    tasks: ['business_rule_analysis'],
  }),
  'historical-defect-analyst': agentMd('historical-defect-analyst', {
    title: 'Historical Defect Analyst',
    tools: ['skill.list', 'skill.read', 'user.ask'],
    capabilities: ['defect_history_analysis', 'risk_analysis'],
    tasks: ['regression_analysis'],
  }),
  'impact-analysis-agent': agentMd('impact-analysis-agent', {
    title: 'Impact Analysis Agent',
    tools: ['skill.list', 'skill.read'],
    capabilities: ['impact_analysis', 'risk_analysis'],
    tasks: ['impact_analysis'],
  }),
  'off-agent': agentMd('off-agent', { title: 'Off', status: 'disabled' }),
};

const SKILLS: Record<string, string> = {
  ...FIXTURE_SKILLS,
  'defect-history': skillMd('defect-history', {
    title: 'Defect History',
    body: 'Geçmiş hataları regresyon adayı olarak listele.',
    extra:
      '  studio-task-types: "regression_analysis"\n  studio-required-capabilities: "defect_history_analysis"\n',
  }),
};

const TASK = 'Favori ekranını test et; geçmiş hataları regresyon kapsamına ekle';

function selectionOutput(overrides: Partial<SelectionOutput> = {}): SelectionOutput {
  return {
    taskType: 'ui_test',
    domain: 'web-ui',
    summary: 'Favori ekranı ve geçmiş hatalar.',
    agents: [
      { id: 'ui-test-expert', reason: 'Ekran testleri', responsibility: 'Ekranı sınar' },
      {
        id: 'historical-defect-analyst',
        reason: 'Geçmiş hatalar',
        responsibility: 'Regresyon adaylarını çıkarır',
      },
    ],
    skills: [
      { name: 'form-validation', reason: 'Form kuralları', agents: ['ui-test-expert'] },
      { name: 'defect-history', reason: 'Geçmiş', agents: ['historical-defect-analyst'] },
    ],
    missingCapabilities: [],
    missingSkills: [],
    steps: [
      {
        title: 'Regresyon adaylarını çıkar',
        agentId: 'historical-defect-analyst',
        executability: 'ready',
        execution: 'none',
        note: null,
      },
      {
        title: 'Ekran senaryolarını tasarla',
        agentId: 'ui-test-expert',
        executability: 'ready',
        execution: 'none',
        note: null,
      },
    ],
    requiredInformation: [],
    ...overrides,
  };
}

const graphTask = (id: string, agentId: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Görev ${id}`,
  kind: 'other',
  taskType: 'general',
  agentId,
  expectedOutput: 'Kısa özet',
  completionCriteria: ['Özet yazıldı'],
  ...over,
});

/**
 * One provider for both halves: structured selection calls get `selections` in order; the
 * orchestrator's conversation turn that says "planla" submits `graph`; anything else echoes.
 */
function script(provider: ScriptedProvider, selections: unknown[], graph?: object): void {
  let selection = 0;
  provider.script = (input: TurnInput, call) => {
    if (input.profile?.outputSchema !== undefined) {
      const value = selections[selection++];
      return agentScript(
        provider,
        value === undefined ? [{ text: 'yapı yok' }] : [{ structured: value }],
      )(input, call);
    }
    if (graph && agentOf(input) === 'qa-orchestrator' && input.prompt.includes('planla')) {
      const steps: AgentStep[] = [
        { tool: 'graph.submit', args: { graph, start: false } },
        { text: 'planlandı' },
      ];
      return agentScript(provider, steps)(input, call);
    }
    return provider.echo(input);
  };
}

async function world(selections: unknown[] = [], graph?: object) {
  const provider = new ScriptedProvider();
  script(provider, selections, graph);
  const built = await agentChat({ provider, agents: AGENTS, skills: SKILLS });
  return { ...built, provider };
}

function sqliteOf(app: FastifyInstance): BetterSqlite3.Database {
  return app.studio.database.sqlite;
}

async function selectIn(app: FastifyInstance, conversationId?: string): Promise<TaskSelection> {
  const res = await post(app, '/api/orchestration/select', {
    task: TASK,
    ...(conversationId ? { conversationId } : {}),
  });
  expect(res.statusCode, res.body).toBe(200);
  return TaskSelection.parse(res.json());
}

/* --------------------------------------------------------------- seeding */

function seedAgentRun(
  sqlite: BetterSqlite3.Database,
  agentId: string,
  status: string,
  startedAt: string,
  finishedAt: string | null,
): void {
  sqlite
    .prepare(
      `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, task_type, input, status,
         provider_kind, started_at, finished_at)
       VALUES (?, ?, ?, 1, 'general', 'girdi', ?, 'claude-local', ?, ?)`,
    )
    .run(rid(), agentId, agentId, status, startedAt, finishedAt);
}

function seedTestRun(sqlite: BetterSqlite3.Database, id: string): void {
  sqlite
    .prepare(
      `INSERT INTO test_runs (id, title, task, mode, state, environment_json, browser_json,
         limits_json, created_at)
       VALUES (?, 'Koşu', 'görev', 'agent', 'completed', '{}', '{}', '{}', '2026-11-01T10:00:00.000Z')`,
    )
    .run(id);
}

let caseIndex = 0;
function seedCase(
  sqlite: BetterSqlite3.Database,
  runId: string,
  agentId: string,
  result: string | null,
  extra: { retracted?: boolean; replayOf?: string } = {},
): string {
  const id = rid();
  sqlite
    .prepare(
      `INSERT INTO test_cases (id, run_id, idx, title, kind, technique, expected, state, result,
         agent_id, verification_json, source_case_id, started_at)
       VALUES (?, ?, ?, 'Test', 'ui', 'positive', 'olur', 'finished', ?, ?, ?, ?, '2026-11-02T09:00:00.000Z')`,
    )
    .run(
      id,
      runId,
      caseIndex++,
      result,
      agentId,
      extra.retracted ? JSON.stringify({ classification: 'test_error' }) : null,
      extra.replayOf ?? null,
    );
  return id;
}

/** Package F's table (0018), created here when this branch does not have it yet. */
function ensureReviewTable(sqlite: BetterSqlite3.Database): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS review_reports (
    id TEXT PRIMARY KEY, test_run_id TEXT NOT NULL, conversation_id TEXT, graph_id TEXT,
    graph_task_id TEXT, reviewer_agent_id TEXT NOT NULL, reviewer_agent_run_id TEXT,
    round INTEGER NOT NULL, status TEXT NOT NULL, verdict TEXT, client_request_id TEXT,
    report_json TEXT NOT NULL, created_at TEXT NOT NULL, submitted_at TEXT, updated_at TEXT NOT NULL)`);
}

function seedReview(
  sqlite: BetterSqlite3.Database,
  runId: string,
  round: number,
  status: string,
  cases: Array<{ caseId: string; verdict: string }>,
): void {
  const at = `2026-11-03T10:0${round}:00.000Z`;
  sqlite
    .prepare(
      `INSERT INTO review_reports (id, test_run_id, reviewer_agent_id, round, status, report_json,
         created_at, updated_at)
       VALUES (?, ?, 'qa-reviewer', ?, ?, ?, ?, ?)`,
    )
    .run(rid(), runId, round, status, JSON.stringify({ cases }), at, at);
}

/* ------------------------------------------------------------- rationale (pure) */

function summaryOf(over: Partial<AgentSummary>): AgentSummary {
  return {
    id: 'ajan',
    name: 'Ajan',
    description: 'd',
    role: 'r',
    expertise: [],
    capabilities: [],
    supportedTasks: [],
    allowedTools: [],
    skills: [],
    provider: null,
    model: null,
    inputs: [],
    outputFormat: [],
    qualityCriteria: [],
    evidenceRequirements: [],
    limits: { maxTurns: 10, maxDurationMs: 60_000 },
    version: '1.0.0',
    status: 'enabled',
    source: 'builtin',
    valid: true,
    errorCount: 0,
    warningCount: 0,
    revision: 1,
    unavailableTools: [],
    missingSkills: [],
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  } as AgentSummary;
}

function loadedSkill(name: string, over: Partial<LoadedSkill['summary']> = {}, state = {}) {
  return {
    summary: {
      name,
      title: name,
      supportedAgents: [],
      requiredCapabilities: [],
      ...over,
    },
    markdown: '',
    revision: 1,
    valid: true,
    archived: false,
    ...state,
  } as unknown as LoadedSkill;
}

function deps(over: Partial<RationaleDeps> = {}): RationaleDeps {
  const skills = new Map<string, LoadedSkill>([
    ['ok-skill', loadedSkill('ok-skill', { requiredCapabilities: ['ui_testing'] })],
    ['gap-skill', loadedSkill('gap-skill', { requiredCapabilities: ['api_testing'] })],
    ['other-agent-skill', loadedSkill('other-agent-skill', { supportedAgents: ['someone'] })],
    ['bad-skill', loadedSkill('bad-skill', {}, { valid: false })],
    ['old-skill', loadedSkill('old-skill', {}, { archived: true })],
  ]);
  return {
    isAvailable: (tool: StudioTool) => tool !== 'knowledge.recall',
    prepare: () => ({ preferredModel: null }),
    skill: (name) => skills.get(name),
    execution: true,
    environment: (id) =>
      id === 'env-rw' ? { allowWrites: true } : id === 'env-ro' ? { allowWrites: false } : null,
    anyWritableEnvironment: () => true,
    ...over,
  };
}

function input(over: Partial<RationaleInput> = {}): RationaleInput {
  return {
    agent: summaryOf({
      id: 'ui',
      capabilities: ['ui_testing', 'test_design'],
      allowedTools: ['browser.open', 'browser.act', 'skill.save'],
      skills: ['ok-skill'],
    }),
    taskTypes: ['ui_test', 'api_test'],
    domain: 'web-ui',
    requiredCapabilities: ['ui_testing', 'api_testing'],
    requiredTools: ['browser.open', 'browser.act', 'http.request'],
    skills: ['ok-skill', 'gap-skill', 'other-agent-skill', 'bad-skill', 'old-skill', 'nope-skill'],
    providerKind: 'claude-local' as ProviderKind,
    fallbackModel: 'model-x',
    dataScope: null,
    performance: null,
    overridden: false,
    ...over,
  };
}

describe('buildRationale', () => {
  it('explains capabilities, tools, model, environment, permissions and skills; no score', () => {
    const rationale = AgentSelectionRationale.parse(buildRationale(input(), deps()));
    expect(rationale).toMatchObject({
      taskTypes: ['ui_test', 'api_test'],
      domain: 'web-ui',
      capabilities: { matched: ['ui_testing'], missing: ['api_testing'] },
      tools: { granted: ['browser.open', 'browser.act'], missing: ['http.request'] },
      model: { provider: 'claude-local', model: 'model-x', fit: 'default' },
      environment: { status: 'needs_approval', environmentId: null },
      permissions: { writes: true, needsApproval: true, knowledge: false },
      performance: null,
    });
    expect(rationale.skills.compatible).toEqual(['ok-skill']);
    expect(rationale.skills.incompatible).toEqual([
      { name: 'gap-skill', reason: 'capability_gap' },
      { name: 'other-agent-skill', reason: 'unsupported_agent' },
      { name: 'bad-skill', reason: 'invalid' },
      { name: 'old-skill', reason: 'archived' },
      { name: 'nope-skill', reason: 'missing' },
    ]);
    expect(rationale.summary).toBe(
      'Yetenek 1/2: ui_testing · araç 2/3 · ortam onayı gerekir · bilgi izni yok · geçmiş veri yok',
    );
    // No numeric score anywhere.
    expect(JSON.stringify(rationale)).not.toMatch(/score|puan/i);
    // Deterministic.
    expect(buildRationale(input(), deps())).toEqual(rationale);
  });

  it('model fit: preferred model, and a provider that cannot give the tools', () => {
    expect(
      buildRationale(input(), deps({ prepare: () => ({ preferredModel: 'model-p' }) })).model,
    ).toEqual({ provider: 'claude-local', model: 'model-p', fit: 'preferred' });
    const unsupported = buildRationale(
      input(),
      deps({
        prepare: () => {
          throw new Error('araç yok');
        },
      }),
    );
    expect(unsupported.model.fit).toBe('unsupported');
    expect(unsupported.summary).toContain('sağlayıcı araçlarını veremiyor');
  });

  it('environment and writes follow the data scope; no execution needs none', () => {
    const scoped = (environmentId: string, access: 'read' | 'write') =>
      buildRationale(input({ dataScope: { environmentId, account: null, access } }), deps());
    expect(scoped('env-rw', 'write')).toMatchObject({
      environment: { status: 'ready', environmentId: 'env-rw' },
      permissions: { writes: true },
    });
    expect(scoped('env-ro', 'write')).toMatchObject({
      environment: { status: 'needs_approval', environmentId: 'env-ro' },
      permissions: { writes: false, needsApproval: true },
    });
    expect(scoped('env-rw', 'read').permissions.writes).toBe(false);
    expect(scoped('env-none', 'read').environment.status).toBe('missing');
    const analysis = buildRationale(
      input({
        requiredTools: [],
        agent: summaryOf({ id: 'a', allowedTools: ['knowledge.recall'] }),
      }),
      deps({ isAvailable: () => true }),
    );
    expect(analysis).toMatchObject({
      environment: { status: 'not_needed', environmentId: null },
      permissions: { writes: false, needsApproval: false, knowledge: true },
    });
    expect(analysis.summary).toContain('bilgi izni var');
    // Without an engine an executing task has no environment.
    expect(buildRationale(input(), deps({ execution: false })).environment.status).toBe('missing');
  });

  it('past performance: null when empty, counts in the summary otherwise; override is said', () => {
    const empty: AgentPerformance = {
      agentId: 'ui',
      window: { from: null, to: '2026-11-04T00:00:00.000Z' },
      runs: { total: 0, completed: 0, failed: 0, cancelled: 0, interrupted: 0 },
      cases: {
        total: 0,
        passed: 0,
        failed: 0,
        inconclusive: 0,
        blocked: 0,
        error: 0,
        retracted: 0,
      },
      reviews: { confirmed: 0, disputed: 0, inconclusive: 0 },
      medianDurationMs: null,
    };
    expect(buildRationale(input({ performance: empty }), deps()).performance).toBeNull();
    const some: AgentPerformance = {
      ...empty,
      window: { from: '2026-11-01T00:00:00.000Z', to: empty.window.to },
      runs: { total: 4, completed: 3, failed: 1, cancelled: 0, interrupted: 0 },
      cases: { ...empty.cases, total: 5, passed: 4, failed: 1 },
    };
    const rationale = buildRationale(input({ performance: some, overridden: true }), deps());
    expect(rationale.performance).toEqual(some);
    expect(rationale.summary.startsWith('Kullanıcı seçti · ')).toBe(true);
    expect(rationale.summary).toContain('geçmiş: 4 koşu (3 tamam), 4/5 test geçti');
    expect(rationale.summary.length).toBeLessThanOrEqual(200);
  });

  it('general counts only when it is the only task type', () => {
    expect(buildRationale(input({ taskTypes: ['general', 'ui_test'] }), deps()).taskTypes).toEqual([
      'ui_test',
    ]);
    expect(buildRationale(input({ taskTypes: ['general'] }), deps()).taskTypes).toEqual([
      'general',
    ]);
  });
});

/* ---------------------------------------------------------- task types and roles */

describe('new task types (§5 §6)', () => {
  it('map to the new capabilities and expert agents', () => {
    expect(TASK_CAPABILITIES.business_rule_analysis).toEqual([
      'domain_knowledge',
      'requirement_analysis',
    ]);
    expect(TASK_CAPABILITIES.regression_analysis).toEqual([
      'defect_history_analysis',
      'risk_analysis',
    ]);
    expect(TASK_CAPABILITIES.impact_analysis).toEqual(['impact_analysis', 'risk_analysis']);
    expect(expertAgentsFor('business_rule_analysis')).toEqual(['business-domain-expert']);
    expect(expertAgentsFor('regression_analysis')).toEqual(['historical-defect-analyst']);
    expect(expertAgentsFor('impact_analysis')).toEqual(['impact-analysis-agent']);
    // Every role named is a real role; every role's capabilities cover what its type asks.
    for (const [type, roles] of Object.entries(TASK_EXPERT_ROLES))
      for (const role of roles!) {
        expect(EXPERT_ROLES[role]).toBeDefined();
        if (['business_rule_analysis', 'regression_analysis', 'impact_analysis'].includes(type))
          expect([...EXPERT_ROLES[role].capabilities].sort()).toEqual(
            [...TASK_CAPABILITIES[type as keyof typeof TASK_CAPABILITIES]!].sort(),
          );
      }
  });

  it('are detected in task text and match the expert fixtures by capability', () => {
    const agents = [
      summaryOf({
        id: 'historical-defect-analyst',
        capabilities: ['defect_history_analysis', 'risk_analysis'],
        supportedTasks: ['regression_analysis'],
      }),
      summaryOf({
        id: 'impact-analysis-agent',
        capabilities: ['impact_analysis'],
        supportedTasks: ['impact_analysis'],
      }),
      summaryOf({
        id: 'business-domain-expert',
        capabilities: ['domain_knowledge'],
        supportedTasks: ['business_rule_analysis'],
      }),
    ];
    const signals = computeSignals(
      'İş kurallarını çıkar, değişikliğin etki analizini yap ve geçmiş hataları regresyona ekle',
      agents,
      [],
    );
    expect(signals.taskTypes.map((t) => t.type)).toEqual([
      'business_rule_analysis',
      'regression_analysis',
      'impact_analysis',
    ]);
    expect(signals.agents.get('historical-defect-analyst')).toEqual([
      { criterion: 'task_type', value: 'regression_analysis' },
      { criterion: 'capability', value: 'defect_history_analysis' },
      { criterion: 'capability', value: 'risk_analysis' },
    ]);
    expect(signals.agents.get('impact-analysis-agent')).toContainEqual({
      criterion: 'capability',
      value: 'impact_analysis',
    });
    expect(signals.agents.get('business-domain-expert')).toContainEqual({
      criterion: 'capability',
      value: 'domain_knowledge',
    });
  });
});

describe('selectionMode', () => {
  it('one agent (steps included) is single_agent; more is task_graph', () => {
    const agent = (agentId: string) => ({ agentId }) as TaskSelection['agents'][number];
    const step = (agentId: string | null) => ({ agentId }) as TaskSelection['steps'][number];
    expect(selectionMode({ agents: [agent('a')], steps: [step('a'), step(null)] })).toBe(
      'single_agent',
    );
    expect(selectionMode({ agents: [], steps: [] })).toBe('single_agent');
    expect(selectionMode({ agents: [agent('a')], steps: [step('b')] })).toBe('task_graph');
    expect(selectionMode({ agents: [agent('a'), agent('b')], steps: [] })).toBe('task_graph');
  });
});

/* ------------------------------------------------------------- performance */

describe('agent performance (counts from stored runs)', () => {
  it('counts runs, cases, retractions and the newest review per run; zeros without data', async () => {
    const { app } = await world();
    const sqlite = sqliteOf(app);
    const history = new AgentHistory(sqlite);
    const none = AgentPerformance.parse(history.performance('api-test-expert'));
    expect(none).toMatchObject({
      agentId: 'api-test-expert',
      window: { from: null },
      runs: { total: 0, completed: 0, failed: 0, cancelled: 0, interrupted: 0 },
      cases: { total: 0, retracted: 0 },
      reviews: { confirmed: 0, disputed: 0, inconclusive: 0 },
      medianDurationMs: null,
    });

    seedAgentRun(
      sqlite,
      'ui-test-expert',
      'completed',
      '2026-11-01T10:00:00.000Z',
      '2026-11-01T10:00:10.000Z',
    );
    seedAgentRun(
      sqlite,
      'ui-test-expert',
      'completed',
      '2026-11-01T11:00:00.000Z',
      '2026-11-01T11:00:30.000Z',
    );
    seedAgentRun(
      sqlite,
      'ui-test-expert',
      'completed',
      '2026-11-01T12:00:00.000Z',
      '2026-11-01T12:00:20.000Z',
    );
    seedAgentRun(
      sqlite,
      'ui-test-expert',
      'failed',
      '2026-10-31T09:00:00.000Z',
      '2026-10-31T09:00:01.000Z',
    );
    seedAgentRun(
      sqlite,
      'ui-test-expert',
      'cancelled',
      '2026-11-01T13:00:00.000Z',
      '2026-11-01T13:00:01.000Z',
    );
    seedAgentRun(sqlite, 'ui-test-expert', 'interrupted', '2026-11-01T14:00:00.000Z', null);
    // A run still going is not counted yet (removed again: the runtime would close it as an
    // orphan); another agent's run is not this agent's.
    seedAgentRun(sqlite, 'ui-test-expert', 'running', '2026-11-01T15:00:00.000Z', null);
    expect(history.performance('ui-test-expert').runs.total).toBe(6);
    sqlite.prepare("DELETE FROM agent_runs WHERE status = 'running' AND input = 'girdi'").run();
    seedAgentRun(
      sqlite,
      'api-test-expert',
      'completed',
      '2026-11-01T10:00:00.000Z',
      '2026-11-01T10:00:01.000Z',
    );

    seedTestRun(sqlite, 'run-1');
    seedTestRun(sqlite, 'run-2');
    const passed = seedCase(sqlite, 'run-1', 'ui-test-expert', 'passed');
    const passed2 = seedCase(sqlite, 'run-1', 'ui-test-expert', 'passed');
    const failed = seedCase(sqlite, 'run-2', 'ui-test-expert', 'failed');
    seedCase(sqlite, 'run-2', 'ui-test-expert', 'inconclusive', { retracted: true });
    seedCase(sqlite, 'run-2', 'ui-test-expert', 'blocked');
    seedCase(sqlite, 'run-2', 'ui-test-expert', 'error');
    // Not counted: unfinished, skipped, cancelled, a model-free replay, another agent's case.
    seedCase(sqlite, 'run-2', 'ui-test-expert', null);
    seedCase(sqlite, 'run-2', 'ui-test-expert', 'skipped');
    seedCase(sqlite, 'run-2', 'ui-test-expert', 'cancelled');
    seedCase(sqlite, 'run-2', 'ui-test-expert', 'passed', { replayOf: passed });
    const other = seedCase(sqlite, 'run-2', 'api-test-expert', 'passed');

    // Before the review table exists (package F) there are no reviews: zeros, not guesses.
    const before = history.performance('ui-test-expert');
    expect(before.reviews).toEqual({ confirmed: 0, disputed: 0, inconclusive: 0 });

    ensureReviewTable(sqlite);
    // run-1: round 1 superseded by round 2; a running report is not a verdict.
    seedReview(sqlite, 'run-1', 1, 'submitted', [
      { caseId: passed, verdict: 'disputed' },
      { caseId: passed2, verdict: 'disputed' },
    ]);
    seedReview(sqlite, 'run-1', 2, 'submitted', [
      { caseId: passed, verdict: 'confirmed' },
      { caseId: passed2, verdict: 'inconclusive' },
    ]);
    seedReview(sqlite, 'run-2', 1, 'submitted', [
      { caseId: failed, verdict: 'confirmed' },
      { caseId: other, verdict: 'disputed' },
    ]);
    seedReview(sqlite, 'run-2', 2, 'running', [{ caseId: failed, verdict: 'disputed' }]);

    const now = new Date('2026-11-05T00:00:00.000Z');
    const performance = AgentPerformance.parse(history.performance('ui-test-expert', now));
    expect(performance).toEqual({
      agentId: 'ui-test-expert',
      window: { from: '2026-10-31T09:00:00.000Z', to: now.toISOString() },
      runs: { total: 6, completed: 3, failed: 1, cancelled: 1, interrupted: 1 },
      cases: {
        total: 6,
        passed: 2,
        failed: 1,
        inconclusive: 1,
        blocked: 1,
        error: 1,
        retracted: 1,
      },
      reviews: { confirmed: 2, disputed: 0, inconclusive: 1 },
      medianDurationMs: 20_000,
    });

    // The route serves the same counts; zeros for an agent without data; 404 for none.
    const res = await app.inject({ method: 'GET', url: '/api/agents/ui-test-expert/performance' });
    expect(res.statusCode, res.body).toBe(200);
    const served = AgentPerformance.parse(res.json());
    expect({ ...served, window: { ...served.window, to: null } }).toEqual({
      ...performance,
      window: { ...performance.window, to: null },
    });
    const empty = await app.inject({
      method: 'GET',
      url: '/api/agents/impact-analysis-agent/performance',
    });
    expect(AgentPerformance.parse(empty.json())).toMatchObject({
      runs: { total: 0 },
      cases: { total: 0 },
      window: { from: null },
      medianDurationMs: null,
    });
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/agents/nobody/performance' }),
      404,
      'not_found',
    );
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/agents/BAD_ID/performance' }),
      400,
      'validation_failed',
    );
  });
});

/* --------------------------------------------------- selection, mode, override */

describe('selection: rationale, mode and override', () => {
  it('every selected agent has a rationale; two experts are a task graph; history is in the prompt', async () => {
    const { app, provider } = await world([selectionOutput()]);
    const calls: TurnInput[] = [];
    const original = provider.script!;
    provider.script = (input, call) => {
      if (input.profile?.outputSchema !== undefined) calls.push(input);
      return original(input, call);
    };
    seedAgentRun(
      sqliteOf(app),
      'ui-test-expert',
      'completed',
      '2026-11-01T10:00:00.000Z',
      '2026-11-01T10:00:05.000Z',
    );

    const selection = await selectIn(app);
    expect(selection).toMatchObject({ mode: 'task_graph', graphId: null });
    const [ui, history] = selection.agents;
    expect(ui!.rationale).toMatchObject({
      taskTypes: ['ui_test', 'regression_analysis'],
      domain: 'web-ui',
      capabilities: {
        matched: ['ui_testing'],
        missing: ['defect_history_analysis', 'risk_analysis'],
      },
      performance: { runs: { total: 1, completed: 1 } },
      skills: { compatible: ['form-validation'], incompatible: [] },
    });
    expect(ui!.rationale!.summary).toContain('geçmiş: 1 koşu (1 tamam)');
    expect(history!.rationale).toMatchObject({
      capabilities: {
        matched: ['defect_history_analysis', 'risk_analysis'],
        missing: ['ui_testing'],
      },
      tools: { granted: [], missing: [] },
      environment: { status: 'not_needed' },
      permissions: { writes: false, needsApproval: false, knowledge: false },
      skills: { compatible: ['defect-history'], incompatible: [] },
      performance: null,
    });
    expect(history!.rationale!.summary).toContain('geçmiş veri yok');

    const prompt = calls[0]!.prompt;
    expect(prompt).toContain('GEREKSİZ AJAN SEÇME');
    expect(prompt).toContain('"expertRoles"');
    expect(prompt).toContain('"historical_defect_analyst"');
    expect(prompt).toMatch(/"history": \{\s*"runs": 1/);
  });

  it('one agent is single_agent; the user replaces it and can go back', async () => {
    const single = selectionOutput({
      agents: [{ id: 'ui-test-expert', reason: 'Ekran', responsibility: 'Ekranı sınar' }],
      skills: [{ name: 'form-validation', reason: 'Form', agents: ['ui-test-expert'] }],
      steps: [
        {
          title: 'Ekranı sına',
          agentId: 'ui-test-expert',
          executability: 'ready',
          execution: 'none',
          note: null,
        },
      ],
    });
    const { app } = await world([single]);
    const conversation = await createDone(app, 'merhaba', { agentId: null });
    const id = conversation.conversation.id;
    const selection = await selectIn(app, id);
    expect(selection).toMatchObject({ mode: 'single_agent', graphId: null });

    const put = (agentId: string, body: object, selectionId = selection.id) =>
      app.inject({
        method: 'PUT',
        url: `/api/selections/${selectionId}/agents/${agentId}`,
        payload: body,
      });

    const res = await put('ui-test-expert', { agentId: 'historical-defect-analyst' });
    expect(res.statusCode, res.body).toBe(200);
    const changed = TaskSelection.parse(res.json());
    expect(changed.agents).toHaveLength(1);
    expect(changed.agents[0]).toMatchObject({
      agentId: 'historical-defect-analyst',
      name: 'Historical Defect Analyst',
      responsibility: 'Ekranı sınar',
      override: { previousAgentId: 'ui-test-expert' },
    });
    expect(changed.agents[0]!.rationale!.summary.startsWith('Kullanıcı seçti')).toBe(true);
    expect(changed.steps[0]!.agentId).toBe('historical-defect-analyst');
    expect(changed.skills[0]!.agents).toEqual(['historical-defect-analyst']);
    expect(changed.mode).toBe('single_agent');
    // Stored as the selection draft, written by the user.
    const draft = app.studio.agents.drafts.get(selection.id);
    expect(draft.lastEditor).toBe('user');
    expect(TaskSelection.parse(JSON.parse(draft.content))).toEqual(changed);

    // Another change keeps the SUGGESTED agent as the previous one; going back clears it.
    const twice = TaskSelection.parse(
      (await put('historical-defect-analyst', { agentId: 'impact-analysis-agent' })).json(),
    );
    expect(twice.agents[0]!.override).toMatchObject({ previousAgentId: 'ui-test-expert' });
    const back = TaskSelection.parse(
      (await put('impact-analysis-agent', { agentId: 'ui-test-expert' })).json(),
    );
    expect(back.agents[0]).toMatchObject({ agentId: 'ui-test-expert', override: null });
    expect(back.agents[0]!.rationale!.summary.startsWith('Kullanıcı seçti')).toBe(false);

    // Refusals: not in the selection, unknown agent, disabled agent, unknown selection.
    expectApiError(await put('api-test-expert', { agentId: 'ui-test-expert' }), 404, 'not_found');
    expectApiError(await put('ui-test-expert', { agentId: 'nobody' }), 404, 'not_found');
    const off = await put('ui-test-expert', { agentId: 'off-agent' });
    expect(expectApiError(off, 409, 'conflict').details?.[0]).toEqual({
      path: 'kind',
      message: 'agent_unusable',
    });
    expectApiError(await put('ui-test-expert', { agentId: 'x' }, rid()), 404, 'not_found');
    expectApiError(await put('ui-test-expert', { agentId: 'BAD' }), 400, 'validation_failed');
  });

  it('a second agent already in the selection is refused', async () => {
    const { app } = await world([selectionOutput()]);
    const conversation = await createDone(app, 'merhaba', { agentId: null });
    const selection = await selectIn(app, conversation.conversation.id);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/selections/${selection.id}/agents/ui-test-expert`,
      payload: { agentId: 'historical-defect-analyst' },
    });
    expectApiError(res, 400, 'bad_request');
  });
});

/* ------------------------------------------------------------- graph link */

describe('graph tasks: rationale, selection link and override', () => {
  it('a graph carries task rationales, links to the selection, and a changed agent is explained again', async () => {
    const graph = {
      title: 'Favoriler',
      goal: 'Favori ekranı ve geçmiş hatalar',
      tasks: [
        graphTask('reg', 'historical-defect-analyst', {
          kind: 'regression_analysis',
          taskType: 'regression_analysis',
        }),
        graphTask('rules', 'business-domain-expert', {
          kind: 'business_rules',
          taskType: 'business_rule_analysis',
        }),
      ],
    };
    const { app } = await world([selectionOutput()], graph);
    const conversation = await createDone(app, 'merhaba');
    const id = conversation.conversation.id;
    const selection = await selectIn(app, id);
    expect(selection.mode).toBe('task_graph');

    await send(app, id, 'planla');
    await idle(app, id);
    const list = GraphListResponse.parse(
      (await app.inject({ method: 'GET', url: `/api/conversations/${id}/graphs` })).json(),
    );
    expect(list.items).toHaveLength(1);
    const planned = list.items[0]!;
    expect(planned.selectionId).toBe(selection.id);
    const reg = planned.tasks.find((t) => t.id === 'reg')!;
    expect(reg.rationale).toMatchObject({
      taskTypes: ['regression_analysis'],
      capabilities: { matched: ['defect_history_analysis', 'risk_analysis'], missing: [] },
      environment: { status: 'not_needed', environmentId: null },
      performance: null,
    });
    expect(reg.override).toBeNull();
    expect(planned.tasks.find((t) => t.id === 'rules')!.rationale).toMatchObject({
      capabilities: { matched: ['domain_knowledge', 'requirement_analysis'], missing: [] },
    });

    // The selection now names its graph.
    const linked = TaskSelection.parse(
      JSON.parse(app.studio.agents.drafts.get(selection.id).content),
    );
    expect(linked).toMatchObject({ mode: 'task_graph', graphId: planned.id });
    // A selection with a graph is changed through the graph's task.
    const refused = await app.inject({
      method: 'PUT',
      url: `/api/selections/${selection.id}/agents/ui-test-expert`,
      payload: { agentId: 'api-test-expert' },
    });
    expect(expectApiError(refused, 409, 'conflict').details?.[0]).toEqual({
      path: 'kind',
      message: 'graph_started',
    });

    const changed = await app.inject({
      method: 'PUT',
      url: `/api/graphs/${planned.id}/tasks/reg/agent`,
      payload: { agentId: 'impact-analysis-agent', baseRevision: planned.revision },
    });
    expect(changed.statusCode, changed.body).toBe(200);
    const task = TaskGraph.parse(changed.json()).tasks.find((t) => t.id === 'reg')!;
    expect(task).toMatchObject({
      agentId: 'impact-analysis-agent',
      override: { previousAgentId: 'historical-defect-analyst' },
      rationale: {
        capabilities: { matched: ['risk_analysis'], missing: ['defect_history_analysis'] },
      },
    });
    expect(task.rationale!.summary.startsWith('Kullanıcı seçti')).toBe(true);
  });
});
