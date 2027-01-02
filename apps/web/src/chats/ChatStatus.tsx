import type { ConversationListSummary } from '@studio/contracts';
import { Badge } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { formatDateTime, formatNumber } from '../lib/format';
import { VERDICT } from '../reports/labels';
import { formatAgo, useClockTick } from './time';

/**
 * K-450: the state of a conversation in a list. A question that waits for the person comes
 * first (they must answer); otherwise what the last request came to (K-458: all of its runs,
 * the worst decides, as everywhere), named with the server's own word (`verdictLabel`), toned by
 * the verdict through the report's table (`VERDICT`) and with its reason as the hover text, as in
 * the run list (K-388: who gave a result nobody measured); without a run a quiet "Koşu
 * yok", which is not a result and does not look like one. Until the summary has been read
 * nothing is drawn: no state is guessed.
 *
 * `runCount`: where there is room (the table and its cards, not the sidebar) a result made of
 * more than one run says so quietly beside the pill, so that "Başarısız" over a run that passed
 * is not a riddle. It stands outside the status element: that one's text stays the verdict.
 */
export function ChatStatus({
  summary,
  className,
  runCount = false,
}: {
  summary: ConversationListSummary | undefined;
  className?: string;
  runCount?: boolean;
}) {
  if (summary === undefined) return null;
  if (summary.openQuestion)
    return (
      <span
        data-testid="chat-status"
        data-status="waiting"
        className={cx('inline-flex', className)}
      >
        <Badge tone="warning">{t('chats.waiting')}</Badge>
      </span>
    );
  const result = summary.result;
  if (result === null)
    return (
      <span
        data-testid="chat-status"
        data-status="no_run"
        className={cx('text-xs text-fg-muted', className)}
      >
        {t('chats.noRun')}
      </span>
    );
  const status = (
    <span
      data-testid="chat-status"
      data-status={result.verdict === 'in_progress' ? 'running' : result.verdict}
      className={cx('inline-flex', className)}
      title={result.verdictReason ?? undefined}
    >
      <Badge tone={VERDICT[result.verdict].tone}>{result.verdictLabel}</Badge>
    </span>
  );
  if (!runCount || result.runs < 2) return status;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {status}
      <span
        data-testid="chat-run-count"
        className="shrink-0 text-xs whitespace-nowrap text-fg-muted"
      >
        {t('chats.runCount', { count: formatNumber(result.runs) })}
      </span>
    </span>
  );
}

/** The pulse of a conversation whose reply is being written, with its words for a reader. */
export function ReplyingMark({ className }: { className?: string }) {
  return (
    <>
      <span
        aria-hidden="true"
        data-testid="conversation-replying"
        className={cx(
          'size-1.5 shrink-0 animate-[ds-pulse_1.4s_ease-in-out_infinite] rounded-full bg-ai',
          className,
        )}
      />
      <span className="sr-only">{t('chat.list.replying')}, </span>
    </>
  );
}

/**
 * "4 dk", "Dün", "12 Ara": the exact time is the title and the machine value. The short one is
 * written again as time passes (K-469), also on a page where nothing else changes.
 */
export function ChatTime({ value, className }: { value: string; className?: string }) {
  useClockTick();
  return (
    <time
      dateTime={value}
      title={t('chats.updatedAt', { time: formatDateTime(value) })}
      className={className}
    >
      {formatAgo(value)}
    </time>
  );
}

/** An empty cell: a dash to the eye, a word to a screen reader. */
export function NoValue() {
  return (
    <>
      <span aria-hidden="true" className="text-fg-muted">
        {t('chats.none')}
      </span>
      <span className="sr-only">{t('chats.noneRead')}</span>
    </>
  );
}
