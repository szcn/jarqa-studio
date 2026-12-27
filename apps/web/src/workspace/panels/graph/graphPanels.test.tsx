import type { ExecutionEvent, ExecutionEventInput, WorkspacePanel } from '@studio/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { definitionKeys } from '../../../api/definitionQueries';
import { graphKeys, startGraphSync } from '../../../api/graphs';
import { queryClient } from '../../../api/queries';
import { initialConnectionState } from '../../../connection/machine';
import { useConnection } from '../../../connection/monitor';
import { t } from '../../../i18n';
import { agentSummary } from '../../../test/definitions';
import { apiError, fakeFetch, json } from '../../../test/fetch';
import { CONV, GRAPH, graphTask, liveTask, liveView, SHA, taskGraph } from '../../../test/graphs';
import { viewEvent } from '../../../test/viewmodel';
import { panelRegistry } from '../../registry';
import { createWorkspaceStore, WorkspaceStoreContext } from '../../store';
import MultiAgentPanel from './MultiAgentPanel';
import WorkflowGraphPanel from './WorkflowGraphPanel';

// The live browser has its own tests (`live/`); here it only has to be the task's own run.
vi.mock('../live/LiveBrowserPanel', () => ({
  default: ({ panel }: { panel: WorkspacePanel }) => (
    <div data-testid="live-browser-stand-in" data-run-id={panel.target.runId} />
  ),
}));

let routes: Record<string, () => Response> = {};
let requests: string[] = [];

beforeEach(() => {
  routes = {};
  requests = [];
  useConnection.setState({ ...initialConnectionState, health: 'ok' });
  vi.stubGlobal(
    'fetch',
    fakeFetch((url) => {
      requests.push(url);
      return routes[url]?.() ?? apiError(404, 'not_found');
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

const tasks = () => [
  graphTask('req', {
    title: 'Gereksinim analizi',
    kind: 'requirement_analysis',
    status: 'completed',
    startedAt: '2026-12-20T10:00:00.000Z',
    finishedAt: '2026-12-20T10:00:30.000Z',
    durationMs: 30_000,
    attempts: 1,
    outputSummary: 'Kabul kriterleri çıkarıldı.',
  }),
  graphTask('ui', {
    title: 'UI yürütme',
    dependsOn: ['req'],
    status: 'running',
    testRunId: 'tr-ui',
    attempts: 1,
    startedAt: '2026-12-20T10:01:00.000Z',
    pinnedSkills: [{ source: 'library', name: 'favori-ui', revision: 3, sha256: SHA }],
  }),
  graphTask('api', {
    title: 'API yürütme',
    dependsOn: ['req'],
    status: 'running',
    testRunId: 'tr-api',
    attempts: 1,
    startedAt: '2026-12-20T10:01:00.000Z',
  }),
  graphTask('review', {
    title: 'Bağımsız inceleme',
    kind: 'independent_verification',
    dependsOn: ['ui', 'api'],
    status: 'pending',
    waitingOn: 'dependencies',
  }),
];

function serveGraph(overrides: Parameters<typeof taskGraph>[1] = {}) {
  const graph = taskGraph(tasks(), overrides);
  const live = liveView(
    graph,
    [
      liveTask('req', {
        status: 'completed',
        startedAt: '2026-12-20T10:00:00.000Z',
        finishedAt: '2026-12-20T10:00:30.000Z',
      }),
      liveTask('ui', {
        status: 'running',
        agentRunId: 'ar-ui',
        testRunId: 'tr-ui',
        startedAt: '2026-12-20T10:01:00.000Z',
        skills: [{ source: 'library', name: 'favori-ui', revision: 3, sha256: SHA }],
        knowledgeRefs: ['K1', 'K2'],
        toolCalls: {
          total: 7,
          running: 1,
          failed: 1,
          denied: 0,
          last: { tool: 'browser.click', status: 'running', startedAt: '2026-12-20T10:01:50.000Z' },
        },
        evidenceCount: 4,
        browser: { open: true, frameSequence: 12 },
      }),
      liveTask('api', {
        status: 'running',
        agentRunId: 'ar-api',
        testRunId: 'tr-api',
        startedAt: '2026-12-20T10:01:00.000Z',
      }),
      liveTask('review', {
        status: 'pending',
        waitingOn: 'dependencies',
        waitingFor: ['ui', 'api'],
      }),
    ],
    '2026-12-20T10:02:00.000Z',
  );
  routes[`/api/graphs/${GRAPH}`] = () => json(graph);
  routes[`/api/graphs/${GRAPH}/live`] = () => json(live);
  return { graph, live };
}

function renderPanel(kind: 'multi_agent' | 'workflow_graph', target: WorkspacePanel['target']) {
  const store = createWorkspaceStore();
  const panel: WorkspacePanel = { id: `${kind}-1`, kind, pinned: false, target };
  const Component = kind === 'multi_agent' ? MultiAgentPanel : WorkflowGraphPanel;
  const view = render(
    <WorkspaceStoreContext.Provider value={store}>
      <Component panel={panel} definition={panelRegistry[kind]} />
    </WorkspaceStoreContext.Provider>,
  );
  return { ...view, store };
}

/** A task card's button: its name starts with "<title> görevinin ayrıntısını göster". */
const taskButton = (title: string) =>
  new RegExp(`^${t('graph.select', { title }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

describe('multi_agent panel', () => {
  it('shows every task with its agent, state, waits, real counts and measured time', async () => {
    serveGraph();
    renderPanel('multi_agent', { graphId: GRAPH });
    const list = await screen.findByTestId('graph-tasks');
    const items = within(list).getAllByTestId('graph-task');
    expect(items.map((item) => item.dataset.taskId)).toEqual(['req', 'ui', 'api', 'review']);
    expect(items.map((item) => item.dataset.status)).toEqual([
      'completed',
      'running',
      'running',
      'pending',
    ]);

    const ui = items[1]!;
    expect(within(ui).getByTestId('graph-task-agent').textContent).toContain('agent-ui');
    expect(within(ui).getByTestId('graph-task-tools').textContent).toContain(
      t('graph.toolTotal', { n: 7 }),
    );
    expect(within(ui).getByTestId('graph-task-evidence').textContent).toContain(
      t('graph.evidence', { n: 4 }),
    );
    // 10:01:00 → asOf 10:02:00, still running.
    expect(within(ui).getByTestId('graph-task-duration').textContent).toContain(
      t('graph.elapsed', { duration: '1 dk 0 sn' }),
    );
    expect(within(ui).getByTestId('graph-task-browser')).toBeTruthy();

    const review = items[3]!;
    expect(within(review).getByTestId('graph-task-wait').textContent).toContain(
      `${t('graph.waitingOn.dependencies')} · ${t('graph.waitingFor', { tasks: 'UI yürütme, API yürütme' })}`,
    );
    expect(within(review).queryByTestId('graph-task-duration')).toBeNull();
    expect(items[0]!.textContent).toContain('30 sn');
    expect(screen.getByTestId('graph-counts').textContent).toContain(`${t('graph.total')}4`);
    expect(screen.queryByText(/%/)).toBeNull();
  });

  it('opens the agent with a live browser, and switches to another agent’s detail and run', async () => {
    serveGraph();
    const user = userEvent.setup();
    const { store } = renderPanel('multi_agent', { graphId: GRAPH });
    const detail = await screen.findByTestId('graph-task-detail');
    expect(detail.dataset.taskId).toBe('ui');
    expect(within(detail).getByTestId('live-browser-stand-in').dataset.runId).toBe('tr-ui');
    expect(within(detail).getByTestId('graph-detail-skills').textContent).toContain('favori-ui@3');
    expect(within(detail).getByTestId('graph-detail-knowledge').textContent).toContain('K1, K2');
    expect(within(detail).getByTestId('graph-detail-tools').textContent).toContain(
      t('graph.toolCounts', { total: 7, running: 1, failed: 1, denied: 0 }),
    );

    await user.click(screen.getByRole('button', { name: taskButton('API yürütme') }));
    const api = screen.getByTestId('graph-task-detail');
    expect(api.dataset.taskId).toBe('api');
    expect(within(api).getByTestId('live-browser-stand-in').dataset.runId).toBe('tr-api');
    // The list goes on next to it.
    expect(screen.getAllByTestId('graph-task')).toHaveLength(4);

    await user.click(within(api).getByTestId('graph-open-browser'));
    const opened = store.getState().layout.panels;
    expect(opened.map((panel) => [panel.kind, panel.target])).toEqual([
      ['live_browser', { runId: 'tr-api' }],
    ]);

    await user.click(screen.getByRole('button', { name: taskButton('Gereksinim analizi') }));
    const req = screen.getByTestId('graph-task-detail');
    // #443: the card's name carries its state and agent; its lines describe it.
    const card = screen.getByRole('button', { name: taskButton('Gereksinim analizi') });
    expect(card.getAttribute('aria-label')).toMatch(/ · .+ · ajan: .+$/);
    const description = document.getElementById(card.getAttribute('aria-describedby')!);
    expect(description?.textContent).toContain('Gereksinim analizi');
    expect(within(req).getByTestId('graph-detail-no-browser')).toBeTruthy();
    expect(within(req).getByText('Kabul kriterleri çıkarıldı.')).toBeTruthy();
  });

  it('opens on the task the target names', async () => {
    serveGraph();
    renderPanel('multi_agent', { graphId: GRAPH, graphTaskId: 'review' });
    expect((await screen.findByTestId('graph-task-detail')).dataset.taskId).toBe('review');
  });

  it('shows the graph’s issues by code, severity and task title', async () => {
    serveGraph({
      issues: [
        { code: 'agent_missing', severity: 'error', taskId: 'review', detail: 'qa-reviewer' },
        { code: 'tool_unavailable', severity: 'warning', taskId: null, detail: 'browser.open' },
      ],
    });
    renderPanel('multi_agent', { graphId: GRAPH });
    const issues = await screen.findAllByTestId('graph-issue');
    expect(issues.map((issue) => [issue.dataset.code, issue.dataset.severity])).toEqual([
      ['agent_missing', 'error'],
      ['tool_unavailable', 'warning'],
    ]);
    expect(issues[0]!.textContent).toContain(t('graph.issue.code.agent_missing'));
    expect(issues[0]!.textContent).toContain('Bağımsız inceleme');
    expect(issues[0]!.textContent).toContain('qa-reviewer');
    expect(issues[1]!.textContent).toContain(t('graph.issue.general'));
  });

  it('reads the conversation’s newest graph, and says so when there is none', async () => {
    const { graph } = serveGraph();
    routes[`/api/conversations/${CONV}/graphs`] = () => json({ items: [graph] });
    const first = renderPanel('multi_agent', { conversationId: CONV });
    expect((await screen.findByTestId('multi-agent-panel')).dataset.graphId).toBe(GRAPH);
    first.unmount();
    queryClient.clear();
    routes[`/api/conversations/${CONV}/graphs`] = () => json({ items: [] });
    renderPanel('multi_agent', { conversationId: CONV });
    expect(await screen.findByText(t('graph.noGraphTitle'))).toBeTruthy();
  });

  it('names each agent as the catalogue does, beside its id, and marks the chosen task without the brand red (I-UX #430, #431)', async () => {
    serveGraph();
    // The agent list the page already holds; the panel asks for nothing itself.
    queryClient.setQueryData(definitionKeys.agentList(null), {
      items: [agentSummary('agent-ui', { name: 'UI Uzmanı' })],
    });
    renderPanel('multi_agent', { graphId: GRAPH, graphTaskId: 'ui' });
    const list = await screen.findByTestId('graph-tasks');
    const [req, ui] = within(list).getAllByTestId('graph-task');
    expect(ui!.textContent).toContain('UI Uzmanı');
    expect(within(ui!).getByTestId('graph-task-agent').textContent).toBe('agent-ui');
    // An id the catalogue does not have is shown alone.
    expect(within(req!).getByTestId('graph-task-agent').parentElement!.textContent).toBe(
      'agent-req',
    );
    expect(screen.getByTestId('graph-detail-agent').textContent).toContain('UI Uzmanı');

    const chosen = within(ui!).getByRole('button', { pressed: true });
    expect(chosen.className).not.toMatch(/brand/);
    expect(chosen.className).toContain('bg-raised');
    expect(within(req!).getByRole('button', { pressed: false }).className).not.toMatch(/brand/);
  });

  it('keeps the graph when the live view cannot be read, and says the counts are unknown', async () => {
    serveGraph();
    routes[`/api/graphs/${GRAPH}/live`] = () => apiError(404, 'not_found');
    renderPanel('multi_agent', { graphId: GRAPH });
    expect(await screen.findByTestId('graph-live-error')).toBeTruthy();
    expect(screen.getAllByTestId('graph-task')).toHaveLength(4);
    expect(screen.queryAllByTestId('graph-task-tools')).toEqual([]);
    expect(screen.getByTestId('graph-detail-tools').textContent).toContain(t('graph.unknown'));
  });

  it('reads the live view again on a graph event and shows the new state', async () => {
    const { graph, live } = serveGraph();
    const listeners = new Set<(event: ExecutionEvent) => void>();
    const stop = startGraphSync({
      onEvent: (listener: (event: ExecutionEvent) => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      onSyncNeeded: () => () => undefined,
      onBootChanged: () => () => undefined,
    } as never);
    renderPanel('multi_agent', { graphId: GRAPH });
    await screen.findByTestId('graph-tasks');
    const doneGraph = taskGraph(
      tasks().map((task) =>
        task.id === 'api' ? { ...task, status: 'failed', reasonCode: 'agent_error' } : task,
      ),
      { revision: 4 },
    );
    const doneLive = {
      ...live,
      revision: 4,
      tasks: live.tasks.map((task) =>
        task.taskId === 'api'
          ? { ...task, status: 'failed' as const, reasonCode: 'agent_error' as const }
          : task,
      ),
    };
    routes[`/api/graphs/${GRAPH}`] = () => json(doneGraph);
    routes[`/api/graphs/${GRAPH}/live`] = () => json(doneLive);
    const before = requests.length;
    act(() => {
      for (const listener of listeners)
        listener(
          viewEvent(40, {
            type: 'graph.task.updated',
            sessionId: CONV,
            payload: {
              graphId: GRAPH,
              conversationId: CONV,
              taskId: 'api',
              status: 'failed',
              waitingOn: null,
              reasonCode: 'agent_error',
              attempt: 1,
              agentId: 'agent-api',
              agentRunId: 'ar-api',
              testRunId: 'tr-api',
              questionId: null,
              verdict: null,
              revision: 4,
            },
          } as ExecutionEventInput),
        );
    });
    await waitFor(() =>
      expect(screen.getAllByTestId('graph-task')[2]!.dataset.status).toBe('failed'),
    );
    expect(screen.getAllByTestId('graph-task')[2]!.textContent).toContain(
      t('graph.reason.agent_error'),
    );
    expect(requests.slice(before)).toEqual(
      expect.arrayContaining([`/api/graphs/${GRAPH}`, `/api/graphs/${GRAPH}/live`]),
    );
    expect(queryClient.getQueryData(graphKeys.detail(GRAPH))).toMatchObject({ revision: 4 });
    expect(graph.revision).toBe(3);
    stop();
  });
});

describe('workflow_graph panel', () => {
  it('draws the tasks by dependency, dependency and data scope edges apart', async () => {
    serveGraph({
      edges: [
        { from: 'req', to: 'ui', kind: 'dependency' },
        { from: 'req', to: 'api', kind: 'dependency' },
        { from: 'ui', to: 'review', kind: 'dependency' },
        { from: 'api', to: 'review', kind: 'dependency' },
        { from: 'ui', to: 'api', kind: 'data_scope' },
      ],
    });
    renderPanel('workflow_graph', { graphId: GRAPH, graphTaskId: 'ui' });
    const diagram = await screen.findByTestId('workflow-diagram');
    // #443: four columns shrink to the panel (no fixed pixel width), down to a legible minimum.
    expect(diagram.getAttribute('width')).toBeNull();
    expect(diagram.getAttribute('viewBox')).toBe(
      `0 0 ${diagram.dataset.width} ${diagram.getAttribute('viewBox')!.split(' ')[3]}`,
    );
    expect(diagram.style.maxWidth).toBe(`${diagram.dataset.width}px`);
    expect(diagram.style.minWidth).toBe('560px');
    const nodes = screen.getAllByTestId('workflow-node');
    expect(
      Object.fromEntries(nodes.map((node) => [node.dataset.taskId, node.dataset.level])),
    ).toEqual({
      req: '0',
      ui: '1',
      api: '2',
      review: '3',
    });
    const edges = screen.getAllByTestId('workflow-edge');
    expect(edges.filter((edge) => edge.dataset.kind === 'data_scope')).toHaveLength(1);
    expect(edges).toHaveLength(5);
    expect(
      screen.getByRole('img', {
        name: t('graph.workflow.diagram', { title: 'Favoriler incelemesi', count: 4 }),
      }),
    ).toBeTruthy();
    const items = screen.getAllByTestId('workflow-item');
    expect(items[3]!.textContent).toContain(
      t('graph.workflow.dependsOn', { tasks: 'UI yürütme, API yürütme' }),
    );
    expect(items[2]!.textContent).toContain(t('graph.workflow.after', { tasks: 'UI yürütme' }));
  });

  it('marks a cycle and lists its issues', async () => {
    const cyclic = [
      graphTask('a', { status: 'blocked', dependsOn: ['b'], reasonCode: 'validation' }),
      graphTask('b', { status: 'blocked', dependsOn: ['a'], reasonCode: 'validation' }),
    ];
    const graph = taskGraph(cyclic, {
      status: 'invalid',
      issues: [
        { code: 'cycle', severity: 'error', taskId: 'a', detail: 'a' },
        { code: 'cycle', severity: 'error', taskId: 'b', detail: 'b' },
      ],
    });
    routes[`/api/graphs/${GRAPH}`] = () => json(graph);
    renderPanel('workflow_graph', { graphId: GRAPH });
    await screen.findByTestId('workflow-diagram');
    expect(screen.getAllByTestId('workflow-node').map((node) => node.dataset.cyclic)).toEqual([
      'true',
      'true',
    ]);
    expect(screen.getAllByTestId('graph-issue')).toHaveLength(2);
    expect(screen.getByTestId('graph-status').dataset.status).toBe('invalid');
  });

  it('says plainly that a skill’s own workflow is not drawn yet', () => {
    renderPanel('workflow_graph', { draftId: 'draft-1' });
    expect(screen.getByText(t('graph.workflow.skillTitle'))).toBeTruthy();
    expect(requests).toEqual([]);
  });
});
