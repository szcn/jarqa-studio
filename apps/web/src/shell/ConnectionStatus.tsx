import { Link } from '@tanstack/react-router';
import {
  deriveStatus,
  type ConnectionState,
  type ConnectionStatus as Status,
} from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { StatusIndicator, Tooltip, type Tone } from '../ds';
import { t, type MessageKey } from '../i18n';
import { formatTime } from '../lib/format';

export const statusLabelKey: Record<Status, MessageKey> = {
  connected: 'connection.connected',
  connecting: 'connection.connecting',
  unreachable: 'connection.unreachable',
};

export const statusTone: Record<Status, Tone> = {
  connected: 'success',
  connecting: 'running',
  unreachable: 'failure',
};

function tooltipText(state: ConnectionState, status: Status): string {
  const explanation =
    status === 'connected'
      ? t('connection.tipConnected')
      : status === 'unreachable'
        ? t('connection.tipUnreachable')
        : state.health === 'ok'
          ? t('connection.tipChannel')
          : t('connection.tipConnecting');
  const checked =
    state.lastCheckedAt === null
      ? t('connection.neverChecked')
      : t('connection.lastChecked', { time: formatTime(state.lastCheckedAt) });
  return `${explanation} ${checked}.`;
}

/** Real server status from health polling and the event socket. Links to the full details. */
export function ConnectionStatus({
  compact = false,
  tooltipSide = 'bottom',
}: {
  /** The dot alone (the collapsed sidebar); the words stay in the name and the tooltip. */
  compact?: boolean;
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left';
}) {
  const state = useConnection();
  const status = deriveStatus(state);
  const label = t(statusLabelKey[status]);
  return (
    <Tooltip
      content={compact ? `${label}. ${tooltipText(state, status)}` : tooltipText(state, status)}
      side={tooltipSide}
    >
      <Link
        to="/connections"
        aria-label={t('connection.ariaLabel', { status: label })}
        data-testid="connection-status"
        data-state={status}
        className="inline-flex rounded-full transition-colors motion-fast hover:[&>span]:text-fg"
      >
        <StatusIndicator
          variant="pill"
          tone={statusTone[status]}
          pulse={status === 'connecting'}
          label={label}
          // K-451: in the collapsed rail the dot alone; the words are in the name and the tooltip.
          labelHidden={compact}
          className={compact ? 'size-6 justify-center px-0' : undefined}
        />
      </Link>
    </Tooltip>
  );
}
