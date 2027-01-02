import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import {
  assistantMessage,
  mockChatActions,
  resetChat,
  seedConversation,
  userMessage,
} from '../test/chat';
import { MessageItem } from './MessageItem';
import { chatError, useChat } from './store';

function mount(messageId: string, isLast = true) {
  render(
    <TooltipProvider>
      <ol>
        <MessageItem messageId={messageId} isLast={isLast} />
      </ol>
    </TooltipProvider>,
  );
  return { user: userEvent.setup(), item: screen.getAllByTestId('message').at(-1)! };
}

/** The same inside a router, for what holds a link. */
async function mountRouted(messageId: string) {
  const root = createRootRoute();
  const routeTree = root.addChildren([
    createRoute({
      getParentRoute: () => root,
      path: '/',
      component: () => (
        <ol>
          <MessageItem messageId={messageId} isLast />
        </ol>
      ),
    }),
    createRoute({ getParentRoute: () => root, path: '/c/$conversationId' }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <TooltipProvider>
      <RouterProvider router={router as never} />
    </TooltipProvider>,
  );
  return { item: await screen.findByTestId('message') };
}

const u1 = userMessage('u1', 'Merhaba **dünya**');
const sendResult = {
  ok: true as const,
  conversationId: 'c1',
  userMessageId: 'u1',
  assistantMessageId: 'a2',
};

afterEach(() => {
  resetChat();
  useConnection.setState(initialConnectionState);
});

describe('message states', () => {
  it('draws the user message as written and the reply as Markdown', async () => {
    seedConversation([u1, assistantMessage('a1', 'Bir **kalın** sözcük')]);
    const { item } = mount('u1');
    expect(item.getAttribute('data-role')).toBe('user');
    // The user's text is never interpreted.
    expect(item.textContent).toContain('Merhaba **dünya**');

    const { item: reply } = mount('a1');
    // Plain text first, Markdown once its chunk has loaded: over a second on a busy machine.
    expect(reply.textContent).toContain('kalın');
    await waitFor(() => expect(within(reply).getByText('kalın').tagName).toBe('STRONG'), {
      timeout: 10_000,
    });
    expect(within(reply).queryByTestId('message-ended')).toBeNull();
  }, 15_000);

  it('shows a waiting line for a reply that has no text yet, and no actions while it streams', () => {
    seedConversation([u1, assistantMessage('a1', '', { status: 'streaming' })], {
      activeMessageId: 'a1',
    });
    const { item } = mount('a1');
    expect(item.getAttribute('data-status')).toBe('streaming');
    expect(within(item).getByTestId('message-waiting').textContent).toContain(
      t('chat.status.streaming'),
    );
    expect(within(item).queryByTestId('message-actions')).toBeNull();
    expect(within(item).queryByTestId('message-ended')).toBeNull();
  });

  it('draws streamed text as it arrives, throttled to animation frames', async () => {
    seedConversation([u1, assistantMessage('a1', 'Bir', { status: 'streaming' })], {
      activeMessageId: 'a1',
    });
    const { item } = mount('a1');
    act(() => {
      for (const text of ['Bir iki', 'Bir iki üç']) {
        useChat.setState((state) => ({
          messages: {
            ...state.messages,
            a1: { ...state.messages.a1!, parts: [{ type: 'text', text }] },
          },
        }));
      }
    });
    await waitFor(() => expect(item.textContent).toContain('Bir iki üç'));

    // The end of the reply is drawn at once, not on the next frame.
    act(() => {
      useChat.setState((state) => ({
        messages: {
          ...state.messages,
          a1: {
            ...state.messages.a1!,
            status: 'completed',
            parts: [{ type: 'text', text: 'Son' }],
          },
        },
      }));
    });
    expect(item.getAttribute('data-status')).toBe('completed');
    expect(item.textContent).toContain('Son');
  });

  it.each([
    ['cancelled', t('chat.status.cancelled')],
    ['interrupted', t('chat.status.interrupted')],
  ] as const)('keeps the text of a %s reply and offers to try again', async (status, label) => {
    seedConversation([u1, assistantMessage('a1', 'yarım metin', { status })]);
    const actions = mockChatActions({ retryMessage: async () => sendResult });
    const { item, user } = mount('a1');
    expect(item.textContent).toContain('yarım metin');
    const strip = within(item).getByTestId('message-ended');
    expect(strip.getAttribute('data-status')).toBe(status);
    expect(strip.textContent).toContain(label);

    await user.click(within(strip).getByTestId('message-retry'));
    expect(actions.retryMessage).toHaveBeenCalledExactlyOnceWith('a1');
  });

  it('says why a reply failed, in words and with the server detail', () => {
    seedConversation([
      u1,
      assistantMessage('a1', '', {
        status: 'failed',
        error: { code: 'rate_limited', message: 'Betikli hata: rate_limited', retryable: true },
      }),
    ]);
    const { item } = mount('a1');
    const strip = within(item).getByTestId('message-ended');
    expect(strip.textContent).toContain(t('chat.status.failed'));
    expect(strip.textContent).toContain(t('chat.messageError.rate_limited'));
    expect(strip.textContent).toContain('Betikli hata: rate_limited');
    expect(within(strip).getByTestId('message-retry')).toBeTruthy();
  });

  it('#653: says when the usage limit resets, in the browser’s time; nothing when it is unknown', () => {
    const today = new Date();
    today.setHours(17, 0, 0, 0);
    const refused = (usageLimit?: { resetsAt: string | null }) =>
      assistantMessage('a1', '', {
        status: 'failed',
        error: {
          code: 'rate_limited',
          message: 'Kullanım sınırı doldu.',
          retryable: true,
          ...(usageLimit ? { usageLimit } : {}),
        },
      });
    seedConversation([u1, refused({ resetsAt: today.toISOString() })]);
    const { item } = mount('a1');
    const strip = within(item).getByTestId('message-ended');
    expect(within(strip).getByTestId('message-usage-limit').textContent).toBe(
      'Claude kullanım sınırın 17:00’de sıfırlanıyor.',
    );
    // The general reason, the server's detail and the way forward stay.
    expect(strip.textContent).toContain(t('chat.messageError.rate_limited'));
    expect(strip.textContent).toContain('Kullanım sınırı doldu.');
    expect(within(strip).getByTestId('message-retry')).toBeTruthy();

    for (const none of [refused({ resetsAt: null }), refused()]) {
      seedConversation([u1, none]);
      const again = mount('a1');
      expect(within(again.item).queryByTestId('message-usage-limit')).toBeNull();
    }
  });

  it('#653: a reply whose provider waits to try again says which attempt, until it goes on', () => {
    seedConversation(
      [u1, assistantMessage('a1', '', { status: 'streaming' })],
      { activeMessageId: 'a1' },
      { retries: { a1: { attempt: 2, maxAttempts: 10 } } },
    );
    const { item } = mount('a1');
    const line = within(item).getByTestId('message-retrying');
    expect(line.textContent).toBe('Model yoğun, bekleniyor (deneme 2 / 10)');
    expect(line.textContent).toBe(t('chat.status.retrying', { k: 2, n: 10 }));
    // Instead of the plain waiting line, not beside it.
    expect(within(item).queryByTestId('message-waiting')).toBeNull();

    act(() => useChat.setState({ retries: {} }));
    expect(within(item).queryByTestId('message-retrying')).toBeNull();
    expect(within(item).getByTestId('message-waiting')).toBeTruthy();
  });

  it('#653: the line stands under text already written, and never on a reply that ended', () => {
    seedConversation(
      [u1, assistantMessage('a1', 'Bir', { status: 'streaming' })],
      { activeMessageId: 'a1' },
      { retries: { a1: { attempt: 1, maxAttempts: 10 } } },
    );
    const { item } = mount('a1');
    expect(within(item).getByTestId('message-retrying')).toBeTruthy();
    act(() =>
      useChat.setState((state) => ({
        messages: { ...state.messages, a1: { ...state.messages.a1!, status: 'completed' } },
      })),
    );
    expect(within(item).queryByTestId('message-retrying')).toBeNull();
  });

  it('K-466: a test that waits for its turn says so in the server’s words, until it starts', async () => {
    const queue = {
      ahead: 0,
      running: 1,
      limit: 1,
      since: '2027-01-01T05:00:00.000Z',
      reason: 'device' as const,
      device: {
        platform: 'android' as const,
        computer: 'Ayşe Mac',
        holder: { conversationId: 'c2', title: 'Sepet testi' },
      },
      message:
        "Test sırada: bilgisayarında Android'de başka bir testin sürüyor. O bitince kendiliğinden başlar.",
    };
    seedConversation(
      [u1, assistantMessage('a1', '', { status: 'streaming' })],
      { activeMessageId: 'a1' },
      { queues: { c1: queue } },
    );
    const { item } = await mountRouted('a1');
    const line = within(item).getByTestId('message-queued');
    expect(within(line).getByRole('status').textContent).toBe(queue.message);
    // Below the sentence, for the person whose conversation it is: which test, and where.
    const way = within(line).getByTestId('message-queued-holder');
    expect(way.getAttribute('href')).toBe('/c/c2');
    expect(way.textContent).toBe('Süren test: Sepet testi');
    expect(within(line).getByTestId('message-queued-computer').textContent).toBe(
      'Bilgisayar: Ayşe Mac',
    );
    expect(within(item).queryByTestId('message-waiting')).toBeNull();

    const shown = (device: typeof queue.device | undefined) =>
      act(() => useChat.setState({ queues: { c1: { ...queue, device } } }));
    // A test without a title is still one to go to.
    shown({ ...queue.device, holder: { conversationId: 'c2', title: ' ' } });
    expect(within(line).getByTestId('message-queued-holder').textContent).toBe(
      t('chat.status.openHolder'),
    );
    // Somebody else's conversation (an administrator reads it): the sentence and nothing more.
    shown(undefined);
    expect(line.textContent).toBe(queue.message);

    act(() => useChat.setState({ queues: {} }));
    expect(within(item).queryByTestId('message-queued')).toBeNull();
    expect(within(item).getByTestId('message-waiting')).toBeTruthy();
  });

  it('K-466: a place on the server has no other test to go to; an ended reply waits for nothing', () => {
    const queue = {
      ahead: 2,
      running: 3,
      limit: 3,
      since: '2027-01-01T05:00:00.000Z',
      message: 'Test sırada: aynı anda en çok 3 koşu yürür ve hepsi dolu.',
    };
    seedConversation(
      [u1, assistantMessage('a1', 'Testi başlatıyorum.', { status: 'streaming' })],
      { activeMessageId: 'a1' },
      { queues: { c1: queue } },
    );
    const { item } = mount('a1');
    expect(within(item).getByTestId('message-queued').textContent).toBe(queue.message);
    expect(within(item).queryByTestId('message-queued-holder')).toBeNull();
    act(() =>
      useChat.setState((state) => ({
        messages: { ...state.messages, a1: { ...state.messages.a1!, status: 'completed' } },
      })),
    );
    expect(within(item).queryByTestId('message-queued')).toBeNull();
  });

  it('offers no retry for a refusal, nor for a reply that is not the last message', () => {
    const refusal = assistantMessage('a1', '', {
      status: 'failed',
      error: { code: 'refusal', message: 'reddedildi', retryable: false },
    });
    seedConversation([u1, refusal]);
    mount('a1');
    expect(screen.queryByTestId('message-retry')).toBeNull();
    expect(screen.queryByTestId('message-retry-action')).toBeNull();

    seedConversation([u1, assistantMessage('a2', 'eski', { status: 'cancelled' })]);
    const { item } = mount('a2', false);
    expect(within(item).queryByTestId('message-retry')).toBeNull();
  });

  it('reports a retry the server refused inside the message', async () => {
    seedConversation([u1, assistantMessage('a1', 'x', { status: 'cancelled' })]);
    mockChatActions({ retryMessage: async () => ({ ok: false, error: chatError('busy') }) });
    const { item, user } = mount('a1');
    await user.click(within(item).getByTestId('message-retry'));
    expect(await within(item).findByText(t('chat.errors.busy'))).toBeTruthy();
  });

  it('notes above the reply that its context was rebuilt from history', () => {
    seedConversation([
      u1,
      assistantMessage('a1', 'x', { sessionMode: 'native' }),
      assistantMessage('a2', 'y', { sessionMode: 'reconstructed' }),
    ]);
    mount('a1');
    expect(screen.queryByTestId('context-rebuilt')).toBeNull();
    mount('a2');
    const note = screen.getByTestId('context-rebuilt');
    expect(note.textContent).toBe(t('chat.contextRebuilt'));
    // Information, not a warning: no alert role, no warning colour.
    expect(note.closest('[role="alert"]')).toBeNull();
    expect(note.className).not.toMatch(/warning|failure/);
  });

  it('says that the reply may still be running when the connection drops mid-stream', () => {
    seedConversation([u1, assistantMessage('a1', 'bir', { status: 'streaming' })], {
      activeMessageId: 'a1',
    });
    useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
    const { item } = mount('a1');
    expect(within(item).queryByTestId('message-disconnected')).toBeNull();
    act(() => useConnection.setState({ socket: 'closed' }));
    expect(within(item).getByTestId('message-disconnected').textContent).toBe(
      t('chat.status.disconnected'),
    );
  });

  it('draws a tool call as one line that opens to its summary', async () => {
    seedConversation([u1, messageWithTool()]);
    const { item, user } = mount('a1');
    const tool = within(item).getByTestId('tool-activity') as HTMLDetailsElement;
    expect(tool.open).toBe(false);
    expect(tool.textContent).toContain('Read');
    expect(tool.textContent).toContain(t('chat.tool.succeeded'));
    await user.click(tool.querySelector('summary')!);
    expect(tool.open).toBe(true);
    expect(tool.textContent).toContain('plan.md okundu');
  });

  it('shows the handoff task as a small labelled system card, never as a user message', () => {
    seedConversation([userMessage('s1', 'Giriş akışı için skill yaz', { role: 'system' })]);
    const { item } = mount('s1');
    expect(item.getAttribute('data-role')).toBe('system');
    const card = within(item).getByTestId('handoff-task');
    expect(card.textContent).toContain(t('chat.handoffTask'));
    expect(card.textContent).toContain('Giriş akışı için skill yaz');
    expect(item.textContent).not.toContain(t('chat.roleUser'));
    expect(within(item).queryByTestId('message-actions')).toBeNull();
    expect(within(item).queryByTestId('message-edit')).toBeNull();
  });

  it('shows a message of a role not produced yet as a small note, without actions', () => {
    seedConversation([userMessage('d1', 'Karar kaydedildi', { role: 'decision' })]);
    const { item } = mount('d1');
    expect(item.getAttribute('data-role')).toBe('decision');
    expect(item.textContent).toContain('Karar kaydedildi');
    expect(within(item).queryByTestId('handoff-task')).toBeNull();
    expect(within(item).queryByTestId('message-actions')).toBeNull();
  });
});

function messageWithTool() {
  return assistantMessage('a1', '', {
    parts: [
      { type: 'text', text: 'Bakıyorum.' },
      {
        type: 'tool_activity',
        toolUseId: 't1',
        tool: 'Read',
        summary: 'plan.md okundu',
        status: 'succeeded',
      },
    ],
  });
}

describe('message actions', () => {
  it('copies the raw text, Markdown marks included', async () => {
    seedConversation([u1, assistantMessage('a1', 'Bir **kalın** sözcük')]);
    const { item, user } = mount('a1');
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(within(item).getByTestId('message-copy'));
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Bir **kalın** sözcük');
    expect(await within(item).findByText(t('chat.actions.copied'))).toBeTruthy();
  });

  it('asks for the last reply again from its actions', async () => {
    seedConversation([u1, assistantMessage('a1', 'tamam')]);
    const actions = mockChatActions({ retryMessage: async () => sendResult });
    const { item, user } = mount('a1');
    await user.click(within(item).getByTestId('message-retry-action'));
    expect(actions.retryMessage).toHaveBeenCalledExactlyOnceWith('a1');
  });

  it('edits a user message in place and sends it again', async () => {
    seedConversation([u1, assistantMessage('a1', 'tamam')]);
    const actions = mockChatActions({ editMessage: async () => sendResult });
    const { item, user } = mount('u1');
    await user.click(within(item).getByTestId('message-edit'));
    const editor = within(item).getByTestId('message-editor-input') as HTMLTextAreaElement;
    expect(editor.value).toBe('Merhaba **dünya**');
    expect(document.activeElement).toBe(editor);
    await user.clear(editor);
    await user.type(editor, 'Selam{Enter}');
    expect(actions.editMessage).toHaveBeenCalledExactlyOnceWith('u1', 'Selam');
  });

  it('Esc leaves the editor without changing anything', async () => {
    seedConversation([u1]);
    const actions = mockChatActions({ editMessage: async () => sendResult });
    const { item, user } = mount('u1');
    await user.click(within(item).getByTestId('message-edit'));
    await user.type(within(item).getByTestId('message-editor-input'), ' ek{Escape}');
    expect(within(item).queryByTestId('message-editor')).toBeNull();
    expect(item.textContent).toContain('Merhaba **dünya**');
    expect(actions.editMessage).not.toHaveBeenCalled();
  });

  it('keeps the editor open and says why when the edit is refused', async () => {
    seedConversation([u1]);
    mockChatActions({ editMessage: async () => ({ ok: false, error: chatError('unreachable') }) });
    const { item, user } = mount('u1');
    await user.click(within(item).getByTestId('message-edit'));
    await user.type(within(item).getByTestId('message-editor-input'), ' ek');
    await user.click(within(item).getByTestId('message-editor-send'));
    expect(await within(item).findByText(t('chat.errors.unreachable'))).toBeTruthy();
    expect(within(item).getByTestId('message-editor')).toBeTruthy();
  });

  it('does not offer edit or retry while the conversation is replying', () => {
    seedConversation(
      [u1, assistantMessage('a1', 'tamam'), assistantMessage('a2', '', { status: 'streaming' })],
      { activeMessageId: 'a2' },
    );
    const { item } = mount('u1', false);
    expect((within(item).getByTestId('message-edit') as HTMLButtonElement).disabled).toBe(true);
  });
});
