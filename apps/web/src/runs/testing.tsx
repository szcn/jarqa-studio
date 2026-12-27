import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import type {
  Assertion,
  Evidence,
  RunInstruction,
  TestRun,
  TestRunDetailResponse,
} from '@studio/contracts';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { queryClient } from '../api/queries';
import { testRunsApi } from '../api/testRuns';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import ReportsPage from '../pages/reports/ReportsPage';
import RunPage from '../pages/runs/RunPage';
import RunsPage from '../pages/runs/RunsPage';
import { runSummary } from '../test/runs';
import { runWorkspace } from '../workspace/store';

/** Test helpers only: the two run pages in a memory router, over spied API modules. */

export function online() {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
}

export function resetRunTests() {
  queryClient.clear();
  runWorkspace.getState().reset();
  useConnection.setState(initialConnectionState);
  vi.restoreAllMocks();
}

export const refusal = (message: string) =>
  new ApiClientError('api', message, {
    status: 409,
    code: 'conflict',
    serverCode: 'conflict',
    requestId: 'r-1',
  });

export const notFound = () =>
  new ApiClientError('api', 'yok', { status: 404, code: 'not_found', serverCode: 'not_found' });

/**
 * #211: the five ways a read fails, and the sentence every run, report and environment screen
 * shows for each (K-175 `readFailureText`). `detail` is the technical line under it.
 */
export const READ_FAILURES = [
  {
    name: 'network',
    error: () => new ApiClientError('network', 'Server unreachable: /api/x'),
    summary: t('common.failure.unreachable'),
    detail: 'Server unreachable: /api/x',
  },
  {
    name: '404',
    error: notFound,
    summary: t('common.failure.refused', { status: 404 }),
    detail: t('common.failure.code', { code: 'not_found' }),
  },
  {
    name: '409',
    error: () => refusal('Koşu sürüyor'),
    summary: t('common.failure.refused', { status: 409 }),
    detail: 'Koşu sürüyor',
  },
  {
    name: '500',
    error: () =>
      new ApiClientError('api', 'Sunucu hatası (test)', {
        status: 500,
        code: 'internal_error',
        serverCode: 'internal_error',
        requestId: 'r-500',
      }),
    summary: t('common.failure.server', { status: 500 }),
    detail: t('common.failure.request', { id: 'r-500' }),
  },
  {
    name: 'schema',
    error: () =>
      new ApiClientError('invalid_response', 'Response does not match the contract: /api/x', {
        status: 200,
      }),
    summary: t('common.failure.invalidResponse'),
    detail: 'Response does not match the contract: /api/x',
  },
] as const;

/** Spies on every read of the run pages. Writes are spied by each test. */
export function mockRunReads(options: {
  runs?: TestRun[];
  details?: TestRunDetailResponse[];
  assertions?: Assertion[];
  evidence?: Evidence[];
  instructions?: RunInstruction[];
}) {
  const details = new Map((options.details ?? []).map((detail) => [detail.run.id, detail]));
  return {
    details,
    list: vi.spyOn(testRunsApi, 'list').mockImplementation(async () => ({
      items: options.runs ?? [...details.values()].map((detail) => detail.run),
    })),
    get: vi.spyOn(testRunsApi, 'get').mockImplementation(async (id) => {
      const detail = details.get(id);
      if (!detail) throw notFound();
      return detail;
    }),
    assertions: vi.spyOn(testRunsApi, 'assertions').mockImplementation(async (id) => ({
      items: (options.assertions ?? []).filter((item) => item.runId === id),
      hasMore: false,
    })),
    evidence: vi.spyOn(testRunsApi, 'evidence').mockImplementation(async (id) => ({
      items: (options.evidence ?? []).filter((item) => item.runId === id),
    })),
    // The server's own summary of the run, derived from the same fixtures.
    summary: vi.spyOn(testRunsApi, 'summary').mockImplementation(async (id) => {
      const detail = details.get(id);
      if (!detail) throw notFound();
      return runSummary(detail, {
        assertions: (options.assertions ?? []).filter((item) => item.runId === id),
        evidence: (options.evidence ?? []).filter((item) => item.runId === id),
      });
    }),
    instructions: vi.spyOn(testRunsApi, 'instructions').mockImplementation(async (id) => ({
      items: (options.instructions ?? []).filter((item) => item.runId === id),
    })),
  };
}

export async function mountRuns(path = '/runs') {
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
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/runs', component: RunsPage }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId', component: RunPage }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId/report' }),
      createRoute({ getParentRoute: () => root, path: '/reports', component: ReportsPage }),
      createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
      createRoute({ getParentRoute: () => root, path: '/agents/$agentId' }),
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
