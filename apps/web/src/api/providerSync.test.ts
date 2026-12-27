import { QueryClient, QueryObserver } from '@tanstack/react-query';
import type { ExecutionEvent } from '@studio/contracts';
import { describe, expect, it, vi } from 'vitest';
import { viewEvent } from '../test/viewmodel';
import { startProviderSync } from './queries';

/** The sync drops a read in flight before it marks the list stale; that takes a few turns. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('provider sync', () => {
  it('marks the provider list stale on runtime events and failed replies, with no composer mounted', async () => {
    const listeners = new Set<(event: ExecutionEvent) => void>();
    const monitor = {
      onEvent(listener: (event: ExecutionEvent) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          return undefined;
        };
      },
    };
    const client = new QueryClient();
    client.setQueryData(['providers', 'boot-1'], { providers: [] });
    const stale = () => client.getQueryState(['providers', 'boot-1'])!.isInvalidated;
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const stop = startProviderSync(monitor, client);
    const emit = (event: ExecutionEvent) => listeners.forEach((listener) => listener(event));

    const other = viewEvent(1, {
      type: 'conversation.updated',
      payload: { conversationId: 'c1' },
    });
    emit(other);
    await settled();
    expect(stale()).toBe(false);
    emit({ ...other, sequence: 2, id: 'ev-2', type: 'message.failed' } as never);
    await settled();
    expect(stale()).toBe(true);
    expect(invalidate).toHaveBeenCalledTimes(1);
    emit(
      viewEvent(3, {
        type: 'runtime.disconnected',
        payload: { providerKind: 'claude-local' },
      } as never),
    );
    await settled();
    expect(invalidate).toHaveBeenCalledTimes(2);

    stop();
    emit({ ...other, sequence: 4, id: 'ev-4', type: 'runtime.connected' } as never);
    await settled();
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  // E2E F2-10c: the page's FIRST read of the list was still on its way when the reply failed.
  // An invalidation alone does not restart a read that has no data yet, so the answer written
  // before the failure ("connected") landed after it and stayed.
  it('does not let an answer from before the event land after it, even on the first read', async () => {
    const listeners = new Set<(event: ExecutionEvent) => void>();
    const monitor = {
      onEvent(listener: (event: ExecutionEvent) => void) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const client = new QueryClient();
    const answers: ((state: string) => void)[] = [];
    const queryFn = vi.fn(() => new Promise<string>((resolve) => answers.push(resolve)));
    // A mounted composer: the list is being read for the first time.
    const observer = new QueryObserver(client, {
      queryKey: ['providers', 'boot-1'],
      queryFn,
      retry: false,
      staleTime: 0,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    expect(queryFn).toHaveBeenCalledTimes(1);
    const stop = startProviderSync(monitor, client);

    // The reply fails while that first read is still open.
    const failed = viewEvent(1, {
      type: 'conversation.updated',
      payload: { conversationId: 'c1' },
    });
    for (const listener of listeners) listener({ ...failed, type: 'message.failed' } as never);
    await settled();
    // The list is asked for again, after the event.
    expect(queryFn).toHaveBeenCalledTimes(2);
    // The old answer arrives late; it is not shown.
    answers[0]!('connected');
    await settled();
    expect(client.getQueryData(['providers', 'boot-1'])).toBeUndefined();
    answers[1]!('disconnected');
    await settled();
    expect(client.getQueryData(['providers', 'boot-1'])).toBe('disconnected');

    stop();
    unsubscribe();
  });
});
