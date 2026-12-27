import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import type { AgentDetail, AgentRun, AgentSummary } from '@studio/contracts';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { agentsApi } from '../api/agents';
import { ApiClientError } from '../api/client';
import { queryClient } from '../api/queries';
import { skillsApi } from '../api/skills';
import { toolsApi } from '../api/tools';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import AgentDetailPage from '../pages/agents/AgentDetailPage';
import AgentsPage from '../pages/agents/AgentsPage';
import { skillSummary, toolInfo } from '../test/definitions';

/** Test helpers only: the two agent pages in a memory router, over spied API modules. */

export function online() {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
}

export function resetAgentTests() {
  queryClient.clear();
  useConnection.setState(initialConnectionState);
}

export const conflictError = (kind?: string, message = 'conflict') =>
  new ApiClientError('api', message, {
    status: 409,
    code: 'conflict',
    serverCode: 'conflict',
    requestId: 'r-1',
    details: kind === undefined ? undefined : [{ path: 'kind', message: kind }],
  });

export const notFoundError = () =>
  new ApiClientError('api', 'yok', { status: 404, code: 'not_found', serverCode: 'not_found' });

/**
 * Spies on every read the pages make. `details` are the agents `get` knows; `runs` is what
 * every run list answers. Writes are spied by each test.
 */
export function mockAgentReads(options: {
  items?: AgentSummary[];
  details?: AgentDetail[];
  runs?: AgentRun[];
  defaultAgentId?: string;
}) {
  const details = new Map((options.details ?? []).map((detail) => [detail.agent.id, detail]));
  const tools = [
    toolInfo('skill.list'),
    toolInfo('skill.read'),
    toolInfo('skill.save', { mutating: true }),
    toolInfo('browser.open', { available: false, plannedPhase: 4 }),
    toolInfo('knowledge.recall', { available: false, turnedOff: true }),
  ];
  return {
    details,
    list: vi.spyOn(agentsApi, 'list').mockImplementation(async (params = {}) => ({
      items: (options.items ?? [...details.values()].map((detail) => detail.agent)).filter(
        (agent) =>
          params.status === undefined
            ? agent.status !== 'archived'
            : agent.status === params.status,
      ),
      tools,
      defaultAgentId: options.defaultAgentId ?? null,
    })),
    get: vi.spyOn(agentsApi, 'get').mockImplementation(async (id) => {
      const detail = details.get(id);
      if (!detail) throw notFoundError();
      return detail;
    }),
    listRuns: vi
      .spyOn(agentsApi, 'listRuns')
      .mockImplementation(async () => ({ items: options.runs ?? [] })),
    getRun: vi.spyOn(agentsApi, 'getRun').mockImplementation(async (runId) => {
      const run = (options.runs ?? []).find((item) => item.id === runId);
      if (!run) throw notFoundError();
      return run;
    }),
    tools: vi.spyOn(toolsApi, 'list').mockResolvedValue({ items: tools }),
    skills: vi.spyOn(skillsApi, 'list').mockResolvedValue({
      items: [
        skillSummary('form-kurallari', { title: 'Form kuralları' }),
        skillSummary('api-sozlesmesi', { title: 'API sözleşmesi' }),
        skillSummary('bozuk-skill', { title: 'Bozuk skill', valid: false, errorCount: 1 }),
      ],
    }),
  };
}

export async function mountAgents(path = '/agents') {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <div className="@container">
            <Outlet />
          </div>
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/agents', component: AgentsPage }),
      createRoute({
        getParentRoute: () => root,
        path: '/agents/$agentId',
        component: AgentDetailPage,
      }),
      createRoute({ getParentRoute: () => root, path: '/skills/$name' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return { router, user: userEvent.setup() };
}
