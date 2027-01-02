import type { JiraDefectDraft } from '@studio/contracts';
import { useState, type ReactNode } from 'react';
import { InlineConfirm, Notice } from '../agents/parts';
import { jiraApi } from '../api/jira';
import {
  useJiraConnections,
  useJiraDefectDrafts,
  useJiraWriteApprovals,
  useRunJiraLink,
} from '../api/jiraQueries';
import { siteHost } from '../chat/jira/detect';
import { Badge, Button, Input, Textarea } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { DefectWrite, refreshDraft } from './DefectWrite';
import { describeDefectFailure, type DefectFailure } from './failure';
import {
  DRAFT_LIMITS,
  draftForCase,
  draftFormProblem,
  draftPatch,
  formOf,
  issueHref,
  pendingWrite,
  type DraftForm,
} from './model';
import { brandCase } from '../lib/brandCase';

function Failed({ failure, testId }: { failure: DefectFailure; testId: string }) {
  return (
    <Notice tone="failure" title={failure.title} testId={testId}>
      {failure.detail !== null ? <p className="break-words">{failure.detail}</p> : null}
    </Notice>
  );
}

function Field({
  label,
  testId,
  wide = false,
  children,
}: {
  label: string;
  testId: string;
  /** Spans both columns. The group stays a direct child of the `dl` (a `dl` allows one `div`). */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={
        wide ? 'flex min-w-0 flex-col gap-0.5 @md:col-span-2' : 'flex min-w-0 flex-col gap-0.5'
      }
      data-testid={testId}
    >
      <dt className="kicker">{brandCase(label)}</dt>
      <dd className="min-w-0 text-sm break-words whitespace-pre-line text-fg-body">{children}</dd>
    </div>
  );
}

/**
 * The Jira issue the draft is about: the run's linked issue (the comment target it suggests),
 * with the registered site it was read from. Read-only. Its address is a link only on that site.
 */
function DraftIssue({ draft }: { draft: JiraDefectDraft }) {
  const connections = useJiraConnections();
  const link = useRunJiraLink(draft.issueKey === null ? null : draft.runId);
  if (draft.issueKey === null) return <>{t('jira.defect.field.issueNone')}</>;
  const connection = connections.data?.items.find((item) => item.id === draft.connectionId) ?? null;
  const read =
    link.data?.issueKey === draft.issueKey && link.data.connectionId === draft.connectionId
      ? link.data.snapshot.issue.url
      : null;
  const href = issueHref(read, connection?.baseUrl ?? null);
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 whitespace-normal">
      <span className="font-mono" data-testid="defect-draft-issue-key">
        {draft.issueKey}
      </span>
      {connection === null ? null : (
        <span className="text-xs text-fg-muted" data-testid="defect-draft-issue-site">
          {t('jira.defect.field.issueSite', {
            site: connection.accountLabel,
            host: siteHost(connection.baseUrl),
          })}
        </span>
      )}
      {href === null ? null : (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded-xs text-xs text-brand-text underline underline-offset-2"
          data-testid="defect-draft-issue-link"
        >
          {t('jira.defect.field.issueOpen')}
        </a>
      )}
    </span>
  );
}

function Editor({ draft, onDone }: { draft: JiraDefectDraft; onDone(): void }) {
  const [form, setForm] = useState<DraftForm>(() => formOf(draft));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DefectFailure | null>(null);
  const problem = draftFormProblem(form);
  const patch = draftPatch(draft, form);
  const set = (change: Partial<DraftForm>) => setForm((current) => ({ ...current, ...change }));

  async function save() {
    if (busy || problem !== null) return;
    if (patch === null) return onDone();
    setBusy(true);
    setFailure(null);
    try {
      await jiraApi.defectDrafts.update(draft.id, patch);
      await refreshDraft(draft.id);
      onDone();
    } catch (error) {
      setFailure(describeDefectFailure(error, 'jira.defect.edit.failed'));
      void refreshDraft(draft.id);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      data-testid="defect-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Notice tone="warning" testId="defect-edit-warning">
        {t('jira.defect.edit.invalidates')}
      </Notice>
      <Input
        label={t('jira.defect.field.title')}
        value={form.title}
        onChange={(event) => set({ title: event.target.value })}
        maxLength={DRAFT_LIMITS.title}
        error={problem === 'title_empty' ? t('jira.defect.edit.problem.title_empty') : undefined}
        data-testid="defect-edit-title"
      />
      <Input
        label={t('jira.defect.field.environment')}
        value={form.environment}
        onChange={(event) => set({ environment: event.target.value })}
        maxLength={DRAFT_LIMITS.environment}
        data-testid="defect-edit-environment"
      />
      <Textarea
        label={t('jira.defect.field.preconditions')}
        hint={t('jira.defect.edit.preconditionsHint', {
          count: form.preconditions.length,
          max: DRAFT_LIMITS.preconditions,
        })}
        value={form.preconditions}
        onChange={(event) => set({ preconditions: event.target.value })}
        maxLength={DRAFT_LIMITS.preconditions}
        data-testid="defect-edit-preconditions"
      />
      <Textarea
        label={t('jira.defect.field.steps')}
        hint={t('jira.defect.edit.stepsHint')}
        value={form.steps}
        onChange={(event) => set({ steps: event.target.value })}
        error={
          problem === 'too_many_steps' || problem === 'step_too_long'
            ? t(`jira.defect.edit.problem.${problem}`)
            : undefined
        }
        data-testid="defect-edit-steps"
      />
      <Textarea
        label={t('jira.defect.field.expected')}
        value={form.expected}
        onChange={(event) => set({ expected: event.target.value })}
        maxLength={DRAFT_LIMITS.expected}
        data-testid="defect-edit-expected"
      />
      <Textarea
        label={t('jira.defect.field.actual')}
        value={form.actual}
        onChange={(event) => set({ actual: event.target.value })}
        maxLength={DRAFT_LIMITS.actual}
        data-testid="defect-edit-actual"
      />
      <Textarea
        label={t('jira.defect.field.reproduction')}
        value={form.reproduction}
        onChange={(event) => set({ reproduction: event.target.value })}
        maxLength={DRAFT_LIMITS.reproduction}
        data-testid="defect-edit-reproduction"
      />
      <p className="text-xs text-fg-muted">{t('jira.defect.edit.evidenceFixed')}</p>
      {failure !== null ? <Failed failure={failure} testId="defect-edit-failure" /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          loading={busy}
          disabled={busy || problem !== null}
          data-testid="defect-edit-save"
        >
          {t('jira.defect.edit.save')}
        </Button>
        <Button size="sm" disabled={busy} onClick={onDone} data-testid="defect-edit-discard">
          {t('jira.defect.edit.discard')}
        </Button>
        {patch === null ? (
          <span className="text-xs text-fg-muted">{t('jira.defect.edit.unchanged')}</span>
        ) : null}
      </div>
    </form>
  );
}

/**
 * One local defect draft: what would be reported (title, environment, steps, expected, actual,
 * the repeat result, the shareable evidence), editable, cancellable, and with the guarded write
 * below it. The draft is local: nothing leaves the machine unless the user previews, approves
 * and executes a write. `evidence` renders the draft's evidence references in the caller's own
 * way (the report links them to its evidence drawer).
 */
export function DefectDraftCard({
  draft,
  evidence,
}: {
  draft: JiraDefectDraft;
  evidence?(evidenceIds: readonly string[]): ReactNode;
}) {
  const approvals = useJiraWriteApprovals(draft.id);
  const [mode, setMode] = useState<'view' | 'edit' | 'cancel'>('view');
  const [writing, setWriting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DefectFailure | null>(null);
  const open = draft.status === 'draft';
  const pending = pendingWrite(approvals.data?.items ?? []);
  const hasApprovals = (approvals.data?.items.length ?? 0) > 0;
  const showWrite = writing || hasApprovals;

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await jiraApi.defectDrafts.cancel(draft.id);
      setMode('view');
    } catch (error) {
      setFailure(describeDefectFailure(error, 'jira.defect.cancel.failed'));
      setMode('view');
    } finally {
      await refreshDraft(draft.id);
      setBusy(false);
    }
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-3 rounded-sm border border-line bg-panel p-3"
      data-testid="defect-draft"
      data-draft={draft.id}
      data-status={draft.status}
      data-hash={draft.contentHash}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="text-sm font-medium text-fg">{t('jira.defect.title')}</h4>
        <Badge
          tone={
            draft.status === 'published'
              ? 'success'
              : draft.status === 'draft'
                ? 'brand'
                : 'neutral'
          }
        >
          {t(`jira.defect.status.${draft.status}`)}
        </Badge>
        <span className="text-xs text-fg-muted">
          {t('jira.defect.updatedAt', { at: formatDateTime(draft.updatedAt) })}
        </span>
      </div>
      <p className="text-xs text-pretty text-fg-muted" data-testid="defect-local-note">
        {t(draft.status === 'published' ? 'jira.defect.publishedNote' : 'jira.defect.localNote')}
      </p>

      {draft.published !== null ? (
        <Notice testId="defect-published">
          <p>
            {t(`jira.defect.published.${draft.published.operation}`, {
              target: draft.published.remoteKey ?? draft.issueKey ?? draft.published.remoteId,
              at: formatDateTime(draft.published.at),
            })}
          </p>
        </Notice>
      ) : null}

      {mode === 'edit' && open ? (
        <Editor draft={draft} onDone={() => setMode('view')} />
      ) : (
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 @md:grid-cols-2">
          <Field wide label={t('jira.defect.field.title')} testId="defect-title">
            {draft.title}
          </Field>
          <Field wide label={t('jira.defect.field.issue')} testId="defect-draft-issue">
            <DraftIssue draft={draft} />
          </Field>
          <Field label={t('jira.defect.field.environment')} testId="defect-environment">
            {draft.environment === '' ? t('jira.defect.field.empty') : draft.environment}
          </Field>
          <Field label={t('jira.defect.field.reproduction')} testId="defect-reproduction">
            {draft.reproduction === '' ? t('jira.defect.field.empty') : draft.reproduction}
          </Field>
          <Field wide label={t('jira.defect.field.preconditions')} testId="defect-preconditions">
            {draft.preconditions === ''
              ? t('jira.defect.field.preconditionsNone')
              : draft.preconditions}
          </Field>
          <Field wide label={t('jira.defect.field.steps')} testId="defect-steps">
            {draft.steps.length === 0 ? (
              t('jira.defect.field.empty')
            ) : (
              <ol className="flex list-decimal flex-col gap-0.5 pl-5 whitespace-normal">
                {draft.steps.map((step, index) => (
                  <li key={index} className="break-words">
                    {step}
                  </li>
                ))}
              </ol>
            )}
          </Field>
          <Field label={t('jira.defect.field.expected')} testId="defect-expected">
            {draft.expected === '' ? t('jira.defect.field.empty') : draft.expected}
          </Field>
          <Field label={t('jira.defect.field.actual')} testId="defect-actual">
            {draft.actual === '' ? t('jira.defect.field.empty') : draft.actual}
          </Field>
          <Field wide label={t('jira.defect.field.evidence')} testId="defect-evidence">
            {draft.evidence.length === 0 ? (
              t('jira.defect.field.evidenceNone')
            ) : (
              <>
                <ul className="flex flex-col gap-0.5 whitespace-normal">
                  {draft.evidence.map((item) => (
                    <li
                      key={item.evidenceId}
                      className="text-xs break-all"
                      data-testid="defect-evidence-ref"
                      data-type={item.type}
                      data-shareable={item.shareable ? 'true' : 'false'}
                    >
                      {t(`evidence.type.${item.type}`)} · {t('jira.defect.field.evidenceShareable')}{' '}
                      · <span className="font-mono">{item.sha256?.slice(0, 12) ?? '?'}</span>
                    </li>
                  ))}
                </ul>
                {evidence ? evidence(draft.evidence.map((item) => item.evidenceId)) : null}
              </>
            )}
            <span className="mt-1 block text-xs text-fg-muted">
              {t('jira.defect.field.evidenceNote')}
            </span>
          </Field>
        </dl>
      )}

      {failure !== null ? <Failed failure={failure} testId="defect-draft-failure" /> : null}

      {open && mode === 'cancel' ? (
        <InlineConfirm
          title={t('jira.defect.cancel.confirmTitle')}
          body={t('jira.defect.cancel.confirmBody')}
          confirmLabel={t('jira.defect.cancel.action')}
          danger
          busy={busy}
          onConfirm={() => void cancel()}
          onCancel={() => setMode('view')}
          testId="defect-cancel-confirm"
        />
      ) : null}

      {open && mode === 'view' ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={pending !== null}
            onClick={() => setMode('edit')}
            data-testid="defect-edit"
          >
            {t('jira.defect.edit.action')}
          </Button>
          <Button
            size="sm"
            disabled={pending !== null}
            onClick={() => setMode('cancel')}
            data-testid="defect-cancel"
          >
            {t('jira.defect.cancel.action')}
          </Button>
          {showWrite ? null : (
            <Button size="sm" onClick={() => setWriting(true)} data-testid="defect-write-open">
              {t('jira.defect.write.open')}
            </Button>
          )}
          {pending !== null ? (
            <span className="text-xs text-pretty text-warning" data-testid="defect-locked">
              {t('jira.defect.pending.locked')}
            </span>
          ) : null}
        </div>
      ) : null}

      {showWrite && draft.status !== 'cancelled' ? (
        <div className="flex min-w-0 flex-col gap-2 border-t border-line-subtle pt-3">
          <h4 className="text-sm font-medium text-fg">{t('jira.defect.write.title')}</h4>
          <DefectWrite draft={draft} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The defect draft of one failed test of a report. No draft yet: a button that creates the
 * LOCAL draft (the server refuses unless the test failed with deterministic evidence, and its
 * reason is shown). A cancelled draft is named as cancelled and a new one can be created.
 * `eligible` is the report's own record (a failed assertion with evidence); when it is false
 * the button is closed and says why, instead of asking for a refusal.
 */
export function FailureDefectDraft({
  runId,
  caseId,
  eligible,
  evidence,
}: {
  runId: string;
  caseId: string;
  eligible: boolean;
  evidence?(evidenceIds: readonly string[]): ReactNode;
}) {
  const drafts = useJiraDefectDrafts(runId);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DefectFailure | null>(null);
  const draft = drafts.data ? draftForCase(drafts.data.items, caseId) : null;

  async function create() {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const created = await jiraApi.defectDrafts.create({ runId, caseId });
      await refreshDraft(created.id);
    } catch (error) {
      setFailure(describeDefectFailure(error, 'jira.defect.create.failed'));
    } finally {
      setBusy(false);
    }
  }

  const canCreate = draft === null || draft.status === 'cancelled';
  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="report-failure-defect"
      data-case={caseId}
      data-eligible={eligible ? 'true' : 'false'}
    >
      <h4 className="kicker">{t('jira.defect.title')}</h4>
      {drafts.isError ? (
        <p className="text-sm text-fg-muted" data-testid="defect-list-error">
          {t('jira.defect.listFailed')}{' '}
          <button
            type="button"
            className="rounded-xs text-brand-text underline underline-offset-2"
            onClick={() => void drafts.refetch()}
          >
            {t('common.retry')}
          </button>
        </p>
      ) : null}
      {draft !== null ? <DefectDraftCard key={draft.id} draft={draft} evidence={evidence} /> : null}
      {canCreate && !drafts.isError ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            loading={busy}
            disabled={busy || !eligible || drafts.data === undefined}
            onClick={() => void create()}
            data-testid="defect-create"
          >
            {t(draft === null ? 'jira.defect.create.action' : 'jira.defect.create.again')}
          </Button>
          <span className="text-xs text-pretty text-fg-muted" data-testid="defect-create-note">
            {t(eligible ? 'jira.defect.create.note' : 'jira.defect.create.notEligible')}
          </span>
        </div>
      ) : null}
      {failure !== null ? <Failed failure={failure} testId="defect-create-failure" /> : null}
    </div>
  );
}
