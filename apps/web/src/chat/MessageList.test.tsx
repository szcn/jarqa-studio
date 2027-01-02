import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { useJiraChat } from './jira/store';
import {
  assistantMessage,
  at,
  mockChatActions,
  resetChat,
  seedConversation,
  userMessage,
} from '../test/chat';
import { MessageList } from './MessageList';
import { chatError, useChat, type PendingSend } from './store';

const u1 = userMessage('u1', 'Merhaba');
const a1 = assistantMessage('a1', 'Selam');

function mount(conversationId: string | null = 'c1') {
  const onRetryPending = vi.fn();
  const onDiscardPending = vi.fn();
  render(
    <TooltipProvider>
      <MessageList
        conversationId={conversationId}
        onRetryPending={onRetryPending}
        onDiscardPending={onDiscardPending}
      />
    </TooltipProvider>,
  );
  return { user: userEvent.setup(), onRetryPending, onDiscardPending };
}

/** jsdom lays nothing out: the scroller's geometry is whatever the test says it is. */
function geometry(scrollHeight: number, clientHeight: number, scrollTop: number) {
  const scroller = screen.getByTestId('message-scroller');
  let top = scrollTop;
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, get: () => clientHeight },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => (top = value) },
  });
  return {
    scroller,
    scrollTo(value: number) {
      top = value;
      fireEvent.scroll(scroller);
    },
    get top() {
      return top;
    },
  };
}

function append(...added: ReturnType<typeof assistantMessage>[]) {
  act(() => {
    useChat.setState((state) => ({
      messageIds: [...state.messageIds, ...added.map((entry) => entry.id)],
      messages: {
        ...state.messages,
        ...Object.fromEntries(added.map((entry) => [entry.id, entry])),
      },
    }));
  });
}

const pendingSend = (over: Partial<PendingSend> = {}): PendingSend => ({
  clientRequestId: 'request-1',
  conversationId: 'c1',
  text: 'Gönderilemeyen ileti',
  model: null,
  providerKind: null,
  createdAt: '2026-12-19T08:00:10.000Z',
  status: 'failed',
  error: chatError('unreachable'),
  ...over,
});

afterEach(() => {
  resetChat();
  useJiraChat.setState(useJiraChat.getInitialState(), true);
});

describe('message list', () => {
  it('lists the messages of the open conversation in order', () => {
    seedConversation([u1, a1]);
    mount();
    expect(screen.getAllByTestId('message').map((item) => item.getAttribute('data-role'))).toEqual([
      'user',
      'assistant',
    ]);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
    expect(screen.queryByTestId('load-older')).toBeNull();
  });

  it('places a Jira card among the messages where it happened: later messages and replies come after it', () => {
    seedConversation([
      userMessage('u1', 'Merhaba', { createdAt: at(0) }),
      assistantMessage('a1', 'Selam', { createdAt: at(10), completedAt: at(12) }),
    ]);
    useJiraChat.setState({
      conversations: {
        c1: {
          attempts: [
            {
              id: 'j1',
              conversationId: 'c1',
              issueKey: 'DEMO-1',
              connectionId: null,
              status: 'cancelled',
              failure: null,
              failedAt: null,
              readId: null,
              at: Date.parse(at(20)),
            },
          ],
          seen: [],
          notices: [{ id: 'n1', from: 'DEMO-1', to: 'DEMO-2', at: Date.parse(at(40)) }],
        },
      },
    });
    mount();
    append(
      userMessage('u2', 'Testi başlat', { createdAt: at(30) }),
      assistantMessage('a2', 'Başladım', { createdAt: at(31), completedAt: at(33) }),
      userMessage('u3', 'Sonra', { createdAt: at(50) }),
    );
    const order = [
      ...screen
        .getByTestId('message-list')
        .querySelectorAll(
          '[data-testid="message"], [data-testid="jira-attempt"], [data-testid="jira-focus-changed"]',
        ),
    ].map((item) =>
      item.getAttribute('data-testid') === 'message'
        ? item.textContent!.includes('Merhaba')
          ? 'u1'
          : item.textContent!.includes('Selam')
            ? 'a1'
            : item.textContent!.includes('Testi başlat')
              ? 'u2'
              : item.textContent!.includes('Başladım')
                ? 'a2'
                : 'u3'
        : item.getAttribute('data-testid'),
    );
    expect(order).toEqual(['u1', 'a1', 'jira-attempt', 'u2', 'a2', 'jira-focus-changed', 'u3']);
  });

  it('shows a skeleton while the conversation is being read, and no stale messages', () => {
    seedConversation(
      [u1, a1],
      {},
      {
        detail: { status: 'loading', hasMore: false, loadingOlder: false, error: null },
      },
    );
    mount();
    expect(screen.queryByTestId('message')).toBeNull();
    expect(screen.getByRole('status', { name: t('common.loading') })).toBeTruthy();
  });

  it('offers older messages when the server has more, and loads them on request', async () => {
    seedConversation(
      [u1, a1],
      {},
      {
        detail: { status: 'ready', hasMore: true, loadingOlder: false, error: null },
      },
    );
    const actions = mockChatActions({ loadOlderMessages: async () => undefined });
    const { user } = mount();
    await user.click(screen.getByTestId('load-older'));
    expect(actions.loadOlderMessages).toHaveBeenCalledTimes(1);
  });

  it('keeps the reader in place when an older page is added above', () => {
    seedConversation([u1, a1]);
    mount();
    const view = geometry(1000, 400, 0);
    Object.defineProperty(view.scroller, 'scrollHeight', { configurable: true, get: () => 1600 });
    act(() => {
      const older = userMessage('u0', 'Daha eski');
      useChat.setState((state) => ({
        messageIds: ['u0', ...state.messageIds],
        messages: { ...state.messages, u0: older },
      }));
    });
    // The list grew by 600px above the reader; it was measured at 0 when it mounted.
    expect(view.top).toBe(1600);
  });
});

describe('scroll lock in the list', () => {
  it('follows new messages while the reader is at the end', () => {
    seedConversation([u1, a1]);
    mount();
    const view = geometry(2000, 600, 1400);
    append(assistantMessage('a2', 'yeni'));
    expect(view.top).toBe(2000);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
  });

  it('locks when the reader scrolls up, counts new messages, and returns on request', async () => {
    seedConversation([u1, a1]);
    const { user } = mount();
    const view = geometry(2000, 600, 1400);

    view.scrollTo(1300); // 100px from the end: beyond the 80px zone
    const pill = screen.getByTestId('jump-to-latest');
    expect(pill.textContent).toBe(t('chat.jumpToLatest'));
    expect(view.scroller.getAttribute('data-pinned')).toBe('false');

    append(assistantMessage('a2', 'bir'), assistantMessage('a3', 'iki'));
    expect(view.top).toBe(1300);
    expect(pill.textContent).toBe(t('chat.jumpToLatestNew', { count: 2 }));

    await user.click(pill);
    expect(view.top).toBe(2000);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
  });

  it('unlocks when the reader scrolls back into the last 80px', () => {
    seedConversation([u1, a1]);
    mount();
    const view = geometry(2000, 600, 1400);
    view.scrollTo(900);
    expect(screen.getByTestId('jump-to-latest')).toBeTruthy();
    view.scrollTo(1330);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
  });

  it("comes down for the reader's own message even while locked", () => {
    seedConversation([u1, a1]);
    mount();
    const view = geometry(2000, 600, 1400);
    view.scrollTo(200);
    append(userMessage('u2', 'benim iletim'));
    expect(view.top).toBe(2000);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
  });

  it('End and ⌘↓ go to the end; End inside a filled text field does not', () => {
    seedConversation([u1, a1]);
    render(<textarea data-testid="field" defaultValue="metin" />);
    mount();
    const view = geometry(2000, 600, 1400);

    view.scrollTo(100);
    fireEvent.keyDown(screen.getByTestId('field'), { key: 'End' });
    expect(view.top).toBe(100);

    fireEvent.keyDown(document.body, { key: 'End' });
    expect(view.top).toBe(2000);

    view.scrollTo(100);
    fireEvent.keyDown(document.body, { key: 'ArrowDown', metaKey: true });
    expect(view.top).toBe(2000);
  });
});

describe('pending send', () => {
  it('shows a message that is on its way after the others', () => {
    seedConversation(
      [u1, a1],
      {},
      { pending: { c1: pendingSend({ status: 'sending', error: null }) } },
    );
    mount();
    const pending = screen.getByTestId('pending-send');
    expect(pending.getAttribute('data-status')).toBe('sending');
    expect(pending.textContent).toContain('Gönderilemeyen ileti');
    expect(pending.textContent).toContain(t('chat.pending.sending'));
    expect(screen.queryByTestId('pending-retry')).toBeNull();
  });

  it('says a send failed and why, and offers to retry or give up', async () => {
    seedConversation([u1, a1], {}, { pending: { c1: pendingSend() } });
    const { user, onRetryPending, onDiscardPending } = mount();
    const pending = screen.getByTestId('pending-send');
    expect(pending.textContent).toContain(t('chat.pending.failed'));
    expect(pending.textContent).toContain(t('chat.errors.unreachable'));

    await user.click(screen.getByTestId('pending-retry'));
    expect(onRetryPending).toHaveBeenCalledTimes(1);
    await user.click(screen.getByTestId('pending-discard'));
    expect(onDiscardPending).toHaveBeenCalledTimes(1);
  });

  it('shows the first message of a new conversation while it is being sent', () => {
    useChat.setState({
      pending: { '': pendingSend({ conversationId: null, status: 'sending', error: null }) },
    });
    mount(null);
    expect(screen.getByTestId('pending-send').textContent).toContain('Gönderilemeyen ileti');
    expect(screen.queryByTestId('message')).toBeNull();
  });
});

describe('announcements', () => {
  const finish = (status: 'completed' | 'cancelled' | 'failed') =>
    act(() => {
      useChat.setState((state) => ({
        messages: { ...state.messages, a2: { ...state.messages.a2!, status } },
      }));
    });

  it.each([
    ['completed', t('chat.announce.completed')],
    ['cancelled', t('chat.announce.cancelled')],
    ['failed', t('chat.announce.failed')],
  ] as const)('announces once that the reply %s, never its tokens', async (status, text) => {
    seedConversation([u1, assistantMessage('a2', 'bir', { status: 'streaming' })], {
      activeMessageId: 'a2',
    });
    mount();
    const announcer = screen.getByTestId('chat-announcer');
    expect(announcer.getAttribute('aria-live')).toBe('polite');
    expect(announcer.textContent).toBe('');

    act(() => {
      useChat.setState((state) => ({
        messages: {
          ...state.messages,
          a2: { ...state.messages.a2!, parts: [{ type: 'text', text: 'bir iki üç' }] },
        },
      }));
    });
    expect(announcer.textContent).toBe('');

    finish(status);
    await waitFor(() => expect(announcer.textContent).toBe(text));
    // The message list itself is not a live region.
    expect(screen.getByTestId('message-list').closest('[aria-live]')).toBeNull();
  });

  it('says nothing for a conversation that was already finished when it opened', () => {
    seedConversation([u1, a1]);
    mount();
    expect(screen.getByTestId('chat-announcer').textContent).toBe('');
  });
});
