import type { StudioRole } from '@studio/contracts';
import { deriveStatus } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { StatusIndicator, Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { ConnectionStatus, statusLabelKey, statusTone } from './ConnectionStatus';

export interface SidebarPersonProps {
  /** The signed-in person; null where there is no identity (a local installation). */
  user: { name: string; admin?: boolean | undefined; role?: StudioRole | undefined } | null;
  /** K-451: the collapsed rail: the initials and the connection dot, one under the other. */
  collapsed?: boolean;
  /**
   * K-451: how the connection state is drawn. `link` (the desktop rail): the status that lived in
   * the top bar, a link to the Connections page with its tooltip. `plain` (the mobile drawer,
   * whose strip already carries that link): words and a dot only.
   */
  connection?: 'link' | 'plain';
}

/** "ayse yilmaz" -> "AY", "deniz.a" -> "DA", "sahip" -> "S". */
const initials = (name: string) =>
  name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toLocaleUpperCase('tr'))
    .join('');

/**
 * K-450: the foot of the sidebar (design 9): who is signed in, their role and the connection
 * state. Only what is known is drawn: without an identity there is no person, only the
 * connection. The role is worded as the top bar worded it (with roles: everybody's; without:
 * only "Yönetici"). K-451: since the top bar went this is the only place of the three.
 */
export function SidebarPerson({
  user,
  collapsed = false,
  connection = 'plain',
}: SidebarPersonProps) {
  const state = useConnection();
  const status = deriveStatus(state);
  const role =
    user === null
      ? null
      : user.role !== undefined
        ? t(`roles.${user.role}`)
        : user.admin === true
          ? t('topbar.admin')
          : null;
  const avatar =
    user !== null ? (
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-brand-soft text-2xs font-semibold text-brand-text"
      >
        {initials(user.name)}
      </span>
    ) : null;
  const who =
    user !== null ? (
      <>
        <span
          className={collapsed ? undefined : 'truncate text-xs font-medium text-fg'}
          data-testid="sidebar-user"
        >
          <span className="sr-only">{t('topbar.signedInAs')} </span>
          {user.name}
        </span>
        {role !== null ? (
          <span
            className={collapsed ? undefined : 'truncate text-2xs text-fg-muted'}
            data-testid="sidebar-role"
            data-role={user.role ?? 'admin'}
          >
            <span className="sr-only">{t('roles.label')} </span>
            {role}
          </span>
        ) : null}
      </>
    ) : null;
  return (
    <div
      role="group"
      aria-label={t('chats.person.label')}
      data-testid="sidebar-person"
      className={cx(
        'flex shrink-0 border-t border-line-subtle py-2',
        collapsed ? 'flex-col items-center gap-2 px-1' : 'min-h-13 items-center gap-2 px-4.5',
      )}
    >
      {user !== null && collapsed ? (
        // The name and the role are read out and shown on hover; the rail has room for initials.
        <Tooltip content={role === null ? user.name : `${user.name} · ${role}`} side="right">
          <span className="flex" data-testid="sidebar-person-avatar">
            {avatar}
            <span className="sr-only">{who}</span>
          </span>
        </Tooltip>
      ) : user !== null ? (
        <>
          {avatar}
          <span className="flex min-w-0 flex-1 flex-col">{who}</span>
        </>
      ) : null}
      <span
        data-testid="sidebar-connection"
        data-state={status}
        className={cx('flex shrink-0', user !== null && !collapsed && 'ml-auto')}
      >
        {connection === 'link' ? (
          <ConnectionStatus compact={collapsed} tooltipSide={collapsed ? 'right' : 'top'} />
        ) : (
          <StatusIndicator
            tone={statusTone[status]}
            pulse={status === 'connecting'}
            label={t(statusLabelKey[status])}
            labelHidden={collapsed}
          />
        )}
      </span>
    </div>
  );
}
