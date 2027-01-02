import {
  Blocks,
  Bot,
  CirclePlay,
  FileChartColumn,
  LayoutPanelLeft,
  Library,
  List,
  MessageSquare,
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
  | 'chats'
  | 'agents'
  | 'skills'
  | 'runs'
  | 'reports'
  | 'environments'
  | 'knowledge'
  | 'connections'
  | 'settings';

export interface NavItem {
  /** Stable id, also the `nav-<id>` test hook (the start page's entry is `new-chat`). */
  id: string;
  to: string;
  label: () => string;
  /** The page's own name where it differs from the entry's ("Tüm sohbetler" opens "Sohbetler"). */
  title?: () => string;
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

/**
 * The start page. In the sidebar it is one entry, "Yeni sohbet" with the icon of Skill Mode
 * (K-468, the owner's word of 1 Jan 2027: the entry "Skill Mode" and the button "Yeni sohbet"
 * went to the same page and are one now). The sidebar draws it itself, with the conversations
 * (`SidebarChats`, test hook `new-chat`), so it is in no group. The page is still called Skill
 * Mode.
 */
export const startNavItem: NavItem = {
  id: 'skill-mode',
  to: '/',
  label: msg('chat.newChat'),
  title: msg('nav.skillMode'),
  icon: MessagesSquare,
};

export const primaryGroups: NavGroup[] = [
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
 * K-450: "Tüm sohbetler", the full-page conversation table. The sidebar draws it itself (it
 * carries the count and sits under the last conversations), so it is in no group.
 */
export const chatsNavItem: NavItem = {
  id: 'chats',
  to: '/chats',
  label: msg('nav.chats'),
  title: msg('chats.title'),
  icon: List,
};

/** K-450: the entry of a conversation that is among the sidebar's last ones. */
export const recentChatNavId = (conversationId: string) => `chat:${conversationId}`;
const recentChatNavItem = (conversationId: string): NavItem => ({
  id: recentChatNavId(conversationId),
  to: `/c/${encodeURIComponent(conversationId)}`,
  label: msg('chat.title'),
  icon: MessageSquare,
});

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
  startNavItem,
  chatsNavItem,
  ...primaryGroups.flatMap((group) => group.items),
  ...(devGroup ? devGroup.items : []),
  ...systemGroup.items,
];

/**
 * The navigation entry a path belongs to. A sub-route belongs to its section (`/skills/x` is
 * Skill'ler). The longest matching entry wins.
 *
 * K-450: a conversation (`/c/<id>`) belongs to its own row when it is among the sidebar's last
 * conversations (`recentConversationIds`), otherwise to "Tüm sohbetler": the table is where
 * every other conversation is found.
 */
export function navItemForPath(
  pathname: string,
  recentConversationIds: readonly string[] = [],
): NavItem | undefined {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const conversationId = conversationIdForPath(path);
  if (conversationId !== null)
    return recentConversationIds.includes(conversationId)
      ? recentChatNavItem(conversationId)
      : chatsNavItem;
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
