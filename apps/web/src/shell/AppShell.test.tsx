import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatsApi } from '../chats/queries';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import { sidebarCollapsedSync } from '../sync/resources';
import { resetChat } from '../test/chat';
import { asRole, resetRole, type RoleKind } from '../test/roles';
import { useWorkspace } from '../workspace/store';
import type * as Host from '../embed/host';
import { AppShell } from './AppShell';
import { WorkspaceToggle } from './WorkspaceToggle';

/** Is the page inside another application's frame (K-437)? Each test says; outside by default. */
const frame = vi.hoisted(() => ({ embedded: false }));
vi.mock('../embed/host', async (original) => ({
  ...(await original<typeof Host>()),
  get embedded() {
    return frame.embedded;
  },
}));

/** The window's width, as the two breakpoints of the shell see it (768 and 1024 px). */
function atWidth(width: number) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query) =>
      ({
        matches:
          query === '(min-width: 48rem)'
            ? width >= 768
            : query === '(min-width: 64rem)'
              ? width >= 1024
              : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

function Page({ title }: { title: string }) {
  return (
    <div data-testid="test-page">
      <h1>{title}</h1>
      <WorkspaceToggle />
    </div>
  );
}

async function mount(path: string, who: RoleKind | null) {
  vi.spyOn(chatsApi, 'list').mockResolvedValue({ items: [], nextCursor: null, total: 0 });
  if (who === null) useConnection.setState({ ...initialConnectionState, health: 'ok' });
  else asRole(who);
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <AppShell />
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/', component: () => <Page title="Ana" /> }),
      createRoute({
        getParentRoute: () => root,
        path: '/settings',
        component: () => <Page title="Ayarlar" />,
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

const pressed = () => screen.getByTestId('workspace-toggle').getAttribute('aria-pressed');

beforeEach(() => {
  // jsdom has none; the split panes of the workspace observe their own size.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  resetChat();
  sidebarCollapsedSync.set(false);
  useWorkspace.getState().setWorkspaceOpen(false);
});
afterEach(() => {
  frame.embedded = false;
  sidebarCollapsedSync.set(false);
  useWorkspace.getState().setWorkspaceOpen(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetRole();
});

describe('K-451: the desktop layout has no top bar', () => {
  it('no strip and no banner; the logo and the collapse button are the head of the sidebar', async () => {
    atWidth(1440);
    await mount('/settings', 'tester');
    expect(screen.queryByTestId('mobile-strip')).toBeNull();
    expect(screen.queryByRole('banner')).toBeNull();
    expect(screen.queryByTestId('mobile-menu-button')).toBeNull();
    expect(screen.queryByTestId('topbar-title')).toBeNull();
    // The Settings shortcut of the top bar is not replaced: Settings is under "Sistem".
    expect(screen.queryByTestId('topbar-settings')).toBeNull();
    expect(screen.getByTestId('nav-settings').textContent).toBe(t('nav.settings'));

    const head = screen.getByTestId('sidebar-head');
    const home = within(head).getByTestId('home-link');
    expect(home.getAttribute('href')).toBe('/');
    expect(home.textContent).toContain('JARQA Studio');
    const toggle = within(head).getByTestId('sidebar-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe(t('nav.collapseSidebar'));
    // The page names itself: one heading, in the content.
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual([
      'Ayarlar',
    ]);
  });

  it('the person, their role and the connection state are the foot of the sidebar', async () => {
    atWidth(1440);
    await mount('/settings', 'tester');
    const foot = await screen.findByTestId('sidebar-person');
    expect(within(foot).getByTestId('sidebar-user').textContent).toContain('ayse');
    const role = within(foot).getByTestId('sidebar-role');
    expect(role.getAttribute('data-role')).toBe('tester');
    expect(role.textContent).toContain(t('roles.tester'));
    // The connection state is the link it was in the top bar.
    const status = within(foot).getByTestId('connection-status');
    expect(status.getAttribute('href')).toBe('/connections');
    expect(status.getAttribute('data-state')).toBe('connecting');
    expect(screen.getAllByTestId('connection-status')).toHaveLength(1);
  });

  it('an administrator is called "Yönetici" there, once', async () => {
    atWidth(1440);
    await mount('/settings', 'admin');
    const role = await screen.findByTestId('sidebar-role');
    expect(role.getAttribute('data-role')).toBe('admin');
    expect(role.textContent).toContain(t('roles.admin'));
    expect(screen.getAllByTestId('sidebar-role')).toHaveLength(1);
  });

  it('without an identity (local) the foot holds the connection state alone', async () => {
    atWidth(1440);
    await mount('/settings', null);
    const foot = screen.getByTestId('sidebar-person');
    expect(screen.queryByTestId('sidebar-user')).toBeNull();
    expect(screen.queryByTestId('sidebar-role')).toBeNull();
    expect(within(foot).getByTestId('connection-status')).toBeTruthy();
    expect(foot.textContent).toBe(t('connection.connecting'));
  });

  it('⌘B and the button collapse the sidebar; collapsed, the button, the way home, the person and the connection stay', async () => {
    atWidth(1440);
    const { user } = await mount('/settings', 'tester');
    const sidebar = screen.getByTestId('sidebar');
    expect(sidebar.getAttribute('data-collapsed')).toBe('false');

    await user.keyboard('{Control>}b{/Control}');
    expect(sidebar.getAttribute('data-collapsed')).toBe('true');
    expect(sidebarCollapsedSync.value).toBe(true);
    const toggle = screen.getByTestId('sidebar-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe(t('nav.expandSidebar'));
    // The link home keeps its name without the wordmark.
    expect(screen.getByTestId('home-link').textContent).toContain(t('app.name'));
    const foot = screen.getByTestId('sidebar-person');
    expect(within(foot).getByTestId('sidebar-user').textContent).toContain('ayse');
    expect(within(foot).getByTestId('sidebar-role').textContent).toContain(t('roles.tester'));
    expect(within(foot).getByTestId('connection-status').getAttribute('aria-label')).toBe(
      t('connection.ariaLabel', { status: t('connection.connecting') }),
    );

    await user.click(toggle);
    expect(sidebar.getAttribute('data-collapsed')).toBe('false');
    await user.keyboard('{Meta>}b{/Meta}');
    expect(sidebar.getAttribute('data-collapsed')).toBe('true');
  });

  it('⌘J and the button beside the page heading open and close the workspace; a page without one has neither', async () => {
    atWidth(1440);
    const { user, router } = await mount('/', null);
    // The page draws the button (the shell's view row is for the layer of a narrower window).
    const toggle = within(screen.getByTestId('test-page')).getByTestId('workspace-toggle');
    expect(screen.getAllByTestId('workspace-toggle')).toHaveLength(1);
    expect(screen.queryByTestId('view-row')).toBeNull();
    expect(pressed()).toBe('false');
    await user.keyboard('{Control>}j{/Control}');
    expect(pressed()).toBe('true');
    expect(useWorkspace.getState().layout.workspaceCollapsed).toBe(false);
    await user.click(toggle);
    expect(pressed()).toBe('false');
    // Collapsed sidebar: the same.
    await user.keyboard('{Control>}b{/Control}');
    await user.keyboard('{Meta>}j{/Meta}');
    expect(pressed()).toBe('true');
    await user.keyboard('{Meta>}j{/Meta}');
    expect(pressed()).toBe('false');

    await act(() => router.navigate({ to: '/settings' }));
    expect(screen.queryByTestId('workspace-toggle')).toBeNull();
    const before = useWorkspace.getState().layout;
    await user.keyboard('{Control>}j{/Control}');
    expect(useWorkspace.getState().layout).toEqual(before);
  });
});

describe('K-451: below 768 px a thin strip stays at the top', () => {
  it('the menu button, the page name and the connection state; the navigation is in the drawer', async () => {
    atWidth(390);
    const { user } = await mount('/settings', 'tester');
    const strip = screen.getByTestId('mobile-strip');
    expect(screen.getByRole('banner')).toBe(strip);
    expect(within(strip).getByTestId('topbar-title').textContent).toBe(t('nav.settings'));
    expect(within(strip).getByTestId('connection-status')).toBeTruthy();
    expect(screen.queryByTestId('sidebar')).toBeNull();
    expect(screen.queryByTestId('sidebar-toggle')).toBeNull();
    // The strip's own controls, in order: the menu, then the group a further button joins.
    expect(
      [...strip.querySelectorAll('button, a')].map((item) => item.getAttribute('data-testid')),
    ).toEqual(['mobile-menu-button', 'connection-status']);
    expect(strip.lastElementChild?.getAttribute('data-testid')).toBe('mobile-strip-actions');

    const menu = within(strip).getByTestId('mobile-menu-button');
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    await user.click(menu);
    const drawer = await screen.findByRole('dialog', { name: t('nav.menuTitle') });
    await waitFor(() => expect(within(drawer).getByTestId('sidebar')).toBeTruthy());
    expect(menu.getAttribute('aria-expanded')).toBe('true');
    // The drawer has its own header: no second logo link, no collapse button.
    expect(within(drawer).queryByTestId('sidebar-toggle')).toBeNull();
    // The person and the role are at the drawer's foot; the connection link stays the strip's.
    expect(within(drawer).getByTestId('sidebar-role').textContent).toContain(t('roles.tester'));
    expect(screen.getAllByTestId('connection-status')).toHaveLength(1);
    // ⌘B closes and opens the drawer here.
    await user.keyboard('{Control>}b{/Control}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('where the workspace is a layer the one button is in the view row, outside the page it covers', async () => {
    atWidth(390);
    const { user } = await mount('/', null);
    const row = screen.getByTestId('view-row');
    const toggle = within(row).getByTestId('workspace-toggle');
    expect(screen.getAllByTestId('workspace-toggle')).toHaveLength(1);
    expect(within(screen.getByTestId('test-page')).queryByTestId('workspace-toggle')).toBeNull();
    await user.click(toggle);
    expect(pressed()).toBe('true');
    expect(screen.getByTestId('workspace-layer')).toBeTruthy();
    expect(toggle.closest('[inert]')).toBeNull();
    expect(screen.getByTestId('test-page').closest('[inert]')).not.toBeNull();
    await user.keyboard('{Control>}j{/Control}');
    expect(pressed()).toBe('false');
  });
});

describe('K-451: one variable decides the layout', () => {
  /** Which of the two layouts each part of the shell drew. */
  const parts = () => ({
    strip: screen.queryByTestId('mobile-strip') !== null,
    menuButton: screen.queryByTestId('mobile-menu-button') !== null,
    sidebarToggle: screen.queryByTestId('sidebar-toggle') !== null,
  });
  const NARROW = { strip: true, menuButton: true, sidebarToggle: false };
  const DESKTOP = { strip: false, menuButton: false, sidebarToggle: true };

  it.each([
    [390, NARROW],
    [767, NARROW],
    [768, DESKTOP],
    [1023, DESKTOP],
    [1440, DESKTOP],
  ])('at %i px every part of the shell draws the same layout', async (width, layout) => {
    atWidth(width);
    await mount('/settings', 'tester');
    expect(parts()).toEqual(layout);
  });

  it('K-437: inside another application’s frame it is the narrow layout at every width, and ⌘B opens its menu', async () => {
    frame.embedded = true;
    atWidth(1440);
    const { user } = await mount('/settings', 'tester');
    expect(parts()).toEqual(NARROW);
    // The shortcut acts on the layout that is drawn: the menu of the strip, not a hidden column.
    expect(sidebarCollapsedSync.value).toBe(false);
    await user.keyboard('{Control>}b{/Control}');
    expect(sidebarCollapsedSync.value).toBe(false);
    expect(screen.getByTestId('mobile-menu-button').getAttribute('aria-expanded')).toBe('true');
  });
});
