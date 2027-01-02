import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
} from '@tanstack/react-router';
import { NotFoundPage } from './pages/NotFoundPage';
import { AppShell } from './shell/AppShell';

const rootRoute = createRootRoute({ component: AppShell, notFoundComponent: NotFoundPage });

/**
 * Every page is its own chunk, loaded when its route is first visited. The shell (top bar,
 * sidebar, connection, sync) is the only thing in the entry chunk.
 */
const route = (path: string, component: ReturnType<typeof lazyRouteComponent>) =>
  createRoute({ getParentRoute: () => rootRoute, path, component });

/**
 * Skill Mode is one view for two addresses: the landing page and a conversation. Both are
 * children of a pathless route that owns the component, so going from `/` to `/c/<id>` (the
 * first message was sent) changes the address without remounting the composer.
 */
const chatRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'chat',
  component: lazyRouteComponent(() => import('./pages/SkillModePage')),
});
const chatRoutes = chatRoute.addChildren([
  createRoute({ getParentRoute: () => chatRoute, path: '/' }),
  createRoute({ getParentRoute: () => chatRoute, path: '/c/$conversationId' }),
]);

const productRoutes = [
  chatRoutes,
  // K-450: every conversation in a full-page table; its filter lives in the address.
  route(
    '/chats',
    lazyRouteComponent(() => import('./pages/chats/ChatsPage')),
  ),
  // Library pages. A detail page is a sibling of its list, not a child: each fills the page.
  route(
    '/agents',
    lazyRouteComponent(() => import('./pages/agents/AgentsPage')),
  ),
  route(
    '/agents/$agentId',
    lazyRouteComponent(() => import('./pages/agents/AgentDetailPage')),
  ),
  route(
    '/skills',
    lazyRouteComponent(() => import('./pages/skills/SkillsPage')),
  ),
  route(
    '/skills/$name',
    lazyRouteComponent(() => import('./pages/skills/SkillWorkspacePage')),
  ),
  route(
    '/runs',
    lazyRouteComponent(() => import('./pages/runs/RunsPage')),
  ),
  route(
    '/runs/$runId',
    lazyRouteComponent(() => import('./pages/runs/RunPage')),
  ),
  route(
    '/runs/$runId/report',
    lazyRouteComponent(() => import('./pages/runs/RunReportPage')),
  ),
  route(
    '/runs/$runId/compare/$otherId',
    lazyRouteComponent(() => import('./pages/runs/RunComparePage')),
  ),
  route(
    '/reports',
    lazyRouteComponent(() => import('./pages/reports/ReportsPage')),
  ),
  route(
    '/environments',
    lazyRouteComponent(() => import('./pages/environments/EnvironmentsPage')),
  ),
  route(
    '/knowledge',
    lazyRouteComponent(() => import('./pages/knowledge/KnowledgePage')),
  ),
  route(
    '/connections',
    lazyRouteComponent(() => import('./pages/ConnectionsPage')),
  ),
  route(
    '/settings',
    lazyRouteComponent(() => import('./pages/SettingsPage')),
  ),
];

/**
 * Development-only routes. `import.meta.env.DEV` is a build-time constant, so in a production
 * build this array is empty and the dynamic imports (and their chunks) are removed entirely.
 */
const devRoutes = import.meta.env.DEV
  ? [
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/dev/design-system',
        component: lazyRouteComponent(() => import('./dev/DesignSystemPage'), 'DesignSystemPage'),
      }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/dev/workspace',
        component: lazyRouteComponent(() => import('./dev/WorkspaceFixturePage')),
      }),
    ]
  : [];

const routeTree = rootRoute.addChildren([...productRoutes, ...devRoutes]);

export const router = createRouter({
  routeTree,
  defaultPreload: false,
  scrollRestoration: false,
});
