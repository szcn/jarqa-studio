import {
  AgentSelectionRationale,
  TaskGraph,
  type AgentPerformance,
  type GraphTask,
} from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../api/queries';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { agentSummary } from '../test/definitions';
import { apiError, conflict, fakeFetch, json } from '../test/fetch';
import { AgentRationale, expertRolesOf } from './AgentRationale';
import { GraphTaskAgent } from './GraphTaskAgent';

const AT = '2026-12-20T10:00:00.000Z';

function performance(over: Partial<AgentPerformance> = {}): AgentPerformance {
  return {
    agentId: 'ui-test-expert',
    window: { from: null, to: AT },
    runs: { total: 4, completed: 3, failed: 1, cancelled: 0, interrupted: 0 },
    cases: {
      total: 10,
      passed: 7,
      failed: 2,
      inconclusive: 1,
      blocked: 0,
      error: 0,
      retracted: 1,
    },
    reviews: { confirmed: 5, disputed: 1, inconclusive: 0 },
    medianDurationMs: 90_000,
    ...over,
  };
}

/** Contract-valid rationale (the server's `AgentSelectionRationale`). */
function rationale(over: Partial<AgentSelectionRationale> = {}): AgentSelectionRationale {
  return AgentSelectionRationale.parse({
    summary: 'Arayüz testi ve favori alanı eşleşiyor; tarayıcı aracı var.',
    taskTypes: ['ui_test'],
    domain: 'favoriler',
    capabilities: { matched: ['ui_testing'], missing: ['accessibility_review'] },
    model: { provider: 'claude-local', model: null, fit: 'default' },
    tools: { granted: ['browser.act'], missing: ['http.request'] },
    environment: { status: 'ready', environmentId: 'env-1' },
    permissions: { writes: false, needsApproval: false },
    skills: {
      compatible: ['favori-akisi'],
      incompatible: [{ name: 'eski-skill', reason: 'archived' }],
    },
    performance: null,
    ...over,
  });
}

function graphTask(over: Partial<GraphTask> = {}): GraphTask {
  return {
    ...graph().tasks[0]!,
    ...over,
  };
}

/** A planned graph with one task, as `GET /api/graphs/:id` (and the agent PUT) answer. */
function graph(agentId = 'ui-test-expert', revision = 3): TaskGraph {
  return TaskGraph.parse({
    id: 'g-1',
    conversationId: 'c1',
    rootAgentRunId: null,
    selectionId: null,
    title: 'Favoriler',
    goal: 'Favori akışını doğrula.',
    status: 'planned',
    reasonCode: null,
    issues: [],
    policy: {
      maxConcurrentTasks: 4,
      maxConcurrentExecutors: 2,
      maxLiveRunsPerConversation: 2,
      maxTasksPerGraph: 24,
      maxRetriesPerTask: 1,
      maxInputRoundsPerTask: 2,
      maxGraphDurationMs: 3_600_000,
      isolation: {
        context: 'independent',
        browser: 'per_task_context',
        evidence: 'per_run',
        tools: 'narrowing_only',
        dataScope: 'serialize_writers',
        failure: 'skip_dependents',
        cancellation: 'cascade',
      },
    },
    tasks: [
      {
        id: 'ui',
        title: 'Arayüz testi',
        kind: 'execution',
        taskType: 'ui_test',
        agentId,
        expectedOutput: 'Sonuç',
        completionCriteria: ['Bitti'],
        status: 'ready',
        waitingOn: null,
        reasonCode: null,
        verdict: null,
        attempts: 0,
        inputRounds: 0,
        agentRunIds: [],
        testRunId: null,
        questionId: null,
        pinnedSkills: [],
        grantedTools: [],
        rationale: rationale(),
        override: null,
        knowledgeRefs: [],
        evidence: { count: 0, ids: [] },
        outputSummary: null,
        queuedAt: null,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
      },
    ],
    edges: [],
    counts: {
      total: 1,
      pending: 0,
      ready: 1,
      running: 0,
      waitingForInput: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
      blocked: 0,
    },
    knowledge: null,
    revision,
    createdAt: AT,
    startedAt: null,
    finishedAt: null,
  });
}

type Route = (body: unknown) => Response;
let routes: Record<string, Route> = {};
let calls: { key: string; body: unknown }[] = [];

beforeEach(() => {
  routes = {
    'GET /api/agents': () =>
      json({
        items: [
          agentSummary('ui-test-expert', { name: 'UI Test Expert' }),
          agentSummary('api-test-expert', { name: 'API Test Expert' }),
          agentSummary('kapali-ajan', { name: 'Kapalı', status: 'disabled' }),
        ],
        tools: [],
        defaultAgentId: null,
      }),
  };
  calls = [];
  vi.stubGlobal(
    'fetch',
    fakeFetch((url, init) => {
      const key = `${init?.method ?? 'GET'} ${new URL(url, 'http://studio.test').pathname}`;
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ key, body });
      return routes[key]?.(body) ?? apiError(404, 'not_found');
    }),
  );
  queryClient.clear();
  useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

const PUT = 'PUT /api/graphs/g-1/tasks/ui/agent';

async function pickAndSubmit(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  await screen.findByRole('combobox');
  // The list of agents arrives after the first render.
  await waitFor(() => expect(calls.some((call) => call.key === 'GET /api/agents')).toBe(true));
  await user.click(screen.getByRole('combobox'));
  await user.click(await screen.findByRole('option', { name }));
  await user.click(screen.getByTestId('graph-task-agent-submit'));
}

function mountTask(task: GraphTask = graphTask(), onChanged = vi.fn()) {
  render(
    <TooltipProvider>
      <GraphTaskAgent graph={{ id: 'g-1', revision: 3 }} task={task} onChanged={onChanged} />
    </TooltipProvider>,
  );
  return { user: userEvent.setup(), onChanged };
}

describe('agent rationale', () => {
  it('shows the short summary, and "henüz veri yok" without performance', () => {
    render(<AgentRationale rationale={rationale()} />);
    expect(screen.getByTestId('agent-rationale-summary').textContent).toContain(
      'Arayüz testi ve favori alanı eşleşiyor',
    );
    const perf = screen.getByTestId('agent-performance');
    expect(perf.dataset.state).toBe('none');
    expect(perf.textContent).toContain(t('agentRationale.performance.noData'));
    expect(t('agentRationale.performance.noData')).toBe('henüz veri yok');
    // The criteria stay closed until asked for.
    expect(screen.queryByTestId('agent-rationale-details')).toBeNull();
  });

  it('treats a window without runs as no data, never as a zero score', () => {
    const empty = performance({
      runs: { total: 0, completed: 0, failed: 0, cancelled: 0, interrupted: 0 },
    });
    render(<AgentRationale rationale={rationale({ performance: empty })} />);
    expect(screen.getByTestId('agent-performance').dataset.state).toBe('none');
    expect(screen.getByTestId('agent-performance').textContent).not.toMatch(/%|puan|skor/i);
  });

  it('shows verified counts when there are runs, and the criteria on request', async () => {
    const user = userEvent.setup();
    render(
      <AgentRationale
        rationale={rationale({ performance: performance() })}
        override={{ previousAgentId: 'api-test-expert', at: AT }}
      />,
    );
    const perf = screen.getByTestId('agent-performance');
    expect(perf.dataset.state).toBe('data');
    expect(screen.getByTestId('agent-performance-runs').textContent).toContain('4');
    expect(screen.getByTestId('agent-performance-cases').textContent).toContain('7');
    expect(screen.getByTestId('agent-performance-reviews').textContent).toContain('5');
    expect(perf.textContent).not.toMatch(/%|puan|skor/i);
    expect(screen.getByTestId('agent-rationale-override').textContent).toBe(
      t('agentRationale.overridden', { agent: 'api-test-expert' }),
    );

    await user.click(screen.getByTestId('agent-rationale-toggle'));
    const details = within(screen.getByTestId('agent-rationale-details'));
    // Task type `ui_test` and capability `ui_testing` share the word; both are listed.
    expect(details.getAllByText(t('agents.capability.ui_testing'))).toHaveLength(2);
    expect(details.getByText('http.request')).toBeTruthy();
    expect(screen.getByTestId('agent-rationale-model').dataset.fit).toBe('default');
    expect(details.getByText(/eski-skill/).textContent).toContain(
      t('agentRationale.skillReason.archived'),
    );
  });

  it('says so when a choice carries no structured rationale (before FAZ 8)', () => {
    render(<AgentRationale rationale={undefined} />);
    expect(screen.getByTestId('agent-rationale-summary').dataset.state).toBe('none');
  });

  it('names the §5 roles of an agent from EXPERT_ROLES', () => {
    expect(expertRolesOf('ui-test-expert')).toEqual(['ui_test_expert']);
    expect(expertRolesOf('evidence-report-analyst')).toEqual(['evidence_analyst', 'report_agent']);
    expect(expertRolesOf('ornek-ajan')).toEqual([]);
  });
});

describe('graph task agent change', () => {
  it('sends SetGraphTaskAgentRequest with the graph revision and hands back the new graph', async () => {
    const changed = graph('api-test-expert', 4);
    routes[PUT] = () => json(changed);
    const { user, onChanged } = mountTask();

    await pickAndSubmit(user, /API Test Expert/);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(changed));
    expect(calls.filter((call) => call.key === PUT).map((call) => call.body)).toEqual([
      { agentId: 'api-test-expert', baseRevision: 3 },
    ]);
    expect(screen.getByTestId('graph-task-agent-done').textContent).toBe(
      t('agentRationale.change.done', { agent: 'api-test-expert' }),
    );
    // A disabled agent is not offered.
    await user.click(screen.getByRole('combobox'));
    expect(screen.queryByRole('option', { name: /Kapalı/ })).toBeNull();
  });

  it('shows 409 graph_started with its own text and the server words', async () => {
    routes[PUT] = () => conflict('graph_started');
    const { user, onChanged } = mountTask();

    await pickAndSubmit(user, /API Test Expert/);
    const alert = await screen.findByTestId('graph-task-agent-error');
    expect(alert.dataset.kind).toBe('graph_started');
    expect(alert.textContent).toContain(t('agentRationale.change.graphStarted'));
    expect(alert.textContent).toContain(t('common.failure.code', { code: 'conflict' }));
    expect(alert.textContent).toContain(t('common.failure.request', { id: 'r-1' }));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('tells a stale revision apart, and gives other refusals in the server words', async () => {
    routes[PUT] = () => conflict('stale_revision');
    const { user } = mountTask();
    await pickAndSubmit(user, /API Test Expert/);
    expect((await screen.findByTestId('graph-task-agent-error')).dataset.kind).toBe(
      'stale_revision',
    );

    routes[PUT] = () =>
      apiError(400, 'graph_invalid', [{ path: 'agentId', message: 'agent_unusable' }]);
    await user.click(screen.getByTestId('graph-task-agent-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('graph-task-agent-error').dataset.kind).toBe('other'),
    );
    const alert = screen.getByTestId('graph-task-agent-error');
    expect(alert.textContent).toContain(t('common.failure.refused', { status: 400 }));
    expect(alert.textContent).toContain('agentId: agent_unusable');
  });

  it('offers no change once the task has started', () => {
    mountTask(graphTask({ status: 'running' }));
    expect(screen.getByTestId('graph-task-agent-locked').textContent).toBe(
      t('agentRationale.change.locked'),
    );
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByTestId('agent-rationale-summary')).toBeTruthy();
  });
});
