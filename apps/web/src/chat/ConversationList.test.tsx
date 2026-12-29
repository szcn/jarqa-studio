import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import { at, conversation, mockChatActions, OK, resetChat } from '../test/chat';
import { ConversationList } from './ConversationList';
import { chatError, useChat, type ChatState } from './store';

function seed(list: Partial<ChatState['list']> = {}) {
  const items = [
    conversation('c1', { title: 'Giriş akışı testi', updatedAt: at(30) }),
    conversation('c2', { title: 'Ödeme API denetimi', updatedAt: at(20), activeMessageId: 'a9' }),
    conversation('c3', { title: 'Arşivdeki sohbet', updatedAt: at(10), archivedAt: at(11) }),
  ];
  const filter = list.filter ?? 'active';
  useChat.setState((state) => ({
    conversations: Object.fromEntries(items.map((item) => [item.id, item])),
    list: {
      ...state.list,
      status: 'ready',
      ids: items
        .filter((item) => (item.archivedAt !== null) === (filter === 'archived'))
        .map((item) => item.id),
      ...list,
    },
  }));
}

async function mount({ collapsed = false, path = '/c/c1' } = {}) {
  const onNavigate = vi.fn();
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <ConversationList collapsed={collapsed} onNavigate={onNavigate} />
          <Outlet />
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  await screen.findByTestId('new-chat');
  return { user: userEvent.setup(), router, onNavigate };
}

const row = (id: string) =>
  screen
    .getAllByTestId('conversation-row')
    .find((element) => element.getAttribute('data-conversation-id') === id)!;

async function openMenu(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(within(row(id)).getByTestId('conversation-menu'));
  return screen.findByRole('menu');
}

afterEach(resetChat);

describe('sidebar conversation list', () => {
  it('lists conversations with their titles, marks the open one and the one that is replying', async () => {
    seed();
    await mount();
    const links = screen.getAllByTestId('conversation-link');
    expect(links.map((link) => link.textContent)).toEqual([
      'Giriş akışı testi',
      `Ödeme API denetimi, ${t('chat.list.replying')}`,
    ]);
    expect(links[0]!.getAttribute('href')).toBe('/c/c1');
    expect(links[0]!.getAttribute('data-status')).toBe('active');
    expect(links[1]!.getAttribute('data-status')).toBeNull();
    expect(within(row('c1')).queryByTestId('conversation-replying')).toBeNull();
    expect(within(row('c2')).getByTestId('conversation-replying')).toBeTruthy();
  });

  it('starts a new conversation from its own control and tells the drawer to close', async () => {
    seed();
    const { user, router, onNavigate } = await mount();
    await user.click(screen.getByTestId('new-chat'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(onNavigate).toHaveBeenCalled();
  });

  it('reads the list once when nothing has loaded it yet', async () => {
    const actions = mockChatActions({ loadConversations: async () => undefined });
    await mount({ path: '/' });
    expect(actions.loadConversations).toHaveBeenCalledTimes(1);
  });

  it('says so when there is no conversation yet, and when reading the list failed', async () => {
    useChat.setState((state) => ({ list: { ...state.list, status: 'ready' } }));
    const actions = mockChatActions({ loadConversations: async () => undefined });
    const { user } = await mount({ path: '/' });
    expect(screen.getByTestId('conversation-list-empty').textContent).toBe(t('chat.list.empty'));

    act(() => {
      useChat.setState((state) => ({
        list: { ...state.list, status: 'error', error: chatError('unreachable') },
      }));
    });
    expect(screen.getByText(t('chat.list.loadError'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('common.retry') }));
    expect(actions.loadConversations).toHaveBeenCalledTimes(1);
  });

  it('renames in place: Enter saves the trimmed title, Esc changes nothing', async () => {
    seed();
    const actions = mockChatActions({ renameConversation: async () => OK });
    const { user } = await mount();

    await openMenu(user, 'c1');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.rename') }));
    const input = (await screen.findByTestId('conversation-rename-input')) as HTMLInputElement;
    expect(input.value).toBe('Giriş akışı testi');
    await waitFor(() => expect(document.activeElement).toBe(input));
    await user.clear(input);
    await user.type(input, '  Yeni ad  {Enter}');
    expect(actions.renameConversation).toHaveBeenCalledExactlyOnceWith('c1', 'Yeni ad');
    expect(screen.queryByTestId('conversation-rename-input')).toBeNull();

    await openMenu(user, 'c2');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.rename') }));
    await user.type(await screen.findByTestId('conversation-rename-input'), ' x{Escape}');
    expect(actions.renameConversation).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('conversation-rename-input')).toBeNull();
  });

  it('archives from the row menu, and unarchives in the archive view', async () => {
    seed();
    const actions = mockChatActions({
      setArchived: async () => OK,
      setListFilter: async (filter) => seed({ filter }),
    });
    const { user } = await mount();
    await openMenu(user, 'c2');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.archive') }));
    expect(actions.setArchived).toHaveBeenCalledExactlyOnceWith('c2', true);

    await user.click(screen.getByTestId('conversation-filter'));
    expect(actions.setListFilter).toHaveBeenCalledExactlyOnceWith('archived');
    expect(screen.getByTestId('conversation-list').getAttribute('data-filter')).toBe('archived');
    expect(screen.getByRole('heading', { name: t('chat.list.archived') })).toBeTruthy();
    expect(screen.getAllByTestId('conversation-link').map((link) => link.textContent)).toEqual([
      'Arşivdeki sohbet',
    ]);

    await openMenu(user, 'c3');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.unarchive') }));
    expect(actions.setArchived).toHaveBeenLastCalledWith('c3', false);
  });

  it('asks in the row before deleting; cancelling deletes nothing', async () => {
    seed();
    const actions = mockChatActions({ deleteConversation: async () => OK });
    const confirm = vi.spyOn(window, 'confirm');
    const { user } = await mount();
    await openMenu(user, 'c2');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.delete') }));

    const prompt = await screen.findByTestId('conversation-delete-confirm');
    expect(prompt.textContent).toContain('Ödeme API denetimi');
    expect(prompt.textContent).toContain(t('chat.list.deleteConfirm'));
    await user.click(within(prompt).getByRole('button', { name: t('common.cancel') }));
    expect(screen.queryByTestId('conversation-delete-confirm')).toBeNull();
    expect(actions.deleteConversation).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('deletes after confirmation and leaves a deleted conversation that was open', async () => {
    seed();
    const actions = mockChatActions({ deleteConversation: async () => OK });
    const { user, router } = await mount({ path: '/c/c1' });
    await openMenu(user, 'c1');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.delete') }));
    await user.click(await screen.findByTestId('conversation-delete-confirm-action'));
    expect(actions.deleteConversation).toHaveBeenCalledExactlyOnceWith('c1');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });

  it('reports an action the server refused', async () => {
    seed();
    mockChatActions({ setArchived: async () => ({ ok: false, error: chatError('unreachable') }) });
    const { user } = await mount();
    await openMenu(user, 'c1');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.archive') }));
    expect((await screen.findAllByText(t('chat.list.actionFailed'))).length).toBeGreaterThan(0);
    expect(screen.getAllByText(t('chat.errors.unreachable')).length).toBeGreaterThan(0);
  });

  it('loads more when the server has another page', async () => {
    seed({ nextCursor: 'cursor-2' });
    const actions = mockChatActions({ loadMoreConversations: async () => undefined });
    const { user } = await mount();
    await user.click(screen.getByTestId('conversation-load-more'));
    expect(actions.loadMoreConversations).toHaveBeenCalledTimes(1);
  });

  it('K-374: somebody else’s conversation (an administrator’s view) names its owner and has no menu', async () => {
    seed();
    useChat.setState((state) => ({
      conversations: {
        ...state.conversations,
        c2: { ...state.conversations.c2!, owner: { id: 'u-ayse', name: 'ayse' } },
      },
    }));
    await mount();
    expect(within(row('c2')).getByTestId('conversation-owner').textContent).toBe(
      `, ${t('chat.list.ownedBy', { name: 'ayse' })}ayse`,
    );
    expect(within(row('c2')).queryByTestId('conversation-menu')).toBeNull();
    // One's own row is as before.
    expect(within(row('c1')).queryByTestId('conversation-owner')).toBeNull();
    expect(within(row('c1')).getByTestId('conversation-menu')).toBeTruthy();
  });

  it('shows only the new-conversation control when the sidebar is collapsed', async () => {
    seed();
    await mount({ collapsed: true });
    expect(screen.getByTestId('new-chat').textContent).toBe(t('chat.newChat'));
    expect(screen.queryByTestId('conversation-list')).toBeNull();
    expect(screen.queryByTestId('conversation-row')).toBeNull();
  });
});
