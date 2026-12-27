import type { WorkspacePanelProps } from '../registry';
import { DraftEditor } from './DraftEditor';
import { SavedDefinition } from './SavedDefinition';

/**
 * `target.agentId`: that saved agent, read only. Otherwise the agent draft of the conversation
 * (`target.draftId`, or the newest one), live: definition fields, rendered instructions,
 * validation issues, save and discard.
 */
export default function AgentEditorPanel({ panel }: WorkspacePanelProps) {
  const { agentId, draftId } = panel.target;
  if (agentId !== undefined && draftId === undefined) {
    return <SavedDefinition kind="agent" id={agentId} />;
  }
  return <DraftEditor panel={panel} kind="agent" />;
}
