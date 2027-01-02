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
import { chatsApi } from '../chats/queries';
import { resetChat } from '../test/chat';
import { Sidebar } from './Sidebar';
import { SidebarPerson } from './SidebarPerson';

const SYSTEM = ['environments', 'knowledge', 'connections', 'settings'];
// K-450: "Tüm sohbetler" sits under the start page's entry, for every role. That entry is
// "Yeni sohbet" (K-468: it and "Skill Mode" are one), hooked as `new-chat`, not `nav-…`.
const PRIMARY = ['chats', 'agents', 'skills', 'runs', 'reports'];
const startEntry = () => within(screen.getByTestId('sidebar')).getByTestId('new-chat');

async function mountAt(path: string) {
  vi.spyOn(chatsApi, 'list').mockResolvedValue({ items: [], nextCursor: null, total: 0 });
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

// K-451: the label moved with the person from the top bar to the foot of the sidebar.
const foot = (kind: RoleKind) =>
  render(<SidebarPerson user={roleFacts(kind).identity.user ?? null} />);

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
    expect(startEntry().textContent).toBe(t('chat.newChat'));
    expect(screen.queryByTestId('nav-connections')).toBeNull();
  });

  it.each(WRITER_KINDS)('%s: every entry, Connections included, as before', async (kind) => {
    resetChat();
    asRole(kind);
    await mountAt('/');
    expect(navIds()).toEqual([...PRIMARY, ...SYSTEM]);
    expect(startEntry().textContent).toBe(t('chat.newChat'));
    expect(screen.getByTestId('nav-connections').textContent).toBe(t('nav.connections'));
  });

  it('before the server has said who is asking, nothing is taken away', async () => {
    resetChat();
    await mountAt('/');
    expect(navIds()).toEqual([...PRIMARY, ...SYSTEM]);
    expect(startEntry().textContent).toBe(t('chat.newChat'));
  });
});

describe('K-429: the label at the foot of the sidebar (K-451: it was the top bar’s)', () => {
  it('a Test mühendisi is called that', () => {
    foot('tester');
    const label = screen.getByTestId('sidebar-role');
    expect(label.getAttribute('data-role')).toBe('tester');
    expect(label.textContent).toContain('Test mühendisi');
    expect(screen.getAllByTestId('sidebar-role')).toHaveLength(1);
    expect(screen.getByTestId('sidebar-user').textContent).toContain('ayse');
  });

  it('an administrator of an installation with roles is called "Yönetici", once', () => {
    foot('admin');
    const label = screen.getByTestId('sidebar-role');
    expect(label.getAttribute('data-role')).toBe('admin');
    expect(label.textContent).toContain('Yönetici');
    expect(screen.getByTestId('sidebar-person').textContent?.split('Yönetici')).toHaveLength(2);
  });

  it('without roles: no role label; the person is still named', () => {
    foot('none');
    expect(screen.getByTestId('sidebar-user').textContent).toContain('biri');
    expect(screen.queryByTestId('sidebar-role')).toBeNull();
  });

  it('without roles an administrator (admin: true, no role) is labelled as before', () => {
    render(<SidebarPerson user={{ name: 'sahip', admin: true }} />);
    const label = screen.getByTestId('sidebar-role');
    expect(label.textContent).toBe(`${t('roles.label')} ${t('topbar.admin')}`);
    // Not a role of the roles feature: the marker says so.
    expect(label.getAttribute('data-role')).toBe('admin');
  });

  it('locally (nobody signed in) there is no person and no label', () => {
    render(<SidebarPerson user={null} />);
    expect(screen.getByTestId('sidebar-person')).toBeTruthy();
    expect(screen.queryByTestId('sidebar-user')).toBeNull();
    expect(screen.queryByTestId('sidebar-role')).toBeNull();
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
