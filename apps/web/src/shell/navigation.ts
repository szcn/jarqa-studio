import {
  Blocks,
  Bot,
  CirclePlay,
  FileChartColumn,
  LayoutPanelLeft,
  Library,
  MessagesSquare,
  Plug,
  Server,
  Settings,
  SwatchBook,
  type LucideIcon,
} from 'lucide-react';
import { d } from '../dev/messages';
import { t, type MessageKey } from '../i18n';

export type NavId =
  | 'skill-mode'
  | 'agents'
  | 'skills'
  | 'runs'
  | 'reports'
  | 'environments'
  | 'knowledge'
  | 'connections'
  | 'settings';

export interface NavItem {
  /** Stable id, also the `nav-<id>` test hook. */
  id: string;
  to: string;
  label: () => string;
  icon: LucideIcon;
}

export interface NavGroup {
  id: string;
  label?: () => string;
  /** Short amber tag after the label; marks the group as not part of the product. */
  tag?: () => string;
  items: NavItem[];
}

const msg = (key: MessageKey) => () => t(key);

export const primaryGroups: NavGroup[] = [
  {
    id: 'main',
    items: [{ id: 'skill-mode', to: '/', label: msg('nav.skillMode'), icon: MessagesSquare }],
  },
  {
    id: 'library',
    label: msg('nav.groupLibrary'),
    items: [
      { id: 'agents', to: '/agents', label: msg('nav.agents'), icon: Bot },
      { id: 'skills', to: '/skills', label: msg('nav.skills'), icon: Blocks },
    ],
  },
  {
    id: 'results',
    label: msg('nav.groupResults'),
    items: [
      { id: 'runs', to: '/runs', label: msg('nav.runs'), icon: CirclePlay },
      { id: 'reports', to: '/reports', label: msg('nav.reports'), icon: FileChartColumn },
    ],
  },
];

/**
 * Development-only group. `import.meta.env.DEV` is a build-time constant, so a production
 * build contains neither these entries nor their labels; the routes are gated the same way.
 */
export const devGroup: NavGroup | null = import.meta.env.DEV
  ? {
      id: 'dev',
      label: () => d('navGroup'),
      tag: () => d('navTag'),
      items: [
        {
          id: 'dev-design-system',
          to: '/dev/design-system',
          label: () => d('navDesignSystem'),
          icon: SwatchBook,
        },
        {
          id: 'dev-workspace',
          to: '/dev/workspace',
          label: () => d('navWorkspace'),
          icon: LayoutPanelLeft,
        },
      ],
    }
  : null;

export const systemGroup: NavGroup = {
  id: 'system',
  label: msg('nav.groupSystem'),
  items: [
    { id: 'environments', to: '/environments', label: msg('nav.environments'), icon: Server },
    { id: 'knowledge', to: '/knowledge', label: msg('nav.knowledge'), icon: Library },
    { id: 'connections', to: '/connections', label: msg('nav.connections'), icon: Plug },
    { id: 'settings', to: '/settings', label: msg('nav.settings'), icon: Settings },
  ],
};

export const allNavItems: NavItem[] = [
  ...primaryGroups,
  ...(devGroup ? [devGroup] : []),
  systemGroup,
].flatMap((group) => group.items);

/**
 * The navigation entry a path belongs to. A sub-route belongs to its section (`/skills/x` is
 * Skill'ler) and a conversation (`/c/<id>`) is Skill Mode. The longest matching entry wins.
 */
export function navItemForPath(pathname: string): NavItem | undefined {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (/^\/c\/[^/]+$/.test(path)) return allNavItems.find((item) => item.to === '/');
  let best: NavItem | undefined;
  for (const item of allNavItems) {
    const matches = item.to === path || (item.to !== '/' && path.startsWith(`${item.to}/`));
    if (matches && (best === undefined || item.to.length > best.to.length)) best = item;
  }
  return best;
}

/** The conversation id of a `/c/<id>` address, or null for every other page. */
export function conversationIdForPath(pathname: string): string | null {
  const match = /^\/c\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return match[1]!;
  }
}
