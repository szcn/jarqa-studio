import type { WorkspacePanel } from '@studio/contracts';
import { useComposition } from '../../api/definitionQueries';
import type { WorkspacePanelProps } from '../registry';
import { CompositionView } from './composition/CompositionView';
import { DraftEditor } from './DraftEditor';
import { PanelError, PanelLoading } from './parts';
import { SavedDefinition } from './SavedDefinition';
import { SkillDraftDocument } from './SkillDraftDocument';

/**
 * `target.skillId`: that saved skill, read only. `target.compositionId` (FAZ 8 §7): that skill
 * composition with the skill draft it wrote. Otherwise the skill draft of the conversation
 * (`target.draftId`, or the newest one), live, with validate / save / save as / discard.
 */
export default function SkillEditorPanel({ panel }: WorkspacePanelProps) {
  const { skillId, draftId, compositionId } = panel.target;
  if (skillId !== undefined && draftId === undefined) {
    return <SavedDefinition kind="skill" id={skillId} />;
  }
  if (compositionId !== undefined && draftId === undefined) {
    return <CompositionPanel panel={panel} compositionId={compositionId} />;
  }
  return (
    <DraftEditor
      panel={panel}
      kind="skill"
      Document={SkillDraftDocument}
      {...(compositionId === undefined ? {} : { compositionId })}
    />
  );
}

/** A composition: with its draft once it wrote one, on its own while it has not. */
function CompositionPanel({
  panel,
  compositionId,
}: {
  panel: WorkspacePanel;
  compositionId: string;
}) {
  const query = useComposition(compositionId);
  if (query.isError) return <PanelError error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <PanelLoading />;
  const composition = query.data;
  if (composition.draftId === null) {
    return (
      <div className="p-4">
        <CompositionView composition={composition} />
      </div>
    );
  }
  return (
    <DraftEditor
      panel={{ ...panel, target: { ...panel.target, draftId: composition.draftId } }}
      kind="skill"
      Document={SkillDraftDocument}
      compositionId={composition.id}
    />
  );
}
