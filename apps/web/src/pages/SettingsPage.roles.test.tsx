import type { TestApp } from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { deploymentApi } from '../api/deployment';
import { deviceBridgeApi } from '../api/deviceBridge';
import { devicesApi } from '../api/devices';
import { testAppsApi } from '../api/testApps';
import { ToastProvider, TooltipProvider } from '../ds';
import { asRole, resetRole, WRITER_KINDS, type RoleKind } from '../test/roles';
import SettingsPage from './SettingsPage';
import { TestAppSettings } from './TestAppSettings';

const app = (id: string, over: Partial<TestApp> = {}): TestApp => ({
  id,
  platform: 'android',
  fileName: `${id}.apk`,
  name: `Uygulama ${id}`,
  package: `com.example.${id}`,
  version: '1.0.0',
  build: '1',
  sizeBytes: 1_000_000,
  sha256: 'a'.repeat(64),
  uploadedBy: 'ayse',
  uploadedAt: '2026-12-30T09:00:00.000Z',
  ...over,
});

const ACCOUNT = {
  state: 'connected' as const,
  savedAt: '2026-12-30T09:00:00.000Z',
  expiresAt: null,
  lastUsedAt: null,
  rejectedAt: null,
};

function serve(apps: TestApp[]) {
  vi.spyOn(deviceBridgeApi, 'deviceBridge').mockResolvedValue({
    available: true,
    code: 'not_connected',
    message: 'Bilgisayarın bağlı değil.',
    computers: [],
    installMac: null,
    installWindows: null,
  });
  vi.spyOn(testAppsApi, 'list').mockResolvedValue({ items: apps });
  vi.spyOn(deploymentApi, 'mcpKey').mockResolvedValue({
    available: true,
    present: false,
    createdAt: null,
    url: null,
  });
  vi.spyOn(deploymentApi, 'adminKeys').mockResolvedValue({ available: true, items: [] } as never);
  vi.spyOn(devicesApi, 'android').mockResolvedValue({
    available: true,
    allowedNets: ['10.0.0.0/8'],
    devices: [],
  });
  vi.spyOn(api, 'workspaceLayouts').mockResolvedValue({
    conversationsCustomised: 0,
    globalCustomised: false,
  } as never);
  vi.spyOn(api, 'ready').mockRejectedValue(new Error('not asked here'));
  vi.spyOn(api, 'meta').mockRejectedValue(new Error('not asked here'));
}

function mountSettings(kind: RoleKind, apps: TestApp[]) {
  asRole(kind, {
    provider: { tokenRequired: true, tokenPresent: true, account: ACCOUNT },
  });
  serve(apps);
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <SettingsPage />
      </ToastProvider>
    </TooltipProvider>,
  );
}

const removable = () =>
  screen
    .getAllByTestId(/^test-app-app-/)
    .filter((row) => within(row).queryByTestId('test-app-remove') !== null)
    .map((row) => row.getAttribute('data-testid'));

afterEach(() => {
  vi.restoreAllMocks();
  resetRole();
});

describe('K-429: /settings by role', () => {
  it('a Test mühendisi keeps what is their own; the shared device and the layout reset are not offered', async () => {
    mountSettings('tester', [
      app('app-mine', { canDelete: true }),
      app('app-other', { canDelete: false }),
    ]);
    // Their own: the device bridge, the MCP key, the test apps, view preferences.
    expect(await screen.findByTestId('device-bridge-settings')).toBeTruthy();
    expect(await screen.findByTestId('test-app-settings')).toBeTruthy();
    expect(screen.getByTestId('setting-sidebar-select')).toBeTruthy();
    expect(screen.getByTestId('setting-clear-draft')).toBeTruthy();
    await waitFor(() => expect(deploymentApi.mcpKey).toHaveBeenCalled());
    // An administrator's: the network device, the layout reset of everybody, administrator keys.
    expect(screen.queryByTestId('android-device-settings')).toBeNull();
    expect(devicesApi.android).not.toHaveBeenCalled();
    expect(screen.queryByTestId('setting-reset-layout')).toBeNull();
    expect(screen.queryByTestId('admin-key-settings')).toBeNull();
    // Uploading stays; deleting only the app they uploaded.
    expect(await screen.findByTestId('test-app-app-other')).toBeTruthy();
    expect(screen.getByTestId('test-app-file')).toBeTruthy();
    expect(removable()).toEqual(['test-app-app-mine']);
  });

  it.each(WRITER_KINDS)('%s: every section and every delete, as before', async (kind) => {
    // The server sends no `canDelete` to these two.
    mountSettings(kind, [app('app-mine'), app('app-other', { uploadedBy: 'baskasi' })]);
    expect(await screen.findByTestId('android-device-settings')).toBeTruthy();
    expect(await screen.findByTestId('device-bridge-settings')).toBeTruthy();
    expect(screen.getByTestId('setting-reset-layout')).toBeTruthy();
    await screen.findByTestId('test-app-app-other');
    expect(removable()).toEqual(['test-app-app-mine', 'test-app-app-other']);
    expect(screen.queryByTestId('shared-read-only')).toBeNull();
    if (kind === 'admin') expect(await screen.findByTestId('admin-key-settings')).toBeTruthy();
  });
});

describe('K-429: who may delete a test app', () => {
  it.each([
    ['absent (no roles, or an administrator)', undefined, true],
    ['true (the tester’s own upload)', true, true],
    ['false (somebody else’s upload)', false, false],
  ] as const)('canDelete %s', async (_name, canDelete, drawn) => {
    serve([app('app-1', canDelete === undefined ? {} : { canDelete })]);
    render(
      <ToastProvider closeLabel="Kapat">
        <TestAppSettings />
      </ToastProvider>,
    );
    const row = await screen.findByTestId('test-app-app-1');
    expect(within(row).queryByTestId('test-app-remove') !== null).toBe(drawn);
    expect(within(row).getByTestId('test-app-name').textContent).toBe('Uygulama app-1');
  });
});
