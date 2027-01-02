import type { KnowledgeCostEstimate, KnowledgeSyncPlan } from '@studio/contracts';
import { useId, useState } from 'react';
import { Notice } from '../agents/parts';
import { Badge, Button, Panel } from '../ds';
import { t } from '../i18n';
import { formatDuration, formatNumber } from '../lib/format';
import { cx } from '../lib/cx';
import {
  blockedByText,
  CONTENT_POLICY,
  PLAN_COUNTS,
  SKIP_REASONS,
  skipReasonText,
  SOURCE_KIND,
} from './labels';
import { stackAt5xl as stack } from './table';

/** A count: under its name in the stacked card, right aligned under its column in the table. */
const count = cx(stack.cell, stack.label, 'font-mono text-xs leading-5 text-fg @5xl:text-right');

const minutes = (value: number) => formatDuration(Math.round(value * 60_000));

/**
 * The short cost the server worked out (`cost`): calls on the subscription profile, a duration
 * on the local one. When the profile is unknown `cost` is null and the estimate carries both.
 */
function costText(plan: KnowledgeSyncPlan): string {
  const { cost, estimate } = plan;
  if (cost !== null)
    return cost.kind === 'subscription'
      ? t('knowledge.preview.costSubscription', { count: formatNumber(cost.calls) })
      : t('knowledge.preview.costLocal', { duration: formatDuration(cost.durationMs) });
  if (estimate.documents === 0) return t('knowledge.preview.costNone');
  if (estimate.subscriptionCalls !== null && estimate.localMinutes !== null)
    return t('knowledge.preview.costBoth', {
      calls: formatNumber(estimate.subscriptionCalls),
      duration: minutes(estimate.localMinutes),
    });
  return t('knowledge.preview.costUnknown');
}

const dailyCap = (estimate: KnowledgeCostEstimate): string | null =>
  estimate.subscriptionCalls !== null && estimate.subscriptionDailyCap !== null
    ? t('knowledge.preview.dailyCap', { cap: formatNumber(estimate.subscriptionDailyCap) })
    : null;

export interface ImportStart {
  allowMassDelete: boolean;
}

export interface ImportPreviewPanelProps {
  plan: KnowledgeSyncPlan;
  /** The source's name (the plan carries its id only). */
  sourceName: string;
  onConfirm(start: ImportStart): void;
  onCancel(): void;
  /** The import was confirmed and is being started. */
  busy?: boolean;
  /** Blocks the confirmation (offline). */
  disabled?: boolean;
  /** Why the server refused to start (for example `knowledge_profile_refused`, its own words). */
  startError?: { title: string; text: string } | null;
}

/**
 * What an import would do, before it does anything: the documents (new / changed / unchanged /
 * to be deleted / deferred / held / skipped and why), the bank they land in, what was found in
 * them (counts only, never a value), what is masked and the estimated cost. Nothing is imported
 * until "Aktar" is pressed. Every number is the server's; nothing is summed in the browser.
 */
export function ImportPreviewPanel({
  plan,
  sourceName,
  onConfirm,
  onCancel,
  busy,
  disabled,
  startError,
}: ImportPreviewPanelProps) {
  const massId = useId();
  const [allowMassDelete, setAllowMassDelete] = useState(false);
  const { counts, totals } = plan;
  const blocked = plan.blockedBy !== null;
  // "Aktar" is off only when nothing would change. Held deletions become changes once allowed.
  const nothing = totals.changes === 0 && !(allowMassDelete && counts.deleteHeld > 0);
  const skipped = SKIP_REASONS.filter((reason) => counts.skipped[reason] > 0);
  const cap = dailyCap(plan.estimate);
  const onOff = (value: boolean) => t(value ? 'knowledge.preview.on' : 'knowledge.preview.off');
  return (
    <Panel
      flush
      title={t('knowledge.preview.title')}
      kicker={sourceName}
      data-testid="knowledge-preview"
      data-source-id={plan.sourceId}
      data-blocked={plan.blockedBy ?? 'no'}
    >
      {/* K-467: the one row of numbers in the page's table language; below 64rem it stacks as a
          card (every number under its own name) instead of scrolling sideways. */}
      <table className={stack.table}>
        <caption className="sr-only">{t('knowledge.preview.tableLabel')}</caption>
        <thead className={stack.head}>
          <tr className={stack.headRow}>
            <th scope="col" className={stack.headCell}>
              {t('knowledge.preview.source')}
            </th>
            <th scope="col" className={stack.headCell}>
              {t('knowledge.preview.bank')}
            </th>
            {PLAN_COUNTS.map((column) => (
              <th key={column.id} scope="col" className={cx(stack.headCell, 'text-right')}>
                {t(column.labelKey)}
              </th>
            ))}
            <th scope="col" className={cx(stack.headCell, 'text-right')}>
              {t('knowledge.preview.counts.skipped')}
            </th>
          </tr>
        </thead>
        <tbody className={stack.body}>
          <tr className={stack.row} data-testid={`knowledge-preview-source-${plan.sourceId}`}>
            <th scope="row" className={cx(stack.cell, stack.full, 'font-normal')}>
              <span className="flex flex-wrap items-center gap-1.5">
                <Badge>{t(SOURCE_KIND[plan.kind].labelKey)}</Badge>
                <span className="min-w-0 break-words text-fg">{sourceName}</span>
              </span>
            </th>
            <td
              className={cx(
                stack.cell,
                stack.label,
                'col-span-2 font-mono text-xs leading-5 wrap-anywhere text-fg-secondary',
              )}
              data-label={t('knowledge.preview.bank')}
              data-testid="knowledge-preview-bank"
            >
              {plan.bank}
            </td>
            {PLAN_COUNTS.map((column) => (
              <td
                key={column.id}
                className={count}
                data-label={t(column.labelKey)}
                data-testid={`knowledge-preview-${column.id}`}
              >
                {formatNumber(counts[column.id])}
              </td>
            ))}
            <td
              className={count}
              data-label={t('knowledge.preview.counts.skipped')}
              data-testid="knowledge-preview-skipped"
            >
              {formatNumber(totals.skipped)}
            </td>
          </tr>
        </tbody>
      </table>
      <div className="flex flex-col gap-3 border-t border-line-subtle p-4">
        <p className="text-sm text-fg-body" data-testid="knowledge-preview-totals">
          {t('knowledge.preview.totals', {
            changes: formatNumber(totals.changes),
            documents: formatNumber(totals.documents),
            skipped: formatNumber(totals.skipped),
          })}
        </p>
        <p className="text-sm text-fg-body" data-testid="knowledge-preview-scope">
          <span className="text-fg-muted">{t('knowledge.preview.accessScope')}: </span>
          <span className="font-mono text-xs">{plan.accessScope}</span>
          <span className="text-fg-muted"> · {t('jira.contentPolicy.label')}: </span>
          <span data-policy={plan.contentPolicy}>
            {t(CONTENT_POLICY[plan.contentPolicy].labelKey)}
          </span>
        </p>
        {skipped.length > 0 ? (
          <ul
            className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-secondary"
            aria-label={t('knowledge.preview.skippedLabel')}
            data-testid="knowledge-preview-skip-reasons"
          >
            {skipped.map((reason) => (
              <li key={reason} data-reason={reason}>
                {skipReasonText(reason)}: {formatNumber(counts.skipped[reason])}
              </li>
            ))}
          </ul>
        ) : null}
        <p
          className="text-sm text-fg-body"
          data-testid="knowledge-preview-found"
          data-secrets={plan.found.secrets}
          data-personal={plan.found.personal}
        >
          {plan.contentInspected
            ? t('knowledge.preview.found', {
                secrets: formatNumber(plan.found.secrets),
                personal: formatNumber(plan.found.personal),
              })
            : t('knowledge.preview.notInspected')}
        </p>
        <p
          className="text-sm text-fg-secondary"
          data-testid="knowledge-preview-mask"
          data-secrets={plan.maskApplied.secrets ? 'on' : 'off'}
          data-personal={plan.maskApplied.personal ? 'on' : 'off'}
        >
          {t('knowledge.preview.mask', {
            secrets: onOff(plan.maskApplied.secrets),
            personal: onOff(plan.maskApplied.personal),
          })}{' '}
          {t('knowledge.sources.mask.note')}
        </p>
        <p className="text-sm text-fg-body" data-testid="knowledge-preview-cost">
          <span className="text-fg-muted">{t('knowledge.preview.cost')}: </span>
          <span data-cost={plan.cost?.kind ?? 'unknown'}>{costText(plan)}</span>
          {cap ? <span className="text-fg-secondary"> {cap}</span> : null}
          {/* K-199: when the text was read the estimate is per Hindsight chunk, not per document. */}
          {plan.estimate.chunks !== null ? (
            <span
              className="text-fg-secondary"
              data-testid="knowledge-preview-chunks"
              data-chunks={plan.estimate.chunks}
            >
              {' '}
              {t('knowledge.preview.chunks', { count: formatNumber(plan.estimate.chunks) })}
            </span>
          ) : null}
        </p>
        {plan.estimate.documents > 0 && plan.estimate.basis ? (
          <p className="text-xs text-fg-muted" data-testid="knowledge-preview-basis">
            {t('knowledge.preview.basis', { basis: plan.estimate.basis })}
          </p>
        ) : null}
        {counts.deferred > 0 ? (
          <p className="text-sm text-fg-secondary" data-testid="knowledge-preview-deferred-note">
            {t('knowledge.preview.deferredNote', {
              count: formatNumber(counts.deferred),
              max: formatNumber(plan.maxDocs),
            })}
          </p>
        ) : null}
        {counts.deleted > 0 ? (
          <p className="text-sm text-warning" data-testid="knowledge-preview-delete-warning">
            {t('knowledge.preview.deleteWarning', { count: formatNumber(counts.deleted) })}
          </p>
        ) : null}
        {counts.deleteHeld > 0 ? (
          <div className="flex flex-col gap-1.5" data-testid="knowledge-preview-held">
            <p className="text-sm text-warning">
              {t('knowledge.preview.deleteHeldNote', { count: formatNumber(counts.deleteHeld) })}
            </p>
            <label htmlFor={massId} className="flex items-center gap-2 text-sm text-fg">
              <input
                id={massId}
                type="checkbox"
                checked={allowMassDelete}
                disabled={busy}
                onChange={(event) => setAllowMassDelete(event.target.checked)}
                className="size-3.5 shrink-0 accent-brand"
                data-testid="knowledge-preview-allow-mass-delete"
              />
              {t('knowledge.preview.allowMassDelete', { count: formatNumber(counts.deleteHeld) })}
            </label>
          </div>
        ) : null}
        {plan.itemsTruncated ? (
          <p className="text-xs text-fg-muted">{t('knowledge.preview.itemsTruncated')}</p>
        ) : null}
        {plan.blockedBy !== null ? (
          <Notice tone="warning" testId="knowledge-preview-blocked">
            {blockedByText(plan.blockedBy)}
          </Notice>
        ) : null}
        {startError ? (
          <Notice tone="failure" title={startError.title} testId="knowledge-preview-start-error">
            <span className="whitespace-pre-line">{startError.text}</span>
          </Notice>
        ) : null}
        {/* K-467: the closing row of a confirmation, as in a dialog: what pressing does at the
            left, the buttons at the right with the one primary last. */}
        <div className="mt-1 flex flex-wrap items-center justify-end gap-x-4 gap-y-3 border-t border-line-subtle pt-3">
          <p
            className="min-w-0 flex-1 basis-64 text-sm text-pretty text-fg-secondary"
            data-testid="knowledge-preview-note"
          >
            {nothing ? t('knowledge.preview.nothing') : t('knowledge.preview.note')}
          </p>
          <div className="flex items-center gap-2">
            <Button onClick={onCancel} disabled={busy} data-testid="knowledge-preview-cancel">
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => onConfirm({ allowMassDelete })}
              loading={busy}
              disabled={disabled || nothing || blocked}
              data-testid="knowledge-preview-confirm"
            >
              {t('knowledge.preview.confirm')}
            </Button>
          </div>
        </div>
      </div>
    </Panel>
  );
}
