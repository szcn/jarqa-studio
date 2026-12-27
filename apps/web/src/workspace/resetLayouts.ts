import {
  DEFAULT_WORKSPACE_LAYOUT,
  type WorkspaceLayout,
  type WorkspaceLayoutsReset,
} from '@studio/contracts';
import { api, type ApiClient } from '../api/client';
import { workspaceLayoutSync } from '../sync/resources';
import type { KeyValueStorage } from '../sync/syncedValue';
import { forgetLocalConversationRecords } from './layoutScope';
import { useWorkspace, type WorkspaceStoreApi } from './store';

export interface ResetLayoutsDeps {
  api: Pick<ApiClient, 'resetWorkspaceLayouts'>;
  store: WorkspaceStoreApi;
  global: { set(layout: WorkspaceLayout): void; flush(): Promise<void> };
  storage?: KeyValueStorage;
}

const productDeps = (): ResetLayoutsDeps => ({
  api,
  store: useWorkspace,
  global: workspaceLayoutSync,
});

/**
 * B71-02 (K-170): Settings › "Düzeni sıfırla". The server deletes every stored layout first (the
 * user-wide one and each conversation's record); only when it has answered is the workspace on
 * screen put back to the default, and that change is stored like every other layout change
 * (the conversation's record, or the user-wide layout when no conversation is open). Records
 * this browser keeps for other conversations are forgotten so they cannot come back. A failure
 * throws before anything here changed.
 */
export async function resetWorkspaceLayouts(
  deps: ResetLayoutsDeps = productDeps(),
): Promise<WorkspaceLayoutsReset> {
  const result = await deps.api.resetWorkspaceLayouts();
  const { scope } = deps.store.getState();
  forgetLocalConversationRecords(scope, deps.storage);
  deps.store.getState().resetLayout();
  deps.global.set(DEFAULT_WORKSPACE_LAYOUT);
  await deps.global.flush();
  return result;
}
