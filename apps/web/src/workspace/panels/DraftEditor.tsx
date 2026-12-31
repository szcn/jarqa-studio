import {
  DefinitionName,
  parseUnresolvedConflictsDetail,
  unresolvedConflicts,
  type WorkspaceDraft,
  type WorkspacePanel,
} from '@studio/contracts';
import { useState, type ComponentType } from 'react';
import { ApiClientError } from '../../api/client';
import { conflictKind, type ConflictKind } from '../../api/conflict';
import { definitionKeys, useComposition } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { workspaceDraftsApi } from '../../api/workspaceDrafts';
import { useChat } from '../../chat/store';
import { SaveByAdminNote } from '../../deploy/RoleNotes';
import { useMayWriteShared, useStudioRole } from '../../deploy/useDeploymentFacts';
import { Badge, Button, Input, StatusIndicator } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatTime } from '../../lib/format';
import { applyDraft, usePanelDraft } from '../draftsStore';
import { usePanelWorkspace } from '../store';
import { CompositionSection } from './composition/CompositionView';
import { SkillDraftContext } from './context/SkillDraftContext';
import {
  DefinitionDocument,
  type DefinitionDocumentProps,
  type EditBase,
} from './DefinitionDocument';
import {
  errorText,
  IssueList,
  issueCounts,
  LibraryLink,
  PanelError,
  PanelLoading,
  PanelMessage,
} from './parts';
import { DraftProposals } from './proposals/DraftProposals';
import { StaleMerge, type PendingMerge } from './proposals/StaleMerge';

type DefinitionKind = 'skill' | 'agent';
type Busy = 'validate' | 'save' | 'saveAs' | 'discard';

const CONFLICT_TEXT: Record<ConflictKind | 'other', MessageKey> = {
  stale_revision: 'drafts.conflict.stale_revision',
  name_conflict: 'drafts.conflict.name_conflict',
  version_conflict: 'drafts.conflict.version_conflict',
  builtin_read_only: 'drafts.conflict.builtin_read_only',
  stale_iteration: 'drafts.conflict.stale_iteration',
  // Reasons of starting a run; a draft save never answers with them.
  run_limit: 'drafts.conflict.other',
  agent_unusable: 'drafts.conflict.other',
  graph_started: 'drafts.conflict.other',
  review_round_limit: 'drafts.conflict.other',
  other: 'drafts.conflict.other',
};

const STATUS: Record<
  WorkspaceDraft['status'],
  { key: MessageKey; tone: 'ai' | 'neutral' | 'success' }
> = {
  draft: { key: 'drafts.status.draft', tone: 'ai' },
  // The same tone as the draft's card in the conversation; the brand red read as an error.
  saved: { key: 'drafts.status.saved', tone: 'success' },
  discarded: { key: 'drafts.status.discarded', tone: 'neutral' },
};

interface Failure {
  text: string;
  /** The server's own sentence, when it adds something to `text`. */
  detail: string | null;
  conflict: ConflictKind | 'other' | null;
}

function saveFailure(error: unknown): Failure {
  const conflict = conflictKind(error);
  const detail = error instanceof ApiClientError && error.kind === 'api' ? error.message : null;
  // #437 (K-311): the server's own refusal of a composition with unresolved conflicts.
  if (error instanceof ApiClientError && error.code === 'composition_unresolved_conflicts') {
    const open = parseUnresolvedConflictsDetail(error.details);
    const mandatory = open?.mandatoryConflictIds ?? [];
    return {
      text:
        mandatory.length > 0
          ? t('drafts.unresolved.refusedMandatory', { ids: mandatory.join(', ') })
          : t('drafts.unresolved.refused', { ids: open?.conflictIds.join(', ') ?? '' }),
      detail: null,
      conflict: null,
    };
  }
  if (conflict !== null) return { text: t(CONFLICT_TEXT[conflict]), detail, conflict };
  if (error instanceof ApiClientError && error.kind === 'api' && error.status === 400) {
    return { text: t('drafts.errors.invalid'), detail, conflict: null };
  }
  return { text: errorText(error), detail: null, conflict: null };
}

export interface DraftEditorProps {
  panel: WorkspacePanel;
  kind: DefinitionKind;
  /**
   * The view of the file itself. Default: `DefinitionDocument`. The skill panel can pass the
   * skill workspace of the skills line here once it accepts a draft.
   */
  Document?: ComponentType<DefinitionDocumentProps>;
  /**
   * The skill composition (FAZ 8 §7) to show with the draft, when the panel was opened on one.
   * Otherwise the draft's own `compositionId` is used.
   */
  compositionId?: string;
}

/**
 * A skill or agent draft, live: every update the agent (or the user) makes to the same draft
 * arrives through `workspace.draft.updated` and redraws this panel with what changed marked.
 * Validation is the server's. Saving is the separate, atomic step; an invalid draft cannot be
 * saved and never touches the saved definition.
 */
export function DraftEditor({
  panel,
  kind,
  Document = DefinitionDocument,
  compositionId,
}: DraftEditorProps) {
  const state = usePanelDraft(panel, kind);

  if (state.status === 'loading') return <PanelLoading />;
  if (state.status === 'error') return <PanelError error={state.error} onRetry={state.retry} />;
  if (state.status === 'none') {
    return <PanelMessage title={t(`drafts.none.${kind}.title`)} body={t('drafts.none.body')} />;
  }
  if (state.draft.kind !== kind) {
    return <PanelMessage title={t('drafts.wrongKind.title')} body={t('drafts.wrongKind.body')} />;
  }
  return (
    <DraftCard
      key={state.draft.id}
      panelId={panel.id}
      draft={state.draft}
      kind={kind}
      Document={Document}
      compositionId={compositionId ?? state.draft.compositionId ?? null}
    />
  );
}

function DraftCard({
  panelId,
  draft,
  kind,
  Document,
  compositionId,
}: {
  panelId: string;
  draft: WorkspaceDraft;
  kind: DefinitionKind;
  Document: ComponentType<DefinitionDocumentProps>;
  compositionId: string | null;
}) {
  const workspace = usePanelWorkspace();
  /** The iteration this panel was opened with: a later one means "updated while you watched". */
  const [openedAt, setOpenedAt] = useState(draft.iteration);
  const [busy, setBusy] = useState<Busy | null>(null);
  // A failure belongs to the iteration it happened on: an updated draft starts clean.
  const [failed, setFailed] = useState<(Failure & { iteration: number }) | null>(null);
  const failure = failed !== null && failed.iteration === draft.iteration ? failed : null;
  const setFailure = (next: Failure | null) =>
    setFailed(next === null ? null : { ...next, iteration: draft.iteration });
  const [applyError, setApplyError] = useState<string | null>(null);
  /** A hand edit refused with 409 `stale_iteration`, waiting for the user to merge or drop it. */
  const [merge, setMerge] = useState<PendingMerge | null>(null);
  /**
   * An explicit "validate" was answered for this iteration. The verdict itself is the draft's
   * own `valid` and `issues`: the server checks the text on every write of the draft.
   */
  const [checked, setChecked] = useState<{ iteration: number; at: Date } | null>(null);
  const check = checked !== null && checked.iteration === draft.iteration ? checked : null;
  const [saveAs, setSaveAs] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  /**
   * #437 (K-311): the save waiting for the user to accept the composition's optional unresolved
   * conflicts (with the new name of "save as", if that is the save).
   */
  const [confirmConflicts, setConfirmConflicts] = useState<{ name: string | null } | null>(null);
  const composition = useComposition(kind === 'skill' ? compositionId : null).data ?? null;
  const conflicts =
    composition !== null && composition.draftId === draft.id
      ? unresolvedConflicts(composition)
      : { ids: [], mandatoryIds: [] };
  const conflictBlocked = conflicts.mandatoryIds.length > 0;

  // K-429. A Test mühendisi works on a draft and saves nothing to the library. With roles on an
  // administrator saves somebody else's valid draft too, and changes nothing else of it.
  const maySave = useMayWriteShared();
  const role = useStudioRole();
  const others = useChat(
    (state) =>
      role === 'admin' &&
      typeof draft.conversationId === 'string' &&
      state.conversations[draft.conversationId]?.owner !== undefined,
  );

  const { issues, valid } = draft;
  const { errors, warnings } = issueCounts(issues);
  const open = draft.status === 'draft';
  const stale = failure?.conflict === 'stale_revision';
  const canSave = open && valid && busy === null && !stale && !conflictBlocked;
  const newName = saveAs?.trim() ?? '';
  const nameError =
    saveAs === null || newName === '' || DefinitionName.safeParse(newName).success
      ? undefined
      : t('drafts.saveAs.invalidName');

  async function run(action: Busy, work: () => Promise<WorkspaceDraft>) {
    setBusy(action);
    setFailure(null);
    try {
      const next = await work();
      applyDraft(next);
      workspace.getState().setPanelTitle(panelId, next.title);
      setSaveAs(null);
      setConfirmDiscard(false);
      setConfirmConflicts(null);
    } catch (error) {
      const failed = saveFailure(error);
      setFailure(failed);
      setConfirmConflicts(null);
      if (error instanceof ApiClientError && error.code === 'composition_unresolved_conflicts') {
        const id = parseUnresolvedConflictsDetail(error.details)?.compositionId ?? compositionId;
        if (id) void queryClient.invalidateQueries({ queryKey: definitionKeys.composition(id) });
      }
      if (failed.conflict === 'name_conflict') setSaveAs((current) => current ?? draft.name ?? '');
    } finally {
      setBusy(null);
    }
  }

  async function validate() {
    setBusy('validate');
    setFailure(null);
    try {
      // The newest text of the draft is written back unchanged: the server checks it again
      // against the library as it is now, and its answer carries that verdict.
      const current = await workspaceDraftsApi.get(draft.id);
      const next = await workspaceDraftsApi.update(current.id, current.content, current.iteration);
      applyDraft(next);
      // The write is this panel's own: it is not "updated while you watched".
      setOpenedAt((at) => (at === current.iteration ? next.iteration : at));
      setChecked({ iteration: next.iteration, at: new Date() });
    } catch (error) {
      setFailure({ text: errorText(error), detail: null, conflict: null });
    } finally {
      setBusy(null);
    }
  }

  /**
   * Writes a hand edit with the iteration it was made on (K-248). If the draft moved on in the
   * meantime the server writes nothing (409 `stale_iteration`): the current text is read and
   * the edit is kept as a merge offer, so neither side is overwritten unseen.
   */
  async function applyEdit(
    content: string,
    base: EditBase = { iteration: draft.iteration, markdown: draft.content },
  ) {
    setApplyError(null);
    try {
      applyDraft(await workspaceDraftsApi.update(draft.id, content, base.iteration));
      setFailure(null);
      setMerge(null);
    } catch (error) {
      if (conflictKind(error) === 'stale_iteration') {
        const current = await workspaceDraftsApi.get(draft.id).catch(() => null);
        if (current) applyDraft(current);
        setMerge({ base, mine: content });
        return;
      }
      setApplyError(errorText(error));
      throw error;
    }
  }

  /**
   * Saves, or first asks the user to accept the composition's optional unresolved conflicts one
   * by one (the server refuses any it is not told about, and every mandatory one).
   */
  function save(name: string | null, accept: readonly string[] = []) {
    if (accept.length === 0 && conflicts.ids.length > 0) {
      setConfirmConflicts({ name });
      return;
    }
    const body = {
      ...(name === null ? {} : { name }),
      ...(accept.length === 0 ? {} : { acceptUnresolvedConflictIds: [...accept] }),
    };
    void run(name === null ? 'save' : 'saveAs', () => workspaceDraftsApi.save(draft.id, body));
  }

  const status = STATUS[draft.status];
  const openConflicts = composition?.conflicts.filter((c) => conflicts.ids.includes(c.id)) ?? [];

  return (
    <article
      data-testid="draft-editor"
      data-draft-id={draft.id}
      data-draft-kind={kind}
      data-draft-status={draft.status}
      data-iteration={draft.iteration}
      data-valid={valid ? 'true' : 'false'}
      className="flex min-w-0 flex-col gap-4 p-4"
    >
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 text-base font-semibold break-words text-fg">{draft.title}</h3>
          <Badge tone={status.tone}>{t(status.key)}</Badge>
          <Badge>{t('drafts.iteration', { n: draft.iteration })}</Badge>
          {draft.lastEditor ? (
            <span data-testid="draft-last-editor" className="text-xs text-fg-muted">
              {t(`draftProposal.lastEditor.${draft.lastEditor}`)}
            </span>
          ) : null}
          {(draft.openProposals ?? 0) > 0 ? (
            <Badge tone="ai">{t('draftProposal.open', { n: draft.openProposals ?? 0 })}</Badge>
          ) : null}
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
          {draft.name ? <span className="font-mono break-all">{draft.name}</span> : null}
          {open ? (
            // What saving WILL do; once saved (or discarded) the note below says what happened.
            <span data-testid="draft-base">
              {draft.baseRevision === null
                ? t(`drafts.base.new.${kind}`)
                : t('drafts.base.revision', { revision: draft.baseRevision })}
            </span>
          ) : null}
          <time dateTime={draft.updatedAt}>
            {t('drafts.updatedAt', { time: formatTime(new Date(draft.updatedAt)) })}
          </time>
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <StatusIndicator
            tone={valid ? 'success' : 'failure'}
            label={
              valid
                ? warnings > 0
                  ? t('drafts.validation.validWithWarnings', { warnings })
                  : t('drafts.validation.valid')
                : t('drafts.validation.invalid', { errors, warnings })
            }
            data-testid="draft-validity"
          />
          <span role="status" data-testid="draft-checked" className="text-xs text-fg-muted">
            {check ? t('drafts.validation.checkedAt', { time: formatTime(check.at) }) : null}
          </span>
        </div>
        <p role="status" data-testid="draft-live" className="text-xs text-ai empty:hidden">
          {draft.iteration !== openedAt && open
            ? t('drafts.updatedLive', { n: draft.iteration })
            : null}
        </p>
      </header>

      {open && !valid ? (
        <p
          data-testid="draft-invalid-note"
          className="rounded-sm border border-line bg-failure-soft px-3 py-2 text-sm text-fg-body"
        >
          {t('drafts.invalidNote')}
        </p>
      ) : null}
      <IssueList issues={issues} />

      {draft.status === 'saved' ? (
        <p
          role="status"
          data-testid="draft-saved"
          className="rounded-sm border border-line bg-panel px-3 py-2 text-sm text-fg-body"
        >
          {t('drafts.saved', {
            name: draft.name ?? draft.title,
            revision: draft.savedRevision ?? '',
          })}{' '}
          {draft.name ? (
            <LibraryLink kind={kind} id={draft.name}>
              {t(`drafts.openSaved.${kind}`)}
            </LibraryLink>
          ) : null}
        </p>
      ) : null}
      {draft.status === 'discarded' ? (
        <p role="status" data-testid="draft-discarded" className="text-sm text-fg-secondary">
          {t('drafts.discarded')}
        </p>
      ) : null}

      {failure ? (
        <div
          role="alert"
          data-testid="draft-error"
          data-conflict={failure.conflict ?? undefined}
          className="flex flex-col gap-1 rounded-sm border border-line bg-failure-soft px-3 py-2 text-sm text-fg-body"
        >
          <p>{failure.text}</p>
          {failure.detail && failure.detail !== failure.text ? (
            <p className="text-xs break-words text-fg-secondary">{failure.detail}</p>
          ) : null}
        </div>
      ) : null}

      {open ? (
        <div className="flex flex-col gap-2" data-testid="draft-actions">
          {confirmConflicts !== null && !conflictBlocked && openConflicts.length > 0 ? (
            <div
              role="group"
              aria-label={t('drafts.unresolved.confirmTitle')}
              data-testid="draft-unresolved-confirm"
              className="flex flex-col gap-2 rounded-sm border border-line bg-warning-soft px-3 py-2"
            >
              <p className="text-sm text-fg-body">
                {t('drafts.unresolved.confirmBody', { n: openConflicts.length })}
              </p>
              <ul className="list-disc pl-5 text-sm text-fg-body">
                {openConflicts.map((c) => (
                  <li key={c.id} data-conflict-id={c.id}>
                    {t('drafts.unresolved.item', { id: c.id, summary: c.summary })}
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  loading={busy === 'save' || busy === 'saveAs'}
                  disabled={busy !== null}
                  onClick={() =>
                    save(
                      confirmConflicts.name,
                      openConflicts.map((c) => c.id),
                    )
                  }
                >
                  {t('drafts.unresolved.confirm')}
                </Button>
                <Button disabled={busy !== null} onClick={() => setConfirmConflicts(null)}>
                  {t('drafts.unresolved.keep')}
                </Button>
              </div>
            </div>
          ) : null}
          {confirmDiscard ? (
            <div
              role="group"
              aria-label={t('drafts.discard.confirmTitle')}
              className="flex flex-wrap items-center gap-2"
            >
              <span className="text-sm text-fg-body">{t('drafts.discard.confirmBody')}</span>
              <Button
                variant="danger"
                loading={busy === 'discard'}
                onClick={() => void run('discard', () => workspaceDraftsApi.discard(draft.id))}
              >
                {t('drafts.discard.confirm')}
              </Button>
              <Button disabled={busy !== null} onClick={() => setConfirmDiscard(false)}>
                {t('drafts.discard.keep')}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {maySave ? (
                <>
                  <Button
                    variant={stale ? 'secondary' : 'primary'}
                    disabled={!canSave}
                    loading={busy === 'save'}
                    aria-describedby={`${panelId}-save-hint`}
                    onClick={() => save(null)}
                    data-testid="draft-save"
                  >
                    {t('drafts.actions.save')}
                  </Button>
                  <Button
                    disabled={!canSave}
                    aria-expanded={saveAs !== null}
                    onClick={() => setSaveAs((current) => (current === null ? '' : null))}
                    data-testid="draft-save-as"
                  >
                    {t('drafts.actions.saveAs')}
                  </Button>
                </>
              ) : null}
              {others ? null : (
                <>
                  <Button
                    disabled={busy !== null}
                    loading={busy === 'validate'}
                    onClick={() => void validate()}
                    data-testid="draft-validate"
                  >
                    {t('drafts.actions.validate')}
                  </Button>
                  <Button
                    variant={stale ? 'danger' : 'ghost'}
                    disabled={busy !== null}
                    onClick={() => setConfirmDiscard(true)}
                    data-testid="draft-discard"
                  >
                    {t('drafts.actions.discard')}
                  </Button>
                </>
              )}
            </div>
          )}
          {/* W8: a closed save says why in the composition's own "decision waits" colour. */}
          {maySave ? null : <SaveByAdminNote />}
          <p
            id={`${panelId}-save-hint`}
            hidden={!maySave}
            data-testid="draft-save-hint"
            data-blocked={conflictBlocked ? 'conflicts' : undefined}
            className={cx('text-xs', conflictBlocked && !stale ? 'text-warning' : 'text-fg-muted')}
          >
            {stale
              ? t('drafts.hints.stale')
              : conflictBlocked
                ? t('drafts.unresolved.mandatory', { ids: conflicts.mandatoryIds.join(', ') })
                : valid
                  ? t('drafts.hints.save')
                  : t('drafts.hints.invalid')}
          </p>
          {maySave && saveAs !== null && !confirmDiscard ? (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (newName === '' || nameError || !canSave) return;
                save(newName);
              }}
            >
              <div className="min-w-48 flex-1">
                <Input
                  label={t('drafts.saveAs.label')}
                  hint={t('drafts.saveAs.hint')}
                  error={nameError}
                  value={saveAs}
                  onChange={(event) => setSaveAs(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                />
              </div>
              <Button
                type="submit"
                variant="primary"
                loading={busy === 'saveAs'}
                disabled={!canSave || newName === '' || nameError !== undefined}
              >
                {t('drafts.saveAs.submit')}
              </Button>
            </form>
          ) : null}
        </div>
      ) : null}

      {kind === 'skill' && compositionId !== null ? (
        <CompositionSection compositionId={compositionId} />
      ) : null}

      {kind === 'skill' ? <SkillDraftContext draft={draft} /> : null}

      {open && !others ? <DraftProposals draft={draft} /> : null}
      {open && merge !== null ? (
        <StaleMerge draft={draft} merge={merge} onDone={() => setMerge(null)} />
      ) : null}

      <Document
        markdown={draft.content}
        previous={draft.previousContent}
        iteration={draft.iteration}
        onApply={open && !others ? applyEdit : undefined}
        applyError={applyError}
      />
    </article>
  );
}
