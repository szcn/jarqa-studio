import { api } from '../api/client';
import { useChat } from '../chat/store';
import { isOnline } from '../connection/machine';
import { connectionMonitor, useConnection } from '../connection/monitor';
import { isRetryableSaveError, workspaceLayoutSync } from '../sync/resources';
import { startConversationWorkspace } from './layoutScope';
import { useWorkspace } from './store';

/**
 * The product wiring of `startConversationWorkspace`: the Skill Mode workspace follows the
 * conversation the chat store has on screen. Started once by the shell; returns the stop.
 */
export function startProductConversationWorkspace(): () => void {
  return startConversationWorkspace({
    store: useWorkspace,
    conversation: {
      get: () => useChat.getState().activeId,
      subscribe: (listener) =>
        useChat.subscribe((state, previous) => {
          if (state.activeId !== previous.activeId) listener(state.activeId);
        }),
    },
    global: {
      get: () => workspaceLayoutSync.value,
      set: (layout) => workspaceLayoutSync.set(layout),
    },
    monitor: connectionMonitor,
    api,
    isOnline: () => isOnline(useConnection.getState()),
    isRetryable: isRetryableSaveError,
  });
}
