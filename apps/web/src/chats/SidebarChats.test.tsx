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
import { useChat } from '../chat/store';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { at, conversation, mockChatActions, resetChat } from '../test/chat';
import { result, listItem, mockChatsList } from '../test/chats';
import { asRole, resetRole } from '../test/roles';
import { recentChats, SidebarChats } from './SidebarChats';

const LISTED = [
  listItem('c1', { title: 'Giriş akışı testi', updatedAt: at(30) }, { openQuestion: true }),
  listItem(
    'c2',
    { title: 'Ödeme API denetimi', updatedAt: at(20), activeMessageId: 'a9' },
    { result: result('in_progress', 'Sürüyor') },
  ),
  listItem('c3', { title: 'Favori ilan', updatedAt: at(10) }),
];

async function mount({ collapsed = false, path = '/c/c1', items = LISTED, total = 16 } = {}) {
  asRole('tester');
  mockChatActions({ loadConversations: async () => undefined });
  const list = mockChatsList(() => ({ items, total }));
  const onNavigate = vi.fn();
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <SidebarChats collapsed={collapsed} onNavigate={onNavigate} />
        <Outlet />
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/chats' }),
      createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  await screen.findByTestId('new-chat');
  if (!collapsed && items.length > 0) await screen.findAllByTestId('recent-chat');
  return { user: userEvent.setup(), router, onNavigate, list };
}

const rows = () => screen.getAllByTestId('recent-chat');
const row = (id: string) =>
  rows().find((element) => element.getAttribute('data-conversation-id') === id)!;
const titles = () => screen.getAllByTestId('recent-chat-title').map((title) => title.textContent);

afterEach(() => {
  resetChat();
  resetRole();
  vi.restoreAllMocks();
});

describe('K-450: the sidebar’s conversations', () => {
  it('asks for the person’s OWN last three with their summaries and the total', async () => {
    const { list } = await mount();
    expect(list).toHaveBeenCalledWith({
      scope: 'mine',
      limit: 3,
      include: 'summary',
      includeTotal: true,
    });
  });

  it('lists them with title, state and time; links open the conversation', async () => {
    await mount();
    expect(titles()).toEqual(['Giriş akışı testi', 'Ödeme API denetimi', 'Favori ilan']);
    expect(row('c1').getAttribute('href')).toBe('/c/c1');
    expect(within(row('c1')).getByTestId('chat-status').textContent).toBe(t('chats.waiting'));
    expect(within(row('c2')).getByTestId('chat-status').textContent).toBe('Sürüyor');
    expect(within(row('c3')).getByTestId('chat-status').textContent).toBe(t('chats.noRun'));
    expect(within(row('c1')).getByRole('time').getAttribute('datetime')).toBe(at(30));
    expect(screen.getByRole('heading', { name: t('chats.recent') })).toBeTruthy();
  });

  it('K-458: a result of several runs is the same pill here, without the run count', async () => {
    await mount({
      items: [
        listItem(
          'c1',
          { title: 'Arayüz kaldı, API geçti', updatedAt: at(30) },
          { result: result('failed', 'Başarısız', 2) },
        ),
      ],
    });
    expect(within(row('c1')).getByTestId('chat-status').textContent).toBe('Başarısız');
    expect(within(row('c1')).getByTestId('chat-status').getAttribute('data-status')).toBe('failed');
    expect(screen.queryByTestId('chat-run-count')).toBeNull();
  });

  it('marks the open one, and the one whose reply is being written', async () => {
    await mount({ path: '/c/c1' });
    expect(row('c1').getAttribute('data-active')).toBe('true');
    expect(row('c2').getAttribute('data-active')).toBe('false');
    expect(screen.getByTestId('nav-chats').getAttribute('data-active')).toBe('false');
    expect(within(row('c1')).queryByTestId('conversation-replying')).toBeNull();
    expect(within(row('c2')).getByTestId('conversation-replying')).toBeTruthy();
    expect(row('c2').textContent).toContain(t('chat.list.replying'));
  });

  it('"Tüm sohbetler" carries the count and is the place of a conversation that is not among the three', async () => {
    await mount({ path: '/c/c9' });
    const all = screen.getByTestId('nav-chats');
    expect(all.getAttribute('href')).toBe('/chats');
    expect(screen.getByTestId('chats-total').textContent).toBe('16');
    expect(all.textContent).toContain(t('chats.count', { count: '16' }));
    expect(all.getAttribute('data-active')).toBe('true');
    expect(all.getAttribute('aria-current')).toBe('true');
    for (const item of rows()) expect(item.getAttribute('data-active')).toBe('false');
  });

  it('on the table itself "Tüm sohbetler" is the current page; on the start page nothing here is', async () => {
    const { router } = await mount({ path: '/chats' });
    expect(screen.getByTestId('nav-chats').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('nav-chats').getAttribute('aria-current')).toBe('page');
    await act(() => router.navigate({ to: '/' }));
    expect(screen.getByTestId('nav-chats').getAttribute('data-active')).toBe('false');
    for (const item of rows()) expect(item.getAttribute('data-active')).toBe('false');
  });

  it('follows the chat store without a read: a new conversation, a new title, a reply, an archive', async () => {
    const { list } = await mount({ path: '/c/c9' });
    const reads = list.mock.calls.length;
    // A conversation this person has just started: first, and the open one is now its row.
    act(() => {
      useChat.setState((state) => ({
        conversations: {
          ...state.conversations,
          c9: conversation('c9', {
            title: 'Yeni sohbet',
            updatedAt: at(40),
            activeMessageId: 'm1',
          }),
        },
      }));
    });
    expect(titles()).toEqual(['Yeni sohbet', 'Giriş akışı testi', 'Ödeme API denetimi']);
    expect(row('c9').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('nav-chats').getAttribute('data-active')).toBe('false');
    expect(within(row('c9')).getByTestId('conversation-replying')).toBeTruthy();
    // Its state is not known yet: nothing is guessed.
    expect(within(row('c9')).queryByTestId('chat-status')).toBeNull();

    // A title that changed and a reply that ended.
    act(() => {
      useChat.setState((state) => ({
        conversations: {
          ...state.conversations,
          c2: conversation('c2', { title: 'Ödeme API (yeni ad)', updatedAt: at(20) }),
        },
      }));
    });
    expect(titles()).toContain('Ödeme API (yeni ad)');
    expect(within(row('c2')).queryByTestId('conversation-replying')).toBeNull();
    // The summary the server gave stays with the row.
    expect(within(row('c2')).getByTestId('chat-status').textContent).toBe('Sürüyor');

    // Archived: not a recent conversation any more; the next one moves up.
    act(() => {
      useChat.setState((state) => ({
        conversations: {
          ...state.conversations,
          c1: conversation('c1', {
            title: 'Giriş akışı testi',
            updatedAt: at(30),
            archivedAt: at(50),
          }),
        },
      }));
    });
    expect(titles()).toEqual(['Yeni sohbet', 'Ödeme API (yeni ad)', 'Favori ilan']);
    expect(list.mock.calls.length).toBe(reads);
  });

  it('somebody else’s conversation in the store (an administrator’s view) is not one of "mine"', () => {
    const others = {
      c7: conversation('c7', { updatedAt: at(90), owner: { id: 'u-ayse', name: 'ayse' } }),
      c8: conversation('c8', { updatedAt: at(80) }),
    };
    expect(recentChats(LISTED, others).map((item) => item.id)).toEqual(['c8', 'c1', 'c2']);
    // Never more than three, newest first; the fresher of the two times orders a known row.
    expect(
      recentChats(LISTED, { c3: conversation('c3', { updatedAt: at(99) }) }).map((item) => item.id),
    ).toEqual(['c3', 'c1', 'c2']);
  });

  it('starts a new conversation from its own control and tells the drawer to close', async () => {
    const { user, router, onNavigate } = await mount();
    // JARQA's "Yeni koşu": the soft brand fill with its border, not a filled button.
    const entry = screen.getByTestId('new-chat');
    expect(entry.className).toContain('bg-nav-new');
    expect(entry.className).toContain('border-nav-new-line');
    expect(entry.className).not.toContain('bg-brand-fill');
    await user.click(entry);
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(onNavigate).toHaveBeenCalled();
  });

  it('"Yeni sohbet" is the entry of the start page: one link, current there and only there', async () => {
    const { user } = await mount({ path: '/c/c1' });
    const entry = screen.getByTestId('new-chat');
    expect(entry.getAttribute('href')).toBe('/');
    expect(entry.textContent).toBe(t('chat.newChat'));
    // The icon is the mode's (two speech bubbles), not the pen of the old button.
    expect(entry.querySelector('svg')?.getAttribute('class')).toContain('lucide-messages-square');
    // With a conversation open the start page is not where the person is.
    expect(entry.getAttribute('aria-current')).toBeNull();
    // No second entry to the same address.
    expect(screen.queryByTestId('nav-skill-mode')).toBeNull();
    expect(
      screen.getAllByRole('link').filter((link) => link.getAttribute('href') === '/'),
    ).toHaveLength(1);
    await user.click(entry);
    await waitFor(() => expect(entry.getAttribute('aria-current')).toBe('page'));
  });

  it('each of the last conversations stands in a box (design 9): border, page surface, two lines of title', async () => {
    await mount({ path: '/c/c2' });
    for (const box of rows()) {
      expect(box.className).toContain('border-line');
      expect(box.className).toContain('bg-canvas');
      expect(box.className).toContain('rounded-sm');
    }
    for (const title of screen.getAllByTestId('recent-chat-title'))
      expect(title.className).toContain('line-clamp-2');
    // The open one is marked by more than colour: its own attribute and a stronger border.
    expect(row('c2').getAttribute('data-active')).toBe('true');
    expect(row('c1').getAttribute('data-active')).toBe('false');
  });

  it('a row and "Tüm sohbetler" also tell the drawer to close', async () => {
    const { user, router, onNavigate } = await mount({ path: '/' });
    await user.click(row('c2'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/c/c2'));
    await user.click(screen.getByTestId('nav-chats'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/chats'));
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it('reads the chat store’s list once when nothing has loaded it yet', async () => {
    await mount({ path: '/' });
    expect(useChat.getState().loadConversations).toHaveBeenCalledTimes(1);
  });

  it('without a conversation: the two controls, no heading, no invented row, the count the server gave', async () => {
    await mount({ path: '/', items: [], total: 0 });
    await waitFor(() => expect(screen.getByTestId('chats-total').textContent).toBe('0'));
    expect(screen.queryByTestId('recent-chat')).toBeNull();
    expect(screen.queryByRole('heading', { name: t('chats.recent') })).toBeNull();
    expect(screen.getByTestId('new-chat')).toBeTruthy();
  });

  it('shows no count until the server has said one', async () => {
    asRole('tester');
    mockChatActions({ loadConversations: async () => undefined });
    mockChatsList(() => new Promise<never>(() => {}));
    const root = createRootRoute({
      component: () => (
        <TooltipProvider>
          <SidebarChats collapsed={false} />
        </TooltipProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '/' })]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await act(async () => {
      render(<RouterProvider router={router} />);
      await router.load();
    });
    expect(screen.getByTestId('nav-chats').textContent).toBe(t('nav.chats'));
    expect(screen.queryByTestId('chats-total')).toBeNull();
  });

  it('collapsed: the new-conversation control and the way to the table, no rows', async () => {
    await mount({ collapsed: true });
    expect(screen.getByTestId('new-chat').textContent).toBe(t('chat.newChat'));
    expect(screen.getByTestId('nav-chats')).toBeTruthy();
    expect(screen.queryByTestId('recent-chats')).toBeNull();
    expect(screen.queryByTestId('recent-chat')).toBeNull();
  });
});
