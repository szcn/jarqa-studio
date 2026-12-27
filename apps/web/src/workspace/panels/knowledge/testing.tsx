import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { ToastProvider, TooltipProvider } from '../../../ds';
import { t } from '../../../i18n';
import { createWorkspaceStore, WorkspaceStoreContext, type WorkspaceStoreApi } from '../../store';

/**
 * Test helper only: renders inside a router (the knowledge parts link to `/knowledge` and
 * `/runs/:id`) and a workspace store of its own, on a memory history in a conversation.
 */
export function renderWithRouter(
  ui: (store: WorkspaceStoreApi) => ReactNode,
  store: WorkspaceStoreApi = createWorkspaceStore(),
) {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
      createRoute({ getParentRoute: () => root, path: '/knowledge' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId' }),
      createRoute({ getParentRoute: () => root, path: '/runs/$runId/report' }),
      createRoute({ getParentRoute: () => root, path: '/skills/$name' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/c/conv-1'] }),
  });
  const view = render(
    <RouterContextProvider router={router}>
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <WorkspaceStoreContext value={store}>{ui(store)}</WorkspaceStoreContext>
        </ToastProvider>
      </TooltipProvider>
    </RouterContextProvider>,
  );
  const panels = () =>
    store.getState().layout.panels.map((item) => ({ kind: item.kind, target: item.target }));
  return { user: userEvent.setup(), store, router, panels, view };
}
