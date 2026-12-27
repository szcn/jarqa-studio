import { useState } from 'react';
import { Button, StatusIndicator, type Tone } from '../ds';
import { t } from '../i18n';
import { formatTime } from '../lib/format';
import type { ActivityLine, ActivityTone } from '../viewmodel';
import { useWatchedActivity } from './agentWatch';

/** Lines asked from the view model at most, and lines drawn before "daha eski" is pressed. */
export const ACTIVITY_LIMIT = 200;
export const ACTIVITY_PAGE = 40;
/** A raw event is ids and states; this only stops a pathological one from flooding the page. */
const RAW_MAX = 4000;

const TONE: Record<ActivityTone, Tone> = {
  neutral: 'neutral',
  info: 'running',
  success: 'success',
  warning: 'warning',
  danger: 'failure',
  ai: 'ai',
};

function rawText(raw: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(raw, null, 2) ?? '';
  } catch {
    text = String(raw);
  }
  return text.length > RAW_MAX ? `${text.slice(0, RAW_MAX)}…` : text;
}

/** The raw event as text, built only when the reader opens it. */
function Raw({ line }: { line: ActivityLine }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="min-w-0 text-xs text-fg-muted"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer rounded-xs select-none">
        {t('context.activity.raw')}
      </summary>
      {open ? (
        <pre
          data-testid="activity-raw"
          className="mt-1 max-h-48 overflow-auto rounded-xs border border-line bg-sunken p-2 font-mono break-words whitespace-pre-wrap text-fg-body"
        >
          {rawText(line.raw)}
        </pre>
      ) : null}
    </details>
  );
}

/**
 * What the agents of a conversation visibly did, newest first, as the short Turkish sentences
 * the view model makes from the events; the event itself is one click away. Narrowed to the
 * followed agent when there is one. Bounded twice: the view model is asked for the newest
 * `ACTIVITY_LIMIT` lines, and a page of them is drawn at a time.
 */
export function ActivityFeed({ conversationId }: { conversationId: string }) {
  const lines = useWatchedActivity(conversationId, ACTIVITY_LIMIT);
  const [shown, setShown] = useState(ACTIVITY_PAGE);
  if (lines.length === 0) {
    return (
      <p className="text-sm text-fg-muted" data-testid="activity-feed-empty">
        {t('context.activity.empty')}
      </p>
    );
  }
  // Oldest first from the view model; the reader wants the newest on top.
  const newest = lines.slice(-shown).reverse();
  const hidden = lines.length - newest.length;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ol
        aria-label={t('context.activity.label')}
        data-testid="activity-feed"
        data-count={lines.length}
        className="flex min-w-0 flex-col"
      >
        {newest.map((line) => (
          <li
            key={line.id}
            data-line={line.id}
            data-agent={line.agentId ?? ''}
            data-run={line.runId ?? ''}
            className="flex min-w-0 flex-col gap-1 border-b border-line-subtle py-2 last:border-b-0"
          >
            <div className="flex min-w-0 items-start gap-2">
              <StatusIndicator tone={TONE[line.tone] ?? 'neutral'} label="" className="mt-1.5" />
              <p className="min-w-0 flex-1 text-sm break-words text-fg-body">{line.text}</p>
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-3.5 text-xs text-fg-muted">
              {Number.isNaN(Date.parse(line.at)) ? null : (
                <time dateTime={line.at} className="font-mono">
                  {formatTime(new Date(line.at))}
                </time>
              )}
              {line.agentId === null ? null : (
                <span className="font-mono break-all">{line.agentId}</span>
              )}
            </p>
            {line.raw === undefined ? null : (
              <div className="pl-3.5">
                <Raw line={line} />
              </div>
            )}
          </li>
        ))}
      </ol>
      {hidden > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
          <span>{t('context.activity.hidden', { count: hidden })}</span>
          <Button
            size="sm"
            onClick={() => setShown((value) => value + ACTIVITY_PAGE)}
            data-testid="activity-older"
          >
            {t('context.activity.older')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
