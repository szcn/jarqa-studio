import { Link } from '@tanstack/react-router';
import { ConversationList } from '../chat/ConversationList';
import { useMayWriteShared } from '../deploy/useDeploymentFacts';
import { Badge, Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { devGroup, primaryGroups, systemGroup, type NavGroup, type NavItem } from './navigation';

function NavLink({
  item,
  collapsed,
  onNavigate,
}: {
  item: NavItem;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const Icon = item.icon;
  const label = item.label();
  return (
    <Tooltip content={label} side="right" disabled={!collapsed}>
      <Link
        to={item.to}
        // The page, whatever its address says after `?` (/runs filters, /knowledge sections).
        activeOptions={{ exact: true, includeSearch: false }}
        onClick={onNavigate}
        data-testid={`nav-${item.id}`}
        className={cx(
          'group relative flex h-8 items-center gap-2.5 rounded-sm px-2.5 text-sm text-fg-secondary transition-colors motion-fast',
          'hover:bg-hover hover:text-fg',
          'data-[status=active]:bg-raised data-[status=active]:font-medium data-[status=active]:text-fg',
        )}
      >
        {/* Active marker: brand rule on the sidebar edge, in addition to fill and weight. */}
        <span
          aria-hidden="true"
          className="absolute top-2 -left-2 h-4 w-0.5 rounded-full bg-brand opacity-0 transition-opacity motion-fast group-data-[status=active]:opacity-100"
        />
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        <span className={collapsed ? 'sr-only' : 'truncate'}>{label}</span>
      </Link>
    </Tooltip>
  );
}

function Group({
  group,
  collapsed,
  onNavigate,
}: {
  group: NavGroup;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const headingId = `nav-group-${group.id}`;
  return (
    <div
      role="group"
      aria-labelledby={group.label ? headingId : undefined}
      className="flex flex-col gap-0.5"
    >
      {group.label ? (
        // Fixed-height slot so icons keep their vertical position when the sidebar collapses.
        <div className="flex h-7 items-end gap-2 px-2.5 pb-1">
          <span id={headingId} className={collapsed ? 'sr-only' : 'kicker'}>
            {group.label()}
          </span>
          {group.tag ? (
            <Badge tone="warning" className={collapsed ? 'sr-only' : '-mb-px'}>
              {group.tag()}
            </Badge>
          ) : null}
          {collapsed ? <span aria-hidden="true" className="mb-1.5 h-px w-full bg-line" /> : null}
        </div>
      ) : null}
      {group.items.map((item) => (
        <NavLink key={item.id} item={item} collapsed={collapsed} onNavigate={onNavigate} />
      ))}
    </div>
  );
}

export interface SidebarProps {
  collapsed: boolean;
  /** Called after a link is activated (closes the mobile drawer). */
  onNavigate?: () => void;
}

/** Primary navigation. The same component renders in the desktop rail and the mobile drawer. */
export function Sidebar({ collapsed, onNavigate }: SidebarProps) {
  // K-429: a Test mühendisi has no Connections page (every write there is an administrator's).
  const mayWriteShared = useMayWriteShared();
  const system = mayWriteShared
    ? systemGroup
    : { ...systemGroup, items: systemGroup.items.filter((item) => item.id !== 'connections') };
  return (
    <nav
      aria-label={t('nav.label')}
      data-testid="sidebar"
      data-collapsed={collapsed ? 'true' : 'false'}
      className="flex min-h-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto px-2 pt-2 pb-2"
    >
      {primaryGroups.map((group) =>
        group.id === 'main' ? (
          // Skill Mode and, right under it, its conversations.
          <div
            key={group.id}
            className={cx('flex flex-col gap-0.5', !collapsed && 'min-h-0 flex-1')}
          >
            <Group group={group} collapsed={collapsed} onNavigate={onNavigate} />
            <ConversationList collapsed={collapsed} onNavigate={onNavigate} />
          </div>
        ) : (
          <Group key={group.id} group={group} collapsed={collapsed} onNavigate={onNavigate} />
        ),
      )}
      <div className="mt-auto flex flex-col gap-2 pt-2">
        {/* Development tools sit apart from the product, below a rule and just above "Sistem". */}
        {devGroup ? (
          <div className="border-t border-line-subtle pt-1" data-testid="nav-dev-group">
            <Group group={devGroup} collapsed={collapsed} onNavigate={onNavigate} />
          </div>
        ) : null}
        <Group group={system} collapsed={collapsed} onNavigate={onNavigate} />
      </div>
    </nav>
  );
}
