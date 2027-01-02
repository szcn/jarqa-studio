import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appBuildsApi } from '../api/appBuilds';
import { deviceBridgeApi } from '../api/deviceBridge';
import { jiraApi } from '../api/jira';
import { providersApi } from '../api/providers';
import { queryClient } from '../api/queries';
import { testAppsApi } from '../api/testApps';
import { useChat } from '../chat/store';
import { otherQuickActions, primaryQuickActions, quickActions } from '../composer/quickActions';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { ToastProvider, TooltipProvider } from '../ds';
import { t } from '../i18n';
import { draftSync } from '../sync/resources';
import { appBuildsOverview } from '../test/appBuilds';
import { conversation, mockChatActions, resetChat } from '../test/chat';
import { providersResponse } from '../test/providers';
import SkillModePage from './SkillModePage';

/* K-452: the new-chat screen (design 11b). */
const READY = { status: 'ready', hasMore: false, loadingOlder: false, error: null } as const;

async function mount(path = '/') {
  vi.spyOn(providersApi, 'list').mockResolvedValue(providersResponse());
  mockChatActions({
    openConversation: async (id) => {
      if (id === null) {
        useChat.setState({ activeId: null, detail: { ...READY, status: 'idle' }, messageIds: [] });
      } else {
        useChat.setState({
          activeId: id,
          conversations: { [id]: conversation(id) },
          detail: READY,
          messageIds: [],
          messages: {},
        });
      }
    },
  });
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <ToastProvider closeLabel={t('common.close')}>
          <Outlet />
        </ToastProvider>
      </TooltipProvider>
    ),
  });
  const chat = createRoute({ getParentRoute: () => root, id: 'chat', component: SkillModePage });
  const router = createRouter({
    routeTree: root.addChildren([
      chat.addChildren([
        createRoute({ getParentRoute: () => chat, path: '/' }),
        createRoute({ getParentRoute: () => chat, path: '/c/$conversationId' }),
      ]),
      createRoute({ getParentRoute: () => root, path: '/connections' }),
      createRoute({ getParentRoute: () => root, path: '/settings' }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return { user: userEvent.setup() };
}
const input = () => screen.findByTestId('composer-input') as Promise<HTMLTextAreaElement>;
const selected = (el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd);

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query) =>
      ({
        matches: query === '(pointer: fine)',
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  resetChat();
  draftSync.set('');
  useConnection.setState(initialConnectionState);
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('new-chat screen (K-452)', () => {
  it('a mono line, the heading as the one h1, and the three described starts', async () => {
    await mount();
    const line = screen.getByTestId('new-chat-kicker');
    expect(line.textContent).toBe('Skill Mode · yeni sohbet');
    // "Skill" is upper-cased as English on a Turkish page.
    expect(line.querySelector('[lang="en"]')?.textContent).toBe('Skill Mode');
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]!.textContent).toBe('Bugün neyi test etmek istiyorsun?');

    const cards = within(screen.getByTestId('quick-starts')).getAllByRole('button');
    expect(cards.map((card) => within(card).getByTestId('quick-start-label').textContent)).toEqual([
      'Jira kaydından test',
      'Senaryoyu koştur',
      'Bilgi bankasında ara',
    ]);
    for (const action of primaryQuickActions) {
      const card = screen.getByTestId(`quick-action-${action.id}`);
      expect(card.textContent).toContain(t(action.descriptionKey!));
    }
    expect(document.getElementById('quick-start-heading')?.textContent).toBe('Skill ile başla');
  });

  it('each of the three cards writes its template into the composer and selects the placeholder', async () => {
    const { user } = await mount();
    const field = await input();
    for (const action of primaryQuickActions) {
      await user.click(screen.getByTestId(`quick-action-${action.id}`));
      expect(field.value).toBe(t(action.templateKey));
      expect(selected(field)).toMatch(/^<[^<>]+>$/);
      expect(document.activeElement).toBe(field);
    }
    expect(t('quickActions.knowledge.template')).toContain('<aranacak konuyu yaz>');
  });

  it('nothing is lost: the five earlier starts are in the quieter row and still write their templates', async () => {
    const { user } = await mount();
    const field = await input();
    const row = within(screen.getByTestId('other-starts'));
    expect(otherQuickActions.map((action) => action.id)).toEqual([
      'app',
      'api',
      'skill',
      'agent',
      'run-skill',
    ]);
    expect(row.getAllByRole('button')).toHaveLength(5);
    for (const action of otherQuickActions) {
      const button = row.getByTestId(`quick-action-${action.id}`);
      expect(button.textContent).toBe(t(action.labelKey));
      await user.click(button);
      expect(field.value).toBe(t(action.templateKey));
    }
    expect(screen.getAllByTestId(/^quick-action-/)).toHaveLength(quickActions.length);
  });

  it('"Jira kaydı ekle" in the composer’s card writes the Jira template, as the quick start does', async () => {
    const { user } = await mount();
    const field = await input();
    const footer = within(screen.getByTestId('composer')).getByTestId('composer-footer');
    const add = within(footer).getByTestId('composer-add-jira');
    expect(add.textContent).toBe('Jira kaydı ekle');
    await user.click(add);
    expect(field.value).toBe(t('quickActions.jira.template'));
    expect(selected(field)).toBe('<JIRA-KAYDI>');
  });

  it('K-391: the device choice is in the card when there is something to pick, and not drawn otherwise', async () => {
    // No bridge answered: nothing to pick, no control (as before K-452).
    const first = await mount();
    await input();
    expect(screen.queryByTestId('device-choice')).toBeNull();
    expect(screen.getByTestId('composer-footer')).toBeTruthy();
    void first;
  });

  it('K-391: with two devices the control stands inside the composer’s card', async () => {
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue({
      available: true,
      code: 'ready',
      message: 'hazır',
      installMac: null,
      installWindows: null,
      computers: [
        {
          computerId: 'ab12cd34-0000-4000-8000-000000000001',
          computer: 'Deneme MacBook',
          os: 'macos',
          connected: true,
          busy: false,
          android: 'ready',
          ios: 'startable',
          starting: null,
          iphonePlugged: false,
          devices: [
            { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel 8' },
            { id: 'SIM-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16' },
          ],
          connectedAt: '2026-12-30T09:00:00.000Z',
        },
      ],
    });
    vi.spyOn(testAppsApi, 'list').mockResolvedValue({ items: [] });
    const { user } = await mount();
    const toggle = await screen.findByTestId('device-choice-toggle');
    const footer = screen.getByTestId('composer-footer');
    expect(footer.contains(toggle)).toBe(true);
    expect(screen.getByTestId('composer').contains(footer)).toBe(true);
    await user.click(toggle);
    expect(footer.contains(await screen.findByTestId('device-choice-panel'))).toBe(true);
    // The same read says what the bridge pill says: two devices on the connected computer.
    expect((await screen.findByTestId('connection-pill-bridge')).textContent).toBe(
      'Cihaz köprüsü bağlı · 2 cihaz',
    );
  });

  it('the pills: Jira without a connection, Bitrise not set up; the environment is not offered', async () => {
    vi.spyOn(jiraApi.connections, 'list').mockResolvedValue({
      items: [],
      secureStoreAvailable: true,
      testMode: false,
    });
    vi.spyOn(appBuildsApi, 'overview').mockResolvedValue(
      appBuildsOverview({ enabled: false, tokenStored: false }),
    );
    await mount();
    await input();
    expect((await screen.findByTestId('connection-pill-jira')).textContent).toBe(
      'Jira bağlantısı yok',
    );
    expect((await screen.findByTestId('connection-pill-bitrise')).textContent).toBe(
      'Bitrise ayarlı değil',
    );
    expect(screen.queryByTestId('connection-pill-bridge')).toBeNull();
    // No environment selector on this screen (there is none to offer yet).
    expect(screen.getByTestId('composer-footer').textContent).not.toMatch(/Ortam/);
  });

  it('inside a conversation none of it is on screen: no footer row, no pills', async () => {
    await mount('/c/c1');
    await input();
    await waitFor(() =>
      expect(screen.getByTestId('chat-screen').getAttribute('data-mode')).toBe('conversation'),
    );
    expect(screen.queryByTestId('composer-footer')).toBeNull();
    expect(screen.queryByTestId('connection-pills')).toBeNull();
    expect(screen.getByTestId('chat-heading').tagName).toBe('H1');
  });
});
