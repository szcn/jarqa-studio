import { Menu as MenuIcon } from 'lucide-react';
import { IconButton } from '../ds';
import { OpenInTab } from '../embed/OpenInTab';
import { t } from '../i18n';
import { ConnectionStatus } from './ConnectionStatus';

/** The mobile menu drawer's id (`aria-controls` of the menu button). */
export const MOBILE_MENU_ID = 'mobile-menu';

export interface MobileStripProps {
  /** Name of the current page (the page's own `h1` is in its content). */
  title: string;
  onOpenMenu(): void;
  /** B71-12: whether the mobile menu (drawer `MOBILE_MENU_ID`) is open. */
  menuOpen: boolean;
}

/**
 * K-451: what is left of the top bar, and only in the narrow layout (below 768 px): the button
 * that opens the navigation drawer, the page's name and the connection state (the person and
 * their role are at the foot of the drawer). The right-hand group is where one more icon button
 * goes; the title gives way to it.
 */
export function MobileStrip({ title, onOpenMenu, menuOpen }: MobileStripProps) {
  return (
    <header
      data-testid="mobile-strip"
      className="flex h-(--layout-topbar-h) shrink-0 items-center gap-1.5 border-b border-line bg-panel pr-2 pl-2"
    >
      <IconButton
        label={t('nav.openMenu')}
        tooltip={false}
        onClick={onOpenMenu}
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? MOBILE_MENU_ID : undefined}
        data-testid="mobile-menu-button"
        className="pointer-coarse:size-10"
      >
        <MenuIcon aria-hidden="true" />
      </IconButton>
      <span
        className="min-w-0 flex-1 truncate text-sm font-medium text-fg"
        data-testid="topbar-title"
      >
        {title}
      </span>
      <div className="flex shrink-0 items-center gap-1.5" data-testid="mobile-strip-actions">
        <ConnectionStatus />
        {/* K-437: inside another application's frame, the way out to a tab of its own. */}
        <OpenInTab className="pointer-coarse:size-10" />
      </div>
    </header>
  );
}
