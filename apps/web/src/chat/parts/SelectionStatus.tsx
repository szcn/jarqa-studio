import { TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, Spinner } from '../../ds';
import { t } from '../../i18n';
import { selectSelection, useChat } from '../store';
import { excerpt } from './AgentRunPart';

function useElapsedSeconds(since: string, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
}

/**
 * The task selection asked for in this conversation while it runs (one real model call,
 * 40–60 s) or after it failed. Once it succeeds this disappears: the result is the
 * conversation's selection draft, shown as a draft card.
 */
export function SelectionStatus({ conversationId }: { conversationId: string }) {
  const selection = useChat(selectSelection(conversationId));
  const running = selection?.status === 'running';
  const seconds = useElapsedSeconds(selection?.startedAt ?? '', running);
  if (selection === undefined) return null;

  if (running) {
    return (
      <li
        role="status"
        data-testid="selection-status"
        data-status="running"
        className="flex min-w-0 items-start gap-2.5 rounded-md border border-line-subtle bg-panel px-3 py-2.5 text-sm"
      >
        <Spinner className="mt-0.5 shrink-0 text-ai" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-medium text-fg">{t('chat.parts.selection.running')}</span>
          <span className="text-xs text-fg-secondary">{t('chat.parts.selection.runningBody')}</span>
          <span className="text-xs break-words text-fg-muted">
            {t('chat.parts.selection.task', { task: excerpt(selection.task, 160) })}
          </span>
        </div>
        <span className="shrink-0 font-mono text-xs text-fg-muted tabular-nums" aria-hidden="true">
          {t('chat.parts.selection.elapsed', { seconds })}
        </span>
      </li>
    );
  }

  const { error } = selection;
  return (
    <li
      role="alert"
      data-testid="selection-status"
      data-status="failed"
      data-reason={error?.reason}
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-line bg-failure-soft px-3 py-2 text-sm"
    >
      <TriangleAlert className="size-4 shrink-0 text-failure" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 basis-48 flex-col">
        <span className="font-medium text-fg">
          {t('chat.parts.selection.failed')}
          {error ? (
            <span className="font-normal text-fg-body">: {t(error.key, error.params)}</span>
          ) : null}
        </span>
        {error?.detail ? (
          <span className="font-mono text-xs break-words text-fg-secondary">{error.detail}</span>
        ) : null}
      </div>
      <span className="flex items-center gap-1">
        <Button
          size="sm"
          onClick={() => void useChat.getState().selectForTask(conversationId, selection.task)}
          data-testid="selection-retry"
        >
          {t('common.retry')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => useChat.getState().dismissSelection(conversationId)}
          data-testid="selection-dismiss"
        >
          {t('chat.parts.selection.dismiss')}
        </Button>
      </span>
    </li>
  );
}
