import type { KnowledgeBankStatesResponse } from '@studio/contracts';
import { Panel, Skeleton, StatusIndicator } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { formatDateTime, formatNumber } from '../lib/format';
import { BANK_FILL } from './labels';

/** "10 banka bağlı · 1.234 belge": the count as read, or that it is on its way or unread. */
export function attachedSummary(
  count: number,
  states: KnowledgeBankStatesResponse | null | undefined,
): string {
  if (states === undefined)
    return t('knowledge.overview.attachedLoading', { count: formatNumber(count) });
  // No bank's count could be read (key refused, no answer): there is no number to show.
  if (states === null || (count > 0 && states.items.every((item) => item.documents === null)))
    return t('knowledge.overview.attachedUnread', { count: formatNumber(count) });
  return t('knowledge.overview.attachedValue', {
    count: formatNumber(count),
    documents: formatNumber(states.documents),
  });
}

/** Every attached bank answered, and none holds a document. */
export const attachedBanksEmpty = (states: KnowledgeBankStatesResponse): boolean =>
  states.items.length > 0 &&
  states.items.every((item) => item.state === 'empty' || item.state === 'missing');

export interface AttachedBanksPanelProps {
  /** How many banks the configuration attaches (known from the status, before the counts). */
  count: number;
  /** undefined while the counts are on their way; null when they could not be read. */
  states: KnowledgeBankStatesResponse | null | undefined;
  /** Where the panel stands in its parent's layout. */
  className?: string;
}

/**
 * The banks attached by configuration, as Hindsight answers for each with the key: how many
 * there are, how many documents they hold together, and each bank's state. Read-only. The
 * counts come apart from the status (their own read): until they arrive this says so.
 */
export function AttachedBanksPanel({ count, states, className }: AttachedBanksPanelProps) {
  const shown = states ? states.items.length : count;
  const state =
    states === undefined
      ? 'loading'
      : states === null
        ? 'unread'
        : attachedBanksEmpty(states)
          ? 'empty'
          : 'ready';
  return (
    <Panel
      title={t('knowledge.overview.attachedTitle')}
      data-testid="knowledge-attached"
      data-state={state}
      aria-busy={states === undefined ? 'true' : undefined}
      className={className}
    >
      <div className="flex flex-col gap-3">
        <p
          className="text-sm font-medium text-fg"
          role={states === undefined ? 'status' : undefined}
          data-testid="knowledge-attached-summary"
        >
          {attachedSummary(shown, states)}
        </p>
        {states === undefined ? <Skeleton className="h-3 w-64 max-w-full" /> : null}
        {states && attachedBanksEmpty(states) ? (
          <p className="text-sm text-warning" role="status" data-testid="knowledge-attached-empty">
            {t('knowledge.overview.banksEmpty')}
          </p>
        ) : null}
        {states && states.items.length > 0 ? (
          // K-467: on a wide page the banks run in two columns, so a bank's count and state
          // stay near its name instead of a page's width away. The frame clips the last row's
          // hairline (the list is pulled down by it), whichever column ends the list.
          <div className="overflow-clip rounded-sm border border-line-subtle">
            <ul
              className="-mb-px grid grid-cols-1 @4xl:grid-cols-2"
              aria-label={t('knowledge.overview.attachedListLabel')}
            >
              {states.items.map((item) => {
                const info = BANK_FILL[item.state];
                return (
                  <li
                    key={item.bank}
                    className={cx(
                      'flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-3 py-2 transition-colors motion-fast hover:bg-hover',
                      '@4xl:odd:border-r',
                    )}
                    data-testid="knowledge-attached-bank"
                    data-bank={item.bank}
                    data-state={item.state}
                  >
                    <span className="min-w-0 font-mono text-xs break-all text-fg">{item.bank}</span>
                    <span className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1">
                      {item.state === 'filled' && item.documents !== null ? (
                        <span className="font-mono text-xs text-fg-secondary">
                          {t('knowledge.overview.bankDocuments', {
                            count: formatNumber(item.documents),
                          })}
                        </span>
                      ) : null}
                      <StatusIndicator tone={info.tone} label={t(info.labelKey)} />
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        {states ? (
          <p className="text-xs text-pretty text-fg-muted">
            {t('knowledge.overview.attachedNote')} {t('knowledge.hindsight.checkedAt')}{' '}
            <time dateTime={states.checkedAt}>{formatDateTime(states.checkedAt)}</time>
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
