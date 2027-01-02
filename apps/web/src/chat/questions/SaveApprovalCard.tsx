import type { AgentQuestion, WorkspaceDraft } from '@studio/contracts';
import { Bot, PanelRightOpen, SquarePen } from 'lucide-react';
import { useRef, useState } from 'react';
import { InlineConfirm } from '../../agents/parts';
import { ApiClientError } from '../../api/client';
import { useWorkspaceDraft } from '../../api/definitionQueries';
import { createAnswerKeys, questionsApi, type QuestionAnswer } from '../../api/questions';
import { SaveByAdminNote } from '../../deploy/RoleNotes';
import { useMayWriteShared } from '../../deploy/useDeploymentFacts';
import { Badge, Button } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { openDraftPanel } from '../../workspace/draftsStore';
import { selectSendBlock, useChat } from '../store';
import { QuestionActions, QuestionBody } from './layout';
import {
  applyQuestion,
  questionFailureText,
  rereadQuestion,
  type QuestionCardProps,
  type QuestionItem,
} from './shared';

type Approval = NonNullable<QuestionItem['approval']>;

/**
 * The only two values a save approval takes (K-179), on the card's endpoint and as a message
 * alike; the server answers anything else with 400. They are not read from the item's options:
 * the card never sends a value it was handed.
 */
export const SAVE_ANSWER = { approve: 'Kaydet', decline: 'Kaydetme' } as const;

/** The item a save approval card is about: the question's only item, when it has `approval`. */
export function saveApprovalOf(
  question: AgentQuestion,
): { item: QuestionItem; approval: Approval } | null {
  const [item] = question.questions;
  if (question.questions.length !== 1 || !item?.approval || item.kind !== 'text') return null;
  return { item, approval: item.approval };
}

/**
 * What the version line says: "old → new".
 * - Saved: the revision the save really made (the draft's `savedRevision`).
 * - Else the server's own numbers on the question (K-179): `currentRevision` → `targetRevision`,
 *   "yeni · r1" for a new definition. `targetRevision` is what a save made when the question
 *   was asked would create; the server refuses the save if the definition moved on since.
 * - A question older than FAZ 7.2 carries neither: only what the draft knows is said, and the
 *   revision a save WILL get is not guessed.
 */
export function versionText(approval: Approval, draft: WorkspaceDraft | undefined): string {
  const iteration = approval.iteration;
  if (draft?.status === 'saved' && draft.savedRevision !== null) {
    return draft.baseRevision === null
      ? t('questions.saveApproval.versionSavedNew', { saved: draft.savedRevision })
      : t('questions.saveApproval.versionSavedUpdate', {
          base: draft.baseRevision,
          saved: draft.savedRevision,
        });
  }
  if (approval.targetRevision !== undefined) {
    const target = approval.targetRevision;
    const current = approval.currentRevision ?? null;
    return current === null
      ? t('questions.saveApproval.versionTargetNew', { target })
      : t('questions.saveApproval.versionTargetUpdate', { current, target });
  }
  if (draft === undefined) return t('questions.saveApproval.versionUnknown', { iteration });
  const base = draft.baseRevision;
  return base === null
    ? t('questions.saveApproval.versionNew', { iteration })
    : t('questions.saveApproval.versionUpdate', { base, iteration });
}

export type SaveDecision = 'approved' | 'declined' | 'unknown';

/**
 * What the user decided: the server's `approval.decision` (K-179), written from the option that
 * was chosen. The answer message's text is never read. `unknown`: answered before FAZ 7.2.
 */
export const saveDecision = (approval: Pick<Approval, 'decision'>): SaveDecision =>
  approval.decision === 'approve'
    ? 'approved'
    : approval.decision === 'reject'
      ? 'declined'
      : 'unknown';

function Outcome({
  question,
  approval,
  draft,
}: {
  question: AgentQuestion;
  approval: Approval;
  draft: WorkspaceDraft | undefined;
}) {
  // K-179: once the answer message is edited and sent again the decision no longer holds. The
  // open conversation lists no superseded message, so a wholly loaded list without the answer
  // message means that (or, for a moment after the click, that the message is on its way);
  // the card then only says what stays true: answered.
  const withdrawn = useChat(
    (state) =>
      question.answerMessageId !== null &&
      state.activeId === question.conversationId &&
      state.detail.status === 'ready' &&
      !state.detail.hasMore &&
      state.messageIds.length > 0 &&
      state.messages[question.answerMessageId] === undefined,
  );
  if (question.status === 'dismissed') {
    return (
      <p className="text-xs text-fg-muted" role="status" data-testid="save-approval-outcome">
        {t('questions.dismissedNote')}
      </p>
    );
  }
  const saved = draft?.status === 'saved' && draft.savedRevision !== null;
  // K-189: the server saw the answer message edited and sent again. The stored decision no
  // longer approves or declines anything (the save gate ignores it), and the card says so with
  // the time, instead of repeating a decision that does not hold.
  const supersededAt = approval.decisionSupersededAt ?? null;
  if (supersededAt !== null) {
    return (
      <div
        className="flex min-w-0 flex-col gap-1 text-xs"
        role="status"
        data-testid="save-approval-outcome"
        data-decision="superseded"
        data-withdrawn="true"
      >
        <p className="font-medium text-warning" data-testid="save-approval-superseded">
          {t('questions.saveApproval.outcome.supersededTitle')}
        </p>
        <p className="text-fg-body">
          {t('questions.saveApproval.outcome.superseded')}{' '}
          <time dateTime={supersededAt}>{formatDateTime(supersededAt)}</time>
        </p>
        {saved ? (
          <p className="text-fg-muted">
            {t('questions.saveApproval.outcome.savedOtherwise', {
              revision: draft.savedRevision!,
            })}
          </p>
        ) : draft?.status === 'discarded' ? (
          <p className="text-fg-muted">{t('questions.saveApproval.outcome.discarded')}</p>
        ) : null}
      </div>
    );
  }
  const decision = withdrawn ? 'unknown' : saveDecision(approval);
  const text =
    decision === 'approved'
      ? saved
        ? t('questions.saveApproval.outcome.saved', { revision: draft.savedRevision! })
        : t('questions.saveApproval.outcome.approved')
      : decision === 'declined'
        ? t('questions.saveApproval.outcome.declined')
        : t('questions.saveApproval.outcome.answered');
  return (
    <div
      className="flex min-w-0 flex-col gap-1 text-xs"
      role="status"
      data-testid="save-approval-outcome"
      data-decision={decision}
      data-withdrawn={withdrawn ? 'true' : 'false'}
    >
      <p className={decision === 'unknown' ? 'text-fg-muted' : 'text-fg-body'}>{text}</p>
      {/* The draft's own state, when the answer does not already say it. */}
      {decision !== 'approved' && saved ? (
        <p className="text-fg-muted">
          {t('questions.saveApproval.outcome.savedOtherwise', { revision: draft.savedRevision! })}
        </p>
      ) : draft?.status === 'discarded' ? (
        <p className="text-fg-muted">{t('questions.saveApproval.outcome.discarded')}</p>
      ) : null}
    </div>
  );
}

/** Names as plain text, one after the other; never markup, whoever wrote them. */
function Names({ names, testId }: { names: readonly string[]; testId: string }) {
  return names.length === 0 ? (
    <span className="text-fg-muted" data-testid={testId} data-count={0}>
      {t('questions.saveApproval.none')}
    </span>
  ) : (
    <ul
      className="flex min-w-0 flex-wrap gap-x-2 gap-y-0.5 font-mono text-xs text-fg"
      data-testid={testId}
      data-count={names.length}
    >
      {names.map((name, index) => (
        <li key={`${index}:${name}`} className="min-w-0 break-all" data-name={name}>
          {name}
          {index < names.length - 1 ? ',' : ''}
        </li>
      ))}
    </ul>
  );
}

/**
 * #175 (K-146, K-179): the agent asks whether a skill or agent draft may be saved for good. Not
 * an ordinary choice question: the card names what would be saved (name, kind, "old → new"
 * revision, the tools and skills the definition would carry, all from the question itself),
 * links to the draft, and takes the decision with two buttons. `Kaydet` asks once more inline;
 * the answer goes through `questionsApi.answer` with an idempotency key, so a double click or a
 * retry is one answer, and its value is one of the two the server accepts. The decision shown
 * afterwards is the server's `approval.decision`; whether the save happened is read from the
 * draft, never from the click.
 */
export function SaveApprovalCard({ question }: QuestionCardProps) {
  const found = saveApprovalOf(question);
  const blocked = useChat(selectSendBlock(question.conversationId));
  const draftQuery = useWorkspaceDraft(found?.approval.draftId ?? null);
  const [busy, setBusy] = useState<'approve' | 'decline' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(false);
  // A ref, not the state: two clicks in one tick both see the old `busy`.
  const lock = useRef(false);
  const keys = useRef(createAnswerKeys());
  // K-429: a Test mühendisi saves nothing to the library, so they are not asked to approve a
  // save (the server does not put the question to them; one left open can only be declined).
  const maySave = useMayWriteShared();
  if (found === null) return null;
  const { item, approval } = found;
  const draft = draftQuery.data;
  const gone =
    draftQuery.error instanceof ApiClientError &&
    (draftQuery.error.status === 404 || draftQuery.error.code === 'not_found');
  const open = question.status === 'open';
  const Icon = approval.kind === 'agent' ? Bot : SquarePen;
  const stale = open && draft !== undefined && draft.iteration > approval.iteration;

  async function answer(decision: 'approve' | 'decline') {
    if (busy !== null || lock.current) return;
    lock.current = true;
    setError(null);
    setBusy(decision);
    const answers: QuestionAnswer[] = [{ id: item.id, value: SAVE_ANSWER[decision] }];
    try {
      const response = await questionsApi.answer(
        question.id,
        answers,
        keys.current.keyFor(question.id, answers),
      );
      applyQuestion(response.question);
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.status === 409) rereadQuestion(question);
      setError(
        questionFailureText(cause, {
          failed: t('questions.answerFailed'),
          unreachable: t('questions.saveApproval.unreachable'),
        }),
      );
    } finally {
      lock.current = false;
      setBusy(null);
      setConfirming(false);
    }
  }

  return (
    <div
      className="flex min-h-0 min-w-0 flex-col gap-3"
      data-testid="save-approval"
      data-kind={approval.kind}
      data-draft-id={approval.draftId}
      data-stale={stale ? 'true' : 'false'}
    >
      <QuestionBody>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <Icon className="size-4 shrink-0 text-ai" aria-hidden="true" />
          <p className="min-w-0 flex-1 basis-48 font-medium text-fg">
            {t(`questions.saveApproval.title.${approval.kind}`)}
          </p>
          <Badge tone="warning">{t('questions.saveApproval.badge')}</Badge>
        </div>
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          <dt className="text-fg-muted">{t('questions.saveApproval.name')}</dt>
          <dd className="min-w-0 font-mono break-all text-fg" data-testid="save-approval-name">
            {approval.name}
          </dd>
          <dt className="text-fg-muted">{t('questions.saveApproval.type')}</dt>
          <dd className="min-w-0 text-fg-body" data-testid="save-approval-kind">
            {t(`questions.saveApproval.kind.${approval.kind}`)}
          </dd>
          <dt className="text-fg-muted">{t('questions.saveApproval.version')}</dt>
          <dd className="min-w-0 break-words text-fg-body" data-testid="save-approval-version">
            {versionText(approval, draft)}
          </dd>
          {approval.tools === undefined ? null : (
            <>
              <dt className="text-fg-muted">{t('questions.saveApproval.tools')}</dt>
              <dd className="min-w-0 text-fg-body">
                <Names names={approval.tools} testId="save-approval-tool-list" />
              </dd>
            </>
          )}
          {approval.skills === undefined ||
          (approval.kind === 'skill' && approval.skills.length === 0) ? null : (
            <>
              <dt className="text-fg-muted">{t('questions.saveApproval.skills')}</dt>
              <dd className="min-w-0 text-fg-body">
                <Names names={approval.skills} testId="save-approval-skill-list" />
              </dd>
            </>
          )}
        </dl>
        {gone ? (
          <p
            className="text-xs text-warning"
            role="status"
            data-testid="save-approval-draft-missing"
          >
            {t('questions.saveApproval.draftMissing')}
          </p>
        ) : draftQuery.isError ? (
          <p className="text-xs text-fg-muted" role="status">
            {t('questions.saveApproval.draftLoadError')}
          </p>
        ) : null}
        <div className="flex min-w-0 flex-col gap-0.5 border-l-2 border-line pl-2.5">
          <span className="text-xs text-fg-muted">{t('questions.saveApproval.agentText')}</span>
          <p className="text-sm break-words text-fg-secondary" data-testid="save-approval-text">
            {item.text}
          </p>
          {open ? (
            <p className="text-xs text-fg-muted">{t('questions.saveApproval.agentWarning')}</p>
          ) : null}
        </div>
        {open && approval.kind === 'agent' ? (
          <p className="text-xs text-pretty text-fg-secondary" data-testid="save-approval-tools">
            {t(
              approval.tools === undefined
                ? 'questions.saveApproval.agentTools'
                : 'questions.saveApproval.agentToolsListed',
            )}
          </p>
        ) : null}
        {stale ? (
          <p
            className="text-xs text-pretty text-warning"
            role="status"
            data-testid="save-approval-stale"
          >
            {t('questions.saveApproval.stale', {
              asked: approval.iteration,
              current: draft.iteration,
            })}
          </p>
        ) : null}
      </QuestionBody>
      {open ? (
        <QuestionActions>
          {error ? (
            <p className="text-xs text-failure" role="alert" data-testid="question-error">
              {error}
            </p>
          ) : blocked === 'busy' ? (
            <p className="text-xs text-fg-muted" role="status" data-testid="question-busy">
              {t('questions.busy')}
            </p>
          ) : null}
          {maySave ? null : <SaveByAdminNote />}
          <div className="flex flex-wrap items-center gap-2">
            {maySave ? (
              <Button
                size="sm"
                variant="primary"
                disabled={blocked !== null || busy !== null || confirming}
                onClick={() => {
                  setError(null);
                  setConfirming(true);
                }}
                data-testid="save-approval-approve"
                className="pointer-coarse:h-10"
              >
                {t('questions.saveApproval.approve')}
              </Button>
            ) : null}
            <Button
              size="sm"
              loading={busy === 'decline'}
              disabled={blocked !== null || busy === 'approve' || confirming}
              onClick={() => void answer('decline')}
              data-testid="save-approval-decline"
              className="pointer-coarse:h-10"
            >
              {t('questions.saveApproval.decline')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<PanelRightOpen className="size-3.5" aria-hidden="true" />}
              disabled={gone}
              onClick={() =>
                setLimit(
                  openDraftPanel(
                    {
                      id: approval.draftId,
                      kind: approval.kind,
                      conversationId: question.conversationId,
                    },
                    { title: draft?.title || approval.name },
                  ) === null,
                )
              }
              data-testid="save-approval-open-draft"
              className="pointer-coarse:h-10"
            >
              {t('questions.saveApproval.openDraft')}
            </Button>
          </div>
          {maySave && confirming ? (
            <InlineConfirm
              testId="save-approval-confirm"
              busy={busy === 'approve'}
              title={t('questions.saveApproval.confirm.title', { name: approval.name })}
              body={t('questions.saveApproval.confirm.body', { iteration: approval.iteration })}
              confirmLabel={t('questions.saveApproval.approve')}
              onConfirm={() => void answer('approve')}
              onCancel={() => setConfirming(false)}
            />
          ) : null}
          {limit ? (
            <p className="text-xs text-warning" role="alert">
              {t('chat.parts.panelLimit')}
            </p>
          ) : null}
        </QuestionActions>
      ) : (
        <Outcome question={question} approval={approval} draft={draft} />
      )}
    </div>
  );
}
