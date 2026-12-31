import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import type { ProvidersResponse } from '@studio/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentsApi } from '../api/agents';
import { deviceBridgeApi } from '../api/deviceBridge';
import { deploymentApi } from '../api/deployment';
import { providersApi } from '../api/providers';
import { queryClient } from '../api/queries';
import { testAppsApi } from '../api/testApps';
import { workspaceDraftsApi } from '../api/workspaceDrafts';
import { conversationDraftStorageKey } from '../chat/drafts';
import { chatError, useChat, type ChatActions, type PendingSend } from '../chat/store';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import { draftSync } from '../sync/resources';
import {
  assistantMessage,
  conversation,
  mockChatActions,
  resetChat,
  userMessage,
} from '../test/chat';
import { agentSummary, conversationWorkspace } from '../test/definitions';
import { providersResponse } from '../test/providers';
import SkillModePage from './SkillModePage';

const READY = { status: 'ready', hasMore: false, loadingOlder: false, error: null } as const;
const u1 = userMessage('u1', 'Giriş akışını test et');
const a1 = assistantMessage('a1', 'Başlıyorum', { status: 'streaming', replyTo: 'u1' });

/** What the store does once the server has read a conversation; nothing is fetched. */
const openConversation: ChatActions['openConversation'] = async (conversationId) => {
  const state = useChat.getState();
  if (state.activeId === conversationId && state.detail.status === 'ready') return;
  if (conversationId === null) {
    useChat.setState({ activeId: null, detail: { ...READY, status: 'idle' }, messageIds: [] });
  } else if (conversationId === 'gone') {
    useChat.setState({ activeId: conversationId, detail: { ...READY, status: 'not_found' } });
  } else {
    useChat.setState({
      activeId: conversationId,
      conversations: { ...state.conversations, [conversationId]: conversation(conversationId) },
      detail: READY,
      messageIds: [],
      messages: {},
    });
  }
};

/** What the store does when the server accepts the first message of a new conversation. */
const acceptFirstSend: ChatActions['send'] = async () => {
  useChat.setState({
    conversations: { n1: conversation('n1', { activeMessageId: 'a1' }) },
    activeId: 'n1',
    detail: READY,
    messageIds: ['u1', 'a1'],
    messages: {
      u1: { ...u1, conversationId: 'n1' },
      a1: { ...a1, conversationId: 'n1' },
    },
  });
  return { ok: true, conversationId: 'n1', userMessageId: 'u1', assistantMessageId: 'a1' };
};

async function mount(path = '/', providers: ProvidersResponse = providersResponse()) {
  vi.spyOn(providersApi, 'list').mockResolvedValue(providers);
  // The same shape as router.tsx: one component for the landing page and a conversation.
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <Outlet />
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const chat = createRoute({ getParentRoute: () => root, id: 'chat', component: SkillModePage });
  const router = createRouter({
    routeTree: root.addChildren([
      chat.addChildren([
        createRoute({ getParentRoute: () => chat, path: '/' }),
        createRoute({ getParentRoute: () => chat, path: '/c/$conversationId' }),
      ]),
      createRoute({ getParentRoute: () => root, path: '/connections' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return { router, user: userEvent.setup() };
}

const composerInput = () => screen.findByTestId('composer-input') as Promise<HTMLTextAreaElement>;
const mode = () => screen.getByTestId('chat-screen').getAttribute('data-mode');

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
  // Fine pointer: the composer takes focus by itself, as on a desktop.
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query) =>
      ({
        matches: query === '(pointer: fine)',
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  resetChat();
  draftSync.set('');
  useConnection.setState(initialConnectionState);
  // Server-fact queries (providers, /api/me) are keyed by bootId, which is the same across tests;
  // clear the shared cache and the spies so one test's deployment facts never leak into the next.
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('Skill Mode: from the landing page to a conversation', () => {
  it('the first send opens the conversation in place: address replaced, same composer, focus kept', async () => {
    const actions = mockChatActions({ openConversation, send: acceptFirstSend });
    const { router, user } = await mount('/');
    const input = await composerInput();
    expect(mode()).toBe('welcome');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('skillMode.heading'));
    await screen.findByTestId('model-picker');

    const entriesBefore = router.history.length;
    await user.click(input);
    await user.keyboard('Giriş akışını test et{Enter}');

    await waitFor(() => expect(router.state.location.pathname).toBe('/c/n1'));
    expect(actions.send).toHaveBeenCalledExactlyOnceWith({
      text: 'Giriş akışını test et',
      conversationId: null,
      providerKind: 'claude-local',
    });
    // Replaced, not pushed: "back" does not return to an empty landing page.
    expect(router.history.length).toBe(entriesBefore);
    expect(mode()).toBe('conversation');
    // The very same text area, still focused and now empty.
    expect(screen.getByTestId('composer-input')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');
    // Heading and quick starts fold away (inert), the messages are there.
    expect(screen.getByTestId('quick-action-jira').closest('[inert]')).not.toBeNull();
    expect(screen.getAllByTestId('message')).toHaveLength(2);
    // The conversation was not read again: it is already open.
    expect(actions.openConversation).toHaveBeenLastCalledWith('n1');
    expect(useChat.getState().detail.status).toBe('ready');
  });

  it('sends the model picked on the landing page with the first message', async () => {
    const actions = mockChatActions({ openConversation, send: acceptFirstSend });
    const { user } = await mount('/');
    const input = await composerInput();
    await user.click(await screen.findByTestId('model-picker'));
    await user.click(await screen.findByRole('option', { name: /Beta/ }));
    await user.click(input);
    await user.keyboard('selam{Enter}');
    await waitFor(() => expect(actions.send).toHaveBeenCalledTimes(1));
    expect(actions.send.mock.calls[0]?.[0]).toMatchObject({ model: 'beta', conversationId: null });
  });

  it('K-391: the manual device choice goes with the first message only and is cleared after the start', async () => {
    const MAC = 'ab12cd34-0000-4000-8000-000000000001';
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue({
      available: true,
      code: 'ready',
      message: 'hazır',
      installMac: null,
      installWindows: null,
      computers: [
        {
          computerId: MAC,
          computer: 'Deneme MacBook',
          os: 'macos',
          connected: true,
          busy: false,
          android: 'ready',
          ios: 'startable',
          starting: null,
          iphonePlugged: false,
          devices: [
            { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel 8' },
            { id: 'SIM-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16' },
          ],
          connectedAt: '2026-12-30T09:00:00.000Z',
        },
      ],
    });
    vi.spyOn(testAppsApi, 'list').mockResolvedValue({ items: [] });
    const actions = mockChatActions({ openConversation, send: acceptFirstSend });
    const { router, user } = await mount('/');
    const input = await composerInput();
    const toggle = await screen.findByTestId('device-choice-toggle');
    expect(toggle.textContent).toBe('Cihaz seçimi');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await user.click(toggle);
    await user.click(await screen.findByTestId('device-choice-device'));
    await user.click(await screen.findByRole('option', { name: /iPhone 16/ }));
    await user.click(input);
    await user.keyboard('iPhone uygulamasında girişi test et{Enter}');
    await waitFor(() => expect(actions.send).toHaveBeenCalledTimes(1));
    expect(actions.send.mock.calls[0]?.[0]).toMatchObject({
      conversationId: null,
      device: { computerId: MAC, deviceId: 'SIM-1' },
    });
    // The conversation is open: a follow-up message has no device choice.
    await waitFor(() => expect(router.state.location.pathname).toBe('/c/n1'));
    expect(screen.queryByTestId('device-choice')).toBeNull();

    // A new conversation starts with nothing picked, collapsed.
    await act(() => router.navigate({ to: '/' }));
    const again = await screen.findByTestId('device-choice-toggle');
    expect(again.textContent).toBe('Cihaz seçimi');
    expect(again.getAttribute('aria-expanded')).toBe('false');
    await user.click(await composerInput());
    await user.keyboard('selam{Enter}');
    await waitFor(() => expect(actions.send).toHaveBeenCalledTimes(2));
    expect(actions.send.mock.calls[1]?.[0]).not.toHaveProperty('device');
  });

  it('keeps a failed first send on the landing page; giving up returns the text to the composer', async () => {
    const failed: PendingSend = {
      clientRequestId: 'request-1',
      conversationId: null,
      text: 'gitmeyen ileti',
      model: null,
      providerKind: 'claude-local',
      createdAt: '2026-12-19T08:00:00.000Z',
      status: 'failed',
      error: chatError('unreachable'),
    };
    const actions = mockChatActions({
      openConversation,
      send: async () => {
        useChat.setState({ pending: { '': failed } });
        return { ok: false, error: chatError('unreachable') };
      },
      discardSend: () => {
        useChat.setState({ pending: {} });
        return failed.text;
      },
    });
    const { router, user } = await mount('/');
    const input = await composerInput();
    await user.click(input);
    await user.keyboard('gitmeyen ileti{Enter}');

    const pending = await screen.findByTestId('pending-send');
    expect(pending.textContent).toContain(t('chat.pending.failed'));
    expect(router.state.location.pathname).toBe('/');
    expect(mode()).toBe('welcome');
    expect(input.value).toBe('');

    await user.click(screen.getByTestId('pending-discard'));
    expect(actions.discardSend).toHaveBeenCalledExactlyOnceWith(null);
    expect(input.value).toBe('gitmeyen ileti');
    expect(screen.queryByTestId('pending-send')).toBeNull();
  });

  it('opens the conversation named in the address', async () => {
    const actions = mockChatActions({ openConversation });
    await mount('/c/c7');
    await composerInput();
    expect(actions.openConversation).toHaveBeenCalledWith('c7');
    expect(mode()).toBe('conversation');
    expect(screen.getByTestId('composer-input').getAttribute('placeholder')).toBe(
      t('composer.placeholderReply'),
    );
  });

  it('K-374: somebody else’s conversation is read, not written: a note stands where the composer was', async () => {
    mockChatActions({
      openConversation: async (id: string) => {
        useChat.setState({
          conversations: { [id]: conversation(id, { owner: { id: 'u-ayse', name: 'ayse' } }) },
          activeId: id,
          detail: READY,
          messageIds: [],
          messages: {},
        });
      },
    });
    await mount('/c/c8');
    const note = await screen.findByTestId('chat-read-only');
    expect(note.textContent).toBe(t('chat.readOnly', { name: 'ayse' }));
    expect(screen.queryByTestId('composer-input')).toBeNull();
    expect(mode()).toBe('conversation');
  });

  it('says so when the conversation does not exist, and offers a new one', async () => {
    mockChatActions({ openConversation });
    await mount('/c/gone');
    const state = await screen.findByTestId('chat-unavailable');
    expect(state.textContent).toContain(t('chat.notFoundTitle'));
    expect(screen.queryByTestId('composer-input')).toBeNull();
    expect(screen.getByTestId('chat-not-found-new').getAttribute('href')).toBe('/');
  });

  it('K-430: names what is working for this person right now and leads to it; nothing is drawn otherwise', async () => {
    const at = (minute: number) => `2026-12-31T10:${String(minute).padStart(2, '0')}:00.000Z`;
    mockChatActions({ openConversation });
    useChat.setState({
      conversations: {
        idle: conversation('idle'),
        shelved: conversation('shelved', { activeMessageId: 'a', archivedAt: at(9) }),
        // An administrator's list also has other people's conversations.
        other: conversation('other', {
          activeMessageId: 'a',
          updatedAt: at(8),
          owner: { id: 'u2', name: 'Başka' },
        }),
      },
    });
    const { router, user } = await mount('/');
    await composerInput();
    expect(screen.queryByTestId('working-now')).toBeNull();

    // A test started from Claude arrives in the store like any other conversation.
    act(() =>
      useChat.setState((state) => ({
        conversations: {
          ...state.conversations,
          early: conversation('early', {
            activeMessageId: 'a',
            title: 'Araç arama testi',
            updatedAt: at(1),
          }),
          late: conversation('late', { activeMessageId: 'b', title: '  ', updatedAt: at(5) }),
        },
      })),
    );
    const strip = await screen.findByTestId('working-now');
    expect(within(strip).getByRole('heading', { level: 2 }).textContent).toBe('Şu an çalışıyor');
    const rows = within(strip).getAllByTestId('working-now-link');
    expect(rows.map((row) => row.textContent)).toEqual([
      `${t('chat.untitled')}Canlı izle`,
      'Araç arama testiCanlı izle',
    ]);
    await user.click(rows[1]!);
    await waitFor(() => expect(router.state.location.pathname).toBe('/c/early'));

    // The answer has come: the row goes, and with the last one the whole strip.
    await act(async () => {
      useChat.setState((state) => ({
        conversations: {
          ...state.conversations,
          early: conversation('early'),
          late: conversation('late'),
        },
      }));
      await router.navigate({ to: '/' });
    });
    await waitFor(() => expect(screen.queryByTestId('working-now')).toBeNull());
  });

  it('keeps a draft per conversation', async () => {
    // Server out of reach: drafts live in this browser, which is all this test is about.
    useConnection.setState(initialConnectionState);
    mockChatActions({ openConversation });
    draftSync.set('yeni sohbet taslağı');
    const { router, user } = await mount('/c/c7');
    const input = await composerInput();
    expect(input.value).toBe('');
    await user.type(input, 'c7 taslağı');
    expect(localStorage.getItem(conversationDraftStorageKey('c7'))).toContain('c7 taslağı');

    await act(() => router.navigate({ to: '/' }));
    await waitFor(() => expect(input.value).toBe('yeni sohbet taslağı'));
    await act(() =>
      router.navigate({ to: '/c/$conversationId', params: { conversationId: 'c8' } }),
    );
    await waitFor(() => expect(input.value).toBe(''));
    await act(() =>
      router.navigate({ to: '/c/$conversationId', params: { conversationId: 'c7' } }),
    );
    await waitFor(() => expect(input.value).toBe('c7 taslağı'));
  });
});

describe('Skill Mode: composer wired to the conversation', () => {
  async function inConversation(over = {}, providers?: ProvidersResponse) {
    const actions = mockChatActions({
      openConversation: async (id) => {
        useChat.setState({
          activeId: id,
          conversations: { c1: conversation('c1', over) },
          detail: READY,
          messageIds: ['u1', 'a1'],
          messages: { u1, a1 },
        });
      },
      send: async () => ({
        ok: true,
        conversationId: 'c1',
        userMessageId: 'u2',
        assistantMessageId: 'a2',
      }),
      cancel: () => new Promise(() => undefined),
      setModel: async () => ({ ok: true }),
    });
    const { user } = await mount('/c/c1', providers);
    return { actions, user, input: await composerInput() };
  }

  it('sends into the open conversation', async () => {
    const { actions, user, input } = await inConversation();
    await user.click(input);
    await user.keyboard('devam et{Enter}');
    expect(actions.send).toHaveBeenCalledExactlyOnceWith({
      text: 'devam et',
      conversationId: 'c1',
    });
    expect(input.value).toBe('');
  });

  it('while a reply runs: stop instead of send, a second send is refused with the reason, and stop waits for the server', async () => {
    const { actions, user, input } = await inConversation({ activeMessageId: 'a1' });
    expect(screen.queryByTestId('composer-send')).toBeNull();
    await user.click(input);
    await user.keyboard('sıradaki{Enter}');
    expect(actions.send).not.toHaveBeenCalled();
    expect(screen.getByTestId('composer-notice').textContent).toContain(t('chat.errors.busy'));

    await user.click(screen.getByTestId('composer-stop'));
    expect(actions.cancel).toHaveBeenCalledExactlyOnceWith('c1');
    // Nothing claims the reply stopped: the control waits, the message is still streaming.
    expect(screen.getByTestId('composer-stop').getAttribute('data-state')).toBe('stopping');
    expect(screen.getAllByTestId('message')[1]!.getAttribute('data-status')).toBe('streaming');
    await user.click(screen.getByTestId('composer-stop'));
    expect(actions.cancel).toHaveBeenCalledTimes(1);

    // `message.cancelled` arrived: the conversation is free again.
    act(() => {
      useChat.setState((state) => ({
        conversations: { c1: { ...state.conversations.c1!, activeMessageId: null } },
        messages: { ...state.messages, a1: { ...a1, status: 'cancelled' } },
      }));
    });
    expect(screen.queryByTestId('composer-stop')).toBeNull();
    expect(screen.getByTestId('composer-send')).toBeTruthy();
    expect(screen.getByTestId('message-ended').getAttribute('data-status')).toBe('cancelled');
  });

  it("changes the conversation's model through the store", async () => {
    const { actions, user } = await inConversation();
    await user.click(await screen.findByTestId('model-picker'));
    await user.click(await screen.findByRole('option', { name: /Beta/ }));
    expect(actions.setModel).toHaveBeenCalledExactlyOnceWith('c1', 'beta');
  });

  it('with a provider that cannot be used: says which state, refuses to send, links to Connections', async () => {
    const { actions, user, input } = await inConversation(
      {},
      providersResponse({
        state: 'authentication_required',
        authenticated: false,
        remedy: 'login',
        models: [],
        defaultModel: null,
      }),
    );
    const notice = await screen.findByTestId('provider-notice');
    expect(notice.getAttribute('data-state')).toBe('authentication_required');
    expect(notice.textContent).toContain(t('providers.state.authentication_required.label'));
    expect(notice.querySelector('a')?.getAttribute('href')).toBe('/connections');

    await user.click(input);
    await user.keyboard('merhaba{Enter}');
    expect(actions.send).not.toHaveBeenCalled();
    expect(input.value).toBe('merhaba');
    expect(screen.getByTestId('composer-send').getAttribute('data-reason')).toBe('provider');
    expect(screen.getByTestId('composer-notice').getAttribute('data-reason')).toBe('provider');
    expect(document.body.textContent).not.toContain('Claude Code');
  });

  it('in a pod with no personal token: blocks to Settings, suppresses the provider banner (#565)', async () => {
    queryClient.clear();
    vi.spyOn(deploymentApi, 'me').mockResolvedValue({
      mode: 'pod',
      identity: { required: true, present: true, user: { id: 'u1', name: 'Biri' } },
      provider: {
        tokenRequired: true,
        tokenPresent: false,
        account: {
          state: 'absent',
          savedAt: null,
          expiresAt: null,
          lastUsedAt: null,
          rejectedAt: null,
        },
      },
      capabilities: { visibleBrowser: false, localMobile: false, localPaths: false },
    });
    mockChatActions({ openConversation });
    // The landing page (`/`), with a provider that on its own would point to Connections.
    const { user } = await mount(
      '/',
      providersResponse({
        state: 'authentication_required',
        authenticated: false,
        remedy: 'login',
        models: [],
        defaultModel: null,
      }),
    );
    const input = await composerInput();

    // The token notice (→ Settings) shows upfront, even with an empty box; the provider banner
    // (→ Connections) is suppressed.
    await waitFor(() => expect(screen.getByTestId('token-notice')).toBeTruthy());
    expect(screen.queryByTestId('provider-notice')).toBeNull();
    expect(
      within(screen.getByTestId('token-notice'))
        .getByRole('link', { name: t('common.openSettings') })
        .getAttribute('href'),
    ).toBe('/settings');

    await user.click(input);
    await user.keyboard('merhaba{Enter}');
    const notice = screen.getByTestId('composer-notice');
    expect(notice.getAttribute('data-reason')).toBe('token');
    expect(notice.textContent).toContain(t('composer.blockedToken'));
    expect(
      within(notice)
        .getByRole('link', { name: t('common.openSettings') })
        .getAttribute('href'),
    ).toBe('/settings');
  });

  it('warns about a rate limit but still lets the message go', async () => {
    const { actions, user, input } = await inConversation(
      {},
      providersResponse({ state: 'rate_limited' }),
    );
    const notice = await screen.findByTestId('provider-notice');
    expect(notice.textContent).toContain(t('chat.provider.rateLimited'));
    await user.click(input);
    await user.keyboard('yine de{Enter}');
    expect(actions.send).toHaveBeenCalledTimes(1);
  });
});

describe('Skill Mode: the agent of a conversation', () => {
  const AGENTS = {
    items: [
      agentSummary('qa-orchestrator', { name: 'QA Orchestrator', role: 'Yönlendirici' }),
      agentSummary('ui-test-expert', { name: 'UI Test Expert', role: 'Arayüz test uzmanı' }),
    ],
    tools: [],
    defaultAgentId: 'qa-orchestrator',
  };
  const pick = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) => {
    await user.click(await screen.findByTestId('agent-picker'));
    await user.click(await screen.findByRole('option', { name }));
  };

  beforeEach(() => {
    vi.spyOn(agentsApi, 'list').mockResolvedValue(AGENTS);
    vi.spyOn(workspaceDraftsApi, 'forConversation').mockResolvedValue(conversationWorkspace());
  });
  afterEach(() => queryClient.clear());

  it('shows the default router on the landing page and sends the agent the user picked', async () => {
    const actions = mockChatActions({ openConversation, send: acceptFirstSend });
    const { user } = await mount('/');
    const picker = await screen.findByTestId('agent-picker');
    await waitFor(() => expect(picker.getAttribute('data-agent')).toBe('qa-orchestrator'));
    expect(picker.textContent).toBe('QA Orchestrator');

    await pick(user, /UI Test Expert/);
    await waitFor(() => expect(picker.getAttribute('data-agent')).toBe('ui-test-expert'));
    await user.click(await composerInput());
    await user.keyboard('Formu test et{Enter}');
    await waitFor(() =>
      expect(actions.send).toHaveBeenCalledExactlyOnceWith({
        text: 'Formu test et',
        conversationId: null,
        providerKind: 'claude-local',
        agentId: 'ui-test-expert',
      }),
    );
  });

  it('follows the default the server names: another agent, or a plain chat when it names none', async () => {
    vi.spyOn(agentsApi, 'list').mockResolvedValue({ ...AGENTS, defaultAgentId: null });
    const actions = mockChatActions({ openConversation, send: acceptFirstSend });
    const { user } = await mount('/');
    const picker = await screen.findByTestId('agent-picker');
    // The router agent is in the list, but the server would not start a conversation with it.
    await waitFor(() => expect(picker.textContent).toBe(t('chat.agent.none')));
    expect(picker.getAttribute('data-agent')).toBe('');
    await user.click(await composerInput());
    await user.keyboard('Merhaba{Enter}');
    // Nothing was picked: no agent is sent and the server applies its own default.
    await waitFor(() =>
      expect(actions.send).toHaveBeenCalledExactlyOnceWith({
        text: 'Merhaba',
        conversationId: null,
        providerKind: 'claude-local',
      }),
    );
  });

  it('changes the agent of an open conversation, and explains a refusal while a reply runs', async () => {
    const actions = mockChatActions({
      openConversation,
      setAgent: vi
        .fn<ChatActions['setAgent']>()
        .mockResolvedValueOnce({ ok: false, error: chatError('busy') })
        .mockResolvedValueOnce({ ok: true }),
    });
    const { user } = await mount('/c/c1');
    act(() =>
      useChat.setState({
        conversations: { c1: conversation('c1', { agentId: 'qa-orchestrator' }) },
      }),
    );
    const picker = await screen.findByTestId('agent-picker');
    await waitFor(() => expect(picker.getAttribute('data-agent')).toBe('qa-orchestrator'));

    await pick(user, /UI Test Expert/);
    expect(actions.setAgent).toHaveBeenLastCalledWith('c1', 'ui-test-expert');
    await waitFor(() =>
      expect(screen.getByTestId('composer-notice').textContent).toBe(t('chat.agent.busy')),
    );
    // Nothing changed: the picker still shows who runs the conversation.
    expect(picker.getAttribute('data-agent')).toBe('qa-orchestrator');

    await pick(user, /UI Test Expert/);
    await waitFor(() => expect(screen.getByTestId('composer-notice').textContent).toBe(''));
    expect(actions.setAgent).toHaveBeenCalledTimes(2);
  });

  it('asks for a task selection from the add menu, only inside a conversation', async () => {
    const actions = mockChatActions({
      openConversation,
      selectForTask: async () => ({ ok: true }),
    });
    const { user, router } = await mount('/');
    await user.click(await screen.findByTestId('composer-more'));
    const landing = await screen.findByRole('menuitem', {
      name: t('chat.parts.selection.actionNoConversation'),
    });
    expect(landing.getAttribute('aria-disabled')).toBe('true');
    await user.keyboard('{Escape}');

    await act(() =>
      router.navigate({ to: '/c/$conversationId', params: { conversationId: 'c1' } }),
    );
    // Without a task there is nothing to select for.
    await user.click(await screen.findByTestId('composer-more'));
    await user.click(
      await screen.findByRole('menuitem', { name: t('chat.parts.selection.action') }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('composer-notice').textContent).toBe(
        t('chat.parts.selection.noTask'),
      ),
    );
    expect(actions.selectForTask).not.toHaveBeenCalled();

    await user.click(await composerInput());
    await user.keyboard('Favorileri test et');
    await user.click(screen.getByTestId('composer-more'));
    await user.click(
      await screen.findByRole('menuitem', { name: t('chat.parts.selection.action') }),
    );
    await waitFor(() =>
      expect(actions.selectForTask).toHaveBeenCalledExactlyOnceWith('c1', 'Favorileri test et'),
    );
  });
});
