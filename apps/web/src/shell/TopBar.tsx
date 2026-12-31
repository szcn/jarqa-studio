import { Link } from '@tanstack/react-router';
import { Menu as MenuIcon, PanelLeft, PanelRight, Settings, UserRound } from 'lucide-react';
import type { StudioRole } from '@studio/contracts';
import type { Ref } from 'react';
import { IconButton, Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { mod } from '../lib/format';
import { ConnectionStatus } from './ConnectionStatus';
import { LogoMark, Wordmark } from './Logo';

export interface TopBarProps {
  isDesktop: boolean;
  sidebarCollapsed: boolean;
  /** Name of the current page; the only visible page title on desktop. */
  title: string;
  onToggleSidebar(): void;
  onOpenMobileMenu(): void;
  /** B71-12: whether the mobile menu (drawer `MOBILE_MENU_ID`) is open. */
  mobileMenuOpen?: boolean;
  /** FAZ 10: the signed-in person in a pod; null in the local install (no identity). */
  user?: {
    name: string;
    admin?: boolean | undefined;
    /** K-429: present only when the installation has roles. */
    role?: StudioRole | undefined;
  } | null;
  /** Present only on pages that have a workspace (Skill Mode). */
  workspace: {
    visible: boolean;
    onToggle(): void;
    toggleRef: Ref<HTMLButtonElement>;
  } | null;
}

/** The mobile menu drawer's id (`aria-controls` of the menu button). */
export const MOBILE_MENU_ID = 'mobile-menu';

/** Top-bar controls grow to a 40px touch target when the primary pointer is a finger. */
const touchTarget = 'pointer-coarse:size-10';

export function TopBar({
  isDesktop,
  sidebarCollapsed,
  title,
  onToggleSidebar,
  onOpenMobileMenu,
  mobileMenuOpen = false,
  user = null,
  workspace,
}: TopBarProps) {
  const wordmarkVisible = !isDesktop || !sidebarCollapsed;
  // The accessible name starts with the visible text and adds where the link goes.
  const home = (
    <Link to="/" className="flex items-center gap-2.5 rounded-sm" data-testid="home-link">
      <LogoMark />
      {wordmarkVisible ? <Wordmark /> : <span className="sr-only">{t('app.name')}</span>}
      <span className="sr-only"> — {t('nav.homeSuffix')}</span>
    </Link>
  );

  return (
    <header className="flex h-(--layout-topbar-h) shrink-0 items-center border-b border-line bg-panel">
      {isDesktop ? (
        <>
          {/* Identity zone tracks the sidebar width so the toggle always sits at the sidebar edge.
              Its 18px inset puts the mark on the same column as the navigation icons. */}
          <div
            className={cx(
              'flex h-full shrink-0 items-center overflow-hidden pl-4.5 transition-[width] motion-slow',
              sidebarCollapsed ? 'w-(--layout-sidebar-w-collapsed)' : 'w-(--layout-sidebar-w)',
            )}
          >
            {home}
          </div>
          <div className="pl-2">
            <IconButton
              label={sidebarCollapsed ? t('nav.expandSidebar') : t('nav.collapseSidebar')}
              shortcut={mod('B')}
              onClick={onToggleSidebar}
              aria-expanded={!sidebarCollapsed}
              data-testid="sidebar-toggle"
              className={touchTarget}
            >
              <PanelLeft aria-hidden="true" />
            </IconButton>
          </div>
        </>
      ) : (
        <div className="flex items-center gap-1.5 pl-2">
          <IconButton
            label={t('nav.openMenu')}
            tooltip={false}
            onClick={onOpenMobileMenu}
            aria-expanded={mobileMenuOpen}
            aria-controls={mobileMenuOpen ? MOBILE_MENU_ID : undefined}
            data-testid="mobile-menu-button"
            className={touchTarget}
          >
            <MenuIcon aria-hidden="true" />
          </IconButton>
          {home}
        </div>
      )}

      <div className="min-w-0 flex-1 px-2.5">
        {isDesktop ? (
          <span className="block truncate text-sm font-medium text-fg" data-testid="topbar-title">
            {title}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 pr-2">
        {user ? (
          <span
            className={cx(
              'items-center gap-1.5 truncate text-sm text-fg-secondary sm:flex',
              // K-429: the role's label is longer than "Yönetici"; the name keeps some room. On a
              // narrow screen the name stays hidden as before and the role alone is shown.
              user.role === undefined ? 'hidden max-w-40' : 'flex max-w-64',
            )}
            data-testid="topbar-user"
            title={user.name}
          >
            <span className="hidden min-w-0 items-center gap-1.5 sm:flex">
              <UserRound className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
              <span className="sr-only">{t('topbar.signedInAs')} </span>
              <span className="truncate">{user.name}</span>
            </span>
            {user.role !== undefined ? (
              // K-429: with roles on everybody carries a label; without, only an administrator.
              <span
                className="shrink-0 rounded-sm border border-line px-1 text-xs text-fg-muted"
                data-testid="topbar-role"
                data-role={user.role}
              >
                <span className="sr-only">{t('roles.label')} </span>
                {t(`roles.${user.role}`)}
              </span>
            ) : user.admin === true ? (
              <span
                className="shrink-0 rounded-sm border border-line px-1 text-xs text-fg-muted"
                data-testid="topbar-admin"
              >
                {t('topbar.admin')}
              </span>
            ) : null}
          </span>
        ) : null}
        <ConnectionStatus />
        <span aria-hidden="true" className="mx-1 hidden h-4 w-px bg-line sm:block" />
        {workspace ? (
          <IconButton
            ref={workspace.toggleRef}
            label={workspace.visible ? t('topbar.closeWorkspace') : t('topbar.openWorkspace')}
            shortcut={mod('J')}
            pressed={workspace.visible}
            onClick={workspace.onToggle}
            data-testid="workspace-toggle"
            className={touchTarget}
          >
            <PanelRight aria-hidden="true" />
          </IconButton>
        ) : null}
        <Tooltip content={t('topbar.settings')}>
          <Link
            to="/settings"
            aria-label={t('topbar.settings')}
            data-testid="topbar-settings"
            className={cx(
              'hidden size-8 items-center justify-center rounded-sm text-fg-secondary sm:inline-flex transition-colors motion-fast hover:bg-hover hover:text-fg data-[status=active]:bg-raised data-[status=active]:text-fg',
              touchTarget,
            )}
          >
            <Settings className="size-4" aria-hidden="true" />
          </Link>
        </Tooltip>
      </div>
    </header>
  );
}
