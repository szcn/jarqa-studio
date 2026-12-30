import { deviceBridgeText, type DeviceBridgeView } from '@studio/contracts';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { deviceBridgeApi } from '../api/deviceBridge';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../test/chat';
import { chatErrorText } from './errorText';
import { MessageList } from './MessageList';
import { chatError, toChatError, useChat, type ChatError, type PendingSend } from './store';

/** What the server answers when a mobile test cannot start (409, K-379). */
const refusal = (code: string, message: string): ChatError =>
  toChatError(
    new ApiClientError('api', message, {
      status: 409,
      code: 'conflict' as never,
      serverCode: 'conflict',
      details: [{ path: 'deviceBridge', message: code }],
    }),
  );

const pendingSend = (error: ChatError): PendingSend => ({
  clientRequestId: 'request-1',
  conversationId: 'c1',
  text: 'Android uygulamasında girişi test et',
  model: null,
  providerKind: null,
  createdAt: '2026-12-30T08:00:10.000Z',
  status: 'failed',
  error,
});

async function mount(error: ChatError) {
  seedConversation(
    [userMessage('u1', 'Merhaba'), assistantMessage('a1', 'Selam')],
    {},
    { pending: { c1: pendingSend(error) } },
  );
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/',
        component: () => (
          <TooltipProvider>
            <MessageList conversationId="c1" onRetryPending={vi.fn()} onDiscardPending={vi.fn()} />
          </TooltipProvider>
        ),
      }),
      createRoute({ getParentRoute: () => root, path: '/settings' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return screen.getByTestId('pending-send');
}

afterEach(() => {
  resetChat();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a send refused by the device bridge (K-379)', () => {
  it('shows the server sentence as it is, with the way to Settings', async () => {
    const sentence = deviceBridgeText('not_connected');
    const pending = await mount(refusal('not_connected', sentence));
    expect(pending.textContent).toContain(t('chat.pending.failed'));
    expect(screen.getByTestId('pending-reason').textContent).toBe(' · ' + sentence);
    expect(pending.textContent).not.toContain(t('chat.errors.rejected'));
    const link = screen.getByRole('link', { name: t('chat.pending.openMcpKey') });
    expect(link.getAttribute('href')).toBe('/settings');
    expect(screen.getByTestId('pending-retry')).toBeTruthy();
  });

  it('a notice that does not point at the key screen has the sentence and no link', async () => {
    const sentence = deviceBridgeText('device_busy');
    await mount(refusal('device_busy', sentence));
    expect(screen.getByTestId('pending-reason').textContent).toBe(' · ' + sentence);
    expect(screen.queryByTestId('pending-open-settings')).toBeNull();
  });

  it('any other failure keeps its own text and has no link', async () => {
    const pending = await mount(chatError('rejected', 'neden'));
    expect(pending.textContent).toContain(t('chat.errors.rejected'));
    expect(pending.textContent).not.toContain('neden');
    expect(screen.queryByTestId('pending-open-settings')).toBeNull();
    expect(chatErrorText(chatError('unreachable'))).toBe(t('chat.errors.unreachable'));
  });
});

/** The 409 of a first message, with what the test asked for (K-391). */
const asked = (code: string, platform?: string, kind?: string): ChatError =>
  toChatError(
    new ApiClientError('api', deviceBridgeText(code as never), {
      status: 409,
      code: 'conflict' as never,
      serverCode: 'conflict',
      details: [
        { path: 'deviceBridge', message: code },
        ...(platform === undefined ? [] : [{ path: 'deviceBridge.platform', message: platform }]),
        ...(kind === undefined ? [] : [{ path: 'deviceBridge.kind', message: kind }]),
      ],
    }),
  );

const view = (code: DeviceBridgeView['code']): DeviceBridgeView => ({
  available: true,
  code,
  message: deviceBridgeText(code),
  computers: [],
  installMac: null,
  installWindows: null,
});

const firstMessage = (error: ChatError | null): PendingSend => ({
  ...pendingSend(error ?? chatError('failed')),
  conversationId: null,
  ...(error === null ? { status: 'sending' as const, error: null } : {}),
});

/** The landing page with a refused first message; the bridge answers `code()` to every question. */
async function waitRig(
  error: ChatError,
  code: () => DeviceBridgeView['code'] | Error = () => 'no_android',
) {
  vi.useFakeTimers();
  const ask = vi.spyOn(deviceBridgeApi, 'deviceBridge').mockImplementation(async () => {
    const now = code();
    if (now instanceof Error) throw now;
    return view(now);
  });
  useChat.setState({ activeId: null, pending: { '': firstMessage(error) } });
  const resend = vi.fn();
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/',
        component: () => (
          <TooltipProvider>
            <MessageList conversationId={null} onRetryPending={resend} onDiscardPending={vi.fn()} />
          </TooltipProvider>
        ),
      }),
      createRoute({ getParentRoute: () => root, path: '/settings' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  let unmount!: () => void;
  await act(async () => {
    ({ unmount } = render(<RouterProvider router={router} />));
    await router.load();
  });
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const toggle = () => screen.getByTestId('pending-device-wait') as HTMLInputElement;
  const status = () => screen.getByTestId('pending-device-wait-status');
  return { ask, resend, pass, toggle, status, unmount };
}

describe('a first message waiting for the device (K-391)', () => {
  it('the switch is on by default and the bridge is asked every 3 s with the platform and kind', async () => {
    const { ask, resend, pass, toggle, status } = await waitRig(
      asked('no_android', 'android', 'virtual'),
    );
    expect(toggle().checked).toBe(true);
    expect(screen.getByLabelText('Cihaz hazır olunca başlat')).toBe(toggle());
    expect(status().textContent).toBe(t('chat.pending.waitingDevice'));
    expect(status().getAttribute('aria-live')).toBe('polite');
    expect(ask).not.toHaveBeenCalled();
    await pass(3_000);
    expect(ask).toHaveBeenCalledExactlyOnceWith({ platform: 'android', kind: 'virtual' });
    await pass(6_000);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(resend).not.toHaveBeenCalled();
    // The sentence and the hand-made retry stay.
    expect(screen.getByTestId('pending-reason').textContent).toBe(
      ' · ' + deviceBridgeText('no_android'),
    );
    expect(screen.getByTestId('pending-retry')).toBeTruthy();
  });

  it('a refusal without platform and kind asks without query parameters', async () => {
    const { ask, pass } = await waitRig(asked('not_connected'));
    await pass(3_000);
    expect(ask).toHaveBeenCalledExactlyOnceWith({});
  });

  it('ready: the same send goes again exactly once; refused again, nothing waits by itself', async () => {
    let code: DeviceBridgeView['code'] = 'no_android';
    const { ask, resend, pass, toggle, status } = await waitRig(
      asked('no_android', 'android', 'any'),
      () => code,
    );
    await pass(3_000);
    code = 'ready';
    // The store's answer to the repeated send: refused again, with another sentence.
    resend.mockImplementation(() => {
      useChat.setState({ pending: { '': firstMessage(null) } });
    });
    await pass(3_000);
    expect(resend).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('pending-send').getAttribute('data-status')).toBe('sending');
    expect(screen.queryByTestId('pending-device-wait')).toBeNull();
    await act(async () => {
      useChat.setState({ pending: { '': firstMessage(asked('device_busy', 'android', 'any')) } });
    });
    expect(screen.getByTestId('pending-reason').textContent).toBe(
      ' · ' + deviceBridgeText('device_busy'),
    );
    expect(toggle().checked).toBe(false);
    expect(status().textContent).toBe('');
    const calls = ask.mock.calls.length;
    await pass(60_000);
    expect(ask).toHaveBeenCalledTimes(calls);
    expect(resend).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // The person may ask for the wait again.
    fireEvent.click(toggle());
    expect(toggle().checked).toBe(true);
    await pass(3_000);
    expect(ask).toHaveBeenCalledTimes(calls + 1);
    expect(resend).toHaveBeenCalledTimes(2);
  });

  it('a question that fails is ignored and the next one is tried', async () => {
    let code: DeviceBridgeView['code'] | Error = new Error('network');
    const { ask, resend, pass } = await waitRig(
      asked('disconnected', 'ios', 'virtual'),
      () => code,
    );
    await pass(3_000);
    expect(resend).not.toHaveBeenCalled();
    code = 'ready';
    await pass(3_000);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it('gives up after 15 minutes: the switch goes off and one line says so', async () => {
    const { ask, resend, pass, toggle, status } = await waitRig(
      asked('not_connected', 'any', 'any'),
    );
    await pass(15 * 60_000);
    expect(toggle().checked).toBe(false);
    expect(status().textContent).toBe(t('chat.pending.waitStopped'));
    expect(status().getAttribute('data-state')).toBe('stopped');
    const calls = ask.mock.calls.length;
    await pass(60_000);
    expect(ask).toHaveBeenCalledTimes(calls);
    expect(resend).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    // Turned on again, the wait starts over and the line goes.
    fireEvent.click(toggle());
    expect(status().textContent).toBe(t('chat.pending.waitingDevice'));
    await pass(3_000);
    expect(ask).toHaveBeenCalledTimes(calls + 1);
  });

  it('switched off: nothing more is asked', async () => {
    const { ask, pass, toggle, status } = await waitRig(asked('no_android', 'android', 'virtual'));
    await pass(3_000);
    fireEvent.click(toggle());
    expect(toggle().checked).toBe(false);
    expect(status().textContent).toBe('');
    await pass(60_000);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unmounted, or another message sent instead: nothing more is asked', async () => {
    const { ask, pass, unmount } = await waitRig(asked('no_android', 'android', 'virtual'));
    await pass(3_000);
    // Something else was sent: the card is another send's.
    await act(async () => {
      useChat.setState({
        pending: { '': { ...firstMessage(null), clientRequestId: 'request-2' } },
      });
    });
    await pass(30_000);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // Refused too: its own wait, on by default.
    await act(async () => {
      useChat.setState({
        pending: {
          '': {
            ...firstMessage(asked('no_android', 'android', 'virtual')),
            clientRequestId: 'request-2',
          },
        },
      });
    });
    await pass(3_000);
    expect(ask).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('guards_on has no switch and asks nothing', async () => {
    const { ask, pass, status } = await waitRig(asked('guards_on'));
    expect(screen.queryByTestId('pending-device-wait')).toBeNull();
    expect(status().textContent).toBe('');
    expect(screen.getByTestId('pending-reason').textContent).toBe(
      ' · ' + deviceBridgeText('guards_on'),
    );
    await pass(60_000);
    expect(ask).not.toHaveBeenCalled();
  });

  it('a follow-up message of an open conversation has no switch', async () => {
    const ask = vi.spyOn(deviceBridgeApi, 'deviceBridge');
    await mount(asked('no_android', 'android', 'virtual'));
    expect(screen.queryByTestId('pending-device-wait')).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });
});
