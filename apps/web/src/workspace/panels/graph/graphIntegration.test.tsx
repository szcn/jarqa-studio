import type { TaskGraph, WorkspacePanel } from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { definitionKeys } from '../../../api/definitionQueries';
import { graphKeys } from '../../../api/graphs';
import { queryClient } from '../../../api/queries';
import { initialConnectionState } from '../../../connection/machine';
import { useConnection } from '../../../connection/monitor';
import { TooltipProvider } from '../../../ds';
import { canChangeAgent } from '../../../graph/useGraphTaskAgent';
import { t } from '../../../i18n';
import { resetChat } from '../../../test/chat';
import { agentQuestion, agentSummary } from '../../../test/definitions';
import { apiError, conflict, fakeFetch, json } from '../../../test/fetch';
import { CONV, GRAPH, graphTask, liveTask, liveView, taskGraph } from '../../../test/graphs';
import { panelRegistry } from '../../registry';
import { createWorkspaceStore, WorkspaceStoreContext } from '../../store';
import MultiAgentPanel from './MultiAgentPanel';

/*
 * FAZ 8 integration of the graph panel (W1) with the agent choice (W2), the knowledge briefing
 * (W6), the graph task question and the start / cancel actions. Server: paket A routes.
 */

vi.mock('../live/LiveBrowserPanel', () => ({
  default: () => <div data-testid="live-browser-stand-in" />,
}));

type Route = (body: unknown) => Response;
let routes: Record<string, Route> = {};
let calls: { key: string; body: unknown }[] = [];

beforeEach(() => {
  routes = {
    'GET /api/agents': () =>
      json({
        items: [
          agentSummary('agent-req', { name: 'Gereksinim' }),
          agentSummary('api-test-expert', { name: 'API Test Expert' }),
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
  useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  resetChat();
  useConnection.setState(initialConnectionState);
});

const planned = (over: Partial<TaskGraph> = {}) =>
  taskGraph(
    [
      graphTask('req', { title: 'Gereksinim analizi', agentId: 'agent-req', status: 'pending' }),
      graphTask('api', { title: 'API yürütme', dependsOn: ['req'], status: 'pending' }),
    ],
    { status: 'planned', startedAt: null, ...over },
  );

function serve(graph: TaskGraph) {
  routes[`GET /api/graphs/${GRAPH}`] = () => json(graph);
}

function mount(
  target: WorkspacePanel['target'] = { graphId: GRAPH },
  store = createWorkspaceStore(),
) {
  const panel: WorkspacePanel = { id: 'multi_agent-1', kind: 'multi_agent', pinned: false, target };
  render(
    <TooltipProvider>
      <WorkspaceStoreContext.Provider value={store}>
        <MultiAgentPanel panel={panel} definition={panelRegistry.multi_agent} />
      </WorkspaceStoreContext.Provider>
    </TooltipProvider>,
  );
  return { user: userEvent.setup(), store };
}

const called = (key: string) => calls.filter((call) => call.key === key);

describe('graph actions', () => {
  it('starts a planned graph; the answered graph becomes the cached copy', async () => {
    serve(planned());
    const running = planned({
      status: 'running',
      revision: 4,
      startedAt: '2026-12-20T10:00:05.000Z',
    });
    routes[`POST /api/graphs/${GRAPH}/start`] = () => json(running);
    const { user } = mount();
    await user.click(await screen.findByTestId('graph-start'));
    await waitFor(() => expect(screen.getByTestId('graph-status').dataset.status).toBe('running'));
    expect(called(`POST /api/graphs/${GRAPH}/start`)).toHaveLength(1);
    expect(queryClient.getQueryData<TaskGraph>(graphKeys.detail(GRAPH))?.revision).toBe(4);
    // Started: no start any more, cancel instead; the agent can no longer be changed.
    expect(screen.queryByTestId('graph-start')).toBeNull();
    expect(screen.getByTestId('graph-cancel')).toBeTruthy();
    expect(screen.getByTestId('graph-task-agent-locked').textContent).toBe(
      t('agentRationale.change.locked'),
    );
  });

  it('says in words when the server answers 409 graph_started, with its own text', async () => {
    serve(planned());
    routes[`POST /api/graphs/${GRAPH}/start`] = () => conflict('graph_started');
    const { user } = mount();
    await user.click(await screen.findByTestId('graph-start'));
    const alert = await screen.findByTestId('graph-action-error');
    expect(alert.dataset.kind).toBe('graph_started');
    expect(alert.textContent).toContain(t('graph.actions.graphStarted'));
    expect(alert.textContent).toContain('conflict');
  });

  it('cancels only after the user confirms', async () => {
    serve(planned({ status: 'running', startedAt: '2026-12-20T10:00:05.000Z' }));
    routes[`POST /api/graphs/${GRAPH}/cancel`] = () =>
      json(planned({ status: 'cancelled', revision: 5, startedAt: '2026-12-20T10:00:05.000Z' }));
    const { user } = mount();
    await user.click(await screen.findByTestId('graph-cancel'));
    expect(screen.getByTestId('graph-cancel-confirm').textContent).toContain(
      t('graph.actions.cancelConfirm.title'),
    );
    expect(called(`POST /api/graphs/${GRAPH}/cancel`)).toHaveLength(0);
    await user.click(screen.getByTestId('graph-cancel-confirm-accept'));
    await waitFor(() =>
      expect(screen.getByTestId('graph-status').dataset.status).toBe('cancelled'),
    );
    expect(screen.queryByTestId('graph-actions')).toBeNull();
  });
});

describe('graph task detail', () => {
  it('changes a task’s agent before the start and writes the graph query', async () => {
    serve(planned());
    const changed = planned({ revision: 4 });
    changed.tasks[0] = {
      ...changed.tasks[0]!,
      agentId: 'api-test-expert',
      override: { previousAgentId: 'agent-req', at: '2026-12-20T10:00:01.000Z' },
    };
    routes[`PUT /api/graphs/${GRAPH}/tasks/req/agent`] = () => json(changed);
    const { user } = mount();
    const detail = await screen.findByTestId('graph-task-detail');
    expect(detail.dataset.taskId).toBe('req');
    await waitFor(() => expect(called('GET /api/agents')).toHaveLength(1));
    await user.click(within(detail).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: /API Test Expert/ }));
    await user.click(within(detail).getByTestId('graph-task-agent-submit'));
    await waitFor(() =>
      expect(queryClient.getQueryData<TaskGraph>(graphKeys.detail(GRAPH))?.revision).toBe(4),
    );
    expect(called(`PUT /api/graphs/${GRAPH}/tasks/req/agent`)[0]?.body).toEqual({
      agentId: 'api-test-expert',
      baseRevision: 3,
    });
    await waitFor(() =>
      expect(
        within(screen.getByTestId('graph-task-detail')).getByTestId('graph-task-agent').dataset
          .agent,
      ).toBe('api-test-expert'),
    );
  });

  it('is changeable only before the graph starts (blocked tasks included)', () => {
    expect(canChangeAgent('pending', 'planned')).toBe(true);
    expect(canChangeAgent('blocked', 'invalid')).toBe(true);
    expect(canChangeAgent('ready')).toBe(true);
    // A task still waiting for its dependencies in a running graph: the server says 409.
    expect(canChangeAgent('pending', 'running')).toBe(false);
    expect(canChangeAgent('running', 'planned')).toBe(false);
  });

  it('shows the knowledge briefing of the graph and the question its task asked', async () => {
    const graph = planned({
      status: 'waiting_for_input',
      startedAt: '2026-12-20T10:00:05.000Z',
      knowledge: {
        status: 'ready',
        queries: 1,
        documents: 4,
        byRole: { business_rule: 3, historical_defect: 1 },
        uncertainties: 1,
        reusedByTasks: 2,
      },
    });
    graph.tasks[0] = {
      ...graph.tasks[0]!,
      status: 'waiting_for_input',
      waitingOn: 'user_input',
      questionId: 'q-graph',
    };
    serve(graph);
    queryClient.setQueryData(
      definitionKeys.question('q-graph'),
      agentQuestion('q-graph', {
        conversationId: CONV,
        graphId: GRAPH,
        graphTaskId: 'req',
        askedByAgentRunId: 'ar-1',
      }),
    );
    mount();
    const briefing = await screen.findByTestId('knowledge-briefing');
    expect(briefing.dataset.status).toBe('ready');
    const question = await screen.findByTestId('graph-task-question');
    expect(question.dataset.questionId).toBe('q-graph');
    // #439: the task by its title (the graph the panel read), not its id.
    const note = within(question).getByTestId('question-graph-note');
    expect(note.textContent).toBe(t('questions.graph.noteTitled', { title: 'Gereksinim analizi' }));
    expect(note.dataset.taskId).toBe('req');
  });
});

describe('graph links', () => {
  it('opens the workflow drawing and the selection the graph came from', async () => {
    serve(planned({ selectionId: 'sel-1' }));
    const { user, store } = mount();
    await user.click(await screen.findByTestId('graph-open-workflow'));
    await user.click(screen.getByTestId('graph-open-selection'));
    const panels = store.getState().layout.panels.map((panel) => [panel.kind, panel.target]);
    expect(panels).toContainEqual(['workflow_graph', { graphId: GRAPH }]);
    expect(panels).toContainEqual(['task_selection', { draftId: 'sel-1' }]);
  });

  it('a 404 live view (no paket E on this server) is said without "this content is gone"', async () => {
    serve(planned());
    mount();
    const note = await screen.findByTestId('graph-live-error');
    expect(note.textContent).toBe(t('graph.liveUnavailable'));
  });

  it('draws the tasks from the live view alone when the graph cannot be read (#375)', async () => {
    const graph = planned({ status: 'running', startedAt: '2026-12-20T10:00:05.000Z' });
    routes[`GET /api/graphs/${GRAPH}`] = () => apiError(503, 'internal_error');
    routes[`GET /api/graphs/${GRAPH}/live`] = () =>
      json(
        liveView(graph, [
          liveTask('req', { status: 'running', title: 'Gereksinim analizi', kind: 'other' }),
          liveTask('api', { status: 'pending', title: 'API yürütme', waitingFor: ['req'] }),
        ]),
      );
    mount();
    const panelNode = await screen.findByTestId('multi-agent-panel');
    await waitFor(() => expect(panelNode.dataset.source).toBe('live'));
    expect(screen.getAllByTestId('graph-task').map((item) => item.dataset.taskId)).toEqual([
      'req',
      'api',
    ]);
    expect(panelNode.textContent).toContain('Gereksinim analizi');
    // There is no detail to open here: the tasks are not offered as buttons (I-UX #432).
    expect(within(screen.getByTestId('graph-tasks')).queryAllByRole('button')).toEqual([]);
  });
});
