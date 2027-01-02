import type { KnowledgeRunError, KnowledgeSyncRun } from '@studio/contracts';
import { Badge, Button, Panel, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { formatDateTime, formatNumber } from '../lib/format';
import { History } from 'lucide-react';
import { cx } from '../lib/cx';
import { errorCodeText, LLM_PROFILE, SYNC_STATE } from './labels';
import { QuietEmpty } from './parts';
import { stackAt3xl as stack } from './table';

/**
 * The errors of a run. The server sends a code, a document id and a time, and no message (so no
 * document text can ride on an error); the sentence is this app's own, by code.
 */
export function SyncErrorList({
  errors,
  truncated,
}: {
  errors: KnowledgeRunError[];
  truncated?: boolean;
}) {
  if (errors.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="knowledge-sync-errors">
      <h3 className="text-sm font-medium text-fg">
        {t('knowledge.sync.errors.title', { count: formatNumber(errors.length) })}
      </h3>
      <ul className="flex flex-col gap-1.5" aria-label={t('knowledge.sync.errors.listLabel')}>
        {errors.map((error, index) => (
          <li
            key={`${error.code}:${error.documentId ?? ''}:${index}`}
            className="flex flex-col gap-0.5 rounded-sm border border-line bg-failure-soft px-3 py-2"
            data-testid="knowledge-sync-error"
            data-code={error.code}
          >
            <span
              className="text-sm break-words text-fg-body"
              data-testid="knowledge-sync-error-text"
            >
              {errorCodeText(error.code)}
            </span>
            <span className="flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-xs text-fg">
              <span data-testid="knowledge-sync-error-code">
                {t('knowledge.sync.errors.code', { code: error.code })}
              </span>
              <span className="break-all" data-testid="knowledge-sync-error-document">
                {error.documentId === null
                  ? t('knowledge.sync.errors.noDocument')
                  : t('knowledge.sync.errors.document', { id: error.documentId })}
              </span>
              <time dateTime={error.at} className="text-fg-secondary">
                {formatDateTime(error.at)}
              </time>
            </span>
          </li>
        ))}
      </ul>
      {truncated ? (
        <p className="text-xs text-fg-muted" data-testid="knowledge-sync-errors-truncated">
          {t('knowledge.sync.errors.truncated')}
        </p>
      ) : null}
    </div>
  );
}

/** The name a run is listed under: its source's, or a plain note once the source is gone. */
export type SourceNameOf = (sourceId: string) => string | null;

const nameOr = (nameOf: SourceNameOf, sourceId: string) =>
  nameOf(sourceId) ?? t('knowledge.sync.sourceRemoved');

export function SyncHistory({
  runs,
  sourceName,
}: {
  runs: KnowledgeSyncRun[];
  sourceName: SourceNameOf;
}) {
  return (
    <Panel flush title={t('knowledge.sync.history.title')} data-testid="knowledge-sync-history">
      {runs.length === 0 ? (
        <QuietEmpty icon={<History />} testId="knowledge-sync-history-empty">
          {t('knowledge.sync.history.empty')}
        </QuietEmpty>
      ) : (
        <table className={stack.table}>
          <caption className="sr-only">{t('knowledge.sync.history.title')}</caption>
          <thead className={stack.head}>
            <tr className={stack.headRow}>
              {(['source', 'state', 'started', 'finished', 'processed', 'errorCount'] as const).map(
                (column) => (
                  <th key={column} scope="col" className={stack.headCell}>
                    {t(`knowledge.sync.history.${column}`)}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody className={stack.body}>
            {runs.map((run) => {
              const state = SYNC_STATE[run.status];
              return (
                <tr
                  key={run.id}
                  className={stack.row}
                  data-testid={`knowledge-sync-history-${run.id}`}
                  data-history-row="true"
                  data-state={run.status}
                  data-mode={run.mode}
                >
                  <td className={cx(stack.cell, stack.full, 'font-medium break-words text-fg')}>
                    <span className="flex flex-wrap items-center gap-1.5">
                      {nameOr(sourceName, run.sourceId)}
                      {run.mode === 'purge' ? (
                        <Badge tone="warning">{t('knowledge.sync.mode.purge')}</Badge>
                      ) : null}
                    </span>
                  </td>
                  <td className={cx(stack.cell, stack.full)}>
                    <StatusIndicator tone={state.tone} label={t(state.labelKey)} />
                  </td>
                  <td
                    className={cx(stack.cell, stack.label, 'text-xs leading-5 text-fg-secondary')}
                    data-label={t('knowledge.sync.history.started')}
                  >
                    <time dateTime={run.startedAt}>{formatDateTime(run.startedAt)}</time>
                  </td>
                  <td
                    className={cx(stack.cell, stack.label, 'text-xs leading-5 text-fg-secondary')}
                    data-label={t('knowledge.sync.history.finished')}
                  >
                    {run.finishedAt === null ? (
                      t('knowledge.sync.history.notFinished')
                    ) : (
                      <time dateTime={run.finishedAt}>{formatDateTime(run.finishedAt)}</time>
                    )}
                  </td>
                  <td
                    className={cx(stack.cell, stack.label, 'font-mono text-xs leading-5 text-fg')}
                    data-label={t('knowledge.sync.history.processed')}
                  >
                    {t('knowledge.sync.history.processedOf', {
                      done: formatNumber(run.progress.done),
                      total: formatNumber(run.progress.total),
                    })}
                  </td>
                  <td
                    className={cx(stack.cell, stack.label, 'font-mono text-xs leading-5 text-fg')}
                    data-label={t('knowledge.sync.history.errorCount')}
                  >
                    {formatNumber(run.errors.length)}
                    {run.errorsTruncated ? '+' : ''}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

export interface SyncProgressPanelProps {
  /** The current (or last unfinished) run; null when nothing is running. */
  run: KnowledgeSyncRun | null;
  sourceName: SourceNameOf;
  onCancel?(runId: string): void;
  onResume?(runId: string): void;
  /** A cancel or resume request is on its way. */
  busy?: boolean;
  /** Why the last cancel or resume was refused (the server's own words for a profile refusal). */
  actionError?: string | null;
}

/**
 * A sync run: how far it is, a way to stop it, a way to go on from the last checkpoint, and
 * the errors it met (code + document id). Stopping is offered only while the run is running;
 * resuming only when the server says the run can be resumed (`resumable`).
 */
export function SyncProgressPanel({
  run,
  sourceName,
  onCancel,
  onResume,
  busy,
  actionError,
}: SyncProgressPanelProps) {
  if (run === null) {
    return (
      <Panel title={t('knowledge.sync.title')} data-testid="knowledge-sync">
        <p className="text-sm text-fg-secondary" data-testid="knowledge-sync-none">
          {t('knowledge.sync.none')}
        </p>
      </Panel>
    );
  }
  const state = SYNC_STATE[run.status];
  const active = run.status === 'running' || run.status === 'cancelling';
  const { progress } = run;
  return (
    <Panel
      title={t('knowledge.sync.title')}
      kicker={nameOr(sourceName, run.sourceId)}
      data-testid="knowledge-sync"
      data-run-id={run.id}
      data-state={run.status}
      data-mode={run.mode}
      aria-busy={active ? 'true' : undefined}
      actions={
        <>
          {run.status === 'running' && onCancel ? (
            <Button
              size="sm"
              variant="danger"
              loading={busy}
              onClick={() => onCancel(run.id)}
              data-testid="knowledge-sync-cancel"
            >
              {t('knowledge.sync.cancel')}
            </Button>
          ) : null}
          {run.resumable && !active && onResume ? (
            <Button
              size="sm"
              loading={busy}
              onClick={() => onResume(run.id)}
              data-testid="knowledge-sync-resume"
            >
              {t('knowledge.sync.resume')}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <StatusIndicator
            tone={state.tone}
            label={t(state.labelKey)}
            pulse={active}
            data-testid="knowledge-sync-state"
          />
          {run.mode === 'purge' ? (
            <Badge tone="warning">{t('knowledge.sync.mode.purge')}</Badge>
          ) : null}
          <span
            className="text-sm text-fg"
            role="status"
            data-testid="knowledge-sync-progress"
            data-done={progress.done}
            data-total={progress.total}
          >
            {t('knowledge.sync.progressOf', {
              done: formatNumber(progress.done),
              total: formatNumber(progress.total),
            })}
          </span>
          {progress.total > 0 ? (
            <progress
              className="h-1.5 w-24 accent-(--status-running)"
              value={Math.min(progress.done, progress.total)}
              max={progress.total}
              aria-label={t('knowledge.sync.progress')}
              data-testid="knowledge-sync-bar"
            />
          ) : null}
          <span className="text-xs text-fg-secondary">
            {t('knowledge.sync.startedAt')}{' '}
            <time dateTime={run.startedAt}>{formatDateTime(run.startedAt)}</time>
          </span>
        </div>
        <p className="text-xs text-fg-secondary" data-testid="knowledge-sync-counts">
          {t('knowledge.sync.counts', {
            retained: formatNumber(progress.retained),
            deleted: formatNumber(progress.deleted),
            skipped: formatNumber(progress.skipped),
            failed: formatNumber(progress.failed),
          })}
          {' · '}
          {t('knowledge.sync.profileAt', { profile: t(LLM_PROFILE[run.profile].labelKey) })}
          {run.attempt > 1 ? ` · ${t('knowledge.sync.attempt', { attempt: run.attempt })}` : null}
        </p>
        {progress.found.secrets + progress.found.personal > 0 ? (
          <p className="text-xs text-fg-secondary" data-testid="knowledge-sync-found">
            {t('knowledge.preview.found', {
              secrets: formatNumber(progress.found.secrets),
              personal: formatNumber(progress.found.personal),
            })}
          </p>
        ) : null}
        {run.checkpoint !== null && !active && run.status !== 'completed' ? (
          <p className="text-xs text-fg-secondary" data-testid="knowledge-sync-checkpoint">
            {t('knowledge.sync.checkpoint')}{' '}
            <span className="font-mono break-all text-fg">{run.checkpoint}</span>
          </p>
        ) : null}
        {run.failure !== null ? (
          <p className="text-sm text-failure" role="alert" data-testid="knowledge-sync-failure">
            {t('knowledge.sync.failure', { text: errorCodeText(run.failure) })}
          </p>
        ) : null}
        {run.resumable && !active ? (
          <p className="text-sm text-fg-secondary" data-testid="knowledge-sync-resume-note">
            {t('knowledge.sync.resumeNote')}
          </p>
        ) : null}
        {actionError ? (
          <p
            className="text-sm whitespace-pre-line text-failure"
            role="alert"
            data-testid="knowledge-sync-action-error"
          >
            {actionError}
          </p>
        ) : null}
        <SyncErrorList errors={run.errors} truncated={run.errorsTruncated} />
      </div>
    </Panel>
  );
}
