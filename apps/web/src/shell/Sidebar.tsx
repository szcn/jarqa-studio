import { Link } from '@tanstack/react-router';
import { PanelLeft } from 'lucide-react';
import { SidebarChats } from '../chats/SidebarChats';
import { useDeploymentFacts, useMayWriteShared } from '../deploy/useDeploymentFacts';
import { Badge, IconButton, Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { mod } from '../lib/format';
import { LogoMark, Wordmark } from './Logo';
import { devGroup, primaryGroups, systemGroup, type NavGroup, type NavItem } from './navigation';
import { SidebarPerson } from './SidebarPerson';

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
          // K-450 (design 9 + 11): 14 px rows, 8 px radius, the brand rule on the active one.
          'group relative flex h-8 items-center gap-2.5 rounded-sm px-2.5 text-base text-fg-secondary transition-colors motion-fast',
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
            <Badge tone="warning" dot={false} className={collapsed ? 'sr-only' : '-mb-px'}>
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
  /** K-450: the foot with the person, their role and the connection state. */
  person?: boolean;
  /**
   * K-451: the desktop rail. It carries what the top bar carried on its left: the logo (the way
   * home) and the button that collapses the rail (⌘B), at its head; and at its foot the
   * connection state as the link it was. The mobile drawer has a header of its own and none of
   * this.
   */
  rail?: { onToggle(): void };
}

/** K-451: the head of the desktop rail: the logo and the collapse button. */
function RailHead({ collapsed, onToggle }: { collapsed: boolean; onToggle(): void }) {
  return (
    <div
      data-testid="sidebar-head"
      className={cx(
        'flex shrink-0 items-center',
        collapsed
          ? 'flex-col gap-1 pt-3 pb-1'
          : 'h-(--layout-topbar-h) gap-2 border-b border-line-subtle pr-2 pl-4.5',
      )}
    >
      {/* The accessible name starts with the visible text and adds where the link goes. */}
      <Link
        to="/"
        className={cx('flex min-w-0 items-center gap-2.5 rounded-sm', !collapsed && 'flex-1')}
        data-testid="home-link"
      >
        <LogoMark />
        {collapsed ? <span className="sr-only">{t('app.name')}</span> : <Wordmark />}
        <span className="sr-only"> — {t('nav.homeSuffix')}</span>
      </Link>
      <IconButton
        label={collapsed ? t('nav.expandSidebar') : t('nav.collapseSidebar')}
        shortcut={mod('B')}
        // Beside the rail, never over the navigation entry the next Tab lands on.
        tooltipSide="right"
        onClick={onToggle}
        aria-expanded={!collapsed}
        data-testid="sidebar-toggle"
        className="shrink-0 pointer-coarse:size-10"
      >
        <PanelLeft aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/** Primary navigation. The same component renders in the desktop rail and the mobile drawer. */
export function Sidebar({ collapsed, onNavigate, person = false, rail }: SidebarProps) {
  const user = useDeploymentFacts().data?.identity.user ?? null;
  // K-429: a Test mühendisi has no Connections page (every write there is an administrator's).
  const mayWriteShared = useMayWriteShared();
  const system = mayWriteShared
    ? systemGroup
    : { ...systemGroup, items: systemGroup.items.filter((item) => item.id !== 'connections') };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {rail ? <RailHead collapsed={collapsed} onToggle={rail.onToggle} /> : null}
      <nav
        aria-label={t('nav.label')}
        data-testid="sidebar"
        data-collapsed={collapsed ? 'true' : 'false'}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto px-2 pt-2 pb-2"
      >
        {/* The start page ("Yeni sohbet") and its conversations: the last three, all. */}
        <SidebarChats collapsed={collapsed} onNavigate={onNavigate} />
        {primaryGroups.map((group) => (
          <Group key={group.id} group={group} collapsed={collapsed} onNavigate={onNavigate} />
        ))}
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
      {person ? (
        <SidebarPerson user={user} collapsed={collapsed} connection={rail ? 'link' : 'plain'} />
      ) : null}
    </div>
  );
}
