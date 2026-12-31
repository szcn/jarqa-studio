import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import ConnectionsPage from '../pages/ConnectionsPage';
import {
  asRole,
  resetRole,
  roleFacts,
  ROLE_KINDS,
  WRITER_KINDS,
  type RoleKind,
} from '../test/roles';
import { resetChat } from '../test/chat';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';

const SYSTEM = ['environments', 'knowledge', 'connections', 'settings'];
const PRIMARY = ['skill-mode', 'agents', 'skills', 'runs', 'reports'];

async function mountAt(path: string) {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <Sidebar collapsed={false} />
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/connections' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
}

const navIds = () =>
  within(screen.getByTestId('sidebar'))
    .getAllByTestId(/^nav-(?!dev)/)
    .map((link) => link.getAttribute('data-testid')!.slice(4))
    .filter((id) => !id.startsWith('dev-'));

const topBar = (kind: RoleKind) =>
  render(
    <TooltipProvider>
      <TopBarAt user={roleFacts(kind).identity.user ?? null} />
    </TooltipProvider>,
  );

function TopBarAt({ user }: { user: Parameters<typeof TopBar>[0]['user'] }) {
  // The top bar's links need a router around them.
  const root = createRootRoute({
    component: () => (
      <TopBar
        isDesktop
        sidebarCollapsed={false}
        title="Sayfa"
        onToggleSidebar={() => {}}
        onOpenMobileMenu={() => {}}
        user={user}
        workspace={null}
      />
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/settings' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return <RouterProvider router={router} />;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetRole();
});

describe('K-429: the navigation', () => {
  it('a Test mühendisi has no Connections entry; everything else is there', async () => {
    resetChat();
    asRole('tester');
    await mountAt('/');
    expect(navIds()).toEqual([...PRIMARY, ...SYSTEM.filter((id) => id !== 'connections')]);
    expect(screen.queryByTestId('nav-connections')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: every entry, Connections included, as before', async (kind) => {
    resetChat();
    asRole(kind);
    await mountAt('/');
    expect(navIds()).toEqual([...PRIMARY, ...SYSTEM]);
    expect(screen.getByTestId('nav-connections').textContent).toBe(t('nav.connections'));
  });

  it('before the server has said who is asking, nothing is taken away', async () => {
    resetChat();
    await mountAt('/');
    expect(navIds()).toEqual([...PRIMARY, ...SYSTEM]);
  });
});

describe('K-429: the top bar’s label', () => {
  it('a Test mühendisi is called that', async () => {
    await act(async () => void topBar('tester'));
    const label = await screen.findByTestId('topbar-role');
    expect(label.getAttribute('data-role')).toBe('tester');
    expect(label.textContent).toContain('Test mühendisi');
    expect(screen.queryByTestId('topbar-admin')).toBeNull();
    expect(screen.getByTestId('topbar-user').textContent).toContain('ayse');
  });

  it('an administrator of an installation with roles is called "Yönetici", once', async () => {
    await act(async () => void topBar('admin'));
    const label = await screen.findByTestId('topbar-role');
    expect(label.getAttribute('data-role')).toBe('admin');
    expect(label.textContent).toContain('Yönetici');
    expect(screen.queryByTestId('topbar-admin')).toBeNull();
  });

  it('without roles: no role label; an administrator keeps the label they had', async () => {
    await act(async () => void topBar('none'));
    await screen.findByTestId('topbar-user');
    expect(screen.queryByTestId('topbar-role')).toBeNull();
    expect(screen.queryByTestId('topbar-admin')).toBeNull();
  });

  it('without roles an administrator (admin: true, no role) is labelled as before', async () => {
    await act(
      async () =>
        void render(
          <TooltipProvider>
            <TopBarAt user={{ name: 'sahip', admin: true }} />
          </TooltipProvider>,
        ),
    );
    expect((await screen.findByTestId('topbar-admin')).textContent).toBe(t('topbar.admin'));
    expect(screen.queryByTestId('topbar-role')).toBeNull();
  });

  it('locally (nobody signed in) there is no person and no label', async () => {
    await act(
      async () =>
        void render(
          <TooltipProvider>
            <TopBarAt user={null} />
          </TooltipProvider>,
        ),
    );
    await screen.findByTestId('topbar-title');
    expect(screen.queryByTestId('topbar-user')).toBeNull();
    expect(screen.queryByTestId('topbar-role')).toBeNull();
  });
});

describe('K-429: /connections opened by its address', () => {
  it('a Test mühendisi is told the page is an administrator’s: an empty state, not an error', () => {
    asRole('tester');
    render(<ConnectionsPage />);
    const page = screen.getByTestId('admin-only-page');
    expect(page.textContent).toContain('Bu sayfa yalnız yöneticiye açık.');
    expect(within(page).getByRole('heading', { level: 1 }).textContent).toBe(
      t('connections.title'),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('server-panel')).toBeNull();
    expect(document.querySelector('button, input, a')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: the page itself, as before', (kind) => {
    asRole(kind);
    render(
      <TooltipProvider>
        <ConnectionsPage />
      </TooltipProvider>,
    );
    expect(screen.getByTestId('server-panel')).toBeTruthy();
    expect(screen.queryByTestId('admin-only-page')).toBeNull();
  });

  it('the three kinds are the ones the server can answer with', () => {
    expect(ROLE_KINDS.map((kind) => roleFacts(kind).capabilities.sharedWrite)).toEqual([
      false,
      undefined,
      undefined,
    ]);
    expect(ROLE_KINDS.map((kind) => roleFacts(kind).identity.user?.role)).toEqual([
      'tester',
      'admin',
      undefined,
    ]);
  });
});
