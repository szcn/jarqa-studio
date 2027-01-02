import type { RunQueueState } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { ArrowRight } from 'lucide-react';
import { t } from '../i18n';

/**
 * K-466: the test of this conversation waits for its turn, on the person's own device or for a
 * place on the server, and starts by itself. The sentence is the server's (Slack and Claude say
 * the same one) and names nothing. Below it, for the person whose conversation it is, the way to
 * their other test that has the device and the computer it is on; nobody else is sent them.
 */
export function QueuedTest({
  message,
  device,
}: {
  message: string;
  device: RunQueueState['device'];
}) {
  const holder = device?.holder ?? null;
  const computer = device?.computer.trim() ?? '';
  return (
    <div
      className="flex min-w-0 flex-col items-start gap-1.5 text-sm text-fg-secondary"
      data-testid="message-queued"
    >
      <p className="text-pretty break-words" role="status">
        <span className="chat-cursor mr-2" aria-hidden="true" />
        {message}
      </p>
      {holder !== null || computer !== '' ? (
        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {holder !== null ? (
            <Link
              to="/c/$conversationId"
              params={{ conversationId: holder.conversationId }}
              className="inline-flex max-w-full min-w-0 items-center gap-1 text-fg underline-offset-4 hover:underline pointer-coarse:min-h-10"
              data-testid="message-queued-holder"
            >
              <span className="truncate">
                {(holder.title ?? '').trim() === ''
                  ? t('chat.status.openHolder')
                  : t('chat.status.holder', { title: holder.title ?? '' })}
              </span>
              <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
            </Link>
          ) : null}
          {computer !== '' ? (
            <span
              className="max-w-full truncate text-fg-muted"
              data-testid="message-queued-computer"
            >
              {t('chat.status.holderComputer', { name: computer })}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
