import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { queryClient } from '../../api/queries';
import { skillsApi } from '../../api/skills';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { SkillWorkspace, type SkillEditHandler } from '../../skills/SkillWorkspace';
import {
  ChangeSummary,
  DefinitionDocument,
  type DefinitionDocumentProps,
} from './DefinitionDocument';
import { PanelLoading } from './parts';

/**
 * A skill draft in the skill workspace of the skills line (`mode="draft"`): the same tabbed
 * views a saved skill has. A draft carries only its text, so the parsed form comes from the
 * server (`skillsApi.validate`, which saves nothing). Visual edits are applied to the text on
 * the server (`previewEdit`) and written back to the draft through `onApply`.
 *
 * When the text cannot be parsed there (offline, request refused) the plain document view is
 * shown instead, so the draft stays readable.
 */
export function SkillDraftDocument(props: DefinitionDocumentProps) {
  const { markdown, previous = null, iteration, onApply, applyError } = props;
  const online = useConnection(isOnline);
  const parsed = useQuery(
    {
      queryKey: ['definitions', 'drafts', 'parsed-skill', markdown],
      queryFn: async () => ({ ...(await skillsApi.validate(markdown)), markdown }),
      enabled: online && markdown !== '',
      retry: false,
      staleTime: Infinity,
      gcTime: 60_000,
      placeholderData: keepPreviousData,
    },
    queryClient,
  );

  if (!parsed.data) {
    if (parsed.isLoading) return <PanelLoading />;
    return <DefinitionDocument {...props} />;
  }

  const onEditOp: SkillEditHandler | undefined = onApply
    ? async (ops) => {
        try {
          const edited = await skillsApi.previewEdit(markdown, ops);
          // The visual edit was made on the text shown now: that is its base (K-248).
          await onApply(
            edited.markdown,
            iteration === undefined ? undefined : { iteration, markdown },
          );
          return true;
        } catch {
          return false;
        }
      }
    : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="skill-draft-workspace">
      <ChangeSummary markdown={markdown} previous={previous} />
      {applyError ? (
        <p role="alert" className="text-sm text-failure">
          {applyError}
        </p>
      ) : null}
      <SkillWorkspace
        mode="draft"
        definitionMarkdown={parsed.data.markdown}
        definition={parsed.data.document}
        issues={parsed.data.issues}
        previousMarkdown={previous}
        onEditOp={onEditOp}
        readOnly={!onApply}
      />
    </div>
  );
}
