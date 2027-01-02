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
import { ApiClientError } from '../../api/client';
import { chatError, useChat } from '../../chat/store';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { at, conversation, mockChatActions, OK, resetChat } from '../../test/chat';
import { result, listItem, mockChatsList, zeroCounts, type ListParams } from '../../test/chats';
import { asRole, resetRole, roleFacts, type RoleKind } from '../../test/roles';
import ChatsPage, { CHATS_SEARCH_DEBOUNCE_MS } from './ChatsPage';

const ITEMS = [
  listItem(
    'c1',
    { title: 'Giriş akışı testi', updatedAt: at(30) },
    { jiraKey: 'DEMO-1', platforms: ['web'], result: result('passed', 'Geçti') },
  ),
  listItem(
    'c2',
    { title: 'Ödeme API denetimi', updatedAt: at(20), activeMessageId: 'a9' },
    {
      jiraKey: 'KLM-7222',
      platforms: ['ios', 'android'],
      result: result('failed', 'Başarısız'),
      openQuestion: true,
    },
  ),
  listItem('c3', { title: '', updatedAt: at(10) }),
];
const ARCHIVED = [listItem('c9', { title: 'Arşivdeki sohbet', archivedAt: at(11) })];
const COUNTS = { ...zeroCounts(), waiting: 1, passed: 1, failed: 1, no_run: 1 };

/** The server as the page sees it: the two sides, their counts, a status and a search. */
function server(
  over: (params: ListParams) => ReturnType<Parameters<typeof mockChatsList>[0]> | undefined = () =>
    undefined,
) {
  return mockChatsList((params) => {
    const custom = over(params);
    if (custom !== undefined) return custom;
    if (params.archived === true)
      return {
        items: params.limit === 1 ? ARCHIVED.slice(0, 1) : ARCHIVED,
        total: ARCHIVED.length,
        counts: zeroCounts(),
      };
    let items = ITEMS;
    if (params.status === 'waiting') items = ITEMS.filter((item) => item.summary?.openQuestion);
    else if (params.status !== undefined)
      items = ITEMS.filter((item) => item.summary?.result?.verdict === params.status);
    if (params.q !== undefined)
      items = items.filter((item) =>
        item.title.toLocaleLowerCase('tr').includes(params.q!.toLocaleLowerCase('tr')),
      );
    return { items, total: items.length, counts: COUNTS };
  });
}

const LOCAL = {
  mode: 'local' as const,
  identity: { required: false, present: false, user: null },
};

async function mount({ path = '/chats', role = 'tester' as RoleKind | 'local' } = {}) {
  if (role === 'local') asRole('none', roleFacts('none', LOCAL));
  else asRole(role);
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
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/chats', component: ChatsPage }),
      createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  await screen.findByTestId('chats-page');
  return { user: userEvent.setup(), router };
}

const rows = () => screen.queryAllByTestId('conversation-row');
const row = (id: string) =>
  rows().find((element) => element.getAttribute('data-conversation-id') === id)!;
const titles = () => screen.getAllByTestId('conversation-link').map((link) => link.textContent);
const ready = () => waitFor(() => expect(rows().length).toBeGreaterThan(0));
const tableCalls = (list: ReturnType<typeof server>) =>
  list.mock.calls.map(([params]) => params!).filter((params) => params.include === 'summary');
const lastTableCall = (list: ReturnType<typeof server>) => tableCalls(list).at(-1)!;
const search = (router: { state: { location: { search: unknown } } }) =>
  router.state.location.search as Record<string, unknown>;

async function openMenu(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(within(row(id)).getByTestId('conversation-menu'));
  return screen.findByRole('menu');
}

afterEach(() => {
  resetChat();
  resetRole();
  vi.restoreAllMocks();
});

describe('K-450: /chats, the conversation table', () => {
  it('a visible h1 "Sohbetler", the server’s count, and a real table with header cells', async () => {
    server();
    await mount();
    await ready();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Sohbetler');
    expect(screen.getByTestId('chats-count').textContent).toBe('3 sohbet');
    const table = screen.getByRole('table', { name: t('chats.tableLabel') });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Sohbet', 'Jira', 'Platform', 'Son test', 'Güncelleme', t('chats.column.actions')]);
    expect(within(table).getAllByRole('rowheader')).toHaveLength(3);
  });

  it('a row: title link, Jira key, platforms by their names, state, time; empty cells say so', async () => {
    server();
    await mount();
    await ready();
    expect(titles()).toEqual(['Giriş akışı testi', 'Ödeme API denetimi', t('chat.untitled')]);
    const link = within(row('c1')).getByTestId('conversation-link');
    expect(link.getAttribute('href')).toBe('/c/c1');
    expect(row('c1').textContent).toContain('DEMO-1');
    expect(within(row('c1')).getByTestId('conversation-platforms').textContent).toBe('Web');
    expect(within(row('c2')).getByTestId('conversation-platforms').textContent).toBe(
      'iOS, Android',
    );
    expect(within(row('c1')).getByRole('time').getAttribute('datetime')).toBe(at(30));
    // No Jira key, no platform: a dash to the eye, a word to a reader; never an invented value.
    expect(within(row('c3')).getByTestId('conversation-platforms').textContent).toBe(
      t('chats.none') + t('chats.noneRead'),
    );
    expect(within(row('c3')).getByTestId('chat-status').textContent).toBe(t('chats.noRun'));
  });

  it('state: an open question comes before the result; else the server’s verdict label', async () => {
    server();
    await mount();
    await ready();
    expect(within(row('c2')).getByTestId('chat-status').getAttribute('data-status')).toBe(
      'waiting',
    );
    expect(within(row('c2')).getByTestId('chat-status').textContent).toBe(t('chats.waiting'));
    expect(within(row('c1')).getByTestId('chat-status').textContent).toBe('Geçti');
    // One run: nothing beside the pill.
    expect(screen.queryByTestId('chat-run-count')).toBeNull();
  });

  it('K-458: a result made of two runs says "2 koşu" beside the pill, in the row that is also the card', async () => {
    server(() => ({
      items: [
        listItem(
          'c7',
          { title: 'Arayüz kaldı, API geçti', updatedAt: at(40) },
          { result: result('failed', 'Başarısız', 2) },
        ),
        ITEMS[0]!,
      ],
      total: 2,
      counts: { ...zeroCounts(), failed: 1, passed: 1 },
    }));
    await mount();
    await ready();
    expect(within(row('c7')).getByTestId('chat-status').textContent).toBe('Başarısız');
    expect(within(row('c7')).getByTestId('chat-run-count').textContent).toBe('2 koşu');
    expect(within(row('c1')).queryByTestId('chat-run-count')).toBeNull();
  });

  it('marks the conversation whose reply is being written, and follows the chat store', async () => {
    server();
    await mount();
    await ready();
    expect(within(row('c2')).getByTestId('conversation-replying')).toBeTruthy();
    expect(row('c2').textContent).toContain(t('chat.list.replying'));
    expect(within(row('c1')).queryByTestId('conversation-replying')).toBeNull();
    // The store hears the reply start in c1, end in c2, and c1's new title: no reload.
    act(() => {
      useChat.setState({
        conversations: {
          c1: conversation('c1', {
            title: 'Giriş (yeni ad)',
            activeMessageId: 'm7',
            updatedAt: at(31),
          }),
          c2: conversation('c2', { title: 'Ödeme API denetimi', updatedAt: at(20) }),
        },
      });
    });
    expect(within(row('c1')).getByTestId('conversation-replying')).toBeTruthy();
    expect(within(row('c2')).queryByTestId('conversation-replying')).toBeNull();
    expect(titles()[0]).toBe('Giriş (yeni ad)');
  });

  it('clicking a row opens the conversation; a control inside the row does not', async () => {
    server();
    const { user, router } = await mount();
    await ready();
    await openMenu(user, 'c1');
    await user.keyboard('{Escape}');
    expect(router.state.location.pathname).toBe('/chats');
    await user.click(within(row('c2')).getByTestId('conversation-platforms'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/c/c2'));
  });

  it('Enter on the title link opens the conversation', async () => {
    server();
    const { user, router } = await mount();
    await ready();
    within(row('c1')).getByTestId('conversation-link').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/c/c1'));
  });
});

describe('K-450: /chats by role', () => {
  it('a Test mühendisi: no owner column, no switch, no scope in the request', async () => {
    const list = server();
    await mount({ role: 'tester' });
    await ready();
    expect(screen.queryByRole('columnheader', { name: 'Sahip' })).toBeNull();
    expect(screen.queryByTestId('chats-scope')).toBeNull();
    expect(screen.queryByTestId('conversation-owner')).toBeNull();
    expect(list.mock.calls.every(([params]) => params?.scope === undefined)).toBe(true);
    expect(screen.getByTestId('chats-search').getAttribute('placeholder')).toBe(
      t('chats.searchPlaceholder'),
    );
  });

  it('a local installation (no identity): the same, neither of the two', async () => {
    const list = server();
    await mount({ role: 'local' });
    await ready();
    expect(screen.queryByRole('columnheader', { name: 'Sahip' })).toBeNull();
    expect(screen.queryByTestId('chats-scope')).toBeNull();
    expect(list.mock.calls.every(([params]) => params?.scope === undefined)).toBe(true);
  });

  it('an administrator: the owner column and "Benim | Herkes", default Benim', async () => {
    const list = server((params) =>
      params.archived !== true && params.scope === 'all'
        ? {
            items: [
              ...ITEMS,
              listItem('c4', {
                title: 'Başkasının sohbeti',
                owner: { id: 'u-ayse', name: 'ayse' },
              }),
            ],
            total: 4,
            counts: { ...COUNTS, no_run: 2 },
          }
        : undefined,
    );
    const { user, router } = await mount({ role: 'admin' });
    await ready();
    expect(screen.getByRole('columnheader', { name: 'Sahip' })).toBeTruthy();
    const group = screen.getByRole('radiogroup', { name: t('chats.scopeLabel') });
    const [mine, all] = within(group).getAllByRole('radio');
    expect(mine!.textContent).toBe('Benim');
    expect(mine!.getAttribute('aria-checked')).toBe('true');
    expect(all!.getAttribute('aria-checked')).toBe('false');
    expect(lastTableCall(list).scope).toBe('mine');
    // Their own rows carry no owner from the server: the signed-in person's name is written.
    expect(within(row('c1')).getByTestId('conversation-owner').textContent).toBe('sahip');
    expect(screen.getByTestId('chats-search').getAttribute('placeholder')).toBe(
      t('chats.searchPlaceholderOwner'),
    );

    await user.click(all!);
    await waitFor(() => expect(search(router).scope).toBe('all'));
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(lastTableCall(list).scope).toBe('all');
    expect(within(row('c4')).getByTestId('conversation-owner').textContent).toBe('ayse');
    expect(screen.getByTestId('chats-count').textContent).toBe('4 sohbet');
    // K-374: somebody else's conversation is read-only: no menu. One's own keeps it.
    expect(within(row('c4')).queryByTestId('conversation-menu')).toBeNull();
    expect(within(row('c1')).getByTestId('conversation-menu')).toBeTruthy();

    // The arrow keys move the choice, as in any radio group.
    all!.focus();
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(search(router).scope).toBeUndefined());
    await waitFor(() => expect(mine!.getAttribute('aria-checked')).toBe('true'));
  });

  it('the address may open "Herkes" directly for an administrator; a tester’s scope=all is ignored', async () => {
    const list = server();
    await mount({ role: 'admin', path: '/chats?scope=all' });
    await ready();
    expect(screen.getByTestId('chats-scope-all').getAttribute('aria-checked')).toBe('true');
    expect(lastTableCall(list).scope).toBe('all');
  });

  it('a tester’s address with scope=all sends no scope', async () => {
    const list = server();
    await mount({ role: 'tester', path: '/chats?scope=all' });
    await ready();
    expect(list.mock.calls.every(([params]) => params?.scope === undefined)).toBe(true);
  });
});

describe('K-450: chips, search and the address', () => {
  it('the chips are a labelled group with a pressed state and the server’s counts', async () => {
    server();
    await mount();
    await ready();
    const group = screen.getByRole('group', { name: t('chats.viewLabel') });
    const chips = within(group).getAllByRole('button');
    expect(chips.map((chip) => chip.getAttribute('data-testid'))).toEqual(
      ['all', 'waiting', 'running', 'failed', 'passed', 'blocked', 'archived'].map(
        (view) => `chats-view-${view}`,
      ),
    );
    expect(chips.map((chip) => chip.getAttribute('aria-pressed'))).toEqual([
      'true',
      'false',
      'false',
      'false',
      'false',
      'false',
      'false',
    ]);
    const count = (view: string) => screen.getByTestId(`chats-view-count-${view}`).textContent;
    // Tümü: the nine run statuses (waiting overlaps them and is not added).
    expect(count('all')).toBe('3');
    expect(count('waiting')).toBe('1');
    expect(count('running')).toBe('0');
    expect(count('failed')).toBe('1');
    expect(count('passed')).toBe('1');
    expect(count('blocked')).toBe('0');
    // Arşiv: the archive's own total, asked for apart.
    expect(count('archived')).toBe('1');
    expect(chips[0]!.textContent).toContain('Tümü');
    expect(chips[1]!.textContent).toContain('Yanıtını bekliyor');
    expect(chips[2]!.textContent).toContain('Sürüyor');
    expect(chips[3]!.textContent).toContain('Başarısız');
    expect(chips[4]!.textContent).toContain('Geçti');
    expect(chips[5]!.textContent).toContain('Engelli');
    expect(chips[6]!.textContent).toContain('Arşiv');
  });

  it('a chip goes to the address and to the server, and back again', async () => {
    const list = server();
    const { user, router } = await mount();
    await ready();
    await user.click(screen.getByTestId('chats-view-failed'));
    await waitFor(() => expect(search(router)).toEqual({ status: 'failed' }));
    await waitFor(() => expect(lastTableCall(list).status).toBe('failed'));
    expect(screen.getByTestId('chats-view-failed').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('chats-view-all').getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(screen.getByTestId('chats-count').textContent).toBe('1 sohbet'));

    await user.click(screen.getByTestId('chats-view-waiting'));
    await waitFor(() => expect(search(router)).toEqual({ status: 'waiting' }));
    await waitFor(() => expect(titles()).toEqual(['Ödeme API denetimi']));

    // Back steps through the filters.
    await act(() => router.history.back());
    await waitFor(() => expect(search(router)).toEqual({ status: 'failed' }));
    await waitFor(() =>
      expect(screen.getByTestId('chats-view-failed').getAttribute('aria-pressed')).toBe('true'),
    );
    await user.click(screen.getByTestId('chats-view-all'));
    await waitFor(() => expect(search(router)).toEqual({}));
    await waitFor(() => expect(lastTableCall(list).status).toBeUndefined());
  });

  it('the address decides the first view: a status, a search (a reload keeps the filter)', async () => {
    const list = server();
    await mount({ path: '/chats?status=passed&q=giri%C5%9F' });
    await ready();
    expect(screen.getByTestId('chats-view-passed').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('chats-search') as HTMLInputElement).value).toBe('giriş');
    expect(lastTableCall(list)).toMatchObject({ status: 'passed', q: 'giriş', archived: false });
    expect(titles()).toEqual(['Giriş akışı testi']);
  });

  it('the archive is a chip: its rows, its own request, unarchive in the row menu', async () => {
    const list = server();
    const actions = mockChatActions({ setArchived: async () => OK });
    const { user, router } = await mount();
    await ready();
    await user.click(screen.getByTestId('chats-view-archived'));
    await waitFor(() => expect(search(router)).toEqual({ archived: 1 }));
    await waitFor(() => expect(titles()).toEqual(['Arşivdeki sohbet']));
    expect(lastTableCall(list)).toMatchObject({ archived: true });
    expect(lastTableCall(list).status).toBeUndefined();
    expect(screen.getByTestId('chats-page').getAttribute('data-view')).toBe('archived');
    expect(screen.getByTestId('chats-count').textContent).toBe('1 sohbet');
    // The active statuses keep their numbers while the archive is shown.
    expect(screen.getByTestId('chats-view-count-failed').textContent).toBe('1');

    await openMenu(user, 'c9');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.unarchive') }));
    expect(actions.setArchived).toHaveBeenCalledExactlyOnceWith('c9', false);
  });

  it('the search waits for typing to rest, then sends q and keeps one history entry', async () => {
    const list = server();
    const { user, router } = await mount();
    await ready();
    const before = tableCalls(list).length;
    const entries = router.history.length;
    await user.type(screen.getByTestId('chats-search'), 'ÖDEME');
    // Still typing: nothing has been asked.
    expect(tableCalls(list)).toHaveLength(before);
    expect(search(router)).toEqual({});
    await waitFor(() => expect(search(router)).toEqual({ q: 'ÖDEME' }), {
      timeout: CHATS_SEARCH_DEBOUNCE_MS * 4,
    });
    await waitFor(() => expect(lastTableCall(list).q).toBe('ÖDEME'));
    // One request for the whole word, and the counts carry the same search.
    expect(tableCalls(list)).toHaveLength(before + 1);
    expect(
      list.mock.calls.filter(([params]) => params?.limit === 1 && params.q === 'ÖDEME'),
    ).toHaveLength(2);
    expect(router.history.length).toBe(entries);
    await waitFor(() => expect(titles()).toEqual(['Ödeme API denetimi']));

    await user.click(screen.getByTestId('chats-search-clear'));
    await waitFor(() => expect(search(router)).toEqual({}));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it('a search keeps the chip, a chip keeps the search', async () => {
    const list = server();
    const { user, router } = await mount({ path: '/chats?status=failed' });
    await ready();
    await user.type(screen.getByTestId('chats-search'), 'api');
    await waitFor(() => expect(search(router)).toEqual({ q: 'api', status: 'failed' }), {
      timeout: CHATS_SEARCH_DEBOUNCE_MS * 4,
    });
    await user.click(screen.getByTestId('chats-view-waiting'));
    await waitFor(() => expect(search(router)).toEqual({ q: 'api', status: 'waiting' }));
    await waitFor(() => expect(lastTableCall(list)).toMatchObject({ q: 'api', status: 'waiting' }));
  });
});

describe('K-450: paging', () => {
  it('"Daha fazla yükle" asks for the next page with the server’s cursor and the same filters', async () => {
    const list = server((params) => {
      if (params.limit === 1 || params.status !== 'failed') return undefined;
      return params.cursor === 'cursor-2'
        ? { items: [listItem('c8', { title: 'İkinci sayfa' })], nextCursor: null }
        : { items: [ITEMS[1]!], nextCursor: 'cursor-2' };
    });
    const { user } = await mount({ path: '/chats?status=failed&q=a' });
    await ready();
    expect(lastTableCall(list).cursor).toBeNull();
    await user.click(screen.getByTestId('conversation-load-more'));
    await waitFor(() => expect(titles()).toEqual(['Ödeme API denetimi', 'İkinci sayfa']));
    expect(lastTableCall(list)).toMatchObject({
      cursor: 'cursor-2',
      status: 'failed',
      q: 'a',
      archived: false,
      include: 'summary',
    });
    // The last page: nothing more to ask for.
    expect(screen.queryByTestId('conversation-load-more')).toBeNull();
  });

  it('no button when the server has no other page', async () => {
    server();
    await mount();
    await ready();
    expect(screen.queryByTestId('conversation-load-more')).toBeNull();
  });
});

describe('K-450: the row menu', () => {
  it('renames in place: Enter saves the trimmed title, Esc changes nothing', async () => {
    server();
    const actions = mockChatActions({ renameConversation: async () => OK });
    const { user } = await mount();
    await ready();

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

  it('archives from the row menu; the row leaves the view once the store has heard of it', async () => {
    server();
    const actions = mockChatActions({
      setArchived: async (id) => {
        useChat.setState((state) => ({
          conversations: { ...state.conversations, [id]: conversation(id, { archivedAt: at(60) }) },
        }));
        return OK;
      },
    });
    const { user } = await mount();
    await ready();
    await openMenu(user, 'c2');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.archive') }));
    expect(actions.setArchived).toHaveBeenCalledExactlyOnceWith('c2', true);
    await waitFor(() => expect(row('c2')).toBeUndefined());
    expect(rows()).toHaveLength(2);
  });

  it('asks in the row before deleting; cancelling deletes nothing', async () => {
    server();
    const actions = mockChatActions({ deleteConversation: async () => OK });
    const confirm = vi.spyOn(window, 'confirm');
    const { user } = await mount();
    await ready();
    await openMenu(user, 'c2');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.delete') }));

    const prompt = await screen.findByTestId('conversation-delete-confirm');
    expect(prompt.textContent).toContain('Ödeme API denetimi');
    expect(prompt.textContent).toContain(t('chat.list.deleteConfirm'));
    expect(row('c2').contains(prompt)).toBe(true);
    await user.click(within(prompt).getByRole('button', { name: t('common.cancel') }));
    expect(screen.queryByTestId('conversation-delete-confirm')).toBeNull();
    expect(actions.deleteConversation).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(3);
  });

  it('deletes after confirmation: the row is gone at once and the page stays', async () => {
    server();
    const actions = mockChatActions({ deleteConversation: async () => OK });
    const { user, router } = await mount();
    await ready();
    await openMenu(user, 'c1');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.delete') }));
    await user.click(await screen.findByTestId('conversation-delete-confirm-action'));
    expect(actions.deleteConversation).toHaveBeenCalledExactlyOnceWith('c1');
    await waitFor(() => expect(row('c1')).toBeUndefined());
    expect(router.state.location.pathname).toBe('/chats');
  });

  it('K-469: the keyboard stays in the table when a row is deleted: the next row, else the one before', async () => {
    server();
    mockChatActions({ deleteConversation: async () => OK });
    const { user } = await mount();
    await ready();
    const link = (id: string) => within(row(id)).getByTestId('conversation-link');
    await openMenu(user, 'c1');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.delete') }));
    await user.click(await screen.findByTestId('conversation-delete-confirm-action'));
    await waitFor(() => expect(row('c1')).toBeUndefined());
    await waitFor(() => expect(document.activeElement).toBe(link('c2')));

    // The last row of the table has none after it.
    await openMenu(user, 'c3');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.delete') }));
    await user.click(await screen.findByTestId('conversation-delete-confirm-action'));
    await waitFor(() => expect(row('c3')).toBeUndefined());
    await waitFor(() => expect(document.activeElement).toBe(link('c2')));

    // No row is left: the place is the page itself, not the top of the document.
    await openMenu(user, 'c2');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.delete') }));
    await user.click(await screen.findByTestId('conversation-delete-confirm-action'));
    await waitFor(() => expect(rows()).toHaveLength(0));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('chats-page')));
  });

  it('K-469: the same when a row is archived and leaves the view', async () => {
    server();
    mockChatActions({
      setArchived: async (id) => {
        useChat.setState((state) => ({
          conversations: { ...state.conversations, [id]: conversation(id, { archivedAt: at(60) }) },
        }));
        return OK;
      },
    });
    const { user } = await mount();
    await ready();
    await openMenu(user, 'c2');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.archive') }));
    await waitFor(() => expect(row('c2')).toBeUndefined());
    await waitFor(() =>
      expect(document.activeElement).toBe(within(row('c3')).getByTestId('conversation-link')),
    );
  });

  describe('K-469: a row that leaves while the person is somewhere else takes no focus', () => {
    const link = (id: string) => within(row(id)).getByTestId('conversation-link');
    const leaves = (id: string) =>
      act(() => {
        useChat.setState((state) => ({
          conversations: { ...state.conversations, [id]: conversation(id, { archivedAt: at(60) }) },
        }));
      });
    let outside: HTMLElement | null = null;
    const beside = (tag: 'button' | 'div'): HTMLElement => {
      outside = document.createElement(tag);
      document.body.append(outside);
      return outside;
    };
    afterEach(() => {
      outside?.remove();
      outside = null;
    });

    it('the keyboard went on to the search box: it stays there', async () => {
      server();
      await mount();
      await ready();
      act(() => link('c2').focus());
      act(() => screen.getByTestId('chats-search').focus());
      leaves('c2');
      await waitFor(() => expect(row('c2')).toBeUndefined());
      expect(document.activeElement).toBe(screen.getByTestId('chats-search'));
    });

    it('it went on inside the page and then nowhere: the row is no longer the place', async () => {
      server();
      await mount();
      await ready();
      act(() => link('c2').focus());
      const box = screen.getByTestId('chats-search');
      act(() => box.focus());
      act(() => box.blur());
      expect(document.activeElement).toBe(document.body);
      leaves('c2');
      await waitFor(() => expect(row('c2')).toBeUndefined());
      expect(document.activeElement).toBe(document.body);
    });

    it('it went on to something outside the page: that keeps it', async () => {
      server();
      await mount();
      await ready();
      const button = beside('button');
      act(() => link('c2').focus());
      act(() => button.focus());
      leaves('c2');
      await waitFor(() => expect(row('c2')).toBeUndefined());
      expect(document.activeElement).toBe(button);
    });

    it('a press outside the page, on a place that takes no focus: nothing is focused afterwards', async () => {
      server();
      const { user } = await mount();
      await ready();
      const space = beside('div');
      act(() => link('c2').focus());
      await user.click(space);
      expect(document.activeElement).toBe(document.body);
      leaves('c2');
      await waitFor(() => expect(row('c2')).toBeUndefined());
      expect(document.activeElement).toBe(document.body);
    });

    it('with the keyboard still in the row, the place goes to the next one (no action of the person)', async () => {
      server();
      await mount();
      await ready();
      act(() => link('c2').focus());
      leaves('c2');
      await waitFor(() => expect(row('c2')).toBeUndefined());
      await waitFor(() => expect(document.activeElement).toBe(link('c3')));
    });
  });

  it('reports an action the server refused, and keeps the row', async () => {
    server();
    mockChatActions({ setArchived: async () => ({ ok: false, error: chatError('unreachable') }) });
    const { user } = await mount();
    await ready();
    await openMenu(user, 'c1');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.archive') }));
    expect((await screen.findAllByText(t('chat.list.actionFailed'))).length).toBeGreaterThan(0);
    expect(screen.getAllByText(t('chat.errors.unreachable')).length).toBeGreaterThan(0);
    expect(row('c1')).toBeTruthy();
  });
});

describe('K-450: empty, failed and narrow', () => {
  it('no conversation at all: says so and offers a new one', async () => {
    mockChatsList(() => ({ items: [], total: 0, counts: zeroCounts() }));
    await mount();
    const empty = await screen.findByTestId('conversation-list-empty');
    expect(empty.textContent).toContain(t('chats.emptyTitle'));
    expect(
      within(empty)
        .getByRole('link', { name: t('chat.newChat') })
        .getAttribute('href'),
    ).toBe('/');
    expect(screen.queryByTestId('chats-no-match')).toBeNull();
    expect(screen.getByTestId('chats-count').textContent).toBe('0 sohbet');
  });

  it('nothing matches the filter: another text, and one click clears the filter', async () => {
    server();
    const { user, router } = await mount({ path: '/chats?status=blocked&q=yok' });
    const none = await screen.findByTestId('chats-no-match');
    expect(none.textContent).toContain(t('chats.noMatchTitle'));
    expect(none.textContent).not.toContain(t('chats.emptyTitle'));
    expect(screen.queryByTestId('conversation-list-empty')).toBeNull();
    await user.click(screen.getByTestId('chats-clear-filter'));
    await waitFor(() => expect(search(router)).toEqual({}));
    await ready();
    expect((screen.getByTestId('chats-search') as HTMLInputElement).value).toBe('');
  });

  it('an empty archive says it is the archive that is empty', async () => {
    mockChatsList(() => ({ items: [], total: 0, counts: zeroCounts() }));
    await mount({ path: '/chats?archived=1' });
    expect((await screen.findByTestId('chats-no-match')).textContent).toContain(
      t('chats.emptyArchivedTitle'),
    );
  });

  it('an administrator without a conversation of their own is pointed to "Herkes"', async () => {
    mockChatsList(() => ({ items: [], total: 0, counts: zeroCounts() }));
    await mount({ role: 'admin' });
    expect((await screen.findByTestId('conversation-list-empty')).textContent).toContain(
      t('chats.emptyMineBody'),
    );
  });

  it('says so when reading the list failed, and reads again on request', async () => {
    let fail = true;
    const list = mockChatsList(() => {
      if (fail) throw new ApiClientError('network', 'yok');
      return { items: ITEMS, total: 3, counts: COUNTS };
    });
    const { user } = await mount();
    const error = await screen.findByTestId('chats-error');
    expect(error.textContent).toContain(t('chats.loadErrorTitle'));
    expect(within(error).getByRole('alert')).toBeTruthy();
    fail = false;
    const before = list.mock.calls.length;
    await user.click(within(error).getByRole('button', { name: t('common.retry') }));
    await ready();
    expect(list.mock.calls.length).toBeGreaterThan(before);
    expect(screen.queryByTestId('chats-error')).toBeNull();
  });

  it('one markup for table and cards: the container decides, the roles are written out, a card names its cells', async () => {
    server();
    const actions = mockChatActions({ renameConversation: async () => OK });
    const { user, router } = await mount({ role: 'admin' });
    await ready();
    const table = screen.getByTestId('conversation-list');
    // The switch is a container query at 768 px (`@3xl`), not the viewport: no media query is asked.
    expect(table.className).toContain('block');
    expect(table.className).toContain('@3xl:table');
    expect(row('c1').className).toContain('grid');
    expect(row('c1').className).toContain('@3xl:table-row');
    expect(table.querySelector('thead')!.className).toContain('sr-only');
    expect(table.querySelector('thead')!.className).toContain('@3xl:table-header-group');
    // Drawn as blocks the elements would lose their table roles: each is written out.
    expect(table.getAttribute('role')).toBe('table');
    expect(row('c1').getAttribute('role')).toBe('row');
    expect([...row('c1').children].map((cell) => cell.getAttribute('role'))).toEqual([
      'rowheader',
      'cell',
      'cell',
      'cell',
      'cell',
      'cell',
      'cell',
    ]);
    // In a card each value carries its column's name (hidden from a reader: the header says it).
    const labels = [...row('c1').querySelectorAll('[aria-hidden="true"].kicker')].map(
      (label) => label.textContent,
    );
    expect(labels).toEqual(['Jira', 'Platform', 'Sahip']);
    for (const label of row('c1').querySelectorAll('.kicker'))
      expect(label.className).toContain('@3xl:hidden');
    expect(within(row('c1')).getByTestId('conversation-jira').textContent).toBe('DEMO-1');
    expect(within(row('c2')).getByTestId('conversation-platforms').textContent).toBe(
      'iOS, Android',
    );
    expect(within(row('c1')).getByTestId('conversation-owner').textContent).toBe('sahip');

    await openMenu(user, 'c1');
    await user.click(screen.getByRole('menuitem', { name: t('chat.list.rename') }));
    await user.type(await screen.findByTestId('conversation-rename-input'), '!{Enter}');
    expect(actions.renameConversation).toHaveBeenCalledExactlyOnceWith('c1', 'Giriş akışı testi!');
    await user.click(within(row('c2')).getByTestId('conversation-link'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/c/c2'));
  });

  it('a card’s cells have their places, with a menu and without one; the search box has the whole line below 42rem', async () => {
    server((params) =>
      params.archived !== true
        ? {
            items: [
              ...ITEMS,
              listItem('c4', {
                title: 'Başkasının sohbeti',
                owner: { id: 'u-ayse', name: 'ayse' },
              }),
            ],
            total: 4,
            counts: { ...COUNTS, no_run: 2 },
          }
        : undefined,
    );
    await mount({ path: '/chats?scope=all', role: 'admin' });
    await ready();
    const classes = (element: Element) => element.className.split(/\s+/);
    const cells = (id: string) => {
      const title = within(row(id)).getByTestId('conversation-link').closest('[role="rowheader"]')!;
      const status = within(row(id)).getByTestId('chat-status').closest('[role="cell"]')!;
      const time = row(id).querySelector('time')!.closest('[role="cell"]')!;
      const menu = row(id).lastElementChild!;
      return { title, status, time, menu };
    };
    for (const id of ['c1', 'c4']) {
      const { title, status, time } = cells(id);
      // Line 1: the title. Line 2: the state at the left, the time at the right.
      expect(classes(title)).toContain('row-start-1');
      expect(classes(status)).toEqual(expect.arrayContaining(['col-start-1', 'row-start-2']));
      expect(classes(time)).toEqual(
        expect.arrayContaining(['col-start-2', 'row-start-2', 'text-right']),
      );
    }
    // One's own row: the menu stands beside the title.
    expect(classes(cells('c1').title)).toContain('col-start-1');
    expect(classes(cells('c1').title)).not.toContain('col-span-full');
    expect(classes(cells('c1').menu)).toEqual(
      expect.arrayContaining(['col-start-2', 'row-start-1']),
    );
    expect(classes(cells('c1').menu)).not.toContain('@max-3xl:hidden');
    // Somebody else's row has no menu: the title has the whole first line, so nothing is
    // placed beside it.
    expect(within(row('c4')).queryByTestId('conversation-menu')).toBeNull();
    expect(classes(cells('c4').title)).toContain('col-span-full');
    expect(classes(cells('c4').menu)).toContain('@max-3xl:hidden');
    // The search box: the whole line below the container's 42rem, a fixed width from there up.
    const box = screen.getByTestId('chats-search-box');
    expect(box.contains(screen.getByTestId('chats-search'))).toBe(true);
    expect(classes(box)).toEqual(expect.arrayContaining(['w-full', '@2xl:w-72']));
  });

  it('K-451: a card has no Jira or Platform line when there is nothing to say; the table keeps its dash', async () => {
    server();
    await mount();
    await ready();
    const cellOf = (id: string, testId: string) =>
      within(row(id)).getByTestId(testId).closest('[role="cell"]')!;
    // c3 has neither: below the container's 768 px both lines are not drawn ...
    expect(cellOf('c3', 'conversation-jira').className).toContain('@max-3xl:hidden');
    expect(cellOf('c3', 'conversation-platforms').className).toContain('@max-3xl:hidden');
    // ... and from there up the cells are the table's, with the dash and its word for a reader.
    expect(cellOf('c3', 'conversation-jira').className).toContain('@3xl:table-cell');
    expect(within(row('c3')).getByTestId('conversation-jira').textContent).toBe(
      t('chats.none') + t('chats.noneRead'),
    );
    // A row that has them keeps both lines in its card.
    expect(cellOf('c1', 'conversation-jira').className).not.toContain('@max-3xl:hidden');
    expect(cellOf('c1', 'conversation-platforms').className).not.toContain('@max-3xl:hidden');
    expect(cellOf('c2', 'conversation-platforms').className).not.toContain('@max-3xl:hidden');
  });

  it('K-463: the Platform column is wide enough for two platforms where the table has room (what jsdom can show: the widths asked for)', async () => {
    server();
    await mount();
    await ready();
    const header = screen.getByRole('columnheader', { name: 'Platform' });
    const widths = header.className.split(' ').filter((name) => /(^|:)w-/.test(name));
    // 7 rem at the narrowest table (the "Sohbet" column needs the room there), 10 rem from a
    // 56 rem page on: "Mobil web, Android", the longest pair, is about 8 rem of text.
    expect(widths).toEqual(['w-28', '@4xl:w-40']);
    // The cell still cuts what is longer (three platforms) instead of growing the row.
    const cell = within(row('c1')).getByTestId('conversation-platforms').closest('[role="cell"]')!;
    expect(cell.className).toContain('@3xl:truncate');
  });

  it('K-451: "Jira" is upper-cased as English ("JIRA", not the Turkish "JİRA"): header and card label', async () => {
    server();
    await mount();
    await ready();
    const header = screen.getByTestId('chats-column-jira');
    expect(header.textContent).toBe('Jira');
    expect(header.getAttribute('role')).toBe('columnheader');
    expect(header.getAttribute('lang')).toBe('en');
    expect(header.className).toContain('kicker');
    const label = row('c1').querySelector('[aria-hidden="true"].kicker')!;
    expect(label.textContent).toBe('Jira');
    expect(label.getAttribute('lang')).toBe('en');
    // The Turkish labels beside them are not marked.
    const platform = [...row('c1').querySelectorAll('.kicker')].find(
      (item) => item.textContent === t('chats.column.platform'),
    )!;
    expect(platform.getAttribute('lang')).toBeNull();
  });
});
