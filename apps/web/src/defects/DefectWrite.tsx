import type {
  JiraConnection,
  JiraDefectDraft,
  JiraWriteApproval,
  JiraWriteOperation,
  JiraWritePreview,
  JiraWriteResult,
} from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Notice } from '../agents/parts';
import { isJiraConnected, jiraApi } from '../api/jira';
import { jiraKeys, useJiraConnections, useJiraWriteApprovals } from '../api/jiraQueries';
import { queryClient } from '../api/queries';
import { Badge, Button, Input, Select, Skeleton } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { describeDefectFailure, type DefectFailure } from './failure';
import {
  APPROVAL_STATUS,
  initialTarget,
  isPreviewCurrent,
  liveApproval,
  orderedApprovals,
  pendingWrite,
  targetOf,
  writtenText,
  type TargetForm,
} from './model';

const link = 'rounded-xs text-brand-text underline underline-offset-2';
const OPERATIONS: readonly JiraWriteOperation[] = ['comment', 'create_issue'];
/** Older approvals are history; the list shows the last few. */
const APPROVALS_SHOWN = 5;

/** Reads the draft, its approvals and the draft lists again: the server's state, not a guess. */
export function refreshDraft(draftId: string): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: jiraKeys.draft(draftId) }),
    queryClient.invalidateQueries({ queryKey: jiraKeys.draftLists }),
  ]).then(() => undefined);
}

/** Where a write goes, in one line: operation, site, issue or project. Plain text. */
function TargetLine({
  target,
}: {
  target: Pick<
    JiraWriteApproval,
    'operation' | 'siteOrigin' | 'issueKey' | 'projectKey' | 'issueType'
  >;
}) {
  return (
    <span className="min-w-0 break-all" data-testid="defect-target-line">
      {t(`jira.defect.write.operation.${target.operation}`)}
      {' → '}
      <span className="font-mono text-xs">{target.siteOrigin}</span>
      {' · '}
      <span className="font-mono text-xs">
        {target.operation === 'comment'
          ? (target.issueKey ?? '')
          : t('jira.defect.write.projectAndType', {
              project: target.projectKey ?? '',
              type: target.issueType ?? '',
            })}
      </span>
    </span>
  );
}

/**
 * The exact request a write would send: the whole target (site, issue or project, operation,
 * method and path) and the final content as plain text. Jira never renders anything here and
 * neither does the app: the body is text in a `pre`.
 */
function Preview({ preview, current }: { preview: JiraWritePreview; current: boolean }) {
  const text = writtenText(preview.body);
  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line-strong bg-raised p-3"
      data-testid="defect-preview"
      data-current={current ? 'true' : 'false'}
      data-hash={preview.contentHash}
    >
      <h5 className="text-sm font-medium text-fg">{t('jira.defect.preview.title')}</h5>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('jira.defect.preview.site')}</dt>
        <dd className="font-mono text-xs break-all text-fg" data-testid="defect-preview-site">
          {preview.siteOrigin}
        </dd>
        <dt className="text-fg-muted">{t('jira.defect.preview.operation')}</dt>
        <dd className="text-fg" data-testid="defect-preview-operation">
          {t(`jira.defect.write.operation.${preview.target.operation}`)}
        </dd>
        <dt className="text-fg-muted">
          {t(
            preview.target.operation === 'comment'
              ? 'jira.defect.preview.issue'
              : 'jira.defect.preview.project',
          )}
        </dt>
        <dd className="font-mono text-xs break-all text-fg" data-testid="defect-preview-target">
          {preview.target.operation === 'comment'
            ? (preview.target.issueKey ?? '')
            : t('jira.defect.write.projectAndType', {
                project: preview.target.projectKey ?? '',
                type: preview.target.issueType ?? '',
              })}
        </dd>
        <dt className="text-fg-muted">{t('jira.defect.preview.request')}</dt>
        <dd className="font-mono text-xs break-all text-fg" data-testid="defect-preview-request">
          {preview.method} {preview.path}
        </dd>
        <dt className="text-fg-muted">{t('jira.defect.preview.hash')}</dt>
        <dd className="font-mono text-xs break-all text-fg-secondary">
          {preview.contentHash.slice(0, 16)}
        </dd>
      </dl>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="kicker">{t('jira.defect.preview.content')}</span>
        {text === null ? null : (
          <dl className="flex min-w-0 flex-col gap-1.5" data-testid="defect-preview-text">
            {text.map((part) => (
              <div key={part.label} className="min-w-0">
                <dt className="font-mono text-xs text-fg-muted">{part.label}</dt>
                <dd>
                  {/* Scrolls when long: reachable by keyboard. */}
                  <pre
                    tabIndex={0}
                    aria-label={part.label}
                    className="max-h-64 overflow-auto rounded-sm border border-line bg-canvas p-2 font-mono text-xs break-words whitespace-pre-wrap text-fg-body"
                  >
                    {part.text}
                  </pre>
                </dd>
              </div>
            ))}
          </dl>
        )}
        <details className="min-w-0" open={text === null}>
          <summary className="cursor-pointer text-xs text-fg-secondary">
            {t('jira.defect.preview.rawBody')}
          </summary>
          <pre
            tabIndex={0}
            aria-label={t('jira.defect.preview.rawBody')}
            className="mt-1 max-h-64 overflow-auto rounded-sm border border-line bg-canvas p-2 font-mono text-xs break-all whitespace-pre-wrap text-fg-body"
            data-testid="defect-preview-body"
          >
            {preview.body}
          </pre>
        </details>
      </div>
      {preview.blockers.length > 0 ? (
        <Notice tone="warning" title={t('jira.defect.preview.blockers')} testId="defect-blockers">
          <ul className="list-disc pl-4">
            {preview.blockers.map((blocker, index) => {
              const reason = preview.blockerReasons[index];
              return (
                <li key={blocker} data-testid="defect-blocker" data-reason={reason ?? ''}>
                  {reason === undefined ? blocker : t(`jira.defect.write.blocked.reason.${reason}`)}
                  {reason === undefined ? null : (
                    <span className="block text-xs text-fg-secondary">{blocker}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </Notice>
      ) : null}
      {current ? null : (
        <Notice tone="warning" testId="defect-preview-stale">
          {t('jira.defect.preview.stale')}
        </Notice>
      )}
    </div>
  );
}

function Approval({
  approval,
  executable,
  blockedReason,
  busy,
  onExecute,
}: {
  approval: JiraWriteApproval;
  /** The draft's one live approval: only it carries the execute button. */
  executable: boolean;
  blockedReason: string | null;
  busy: boolean;
  onExecute(): void;
}) {
  const info = APPROVAL_STATUS[approval.status];
  const ambiguous = approval.status === 'ambiguous';
  return (
    <li
      className="flex min-w-0 flex-col gap-1.5 rounded-sm border border-line bg-canvas p-2.5"
      data-testid="defect-approval"
      data-approval={approval.id}
      data-status={approval.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
        <TargetLine target={approval} />
        <time dateTime={approval.updatedAt} className="text-xs text-fg-muted">
          {formatDateTime(approval.updatedAt)}
        </time>
      </div>
      <p
        className={
          ambiguous ? 'text-sm font-medium text-pretty text-warning' : 'text-sm text-fg-body'
        }
        role={ambiguous ? 'alert' : undefined}
        data-testid="defect-approval-note"
      >
        {t(info.noteKey)}
      </p>
      {approval.detail !== null ? (
        <p className="text-xs break-words text-fg-secondary" data-testid="defect-approval-detail">
          {approval.detail}
        </p>
      ) : null}
      {approval.remote !== null ? (
        <p className="text-xs text-fg-secondary" data-testid="defect-approval-remote">
          {t('jira.defect.approval.remote')}:{' '}
          <span className="font-mono">{approval.remote.key ?? approval.remote.id}</span>
        </p>
      ) : null}
      <p className="font-mono text-xs break-all text-fg-muted">
        {t('jira.defect.approval.hash', { hash: approval.contentHash.slice(0, 16) })}
      </p>
      {executable ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={ambiguous ? 'secondary' : 'primary'}
            loading={busy}
            disabled={busy || blockedReason !== null}
            onClick={onExecute}
            data-testid="defect-execute"
          >
            {t(ambiguous ? 'jira.defect.approval.settle' : 'jira.defect.approval.execute')}
          </Button>
          <span className="text-xs text-fg-muted" data-testid="defect-execute-note">
            {blockedReason ??
              t(ambiguous ? 'jira.defect.approval.settleNote' : 'jira.defect.approval.executeNote')}
          </span>
        </div>
      ) : null}
    </li>
  );
}

/**
 * The connection has no usable token: none is stored, or the last check found the secure store
 * empty (`no_credential`; the stored flag alone does not notice a token lost from the store).
 * Nothing can be written through it, so no approval is offered and none is executed.
 */
export const hasNoToken = (connection: Pick<JiraConnection, 'credentialStored' | 'status'>) =>
  !connection.credentialStored || connection.status.state === 'no_credential';

const connectionLabel = (connection: JiraConnection) =>
  isJiraConnected(connection)
    ? `${connection.accountLabel} · ${connection.baseUrl}`
    : t('jira.defect.write.connectionNotConnected', {
        label: connection.accountLabel,
        site: connection.baseUrl,
      });

/**
 * The guarded write of one local draft (`docs/JIRA.md` §6): choose the exact target, see the
 * exact request (preview), approve THAT target and THAT content, execute once. Every state is
 * the server's: an approval the server invalidated (the draft changed, another approval was
 * given) is shown as invalid, a write whose answer was unclear is shown as unclear and stays
 * pending until it is settled. With writes switched off in the connection the write buttons
 * are closed and say why; the preview still shows what would be sent.
 */
export function DefectWrite({ draft }: { draft: JiraDefectDraft }) {
  const connections = useJiraConnections();
  const approvalsQuery = useJiraWriteApprovals(draft.id);
  const [edited, setEdited] = useState<TargetForm | null>(null);
  const [shown, setShown] = useState<{ preview: JiraWritePreview; draftHash: string } | null>(null);
  const [busy, setBusy] = useState<'preview' | 'approve' | 'execute' | null>(null);
  const [failure, setFailure] = useState<DefectFailure | null>(null);
  const [result, setResult] = useState<JiraWriteResult | null>(null);

  const items = connections.data?.items ?? [];
  const form = edited ?? initialTarget(draft, items);
  const connection = items.find((item) => item.id === form.connectionId) ?? null;
  const approvals = orderedApprovals(approvalsQuery.data?.items ?? []);
  const pending = pendingWrite(approvals);
  const live = liveApproval(approvals);
  const named = targetOf(form);
  const current = isPreviewCurrent(shown, draft, form);
  const open = draft.status === 'draft';
  const writesOff = connection !== null && connection.writes !== 'enabled';
  const tokenGone = connection !== null && hasNoToken(connection);

  const set = (patch: Partial<TargetForm>) => setEdited({ ...form, ...patch });

  async function run<T>(
    step: 'preview' | 'approve' | 'execute',
    work: () => Promise<T>,
    fallback: Parameters<typeof describeDefectFailure>[1],
  ): Promise<T | null> {
    if (busy !== null) return null;
    setBusy(step);
    setFailure(null);
    try {
      return await work();
    } catch (error) {
      setFailure(describeDefectFailure(error, fallback));
      return null;
    } finally {
      // Whatever happened, the approvals are read again: an execute that failed may have left
      // the approval `failed` or `ambiguous`, and only the server knows which.
      if (step !== 'preview') await refreshDraft(draft.id);
      setBusy(null);
    }
  }

  async function preview() {
    if (named.target === null) return;
    const target = named.target;
    const answer = await run(
      'preview',
      () => jiraApi.defectDrafts.writePreview(draft.id, target),
      'jira.defect.preview.failed',
    );
    if (answer !== null) setShown({ preview: answer, draftHash: draft.contentHash });
  }

  async function approve() {
    if (shown === null || !current) return;
    const { target, contentHash } = shown.preview;
    setResult(null);
    await run(
      'approve',
      () => jiraApi.defectDrafts.approve(draft.id, { ...target, contentHash }),
      'jira.defect.approval.failed',
    );
  }

  async function execute(approval: JiraWriteApproval) {
    setResult(null);
    const answer = await run(
      'execute',
      () => jiraApi.approvals.execute(approval.id),
      'jira.defect.approval.executeFailed',
    );
    if (answer !== null) setResult(answer);
  }

  if (connections.data === undefined || approvalsQuery.data === undefined) {
    if (connections.isError || approvalsQuery.isError)
      return (
        <Notice
          tone="warning"
          testId="defect-write-error"
          actions={
            <Button
              size="sm"
              onClick={() => {
                void connections.refetch();
                void approvalsQuery.refetch();
              }}
            >
              {t('common.retry')}
            </Button>
          }
        >
          {t('jira.defect.write.loadFailed')}
        </Notice>
      );
    return <Skeleton className="h-16 w-full" />;
  }

  const approveBlocked =
    pending !== null
      ? t('jira.defect.write.blocked.pending')
      : writesOff
        ? t('jira.defect.write.blocked.writesOff')
        : tokenGone
          ? t('jira.defect.write.blocked.reason.credential_missing')
          : shown === null
            ? t('jira.defect.write.blocked.noPreview')
            : !current
              ? t('jira.defect.write.blocked.stalePreview')
              : shown.preview.blockerReasons[0] !== undefined
                ? t(`jira.defect.write.blocked.reason.${shown.preview.blockerReasons[0]}`)
                : shown.preview.blockers.length > 0
                  ? t('jira.defect.write.blocked.blockers')
                  : null;
  const liveConnection =
    live === null ? null : (items.find((item) => item.id === live.connectionId) ?? null);
  const executeBlocked =
    liveConnection === null
      ? t('jira.defect.write.blocked.connectionGone')
      : liveConnection.writes !== 'enabled'
        ? t('jira.defect.write.blocked.writesOff')
        : hasNoToken(liveConnection)
          ? t('jira.defect.write.blocked.reason.credential_missing')
          : null;
  const newest = approvals[0] ?? null;

  return (
    <div
      className="flex min-w-0 flex-col gap-3"
      data-testid="defect-write"
      data-writes={connection === null ? 'none' : connection.writes}
      data-pending={pending === null ? 'false' : 'true'}
    >
      <p className="text-xs text-pretty text-fg-muted">{t('jira.defect.write.intro')}</p>

      {pending !== null ? (
        <Notice tone="warning" title={t('jira.defect.pending.title')} testId="defect-pending-write">
          <p>
            <TargetLine target={pending} />
          </p>
          <p>
            {t(
              pending.status === 'ambiguous'
                ? 'jira.defect.pending.ambiguous'
                : 'jira.defect.pending.executing',
            )}
          </p>
        </Notice>
      ) : null}

      {open ? (
        items.length === 0 ? (
          <Notice testId="defect-no-connection">
            <p>{t('jira.defect.write.noConnection')}</p>
            <p>
              <Link to="/connections" className={link}>
                {t('jira.defect.write.openConnections')}
              </Link>
            </p>
          </Notice>
        ) : (
          <fieldset
            className="flex min-w-0 flex-col gap-3"
            disabled={busy !== null}
            data-testid="defect-target"
          >
            <legend className="mb-1.5 text-sm font-medium text-fg">
              {t('jira.defect.write.target')}
            </legend>
            <div className="grid grid-cols-1 gap-3 @md:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-xs font-medium text-fg-secondary">
                  {t('jira.defect.write.connection')}
                </span>
                <Select
                  value={form.connectionId ?? ''}
                  onValueChange={(connectionId) => set({ connectionId })}
                  options={items.map((item) => ({
                    value: item.id,
                    label: connectionLabel(item),
                  }))}
                  aria-label={t('jira.defect.write.connection')}
                  className="w-full"
                  data-testid="defect-connection"
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-xs font-medium text-fg-secondary">
                  {t('jira.defect.write.operationLabel')}
                </span>
                <Select
                  value={form.operation}
                  onValueChange={(operation) => set({ operation })}
                  options={OPERATIONS.map((operation) => ({
                    value: operation,
                    label: t(`jira.defect.write.operation.${operation}`),
                  }))}
                  aria-label={t('jira.defect.write.operationLabel')}
                  className="w-full"
                  data-testid="defect-operation"
                />
              </div>
              {form.operation === 'comment' ? (
                <Input
                  label={t('jira.defect.write.issueKey')}
                  value={form.issueKey}
                  onChange={(event) => set({ issueKey: event.target.value })}
                  error={
                    named.problem === 'issue_key' && form.issueKey.trim() !== ''
                      ? t('jira.defect.write.problem.issue_key')
                      : undefined
                  }
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={40}
                  data-testid="defect-issue-key"
                />
              ) : (
                <>
                  <Input
                    label={t('jira.defect.write.projectKey')}
                    value={form.projectKey}
                    onChange={(event) => set({ projectKey: event.target.value })}
                    error={
                      named.problem === 'project_key' && form.projectKey.trim() !== ''
                        ? t('jira.defect.write.problem.project_key')
                        : undefined
                    }
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={20}
                    data-testid="defect-project-key"
                  />
                  <Input
                    label={t('jira.defect.write.issueType')}
                    value={form.issueType}
                    onChange={(event) => set({ issueType: event.target.value })}
                    autoComplete="off"
                    maxLength={60}
                    data-testid="defect-issue-type"
                  />
                </>
              )}
            </div>
            {writesOff ? (
              <Notice
                tone="warning"
                title={t('jira.defect.write.writesOffTitle')}
                testId="defect-writes-disabled"
              >
                <p>{t('jira.defect.write.writesOffBody')}</p>
                <p>
                  <Link to="/connections" className={link}>
                    {t('jira.defect.write.openConnections')}
                  </Link>
                </p>
              </Notice>
            ) : null}
            {tokenGone && !writesOff ? (
              <Notice
                tone="warning"
                title={t('jira.defect.write.noTokenTitle')}
                testId="defect-no-token"
              >
                <p>{t('jira.defect.write.noTokenBody')}</p>
                <p>
                  <Link to="/connections" className={link}>
                    {t('jira.defect.write.openConnections')}
                  </Link>
                </p>
              </Notice>
            ) : null}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                size="sm"
                loading={busy === 'preview'}
                disabled={named.target === null}
                onClick={() => void preview()}
                data-testid="defect-preview-button"
              >
                {t(shown === null ? 'jira.defect.preview.show' : 'jira.defect.preview.refresh')}
              </Button>
              {named.target === null ? (
                <span className="text-xs text-fg-muted" data-testid="defect-target-problem">
                  {t(`jira.defect.write.problem.${named.problem}`)}
                </span>
              ) : null}
            </div>
          </fieldset>
        )
      ) : null}

      {open && shown !== null ? <Preview preview={shown.preview} current={current} /> : null}

      {open && items.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="defect-approve-row">
          <Button
            size="sm"
            variant="primary"
            loading={busy === 'approve'}
            disabled={busy !== null || approveBlocked !== null}
            onClick={() => void approve()}
            data-testid="defect-approve"
          >
            {t('jira.defect.approval.approve')}
          </Button>
          <span className="text-xs text-pretty text-fg-muted" data-testid="defect-approve-note">
            {approveBlocked ?? t('jira.defect.approval.approveNote')}
          </span>
        </div>
      ) : null}

      {failure !== null ? (
        <Notice tone="failure" title={failure.title} testId="defect-write-failure">
          {failure.detail !== null ? <p className="break-words">{failure.detail}</p> : null}
          {failure.code !== null ? (
            <p className="font-mono text-xs text-fg-secondary" data-testid="defect-failure-code">
              {failure.reason === null ? failure.code : `${failure.code} · ${failure.reason}`}
            </p>
          ) : null}
          {failure.reasons.length > 0 ? (
            <div data-testid="defect-failure-reasons">
              <p className="text-xs text-fg-secondary">{t('jira.defect.refused.allReasons')}</p>
              <ol className="list-decimal pl-5">
                {failure.reasons.map((item) => (
                  <li key={item.reason} data-reason={item.reason}>
                    {item.text}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
          {failure.unsettled ? <p>{t('jira.defect.pending.refusedBecause')}</p> : null}
          <p>{t('jira.defect.approval.readAgain')}</p>
        </Notice>
      ) : null}

      {result !== null ? (
        <Notice testId="defect-write-result">
          <p data-outcome={result.outcome}>{t(`jira.defect.result.${result.outcome}`)}</p>
        </Notice>
      ) : null}

      {open && live === null && newest?.status === 'invalidated' ? (
        <Notice tone="warning" testId="defect-approval-invalid">
          {t('jira.defect.approval.invalidNow')}
        </Notice>
      ) : null}

      <div className="flex min-w-0 flex-col gap-1.5" data-testid="defect-approvals">
        <h5 className="kicker">{t('jira.defect.approval.title')}</h5>
        {approvals.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="defect-approvals-none">
            {t('jira.defect.approval.none')}
          </p>
        ) : (
          <>
            <ul className="flex min-w-0 flex-col gap-1.5">
              {approvals.slice(0, APPROVALS_SHOWN).map((approval) => (
                <Approval
                  key={approval.id}
                  approval={approval}
                  executable={open && live?.id === approval.id && approval.status !== 'executing'}
                  blockedReason={executeBlocked}
                  busy={busy === 'execute'}
                  onExecute={() => void execute(approval)}
                />
              ))}
            </ul>
            {approvals.length > APPROVALS_SHOWN ? (
              <p className="text-xs text-fg-muted">
                {t('jira.defect.approval.older', { count: approvals.length - APPROVALS_SHOWN })}
              </p>
            ) : null}
            <p className="text-xs text-fg-muted">{t('jira.defect.approval.oneLive')}</p>
          </>
        )}
      </div>
    </div>
  );
}
