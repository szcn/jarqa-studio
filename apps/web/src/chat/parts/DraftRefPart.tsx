import type { DraftKind, MessagePart, WorkspaceDraft } from '@studio/contracts';
import { Bot, ListChecks, PanelRightOpen, Split, SquarePen, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { ApiClientError } from '../../api/client';
import { useWorkspaceDraft } from '../../api/definitionQueries';
import { SaveByAdminNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { Button, Skeleton, StatusIndicator, type Tone } from '../../ds';
import { t } from '../../i18n';
import { openDraftPanel } from '../../workspace/draftsStore';

const KIND_ICON: Record<DraftKind, LucideIcon> = {
  skill: SquarePen,
  agent: Bot,
  plan: ListChecks,
  selection: Split,
};

const STATUS_TONE: Record<WorkspaceDraft['status'], Tone> = {
  draft: 'ai',
  saved: 'success',
  discarded: 'neutral',
};

export const partCardClass =
  'flex min-w-0 flex-col gap-2 rounded-md border border-line-subtle bg-panel px-3 py-2.5 text-sm';

const isGone = (error: unknown) =>
  error instanceof ApiClientError && (error.status === 404 || error.code === 'not_found');

export interface DraftRefCardProps {
  draftId: string;
  kind: DraftKind;
  /** The iteration the message refers to; the draft may have moved on since. */
  iteration?: number;
}

/**
 * A draft an agent wrote or changed (skill, agent, test plan, selection), as a card in the
 * conversation: what it is, its name and state, and the way to its panel. The content itself
 * is never copied into the conversation; it is read from the server by the panel.
 */
export function DraftRefCard({ draftId, kind, iteration }: DraftRefCardProps) {
  const { data: draft, isError, error } = useWorkspaceDraft(draftId);
  const [limit, setLimit] = useState(false);
  // K-429: a skill or agent draft of a Test mühendisi stays a draft until an administrator saves it.
  const maySave = useMayWriteShared();
  const Icon = KIND_ICON[kind];
  const errors = draft?.issues.filter((issue) => issue.severity === 'error').length ?? 0;
  const warnings = draft?.issues.filter((issue) => issue.severity === 'warning').length ?? 0;
  const kindLabel = t(`chat.parts.draft.kind.${kind}`);
  const title = draft ? draft.title || draft.name || kindLabel : null;
  // B71-15: a draft without a title of its own (a plan is called "Test planı") is named once.
  const kicker = title !== kindLabel;

  function open() {
    // A skill or agent tab carries the definition's title. A plan's or a selection's own title
    // is a sentence: its tab keeps the name of the panel kind.
    const named = kind === 'skill' || kind === 'agent';
    const { id, conversationId } = draft ?? { id: draftId, conversationId: undefined };
    const opened = openDraftPanel(
      { id, kind, ...(conversationId === undefined ? {} : { conversationId }) },
      draft && named ? { title: draft.title || draft.name || undefined } : {},
    );
    setLimit(opened === null);
  }

  return (
    <div
      className={partCardClass}
      data-testid="draft-ref"
      data-kind={kind}
      data-draft-id={draftId}
      data-status={draft?.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <Icon className="size-4 shrink-0 text-ai" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 basis-40 flex-col">
          {kicker ? <span className="text-xs text-fg-muted">{kindLabel}</span> : null}
          {draft ? (
            <span className="truncate font-medium text-fg" data-testid="draft-ref-title">
              {title}
            </span>
          ) : isError ? (
            <span className="text-fg-secondary" role="status">
              {isGone(error) ? t('chat.parts.draft.missing') : t('chat.parts.draft.loadError')}
            </span>
          ) : (
            <span role="status" aria-label={t('chat.parts.draft.loading')}>
              <Skeleton className="mt-1 h-3 w-40" />
            </span>
          )}
        </div>
        <Button
          size="sm"
          icon={<PanelRightOpen className="size-3.5" aria-hidden="true" />}
          onClick={open}
          disabled={isError && isGone(error)}
          data-testid="draft-ref-open"
          className="pointer-coarse:h-10"
        >
          {t('chat.parts.openInWorkspace')}
        </Button>
      </div>
      {draft ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-secondary">
          <StatusIndicator
            tone={STATUS_TONE[draft.status]}
            label={t(`chat.parts.draft.status.${draft.status}`)}
            data-testid="draft-ref-status"
          />
          {draft.name && draft.title && draft.name !== draft.title ? (
            <span className="truncate font-mono text-fg-muted">{draft.name}</span>
          ) : null}
          <span>{t('chat.parts.draft.iteration', { n: iteration ?? draft.iteration })}</span>
          {draft.status === 'saved' && draft.savedRevision !== null ? (
            <span>{t('chat.parts.draft.savedRevision', { n: draft.savedRevision })}</span>
          ) : null}
          {kind === 'skill' || kind === 'agent' ? (
            errors > 0 ? (
              <span className="text-failure" data-testid="draft-ref-errors">
                {t('chat.parts.draft.errors', { count: errors })}
              </span>
            ) : draft.valid ? (
              <span>{t('chat.parts.draft.valid')}</span>
            ) : null
          ) : null}
          {warnings > 0 ? (
            <span className="text-warning">
              {t('chat.parts.draft.warnings', { count: warnings })}
            </span>
          ) : null}
        </div>
      ) : null}
      {!maySave && draft?.status === 'draft' && (kind === 'skill' || kind === 'agent') ? (
        <SaveByAdminNote />
      ) : null}
      {draft && iteration !== undefined && draft.iteration > iteration ? (
        <p className="text-xs text-fg-muted">
          {t('chat.parts.draft.newer', { n: draft.iteration })}
        </p>
      ) : null}
      {limit ? (
        <p className="text-xs text-warning" role="alert">
          {t('chat.parts.panelLimit')}
        </p>
      ) : null}
    </div>
  );
}

export function DraftRefPart({ part }: { part: Extract<MessagePart, { type: 'draft_ref' }> }) {
  return <DraftRefCard draftId={part.draftId} kind={part.kind} iteration={part.iteration} />;
}
