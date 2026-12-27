import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import RunComparePage from '../../pages/runs/RunComparePage';

/**
 * Test helper only: `home` at `/`, the comparison page at its address, and empty routes where
 * the FAZ 6 links lead (a run, its report), so a navigation can be read from the router.
 */
export async function mountAt(path: string, home: ReactNode = null) {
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
      createRoute({ getParentRoute: () => root, path: '/', component: () => home }),
      createRoute({ getParentRoute: () => root, path: '/runs' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId/report' }),
      createRoute({
        getParentRoute: () => root,
        path: '/runs/$runId/compare/$otherId',
        component: RunComparePage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return { router, user: userEvent.setup() };
}
