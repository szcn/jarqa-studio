import type { JiraIssueRead } from '@studio/contracts';
import { revealPanel, useWorkspace, type WorkspaceStoreApi } from '../../workspace/store';

/**
 * Opens the Jira panel (`jira_viewer`, FAZ 7) on one read. The panel is given references only
 * (read, issue key, connection, conversation) and reads the content itself. A panel already
 * showing this read (by `readId`, or the conversation's tab on its focus read) is brought
 * forward instead of opening a second one; the conversation's tab is then fixed on this read,
 * so a later read of the issue does not move it (it shows what was opened, as a new tab would).
 * Null: the panel limit is reached. The user asked for it: where the workspace is a layer of its
 * own (narrow screens) the panel view is shown, as for every other "open in the workspace".
 */
export function openJiraPanel(
  read: Pick<JiraIssueRead, 'id' | 'issueKey' | 'connectionId' | 'conversationId'>,
  store: WorkspaceStoreApi = useWorkspace,
): string | null {
  const state = store.getState();
  const target = {
    readId: read.id,
    issueKey: read.issueKey,
    connectionId: read.connectionId,
    ...(read.conversationId === null ? {} : { conversationId: read.conversationId }),
  };
  const existing = state.findPanel('jira_viewer', { readId: read.id, issueKey: read.issueKey });
  if (existing) {
    if (existing.target.readId === undefined) {
      state.setPanelTarget(existing.id, target);
      if (existing.title === undefined) state.setPanelTitle(existing.id, read.issueKey);
    }
    state.focusPanel(existing.id, { by: 'user' });
    revealPanel(store);
    return existing.id;
  }
  const id = state.openPanel({ kind: 'jira_viewer', target, title: read.issueKey }, { by: 'user' });
  if (id !== null) revealPanel(store);
  return id;
}
