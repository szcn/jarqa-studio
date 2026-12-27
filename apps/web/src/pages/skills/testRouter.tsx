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
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import SkillsPage from './SkillsPage';
import SkillWorkspacePage from './SkillWorkspacePage';

/** Test helper only: the two skill routes (and a stand-in agent route) on a memory history. */
export async function mountSkillRoutes(path: string) {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <Outlet />
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/skills', component: SkillsPage }),
      createRoute({
        getParentRoute: () => root,
        path: '/skills/$name',
        component: SkillWorkspacePage,
      }),
      createRoute({ getParentRoute: () => root, path: '/agents/$agentId' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return { router, user: userEvent.setup() };
}
