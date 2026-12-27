import { openRunPanel } from '../../../runs/workspace';
import { checkPanelTarget, type TargetOf } from '../../panelSpec';
import type { WorkspaceStoreApi } from '../../store';

export type KnowledgePanelTarget = TargetOf<'knowledge_sources'>;

/**
 * Shows the knowledge sources panel (`knowledge_sources`) on a conversation, an agent run or
 * one document. One tab of the kind: an open one is pointed at the new target. The target is
 * checked first (a document id has its own strict form); null when it is refused or the panel
 * limit is reached.
 */
export function openKnowledgePanel(
  store: WorkspaceStoreApi,
  target: KnowledgePanelTarget,
): string | null {
  const checked = checkPanelTarget('knowledge_sources', target, { strict: true });
  if (!checked.ok) return null;
  return openRunPanel(store, 'knowledge_sources', checked.target);
}
