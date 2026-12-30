import { useCallback, useState } from 'react';
import { useAgentRun } from '../api/definitionQueries';
import { Spinner } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import {
  DEVICE_WAIT_LIMIT_MS,
  replyDeviceAsk,
  useReplyDeviceWait,
  type DeviceWait,
  type DeviceWaitHookOptions,
} from './deviceWait';
import {
  selectMessage,
  selectMessageIds,
  selectMessageText,
  selectPendingSend,
  selectSendBlock,
  useChat,
} from './store';

/**
 * "Cihaz hazır olunca başlat": the switch and its one status line, the same under a refused
 * first message and under a reply whose hand-over the bridge refused. `side` follows whose
 * message it stands under.
 */
export function DeviceWaitControl({
  wait,
  side,
  testId,
}: {
  wait: DeviceWait;
  side: 'start' | 'end';
  testId: string;
}) {
  return (
    <>
      {wait.offered ? (
        <label
          className={cx(
            'inline-flex items-center gap-1.5 text-xs text-fg-body',
            side === 'end' ? 'ml-auto' : 'mr-auto',
          )}
        >
          <input
            type="checkbox"
            className="size-3.5 shrink-0 accent-brand"
            checked={wait.on}
            onChange={(event) => wait.setOn(event.target.checked)}
            data-testid={testId}
          />
          {t('chat.pending.waitDevice')}
        </label>
      ) : null}
      {/* Always in the page while its owner is, so a screen reader hears the line when it comes. */}
      <p
        aria-live="polite"
        data-testid={testId + '-status'}
        data-state={wait.waiting ? 'waiting' : wait.gaveUp ? 'stopped' : 'idle'}
        className={cx(
          'flex items-center gap-1.5 text-xs text-fg-muted empty:hidden',
          side === 'end' && 'justify-end',
        )}
      >
        {wait.waiting ? (
          <>
            <Spinner className="size-3" />
            {t('chat.pending.waitingDevice')}
          </>
        ) : wait.gaveUp ? (
          t('chat.pending.waitStopped')
        ) : null}
      </p>
    </>
  );
}

/**
 * Düzeltme 8: under the last message of the open conversation. When that message is a finished
 * reply whose agent run was refused the mobile agent by the bridge, and nothing is running or
 * being sent, the bridge is asked until it is ready; then one message asks for the test again,
 * through the same action the composer sends with. The owner keys this by message id, and it
 * stays mounted while nothing is offered: its switch is not reset by a send coming and going.
 */
export function ReplyDeviceWait({
  conversationId,
  messageId,
  options,
}: {
  conversationId: string;
  messageId: string;
  options?: DeviceWaitHookOptions;
}) {
  const message = useChat(selectMessage(messageId));
  const blocked = useChat(selectSendBlock(conversationId));
  const pending = useChat(selectPendingSend(conversationId));
  const idle = blocked === null && pending === undefined;
  const finished = message?.role === 'assistant' && message.status === 'completed';
  const { data: run } = useAgentRun(finished ? message.agentRunId : null);
  const ask = finished && idle ? replyDeviceAsk(run?.toolCalls) : null;
  const send = useCallback(() => {
    void useChat.getState().send({ text: t('chat.pending.deviceReadyRetry'), conversationId });
  }, [conversationId]);
  // A refusal older than the wait itself would last (an old conversation opened again) starts
  // with the switch off: a test nobody is waiting for is not started behind the person's back.
  // The message this reply answers. When that is the screen's own "try again" and the bridge
  // refused once more, the switch starts off: "ready" was already seen once and did not hold,
  // and a second automatic message would be the start of a loop. The person can turn it on.
  const askedId = useChat((state) => {
    const ids = selectMessageIds(state);
    return ids[ids.indexOf(messageId) - 1] ?? '';
  });
  const answersRetry =
    useChat(selectMessageText(askedId)).trim() === t('chat.pending.deviceReadyRetry');
  const [startOn] = useState(() => {
    if (answersRetry) return false;
    const ended = Date.parse(message?.completedAt ?? message?.createdAt ?? '');
    return Number.isNaN(ended) || Date.now() - ended < (options?.limitMs ?? DEVICE_WAIT_LIMIT_MS);
  });
  const wait = useReplyDeviceWait(ask, send, { ...options, startOn });
  if (!wait.offered) return null;
  return (
    <li data-testid="reply-device-wait-row" className="flex min-w-0 flex-col gap-1.5 py-1">
      <DeviceWaitControl wait={wait} side="start" testId="reply-device-wait" />
    </li>
  );
}
