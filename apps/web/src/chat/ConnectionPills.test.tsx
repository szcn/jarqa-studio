import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import type { DeviceBridgeView } from '@studio/contracts';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appBuildsApi } from '../api/appBuilds';
import { deploymentApi } from '../api/deployment';
import { deviceBridgeApi } from '../api/deviceBridge';
import { jiraApi } from '../api/jira';
import { queryClient, ServerFactsProvider } from '../api/queries';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { t } from '../i18n';
import { appBuildsOverview } from '../test/appBuilds';
import { jiraConnection } from '../test/jira';
import { asRole } from '../test/roles';
import { bitrisePill, bridgePill, ConnectionPills, jiraPill } from './ConnectionPills';

/* K-452: each pill says only what an existing read answered. */
const computer = (over: Partial<DeviceBridgeView['computers'][number]> = {}) => ({
  computerId: 'ab12cd34-0000-4000-8000-000000000001',
  computer: 'Deneme MacBook',
  os: 'macos' as const,
  connected: true,
  busy: false,
  android: 'ready' as const,
  ios: null,
  starting: null,
  iphonePlugged: false,
  devices: [
    {
      id: 'emulator-5554',
      platform: 'android' as const,
      kind: 'emulator' as const,
      name: 'Pixel 8',
    },
  ],
  connectedAt: '2026-12-30T09:00:00.000Z',
  ...over,
});
const bridge = (over: Partial<DeviceBridgeView> = {}): DeviceBridgeView => ({
  available: true,
  code: 'ready',
  message: 'hazır',
  installMac: null,
  installWindows: null,
  computers: [computer()],
  ...over,
});
const jiraList = (...items: ReturnType<typeof jiraConnection>[]) => ({
  items,
  secureStoreAvailable: true,
  testMode: false,
});

async function mount() {
  // As on the page: the deployment facts come from the provider the chat screen sits in.
  const root = createRootRoute({
    component: () => (
      <ServerFactsProvider>
        <ConnectionPills />
      </ServerFactsProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/' }),
      createRoute({ getParentRoute: () => root, path: '/connections' }),
      createRoute({ getParentRoute: () => root, path: '/settings' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
}
const pill = (id: string) => screen.findByTestId(`connection-pill-${id}`);

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
});
afterEach(() => {
  useConnection.setState(initialConnectionState);
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('connection pills: what each state says (K-452)', () => {
  it('Jira: connected only when the server’s check of a saved connection said so', () => {
    expect(jiraPill(undefined)).toBeNull();
    expect(jiraPill([])).toMatchObject({ state: 'none', tone: 'neutral', to: '/connections' });
    expect(jiraPill([jiraConnection('jc-1', { state: 'not_checked' })])).toMatchObject({
      state: 'notConnected',
      tone: 'warning',
      label: t('skillMode.connections.jira.notConnected'),
    });
    expect(
      jiraPill([jiraConnection('jc-1', { state: 'not_checked' }), jiraConnection('jc-2')]),
    ).toMatchObject({ state: 'connected', tone: 'success', label: 'Jira bağlı' });
  });

  it('device bridge: counts the devices of connected computers; no pill where there is no bridge', () => {
    expect(bridgePill(undefined, true)).toBeNull();
    expect(bridgePill(bridge({ available: false, computers: [] }), true)).toBeNull();
    expect(bridgePill(bridge(), true)).toMatchObject({
      state: 'connected',
      tone: 'success',
      label: 'Cihaz köprüsü bağlı · 1 cihaz',
      to: '/settings',
    });
    // A computer that is known but not connected does not count, nor do its devices.
    expect(bridgePill(bridge({ computers: [computer({ connected: false })] }), true)).toMatchObject(
      { state: 'none', tone: 'warning', label: 'Cihaz köprüsü bağlı değil' },
    );
    // Nobody is signed in: the settings page has no section for it, so the pill leads nowhere.
    expect(bridgePill(bridge(), false)?.to).toBeNull();
  });

  it('Bitrise: says what the server knows (set up, token stored), never "connected"', () => {
    expect(bitrisePill(undefined)).toBeNull();
    expect(bitrisePill(appBuildsOverview({ enabled: false, tokenStored: false }))).toMatchObject({
      state: 'off',
      tone: 'neutral',
      label: 'Bitrise ayarlı değil',
    });
    expect(bitrisePill(appBuildsOverview({ enabled: true, tokenStored: false }))).toMatchObject({
      state: 'missing',
      tone: 'warning',
      label: 'Bitrise belirteci yok',
    });
    expect(bitrisePill(appBuildsOverview({ enabled: true, tokenStored: true }))).toMatchObject({
      state: 'stored',
      tone: 'neutral',
      label: 'Bitrise belirteci kayıtlı',
      to: '/connections',
    });
  });
});

describe('connection pills on the page (K-452)', () => {
  it('draws the three pills from the three reads; Jira and Bitrise lead to Connections', async () => {
    vi.spyOn(jiraApi.connections, 'list').mockResolvedValue(jiraList(jiraConnection()));
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(bridge());
    vi.spyOn(appBuildsApi, 'overview').mockResolvedValue(
      appBuildsOverview({ enabled: false, tokenStored: false }),
    );
    vi.spyOn(deploymentApi, 'me').mockRejectedValue(new Error('yok'));
    await mount();
    const jira = await pill('jira');
    expect(jira.getAttribute('data-state')).toBe('connected');
    expect(jira.textContent).toBe('Jira bağlı');
    expect(jira.querySelector('a')?.getAttribute('href')).toBe('/connections');
    const bitrise = await pill('bitrise');
    expect(bitrise.getAttribute('data-state')).toBe('off');
    expect(bitrise.textContent).toBe('Bitrise ayarlı değil');
    expect(bitrise.querySelector('a')?.getAttribute('href')).toBe('/connections');
    // Not signed in: the bridge pill is a status, not a link.
    const device = await pill('bridge');
    expect(device.textContent).toBe('Cihaz köprüsü bağlı · 1 cihaz');
    expect(device.querySelector('a')).toBeNull();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(
      t('skillMode.connections.heading'),
    );
  });

  it('roles: a Test mühendisi has no Connections page, so Jira and Bitrise are a status, not a link', async () => {
    vi.spyOn(jiraApi.connections, 'list').mockResolvedValue(jiraList(jiraConnection()));
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(bridge());
    vi.spyOn(appBuildsApi, 'overview').mockResolvedValue(appBuildsOverview());
    asRole('tester');
    await mount();
    expect((await pill('jira')).querySelector('a')).toBeNull();
    expect((await pill('bitrise')).querySelector('a')).toBeNull();
    expect((await pill('bitrise')).textContent).toBe('Bitrise belirteci kayıtlı');
    // Signed in: the settings page has the "Bilgisayarımdaki cihaz" section; the pill leads there.
    expect((await pill('bridge')).querySelector('a')?.getAttribute('href')).toBe('/settings');
  });

  it('roles: an administrator is led to Connections', async () => {
    vi.spyOn(jiraApi.connections, 'list').mockResolvedValue(jiraList());
    vi.spyOn(appBuildsApi, 'overview').mockResolvedValue(
      appBuildsOverview({ enabled: true, tokenStored: false }),
    );
    asRole('admin');
    await mount();
    const jira = await pill('jira');
    expect(jira.textContent).toBe('Jira bağlantısı yok');
    expect(jira.querySelector('a')?.getAttribute('href')).toBe('/connections');
    expect(jira.querySelector('a')?.getAttribute('aria-label')).toBe(
      'Jira bağlantısı yok: Bağlantılar sayfasını aç',
    );
    expect((await pill('bitrise')).textContent).toBe('Bitrise belirteci yok');
  });

  it('a read that failed draws no pill; with none the section is not drawn', async () => {
    const jira = vi.spyOn(jiraApi.connections, 'list').mockRejectedValue(new Error('yok'));
    vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue(
      bridge({ available: false, computers: [] }),
    );
    vi.spyOn(appBuildsApi, 'overview').mockRejectedValue(new Error('yetki yok'));
    vi.spyOn(deploymentApi, 'me').mockRejectedValue(new Error('yok'));
    await mount();
    await waitFor(() => expect(jira).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('connection-pills')).toBeNull();
  });
});
