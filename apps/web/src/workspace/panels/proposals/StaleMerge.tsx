import type { WorkspaceDraft } from '@studio/contracts';
import { useMemo, useState } from 'react';
import { conflictKind } from '../../../api/conflict';
import { workspaceDraftsApi } from '../../../api/workspaceDrafts';
import { Button } from '../../../ds';
import { t } from '../../../i18n';
import { DiffView } from '../../../skills/DiffView';
import { rebaseText, textDiff } from '../../../skills/lineDiff';
import { applyDraft } from '../../draftsStore';
import type { EditBase } from '../DefinitionDocument';
import { errorText } from '../parts';

/** A hand edit the server refused with 409 `stale_iteration`: kept here, never lost. */
export interface PendingMerge {
  base: EditBase;
  /** The user's edited text. */
  mine: string;
}

/**
 * The merge offered after a 409 `stale_iteration` (FAZ 8 §8, K-248): the draft moved on while
 * the user edited it, and nothing was written. The user's changes (base → mine) are made again
 * on the CURRENT text (`rebaseText`, the same line merge a stale skill save uses), and the user
 * sees exactly what that changes on the current text before applying it. The offer follows the
 * live draft: if it moves on again, the merge is prepared again on the newer text.
 */
export function StaleMerge({
  draft,
  merge,
  onDone,
}: {
  draft: WorkspaceDraft;
  merge: PendingMerge;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [again, setAgain] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const merged = useMemo(
    () => rebaseText(merge.base.markdown, merge.mine, draft.content),
    [merge, draft.content],
  );
  const preview = useMemo(() => textDiff(draft.content, merged), [draft.content, merged]);
  const nothingToAdd = merged === draft.content;

  async function apply() {
    setBusy(true);
    setError(null);
    setAgain(false);
    try {
      applyDraft(await workspaceDraftsApi.update(draft.id, merged, draft.iteration));
      onDone();
    } catch (cause) {
      if (conflictKind(cause) === 'stale_iteration') {
        // Moved on once more: read it, and the merge above is prepared on the newer text.
        const current = await workspaceDraftsApi.get(draft.id).catch(() => null);
        if (current) applyDraft(current);
        setAgain(true);
      } else {
        setError(errorText(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      role="alert"
      data-testid="draft-stale-merge"
      data-base-iteration={merge.base.iteration}
      data-current-iteration={draft.iteration}
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-warning-soft p-3"
    >
      <h4 className="text-sm font-semibold text-fg">{t('draftProposal.merge.title')}</h4>
      <p className="text-sm text-fg-body">
        {t('draftProposal.merge.body', {
          base: merge.base.iteration,
          current: draft.iteration,
        })}
      </p>
      {again ? (
        <p className="text-xs text-fg-secondary" data-testid="draft-stale-again">
          {t('draftProposal.merge.again')}
        </p>
      ) : null}
      {nothingToAdd ? (
        <p className="text-sm text-fg-secondary">{t('draftProposal.merge.alreadyIn')}</p>
      ) : (
        <>
          <span className="text-xs text-fg-secondary">{t('draftProposal.merge.preview')}</span>
          <DiffView
            diff={preview}
            beforeLabel={t('draftProposal.merge.current', { n: draft.iteration })}
            afterLabel={t('draftProposal.merge.merged')}
          />
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {nothingToAdd ? null : (
          <Button variant="primary" loading={busy} disabled={busy} onClick={() => void apply()}>
            {t('draftProposal.merge.apply')}
          </Button>
        )}
        <Button disabled={busy} onClick={onDone}>
          {t('draftProposal.merge.discard')}
        </Button>
      </div>
      {error ? (
        <p className="text-sm text-failure" data-testid="draft-stale-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}
