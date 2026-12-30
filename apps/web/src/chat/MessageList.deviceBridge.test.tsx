import { deviceBridgeText } from '@studio/contracts';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../test/chat';
import { chatErrorText } from './errorText';
import { MessageList } from './MessageList';
import { chatError, toChatError, type ChatError, type PendingSend } from './store';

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

afterEach(() => resetChat());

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
